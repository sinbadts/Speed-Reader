// The JavaScript that the iOS Shortcut runs on a Safari page to pull out the article text.
// Kept here so the Help screen can show it and copy it with one tap.
const EXTRACT = `var sels = ['[itemprop="articleBody"]', 'section[name="articleBody"]', 'article', 'main', '[role="main"]'];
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
var payload = title.trim() + '\\n' + location.href + '\\n\\n' + text;`;

// Clipboard version: the Shortcut copies the text, then you tap Paste in the app.
export const SHORTCUT_SCRIPT = EXTRACT + '\ncompletion(payload);';

// One-tap version: the script itself moves the Safari tab to Speed Reader with the
// article in the address, so the Shortcut needs no second action. The article goes
// after the #, which is never sent to a server.
export function oneTapScript(appUrl) {
  return EXTRACT + `\nvar target = '${appUrl}#import=' + encodeURIComponent(payload);
window.location.href = target;
completion('Opening Speed Reader');`;
}
