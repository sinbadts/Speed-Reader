// Turning outside content (web pages, EPUB, PDF) into clean text.
import { cleanText, countWords, figToken } from './text.js';
import { readZip } from './zip.js';

const BLOCK = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE',
  'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TR', 'TD', 'TH', 'UL',
]);
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'HEAD']);

// Printed page numbers some books carry to match the paper edition ("47", "[Pg 47]").
// They would flash as stray words, so they are left out.
const OPS = 'http://www.idpf.org/2007/ops';
function isPageMarker(el) {
  const type = el.getAttribute('epub:type') || (el.getAttributeNS ? el.getAttributeNS(OPS, 'type') : '') || '';
  const marked = /\bpagebreak\b/.test(type) || /\bdoc-pagebreak\b/.test(el.getAttribute('role') || '')
    || /(^|\s)(pagenum|pageno|page-?number|page-?num)(\s|$)/i.test(el.getAttribute('class') || '');
  // A real page marker is a number or a few words at most; anything longer is kept.
  return marked && countWords(el.textContent || '') <= 4;
}

// Convert a DOM subtree into text with paragraphs separated by blank lines.
export function nodeToText(root) {
  const out = [];
  (function walk(node) {
    if (node.nodeType === 3) { out.push(node.nodeValue); return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag) || isPageMarker(node)) return;
    if (tag === 'BR') { out.push('\n\n'); return; }
    const block = BLOCK.has(tag);
    if (block) out.push('\n\n');
    for (const child of node.childNodes) walk(child);
    if (block) out.push('\n\n');
  })(root);
  // Inside a block, raw newlines in the source are just spaces.
  return out.join('').replace(/[^\S\n]*\n(?!\n)[^\S\n]*/g, ' ');
}

// Pick the main article out of a full web page (simplified "Reader mode").
export function extractArticle(doc) {
  const clone = doc.body ? doc.body.cloneNode(true) : doc.documentElement.cloneNode(true);
  clone.querySelectorAll(
    'nav, header, footer, aside, form, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"], .ad, .ads, .advert, .share, .social, .newsletter, .related, .comments'
  ).forEach((el) => el.remove());

  const candidates = [
    ...clone.querySelectorAll('[itemprop="articleBody"]'),
    ...clone.querySelectorAll('article'),
    ...clone.querySelectorAll('main, [role="main"]'),
  ];
  let best = null;
  let bestScore = 0;
  for (const el of candidates) {
    const score = [...el.querySelectorAll('p')].reduce((n, p) => n + p.textContent.trim().length, 0);
    if (score > bestScore) { best = el; bestScore = score; }
  }
  const root = best && bestScore > 400 ? best : clone;
  const title =
    doc.querySelector('meta[property="og:title"]')?.content ||
    doc.querySelector('h1')?.textContent ||
    doc.title ||
    '';
  return { title: title.trim(), text: cleanText(nodeToText(root)) };
}

// Load a web page by URL. Most sites block this (CORS) — the Shortcut is the reliable path.
export async function importFromUrl(url) {
  let res;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: ctrl.signal });
  } catch (_) {
    clearTimeout(timer);
    throw new Error(
      "That website doesn't allow other apps to load its pages directly (most sites block this). " +
      'Use the "Send to Speed Reader" Shortcut from Safari, or copy the article text and paste it.'
    );
  }
  clearTimeout(timer);
  if (!res.ok) throw new Error(`The site answered with an error (${res.status}).`);
  const type = res.headers.get('content-type') || '';
  const body = await res.text();
  if (type.includes('text/plain')) {
    return { title: decodeURIComponent(url.split('/').pop() || url), text: cleanText(body), source: url };
  }
  const doc = new DOMParser().parseFromString(body, 'text/html');
  const { title, text } = extractArticle(doc);
  if (countWords(text) < 30) throw new Error('Could not find readable article text on that page.');
  return { title: title || url, text, source: url };
}

