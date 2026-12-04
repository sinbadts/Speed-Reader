// The JavaScript that the iOS Shortcut runs on a Safari page to pull out the article text.
// Kept here so the Help screen can show it and copy it with one tap.
export const SHORTCUT_SCRIPT = `var sels = ['[itemprop="articleBody"]', 'section[name="articleBody"]', 'article', 'main', '[role="main"]'];
var best = null, bestLen = 0;
sels.forEach(function (s) {
  document.querySelectorAll(s).forEach(function (el) {
    var n = 0;
    el.querySelectorAll('p').forEach(function (p) { n += p.innerText.length; });
    if (n > bestLen) { best = el; bestLen = n; }
  });
});
var root = best && bestLen > 400 ? best : document.body;
var out = [];
root.querySelectorAll('h1,h2,h3,h4,p,li,blockquote,pre').forEach(function (el) {
  if (el.closest('nav,footer,aside,figure,form,[aria-hidden="true"]')) return;
  if (el.querySelector('p,li,blockquote')) return;
  var t = el.innerText.trim();
  if (t) out.push(t);
});
var text = out.length > 2 ? out.join('\\n\\n') : root.innerText;
var meta = document.querySelector('meta[property="og:title"]');
var title = (meta && meta.content) || document.title || 'Untitled';
completion(title.trim() + '\\n' + location.href + '\\n\\n' + text);`;
