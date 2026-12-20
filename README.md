# Speed Reader

A personal speed-reading app for iPhone (and later iPad). It runs as a home-screen web app, works offline, and keeps everything on the phone. Nothing you read is uploaded anywhere.

**Stage 1 features**

- **Add things to read:** paste text, one-tap "Paste from clipboard", load a web address (only for sites that allow it), open EPUB, PDF or text files (EPUB books keep their illustrations, skip printed page numbers, start at the first real chapter, and show the publisher's details under ☰ → About), and a Safari Shortcut that sends any article you have open, including sites you log in to such as the NYT.
- **Free books:** the Books tab browses Project Gutenberg's most popular English books, by subject (Mystery, Sci-fi, History and more) or by title and author search. Tap Add and the book downloads, loses Gutenberg's legal header and footer, and opens in the reader. It goes through your Safari inbox, so it needs that set up (step 3). Tap **Save catalog** once (about 14 MB) to keep Gutenberg's catalog on the phone; title and author searches then answer instantly instead of taking up to 30 seconds. **Update** refreshes it (Gutenberg updates the catalog weekly; the app reminds you after 30 days). Links to Standard Ebooks are there too.
- **RSVP reading:** one or more words at a time in a fixed spot, with the focus letter in red. Adjustable speed (100–1500 wpm), 1–5 words at a time, smart pauses at punctuation, long words and new paragraphs, tap to pause, back to the start of the sentence, skip back and forward, and a chapter list for books.
- **Guide mode:** the full text with a highlight that moves at your speed.
- **Comprehension check:** after you finish an item (or any time from the ⋯ menu), it asks fill-in-the-blank questions made from what you just read, plus a 1–5 self-rating. It runs on the phone with no AI service or key. It tests recall of details, not deep understanding.
- **Stats:** average speed, words today and in total, time reading, streak, a speed-by-day chart, and check scores.
- **Backup:** save everything to one file in Files or iCloud Drive, and restore it later. Restoring only adds what is missing; it never deletes anything.
- **Offline:** once installed, saved items open in airplane mode.

Later stages (not built yet): notes, dictionary, Word files, iPad sync. Kindle and Apple Books purchases cannot be supported because they are copy-protected.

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

### 3. Set up the Safari inbox (one-tap sharing into the home-screen app)

Shared articles go to a tiny private inbox on Cloudflare's free plan. The home-screen app collects them when you open it and goes straight to the reader, so you keep one library and one set of settings.

In the app, open **Settings → Safari inbox**. It walks you through each step:

1. Sign up free at dash.cloudflare.com.
2. **Build → Compute → Workers → Create → Start with Hello World → Get started**. Name it `speed-reader-inbox`, then tap **Deploy**.
3. **Storage & Databases → Workers KV → Create instance** named `speed-reader-inbox`.
4. On the worker: **Bindings → Add binding → KV namespace**, with variable name `INBOX` (refresh the page if the namespace list is empty).
5. In the app, tap **Copy inbox code**. In Cloudflare, tap **Edit code**, clear it, and paste with iPhone's own paste (three-finger pinch-out or the keyboard clipboard button; Cloudflare's Paste menu fails in Safari). Then tap **Deploy**. A computer is easier here.
6. Paste the worker's `.workers.dev` address into the app and tap **Connect**.
7. Tap **Copy Shortcut script** and paste it into the "Send to Speed Reader" shortcut. It is the only action, so remove any others.

**Privacy:** the inbox code (`worker/inbox-worker.js`) has no passwords in it. The app makes a random private key. The first key that connects is the only one the inbox accepts after that. The Shortcut gets a separate send-only key (inbox code version 5 and later): it can drop articles into the inbox and nothing else, because the Shortcut runs inside whatever page you share. Smart questions are limited to the two listed Claude models and 60 requests a day (change these with the worker variables `AI_MODELS` and `AI_DAILY_LIMIT`). Articles wait at most a week, and the app deletes each one from the inbox once it has saved it.

**Alternative:** Help → "read shared articles in a Safari tab" needs no Cloudflare account. The catch is that Safari keeps a separate library and separate settings.

**Updating the inbox code later.** This happens by itself. After every merge that changes `worker/inbox-worker.js`, a GitHub Action (`.github/workflows/deploy-worker.yml`) sends the new code to the existing `speed-reader-inbox` worker. It replaces only the code: the `INBOX` storage, the `ANTHROPIC_API_KEY` secret and any variables set in Cloudflare are carried over, and the Action checks that afterwards. It needs two repository secrets, set once under **Settings → Secrets and variables → Actions**: `CLOUDFLARE_API_TOKEN` (a Cloudflare API token with only **Workers Scripts: Edit**) and `CLOUDFLARE_ACCOUNT_ID`. You can also run it by hand from the **Actions** tab → **Deploy inbox worker** → **Run workflow**. The old way still works as a backup: **Settings → Safari inbox → Update the inbox code**, tap **Copy inbox code**, and paste it over the old code in Cloudflare's **Edit code**, then **Deploy**. If Settings → Safari inbox then says the Shortcut still carries the all-purpose key, tap **Copy Shortcut script** and paste it into the Shortcut once more.

### 4. Back up now and then

iPhone can clear a web app's saved data if it goes unused for a few weeks. The app reminds you weekly. Tap **Back up now** (or **Settings → Save backup…**) and choose **Save to Files**. To restore, use **Settings → Restore from backup…**.

---

### 5. Optional: Smart questions (Claude)

Claude writes 3 to 5 comprehension questions about what you read and grades your typed answers. It costs a fraction of a cent per check with Claude Haiku 5.5. Setup takes about 10 minutes on a computer:

1. At platform.claude.com (the Claude Console), buy $5 of credit with auto-reload off, then create an API key.
2. At dash.cloudflare.com, open the inbox worker → Settings → Variables and Secrets → Add → Type **Secret**, name `ANTHROPIC_API_KEY`, paste the key, Deploy.
3. Update the inbox code (Settings → Safari inbox → Update the inbox code), then tap **Test the setup** in Settings → Smart questions.

The key is kept only as a Cloudflare secret. It is never in this repository, the app or the Shortcut, and the worker uses it only for requests carrying the phone's private token. The model is picked in Settings (Haiku 5.5, Sonnet 5.5, or any model ID), so new models need no code change.

## For maintenance (technical notes)

- Plain HTML, CSS and JavaScript modules. No build step. `index.html` is the entry point.
- Data lives in IndexedDB (`js/db.js`). The backup format is in `js/backup.js`.
- `worker/inbox-worker.js` is the Cloudflare Worker for the Safari inbox (KV binding `INBOX`). It is not served as part of the app, except so the app can copy it. It also relays book search (gutendex.com), downloads (gutenberg.org) and the catalog file (`pg_catalog.csv`, passed through unparsed to stay within the free plan's CPU limit), because those sites don't allow browser apps to fetch them directly. Bump `VERSION` in the worker when you add routes; the app shows update steps when a route is missing.
- `sw.js` caches the app for offline use. **When you change any file, bump `VERSION` in `sw.js`**, or phones keep the old copy. The app then shows "A new version is ready → Update".
- PDF reading uses Mozilla's pdf.js 4.10.38 (Apache 2.0), stored in `vendor/pdfjs/`. EPUB reading uses the browser's built-in decompression (`js/zip.js`), so it needs iOS 16.4 or newer.
- Local test: run `python3 -m http.server` in the folder's parent and open `http://localhost:8000/speed-reader/`.