// ---------- EPUB ----------
function parseXml(str, type = 'application/xml') {
  const doc = new DOMParser().parseFromString(str, type);
  if (doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function resolvePath(base, href) {
  const parts = (base ? base.split('/') : []).concat(decodeURIComponent(href.split('#')[0]).split('/'));
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
}

const MARK = 'QXTOCMARKQX';

// Pull the table-of-contents markers out of the text, noting each one's word position.
function takeMarks(marked) {
  const re = new RegExp(`(\\s*)${MARK}(\\d+)${MARK}(\\s*)`, 'g');
  let out = '';
  let last = 0;
  const marks = [];
  let m;
  while ((m = re.exec(marked))) {
    out += marked.slice(last, m.index);
    const gap = m[1].length >= m[3].length ? m[1] : m[3];
    const glue = out.length && m.index + m[0].length < marked.length ? (gap.includes('\n') ? '\n\n' : ' ') : '';
    out += glue;
    marks.push([Number(m[2]), countWords(out)]);
    last = m.index + m[0].length;
  }
  out += marked.slice(last);
  return { text: cleanText(out), marks };
}

// Read the EPUB's table of contents (EPUB 3 nav, or EPUB 2 toc.ncx) as a flat list, plus
// where the book says its main text begins (EPUB 3 "bodymatter" landmark, or EPUB 2 guide).
async function readToc(zip, opf, opfDir, manifest) {
  const entries = [];
  let bodyStart = null;
  try {
    const items = [...manifest.values()];
    const navItem = [...opf.getElementsByTagNameNS('*', 'item')].find((i) => /\bnav\b/.test(i.getAttribute('properties') || ''));
    const add = (base, href, title, depth = 0) => {
      if (!href || !title) return;
      const [file, anchor] = href.split('#');
      entries.push({ file: resolvePath(base, file), anchor: anchor ? decodeURIComponent(anchor) : '', title: title.replace(/\s+/g, ' ').trim(), depth });
    };
    const typeOf = (el) => el.getAttribute('epub:type') || el.getAttributeNS(OPS, 'type') || '';
    // How deeply an entry is nested (0 = chapter, 1 = section inside it, ...).
    const depthOf = (el, tag, stop) => {
      let d = 0;
      for (let p = el.parentNode; p && p !== stop; p = p.parentNode) if ((p.localName || p.nodeName) === tag) d++;
      return d;
    };
    if (navItem) {
      const navPath = resolvePath(opfDir, navItem.getAttribute('href'));
      const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/')) : '';
      const nav = parseXml(await zip.text(navPath), 'application/xhtml+xml');
      const navs = nav ? [...nav.getElementsByTagName('nav')] : [];
      const tocNav = navs.find((el) => /toc/.test(typeOf(el))) || navs[0];
      if (tocNav) for (const a of tocNav.getElementsByTagName('a')) add(navDir, a.getAttribute('href'), a.textContent, Math.max(0, depthOf(a, 'ol', tocNav) - 1));
      const marks = navs.find((el) => /landmarks/.test(typeOf(el)));
      const body = marks && [...marks.getElementsByTagName('a')].find((a) => /\bbodymatter\b/.test(typeOf(a)));
      if (body && body.getAttribute('href')) {
        const [file, anchor] = body.getAttribute('href').split('#');
        bodyStart = { file: resolvePath(navDir, file), anchor: anchor ? decodeURIComponent(anchor) : '' };
      }
    }
    if (!bodyStart) {
      const ref = [...opf.getElementsByTagNameNS('*', 'reference')].find((r) => /^(text|bodymatter|start)$/i.test(r.getAttribute('type') || ''));
      if (ref && ref.getAttribute('href')) {
        const [file, anchor] = ref.getAttribute('href').split('#');
        bodyStart = { file: resolvePath(opfDir, file), anchor: anchor ? decodeURIComponent(anchor) : '' };
      }
    }
    if (!entries.length) {
      const ncxItem = items.find((i) => /ncx/.test(i.type || '') || /\.ncx$/i.test(i.href || ''));
      if (ncxItem) {
        const ncxPath = resolvePath(opfDir, ncxItem.href);
        const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : '';
        const ncx = parseXml(await zip.text(ncxPath));
        if (ncx) {
          for (const np of ncx.getElementsByTagNameNS('*', 'navPoint')) {
            const label = np.getElementsByTagNameNS('*', 'text')[0]?.textContent;
            const src = np.getElementsByTagNameNS('*', 'content')[0]?.getAttribute('src');
            add(ncxDir, src, label, depthOf(np, 'navPoint', null));
          }
        }
      }
    }
  } catch (e) {
    console.warn('Table of contents not readable', e);
  }
  return { entries, bodyStart };
}

// ----- "About this book": the publisher's details stored in the EPUB -----
const ROLES = {
  aut: 'Author', trl: 'Translator', edt: 'Editor', ill: 'Illustrator', aui: 'Introduction', aft: 'Afterword',
  ann: 'Notes', com: 'Compiler', ctb: 'Contributor', nrt: 'Narrator', pbl: 'Publisher', bkp: 'Producer',
  trc: 'Transcriber', mrk: 'Markup', cov: 'Cover', art: 'Artist', pht: 'Photographer', red: 'Redactor',
  wpr: 'Preface', cmm: 'Commentary', adp: 'Adapter', prf: 'Performer', aqt: 'Quotations', dsr: 'Designer',
};
function readMeta(opf) {
  const md = opf.getElementsByTagNameNS('*', 'metadata')[0];
  if (!md) return null;
  const OPF = 'http://www.idpf.org/2007/opf';
  const all = (name) => [...md.getElementsByTagNameNS('*', name)];
  const txt = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  // EPUB 3 keeps extra details in <meta refines="#id" property="role">trl</meta>.
  const refines = new Map();
  for (const m of all('meta')) {
    const r = m.getAttribute('refines');
    if (!r) continue;
    const id = r.replace(/^#/, '');
    if (!refines.has(id)) refines.set(id, []);
    refines.get(id).push({ prop: m.getAttribute('property') || '', value: txt(m), scheme: m.getAttribute('scheme') || '' });
  }
  const refined = (el, prop) => (refines.get(el.getAttribute('id') || '') || []).filter((r) => r.prop === prop).map((r) => r.value);
  const people = [];
  for (const [tag, fallback] of [['creator', 'Author'], ['contributor', 'Contributor']]) {
    for (const el of all(tag)) {
      const name = txt(el);
      if (!name) continue;
      const codes = [el.getAttributeNS(OPF, 'role') || el.getAttribute('opf:role') || '', ...refined(el, 'role')].filter(Boolean);
      const roles = [...new Set(codes.map((c) => ROLES[c.toLowerCase()] || c))];
      people.push({ name, role: roles.join(', ') || fallback });
    }
  }
  const dates = all('date').map((el) => ({ date: txt(el), event: el.getAttributeNS(OPF, 'event') || el.getAttribute('opf:event') || '' })).filter((d) => d.date);
  const propMeta = (re) => all('meta').filter((m) => !m.getAttribute('refines') && re.test(m.getAttribute('property') || m.getAttribute('name') || '')).map((m) => txt(m) || m.getAttribute('content') || '').filter(Boolean);
  const modified = propMeta(/^dcterms:modified$/)[0] || '';
  const edition = propMeta(/bookEdition|(^|:)edition$/i)[0] || '';
  // Descriptions are sometimes HTML; keep the words only.
  let description = all('description').map(txt).filter(Boolean)[0] || '';
  if (/[<&]/.test(description)) description = (new DOMParser().parseFromString(description, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
  const meta = {
    titles: all('title').map(txt).filter(Boolean).slice(0, 4),
    people: people.slice(0, 20),
    publisher: all('publisher').map(txt).filter(Boolean).join('; '),
    dates: dates.slice(0, 4),
    modified,
    edition,
    language: all('language').map(txt).filter(Boolean).slice(0, 3),
    identifiers: all('identifier').map(txt).filter(Boolean).slice(0, 4),
    source: all('source').map(txt).filter(Boolean).slice(0, 2).join('; '),
    rights: all('rights').map(txt).filter(Boolean).join(' ').slice(0, 600),
    subjects: all('subject').map(txt).filter(Boolean).slice(0, 12),
    description: description.slice(0, 2000),
    series: propMeta(/belongs-to-collection|calibre:series$/)[0] || '',
  };
  return meta;
}

// ----- pictures -----
const MIN_PICTURE = 100; // px: smaller images (ornaments, dividers, drop capitals) are left out
const XLINK = 'http://www.w3.org/1999/xlink';
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };

function imageSize(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    const done = (v) => { clearTimeout(t); URL.revokeObjectURL(url); resolve(v); };
    const t = setTimeout(() => done(null), 8000);
    img.onload = () => done({ w: img.naturalWidth, h: img.naturalHeight, img });
    img.onerror = () => done(null);
    img.src = url;
  });
}

// Very large photos are shrunk (longest side 1800 px) so a book doesn't fill the phone.
async function shrink(img, w, h) {
  const k = 1800 / Math.max(w, h);
  const cw = Math.round(w * k), ch = Math.round(h * k);
  const canvas = document.createElement('canvas');
  canvas.width = cw; canvas.height = ch;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.drawImage(img, 0, 0, cw, ch);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
  return blob ? { data: await blob.arrayBuffer(), type: 'image/jpeg', w: cw, h: ch } : null;
}

// The element around a picture that holds it and its caption (<figure>, or a Gutenberg-style
// <div class="figcenter">), if there is one.
function figureBox(host, body) {
  let el = host.parentElement;
  for (let up = 0; el && el !== body && up < 3; up++, el = el.parentElement) {
    const name = (el.localName || '').toLowerCase();
    if (name === 'figure') return el;
    if (/^(section|article|body|main|chapter)$/.test(name)) return null;
    if (/fig|illus|image|img|picture|plate|caption|photo|frontis/i.test(el.getAttribute('class') || '')) return el;
  }
  return null;
}
const captionText = (el) => cleanText(nodeToText(el)).replace(/\s*\n\n\s*/g, ' — ').trim();
const USELESS_ALT = /^(image|img|illustration|picture|figure|cover|cover image|photo|graphic|decoration|ornament|\S+\.(jpe?g|png|gif|svg|webp))$/i;

// Headings and file names that mark front matter (title page, copyright, contents…). The
// author's own preface, foreword and introduction count as the book and are not skipped.
const FRONT_TITLE = /^(the\s+)?(cover( image| page)?|title( page)?|half[- ]?title( page)?|copyright( page)?|imprint|colophon|dedication|epigraph|frontispiece|contents|table of contents|toc|list of (illustrations|plates|figures|maps|tables)|illustrations|transcriber['’]?s? notes?|editor['’]?s? notes?|publisher['’]?s? notes?|translator['’]?s? notes?|a note on the (text|translation)|note on the (text|translation)|about (this|the) (e-?book|edition|book)|also by .*|by the same author|books by .*|praise for .*|the full project gutenberg license.*|.*project gutenberg.*)$/i;
const FRONT_TYPE = /\b(cover|titlepage|halftitlepage|copyright-page|imprint|colophon|dedication|epigraph|toc|loi|lot|frontmatter|seriespage|other-credits|contributors)\b/;
const FRONT_FILE = /(^|[\/_-])(cover|title|titlepage|halftitle|copyright|imprint|colophon|dedication|epigraph|toc|contents|frontmatter|front|wrap0000)[^\/]*\.x?html?$/i;

export async function importEpub(file, { pictures = true } = {}) {
  const zip = await readZip(await file.arrayBuffer());
  const container = parseXml(await zip.text('META-INF/container.xml'));
  const opfPath = container?.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) throw new Error('This EPUB is missing its table of contents file.');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opf = parseXml(await zip.text(opfPath));
  if (!opf) throw new Error('Could not read this EPUB.');

  const title = opf.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim() || file.name.replace(/\.epub$/i, '');
  const author = opf.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim() || '';
  let meta = null;
  try { meta = readMeta(opf); } catch (e) { console.warn('Book details not readable', e); }
  const manifest = new Map();
  const typeByPath = new Map();
  for (const item of opf.getElementsByTagNameNS('*', 'item')) {
    manifest.set(item.getAttribute('id'), { href: item.getAttribute('href'), type: item.getAttribute('media-type') });
    if (item.getAttribute('href')) typeByPath.set(resolvePath(opfDir, item.getAttribute('href')), item.getAttribute('media-type') || '');
  }
  // Font obfuscation is harmless; any other encryption means DRM.
  const enc = zip.names.includes('META-INF/encryption.xml') ? await zip.text('META-INF/encryption.xml') : '';
  if (enc) {
    const algos = [...enc.matchAll(/Algorithm="([^"]+)"/g)].map((m) => m[1]);
    const fontOnly = algos.every((a) => /idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(a));
    if (algos.length && !fontOnly) throw new Error('This EPUB is copy-protected (DRM), so it cannot be opened.');
  }

  const { entries: toc, bodyStart } = await readToc(zip, opf, opfDir, manifest);
  // Places to find word positions for: each table-of-contents entry, then the main-text start.
  const spots = bodyStart ? [...toc, { ...bodyStart, start: true }] : toc;
  const spotsByFile = new Map();
  spots.forEach((t, k) => {
    if (!spotsByFile.has(t.file)) spotsByFile.set(t.file, []);
    spotsByFile.get(t.file).push({ ...t, k });
  });
  const spotIndex = new Array(spots.length).fill(-1);

  // Pictures: each image file is stored once (images), and each place it appears is a figure.
  const images = [];
  const figures = [];
  const imageByPath = new Map();
  async function loadImage(path) {
    if (imageByPath.has(path)) return imageByPath.get(path);
    let info = null;
    try {
      const bytes = await zip.bytes(path);
      const type = typeByPath.get(path) || IMAGE_TYPES[(path.split('.').pop() || '').toLowerCase()] || '';
      if (bytes && /^image\//.test(type)) {
        const size = await imageSize(new Blob([bytes], { type }));
        if (size && size.w >= MIN_PICTURE && size.h >= MIN_PICTURE) {
          let img = { data: bytes.slice().buffer, type, w: size.w, h: size.h };
          if (bytes.length > 600000 && Math.max(size.w, size.h) > 1800 && /jpeg|png|webp/.test(type)) img = (await shrink(size.img, size.w, size.h)) || img;
          images.push(img);
          info = { n: images.length - 1, w: img.w, h: img.h };
        }
      }
    } catch (e) { console.warn('Picture not readable', path, e); }
    imageByPath.set(path, info);
    return info;
  }
  // Swap each picture in the page for a placeholder paragraph, and take its caption with it.
  async function takePictures(doc, body, fileDir) {
    const found = [...body.getElementsByTagName('img'), ...body.getElementsByTagNameNS('*', 'image')];
    for (const el of found) {
      if (!el.parentNode) continue;
      const isSvgImage = (el.localName || '').toLowerCase() === 'image';
      const src = isSvgImage ? (el.getAttributeNS(XLINK, 'href') || el.getAttribute('href') || el.getAttribute('xlink:href')) : el.getAttribute('src');
      if (!src || /^[a-z]+:/i.test(src)) continue; // pictures on the web or inline data aren't fetched
      const info = await loadImage(resolvePath(fileDir, src));
      if (!info) continue;
      let host = el;
      if (isSvgImage) { for (let p = el.parentNode; p && p !== body; p = p.parentNode) if ((p.localName || '').toLowerCase() === 'svg') host = p; }
      const box = figureBox(host, body);
      let caption = '';
      const capEl = box && (box.getElementsByTagName('figcaption')[0] || [...box.getElementsByTagName('*')].find((x) => /caption/i.test(x.getAttribute('class') || '')));
      if (capEl) {
        const t = captionText(capEl);
        if (t && countWords(t) <= 120) { caption = t; capEl.remove(); } // longer is text, not a caption
      }
      let alt = (el.getAttribute('alt') || (isSvgImage ? '' : el.getAttribute('title')) || '').replace(/\s+/g, ' ').trim();
      if (USELESS_ALT.test(alt) || alt === caption) alt = '';
      figures.push({ img: info.n, w: info.w, h: info.h, caption: caption.slice(0, 800), alt: alt.slice(0, 400) });
      const holder = doc.createElementNS(body.namespaceURI || 'http://www.w3.org/1999/xhtml', 'div');
      holder.textContent = figToken(figures.length - 1);
      host.parentNode.replaceChild(holder, host);
    }
  }

  const paragraphs = [];
  const chapters = [];
  const parts = []; // one per file: where it starts and whether it is front matter
  let wordCount = 0;
  let n = 0;
  for (const ref of opf.getElementsByTagNameNS('*', 'itemref')) {
    const item = manifest.get(ref.getAttribute('idref'));
    if (!item || !/html/.test(item.type || item.href)) continue;
    const raw = await zip.text(resolvePath(opfDir, item.href));
    if (!raw) continue;
    const doc = parseXml(raw, 'application/xhtml+xml') || new DOMParser().parseFromString(raw, 'text/html');
    const body = doc.body || doc.getElementsByTagName('body')[0] || doc.documentElement;
    const filePath = resolvePath(opfDir, item.href);
    const fileDir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
    // Mark where each table-of-contents entry points, so we can find its word position.
    for (const t of spotsByFile.get(filePath) || []) {
      const el = t.anchor ? (doc.getElementById(t.anchor) || doc.querySelector(`[name="${CSS.escape(t.anchor)}"]`)) : null;
      const mark = doc.createTextNode(` ${MARK}${t.k}${MARK} `);
      if (el && el.parentNode) el.parentNode.insertBefore(mark, el);
      else body.insertBefore(mark, body.firstChild);
    }
    // Front matter? Judged before the pictures come out (a cover page is only a picture).
    const heading = body.querySelector('h1, h2, h3')?.textContent?.replace(/\s+/g, ' ').trim();
    const typed = [body, ...body.querySelectorAll('section, div')].slice(0, 4).map((el) => el.getAttribute('epub:type') || el.getAttributeNS(OPS, 'type') || '').join(' ');
    const front = FRONT_TYPE.test(typed) || (!/\bbodymatter\b/.test(typed) && (FRONT_FILE.test(filePath) || (heading && FRONT_TITLE.test(heading))));
    if (pictures) await takePictures(doc, body, fileDir);
    const marked = cleanText(nodeToText(body));
    const { text, marks } = takeMarks(marked);
    for (const [k, at] of marks) spotIndex[k] = wordCount + at;
    const words = countWords(text);
    if (!words) continue;
    n++;
    chapters.push({ title: (heading || `Section ${n}`).slice(0, 80), wordIndex: wordCount });
    parts.push({ start: wordCount, end: wordCount + words, front });
    paragraphs.push(text);
    wordCount += words;
  }
  if (!wordCount) throw new Error('No readable text found in this EPUB.');
  // Prefer the book's own table of contents; fall back to one entry per file.
  const fromToc = toc
    .map((t, k) => ({ title: t.title.slice(0, 80), wordIndex: spotIndex[k], k, depth: Math.min(t.depth || 0, 3) }))
    .filter((c) => c.wordIndex >= 0 && c.wordIndex < wordCount)
    .sort((a, b) => a.wordIndex - b.wordIndex || a.k - b.k)
    .filter((c, i, arr) => i === 0 || c.wordIndex !== arr[i - 1].wordIndex) // same spot: keep the first
    .map(({ title: t, wordIndex, depth }) => (depth ? { title: t, wordIndex, depth } : { title: t, wordIndex }));
  let finalChapters = fromToc.length > 1 ? fromToc : chapters;

  // Where reading starts: the first real chapter, skipping title page, copyright, contents and
  // similar. Never further in than 30% of the book (a safety net for odd files).
  const limit = wordCount * 0.3;
  let startAt = 0;
  const landmark = bodyStart ? spotIndex[spots.length - 1] : -1;
  if (landmark > 0 && landmark < limit) startAt = landmark;
  else {
    let s = 0;
    for (const p of parts) { if (p.front) s = p.end; else break; }
    const sameAsBook = (t) => t.toLowerCase().replace(/\W+/g, '') === title.toLowerCase().replace(/\W+/g, '');
    const firstReal = fromToc.length > 1 ? fromToc.find((c) => !c.depth && !FRONT_TITLE.test(c.title) && !sameAsBook(c.title)) : null;
    const t = firstReal ? firstReal.wordIndex : 0;
    startAt = Math.max(s, t);
    if (startAt >= limit) startAt = s < limit ? s : 0;
  }
  if (startAt >= wordCount) startAt = 0;
  // Keep the front matter one tap away in Contents.
  if (startAt > 0 && finalChapters.length && finalChapters[0].wordIndex > 0) finalChapters = [{ title: 'Front matter', wordIndex: 0 }, ...finalChapters];

  return {
    title: author ? `${title} — ${author}` : title,
    text: paragraphs.join('\n\n'),
    chapters: finalChapters,
    source: file.name,
    startAt,
    meta,
    figures,
    images,
  };
}

// ---------- PDF ----------
let pdfjsPromise;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdfjs/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

export async function importPdf(file, onProgress) {
  const pdfjs = await loadPdfJs();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  let title = file.name.replace(/\.pdf$/i, '');
  try {
    const meta = await pdf.getMetadata();
    if (meta?.info?.Title && meta.info.Title.trim().length > 2) title = meta.info.Title.trim();
  } catch (_) { /* no metadata */ }

  const pages = [];
  const chapters = [];
  let wordCount = 0;
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Group text pieces into lines.
    const lines = [];
    let cur = { text: '', y: null, h: 0 };
    for (const it of content.items) {
      if (!('str' in it)) continue;
      if (cur.y === null) { cur.y = it.transform[5]; cur.h = it.height || cur.h; }
      cur.text += it.str;
      if (it.hasEOL) { lines.push(cur); cur = { text: '', y: null, h: 0 }; }
    }
    if (cur.text.trim()) lines.push(cur);
    const real = lines.filter((l) => l.text.trim() && !/^\s*\d{1,4}\s*$/.test(l.text)); // drop page numbers
    if (!real.length) continue;

    // Decide paragraph breaks from vertical gaps and short lines.
    const gaps = [];
    for (let i = 1; i < real.length; i++) gaps.push(Math.abs(real[i - 1].y - real[i].y));
    const sortedGaps = gaps.filter((g) => g > 0).sort((a, b) => a - b);
    const medGap = sortedGaps[Math.floor(sortedGaps.length / 2)] || 14;
    const lens = real.map((l) => l.text.trim().length).sort((a, b) => a - b);
    const medLen = lens[Math.floor(lens.length / 2)] || 60;

    let out = real[0].text.trim();
    for (let i = 1; i < real.length; i++) {
      const prev = real[i - 1].text.trim();
      const gap = Math.abs(real[i - 1].y - real[i].y);
      const bigGap = gap > medGap * 1.5;
      const shortEnd = prev.length < medLen * 0.7 && /[.!?:"”’)]$/.test(prev);
      out += bigGap || shortEnd ? '\n\n' : '\n';
      out += real[i].text.trim();
    }
    const text = cleanText(out);
    chapters.push({ title: `Page ${p}`, wordIndex: wordCount });
    wordCount += countWords(text);
    pages.push(text);
    if (onProgress) onProgress(p, pdf.numPages);
  }
  if (!wordCount) {
    throw new Error('This PDF has no selectable text (it is probably a scanned image), so it cannot be read here.');
  }
  return { title, text: pages.join('\n\n'), chapters, source: file.name };
}

// ---------- Project Gutenberg boilerplate ----------
// Gutenberg books start and end with license text. Keep only the book itself,
// and shift chapter markers to match.
export function stripGutenberg(doc) {
  const text = doc.text;
  const start = text.search(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG[^*]*\*\*\*/i);
  const endMatch = text.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (start < 0 && endMatch < 0) return doc;
  let from = 0;
  if (start >= 0) {
    const close = text.indexOf('***', text.indexOf('***', start) + 3);
    from = close >= 0 ? close + 3 : start;
  }
  const to = endMatch > from ? endMatch : text.length;
  const cutWords = countWords(text.slice(0, from));
  const keptWords = countWords(text.slice(from, to));
  const shifted = (doc.chapters || []).map((c) => ({ ...c, wordIndex: c.wordIndex - cutWords }));
  const chapters = shifted.filter((c, i) => {
    const next = shifted[i + 1];
    if (c.wordIndex < 0) { // keep the section the book starts in, moved to the start
      if (next && next.wordIndex <= 0) return false;
      c.wordIndex = 0;
    }
    return c.wordIndex < keptWords;
  });
  let startAt = (doc.startAt || 0) - cutWords;
  if (startAt < 0 || startAt >= keptWords) startAt = 0;
  return { ...doc, text: cleanText(text.slice(from, to)), chapters: chapters.length ? chapters : null, startAt };
}
