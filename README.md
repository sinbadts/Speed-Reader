# Speed Reader

A personal speed-reading app for iPhone (and later iPad). It runs as a home-screen web app, works offline, and keeps everything on the phone. Nothing you read is uploaded anywhere.

**Stage 1 features**

- **Add things to read:** paste text, one-tap "Paste from clipboard", load a web address (only for sites that allow it), open EPUB, PDF or text files, and a Safari Shortcut that sends any article you have open, including sites you log in to such as the NYT.
- **RSVP reading:** one or more words at a time in a fixed spot, with the focus letter in red. Adjustable speed (100–1500 wpm), 1–5 words at a time, smart pauses at punctuation, long words and new paragraphs, tap to pause, back to the start of the sentence, skip back and forward, and a chapter list for books.
- **Guide mode:** the full text with a highlight that moves at your speed.
- **Comprehension check:** after you finish an item (or any time from the ⋯ menu), it asks fill-in-the-blank questions made from what you just read, plus a 1–5 self-rating. It runs on the phone with no AI service or key. It tests recall of details, not deep understanding.
- **Stats:** average speed, words today and in total, time reading, streak, a speed-by-day chart, and check scores.
- **Backup:** save everything to one file in Files or iCloud Drive, and restore it later. Restoring only adds what is missing; it never deletes anything.
- **Offline:** once installed, saved items open in airplane mode.

Later stages (not built yet): browsing Project Gutenberg inside the app, notes, dictionary, Word files, iPad sync. Kindle and Apple Books purchases cannot be supported because they are copy-protected.

---

## One-time setup (about 5 minutes)

### 1. Turn on the website (GitHub Pages)

Do this after the first pull request has been merged into `main`.

1. On a computer, open <https://github.com/sinbadts/Speed-Reader>.
2. Click **Settings** (top of the page), then **Pages** in the left menu.
3. Under **Build and deployment → Source**, choose **Deploy from a branch**.
4. Under **Branch**, choose **main** and **/ (root)**, then click **Save**.
5. Wait 1–2 minutes and refresh. The page shows the address: **https://sinbadts.github.io/Speed-Reader/**

### 2. Put it on your iPhone home screen

1. On the iPhone, open **https://sinbadts.github.io/Speed-Reader/** in **Safari**.
2. Tap the **Share** button (square with an arrow), scroll down, tap **Add to Home Screen**, then **Add**.
3. Open **Speed Reader** from the new icon. Always use this icon; it keeps its own library, separate from Safari.

### 3. Set up "Send to Speed Reader" for Safari articles

In the app, tap **Help**. The **One tap from Safari** box has the steps and a **Copy the one-tap script** button. Short version:

1. iPhone **Settings** → search **Allow Running Scripts** → turn it on.
2. Shortcuts app → **+** → search actions for **Run JavaScript on Webpage** → paste the one-tap script in place of the sample code.
3. Add **Open URLs** below it (it should read "Open JavaScript Result").
4. Tap **ⓘ / Details** → turn on **Show in Share Sheet** → in the new "Receive" box at the top, keep only **Safari web pages**. Rename the shortcut **Send to Speed Reader**.

To use it: in Safari, **Share → Send to Speed Reader**. A Safari tab opens with the article ready to read. The article text stays on the phone: it travels after the `#` in the address, which browsers never send to a server.

Safari keeps its own library, separate from the home-screen icon, and may clear it if the site goes unused for about a week, so keep backups. The Help page also has a copy-and-paste version that works with the home-screen app.

### 4. Back up now and then

iPhone can clear a web app's saved data if it goes unused for a few weeks. The app reminds you weekly. Tap **Back up now** (or **Settings → Save backup…**) and choose **Save to Files**. To restore, use **Settings → Restore from backup…**.

---

## For maintenance (technical notes)

- Plain HTML, CSS and JavaScript modules. No build step. `index.html` is the entry point.
- Data lives in IndexedDB (`js/db.js`). The backup format is in `js/backup.js`.
- `sw.js` caches the app for offline use. **When you change any file, bump `VERSION` in `sw.js`**, or phones keep the old copy. The app then shows "A new version is ready → Update".
- PDF reading uses Mozilla's pdf.js 4.10.38 (Apache 2.0), stored in `vendor/pdfjs/`. EPUB reading uses the browser's built-in decompression (`js/zip.js`), so it needs iOS 16.4 or newer.
- Local test: run `python3 -m http.server` in the folder's parent and open `http://localhost:8000/speed-reader/`.
