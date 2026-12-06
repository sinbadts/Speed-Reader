// Turning outside content (web pages, EPUB, PDF) into clean text.
import { cleanText, countWords } from './text.js';
import { readZip } from './zip.js';

const BLOCK = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE',
  'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TR', 'TD', 'TH', 'UL',
]);
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'HEAD']);

// Convert a DOM subtree into text with paragraphs separated by blank lines.
export function nodeToText(root) {
  const out = [];
  (function walk(node) {
    if (node.nodeType === 3) { out.push(node.nodeValue); return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag)) return;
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

// Read the EPUB's table of contents (EPUB 3 nav, or EPUB 2 toc.ncx) as a flat list.
async function readToc(zip, opf, opfDir, manifest) {
  try {
    const items = [...manifest.values()];
    const navItem = [...opf.getElementsByTagNameNS('*', 'item')].find((i) => /\bnav\b/.test(i.getAttribute('properties') || ''));
    const entries = [];
    const add = (base, href, title, depth = 0) => {
      if (!href || !title) return;
      const [file, anchor] = href.split('#');
      entries.push({ file: resolvePath(base, file), anchor: anchor ? decodeURIComponent(anchor) : '', title: title.replace(/\s+/g, ' ').trim(), depth });
    };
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
      const tocNav = nav && ([...nav.getElementsByTagName('nav')].find((el) => /toc/.test(el.getAttribute('epub:type') || el.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '')) || nav.getElementsByTagName('nav')[0]);
      if (tocNav) for (const a of tocNav.getElementsByTagName('a')) add(navDir, a.getAttribute('href'), a.textContent, Math.max(0, depthOf(a, 'ol', tocNav) - 1));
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
    return entries;
  } catch (e) {
    console.warn('Table of contents not readable', e);
    return [];
  }
}

export async function importEpub(file) {
  const zip = await readZip(await file.arrayBuffer());
  const container = parseXml(await zip.text('META-INF/container.xml'));
  const opfPath = container?.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) throw new Error('This EPUB is missing its table of contents file.');
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opf = parseXml(await zip.text(opfPath));
  if (!opf) throw new Error('Could not read this EPUB.');

  const title = opf.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim() || file.name.replace(/\.epub$/i, '');
  const author = opf.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim() || '';
  const manifest = new Map();
  for (const item of opf.getElementsByTagNameNS('*', 'item')) {
    manifest.set(item.getAttribute('id'), { href: item.getAttribute('href'), type: item.getAttribute('media-type') });
  }
  // Font obfuscation is harmless; any other encryption means DRM.
  const enc = zip.names.includes('META-INF/encryption.xml') ? await zip.text('META-INF/encryption.xml') : '';
  if (enc) {
    const algos = [...enc.matchAll(/Algorithm="([^"]+)"/g)].map((m) => m[1]);
    const fontOnly = algos.every((a) => /idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(a));
    if (algos.length && !fontOnly) throw new Error('This EPUB is copy-protected (DRM), so it cannot be opened.');
  }

  const toc = await readToc(zip, opf, opfDir, manifest);
  const tocByFile = new Map();
  toc.forEach((t, k) => {
    if (!tocByFile.has(t.file)) tocByFile.set(t.file, []);
    tocByFile.get(t.file).push({ ...t, k });
  });
  const tocIndex = new Array(toc.length).fill(-1);

  const paragraphs = [];
  const chapters = [];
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
    // Mark where each table-of-contents entry points, so we can find its word position.
    for (const t of tocByFile.get(filePath) || []) {
      const el = t.anchor ? (doc.getElementById(t.anchor) || doc.querySelector(`[name="${CSS.escape(t.anchor)}"]`)) : null;
      const mark = doc.createTextNode(` ${MARK}${t.k}${MARK} `);
      if (el && el.parentNode) el.parentNode.insertBefore(mark, el);
      else body.insertBefore(mark, body.firstChild);
    }
    const marked = cleanText(nodeToText(body));
    const { text, marks } = takeMarks(marked);
    for (const [k, at] of marks) tocIndex[k] = wordCount + at;
    const words = countWords(text);
    if (!words) continue;
    n++;
    const heading = body.querySelector('h1, h2, h3')?.textContent?.trim();
    chapters.push({ title: (heading || `Section ${n}`).slice(0, 80), wordIndex: wordCount });
    paragraphs.push(text);
    wordCount += words;
  }
  if (!wordCount) throw new Error('No readable text found in this EPUB.');
  // Prefer the book's own table of contents; fall back to one entry per file.
  const fromToc = toc
    .map((t, k) => ({ title: t.title.slice(0, 80), wordIndex: tocIndex[k], k, depth: Math.min(t.depth || 0, 3) }))
    .filter((c) => c.wordIndex >= 0 && c.wordIndex < wordCount)
    .sort((a, b) => a.wordIndex - b.wordIndex || a.k - b.k)
    .filter((c, i, arr) => i === 0 || c.wordIndex !== arr[i - 1].wordIndex) // same spot: keep the first
    .map(({ title: t, wordIndex, depth }) => (depth ? { title: t, wordIndex, depth } : { title: t, wordIndex }));
  return { title: author ? `${title} — ${author}` : title, text: paragraphs.join('\n\n'), chapters: fromToc.length > 1 ? fromToc : chapters, source: file.name };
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
  return { ...doc, text: cleanText(text.slice(from, to)), chapters: chapters.length ? chapters : null };
}
