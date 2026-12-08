# Voice Reader

A personal read-aloud app that runs in the browser and installs to your tablet's home screen. Import a document and it reads it to you, highlighting each sentence as it goes.

## Features

- **Import:** PDF, ePub, Word (.docx), HTML, plain text and Markdown. You can also paste text, or share text from another Android app once the app is installed.
- **Scan pages:** take photos of printed pages, or import a scanned PDF, and the text is recognized on your device. Several photos picked together become one document, with the pages in the order you picked them. The recognition engine (about 10 MB) downloads the first time you use it and then works offline. English is built in. In Settings → Scanning you can choose one or two of 20 more languages (French, German, Spanish, Russian, Arabic, Hindi, Chinese, Japanese, Korean and others); each downloads once (about 2–15 MB) and then works offline.
- **Free books:** search Project Gutenberg's 70,000+ public-domain classics and add one with a single tap. If Project Gutenberg can't be reached, the app uses the Internet Archive's copy. If both fail, **Get the file** opens the book's page so you can download it and import it.
- **Chapters:** taken from the ePub's contents list, the PDF's bookmarks, headings in Word or HTML files, or lines like "CHAPTER IV" in text. Open them from the ☰ button, see the current chapter under the progress bar, or set the sleep timer to **End of chapter**.
- **Bookmarks and notes:** the bookmark button saves the sentence being read, with an optional note. Bookmarked sentences are underlined in the text. The ☰ panel lists your bookmarks to jump back to, and **Copy all notes** copies them as text.
- **Voices: free or premium, chosen per document**
  - *Device voice:* free, works offline, highlights word by word.
  - *ElevenLabs:* uses your own API key. You can use any voice on your account, including cloned ones.
  - *OpenAI:* uses your own API key. 11 voices, plus an optional reading-style prompt such as "warm audiobook narrator".
  - Set a default voice in Settings, and override it for any document from the menu at the top of the reader.
- **Reading:** the current sentence is highlighted and the page scrolls along. Tap any sentence to jump there. Your place is saved for each document.
- **Controls:** play/pause, previous/next sentence, a position slider with time left, speed from 0.75× to 3×, a sleep timer, text size, and lock-screen and headset buttons.
- **Display:** the **Aa** button sets the theme (Auto, Light, Sepia, Dark), font (Serif, Sans, or a Readable system font with wider spacing), text size, line spacing and page width. **Focus mode** dims every paragraph except the one being read.
- **Listening stats:** the bar-chart button in the library shows time listened today and this week, your daily streak, total time, books finished and your most-listened books. Finished books get a tag in the library.
- **Backup:** Settings → Backup saves your documents, bookmarks, place, settings and stats to a file and merges it back later, on this device or another. API keys are left out unless you tick the box.
- **Dialogue voice:** turn it on in Settings and quoted speech (“…”, ‘…’, "…" or '…') is read in a second voice, while narration keeps the main voice. It works with device, ElevenLabs and OpenAI voices.
- **Download audio:** the cloud button in the reader downloads the whole book, the rest of it, or the current chapter ahead of time. Before you start it shows the characters, estimated cost and storage space. Downloaded audio plays offline, a book whose audio is fully downloaded gets an "Offline audio" tag in the library, and you can delete the downloaded audio at any time.
- **Web articles:** paste a link with **Paste text or link**, or share a page from Chrome, and the article is fetched without menus or ads, with its section headings as chapters. Pages go through Jina Reader (r.jina.ai), a free public service, unless you set up your own private helper (see below).
- **Google Drive sync:** your library, reading positions, bookmarks, notes and stats stay the same on every device. They're kept in a hidden app folder on your own Google Drive, and deleting a book deletes it everywhere. API keys and downloaded audio aren't synced. Needs a one-time Google setup (see below).
- **Saves money:** audio from the cloud voices is kept on your device, so re-listening to a passage costs nothing. Playback starts with a short request so it begins quickly, and the next part loads while the current one plays.
- **Works offline:** once installed, the app and your library work without internet. Only the cloud voices need a connection.

Everything stays on your device: documents in IndexedDB, and settings, API keys and listening stats in localStorage. Keys are sent only to the provider they belong to.

## Getting keys

- **ElevenLabs:** elevenlabs.io → Profile → API Keys. Paste the key in Settings, tap **Load my voices**, and pick a voice. *Flash v2.5* costs about half as much per character as *Multilingual v2*.
- **OpenAI:** platform.openai.com → API keys. `gpt-4o-mini-tts` is the cheapest and supports the reading-style prompt.

## Running it

The app is static files with no build step. Any HTTPS host works, and `localhost` works for testing:

```sh
python3 -m http.server 8000   # then open http://localhost:8000
```

### Putting it on your tablet

The app has to be served over **HTTPS**, because installing a web app and some of the browser features it uses require it. Free options:

1. **Netlify Drop:** go to app.netlify.com/drop and drag this folder onto the page. You get an HTTPS link straight away.
2. **Cloudflare Pages:** connect this repository. Leave the build command empty and set the output directory to `/`. The repository can stay private.
3. **GitHub Pages:** free only for public repositories, unless you have GitHub Pro. The repository contains no secrets, because keys are stored on your device, not in the code.

Then open the link in Chrome on the tablet, open the ⋮ menu and choose **Add to home screen**, or **Install app**.

## Setting up Google Drive sync (one time, about 10 minutes)

Google requires every app that uses Drive to have its own sign-in ID, called a "client ID". It's free:

1. Go to **console.cloud.google.com** and sign in. Create a project (top bar → project picker → **New project**), for example "Voice Reader".
2. **APIs & Services → Library**: search for **Google Drive API** and click **Enable**.
3. **Google Auth Platform** (or **OAuth consent screen**) → **Get started**: app name "Voice Reader", your email, audience **External**, then finish.
   - Under **Audience → Test users**, add your own Google address.
   - Under **Data access**, add the scope `.../auth/drive.appdata`.
4. **Clients** (or **Credentials → Create credentials → OAuth client ID**): type **Web application**. Under **Authorized JavaScript origins** add `https://murfsterboy.github.io`, then **Create** and copy the **Client ID**.
5. In Voice Reader: **Settings → Google Drive sync**, paste the client ID, and tap **Connect & sync now**. Google may warn that the app isn't verified. That's expected for a personal app, so choose **Continue**.
6. Do the same on your other devices, using the same client ID.

After that, the sync button (two arrows) in the library syncs whenever you tap it. While the app is open it also syncs automatically after changes and every 10 minutes. Google sign-ins last about an hour, so after a while the button shows a red dot: tap it to carry on.

## Your own article helper (optional, for privacy)

By default, the addresses of pages you send to Voice Reader pass through Jina Reader. To keep them private, run your own helper on Cloudflare's free plan:

1. Sign up at **dash.cloudflare.com** (free).
2. **Workers & Pages → Create → Create Worker**, give it a name, then **Deploy**.
3. Click **Edit code**, replace everything with the contents of `workers/article-proxy.js` from this repo, and click **Deploy** again.
4. In the Worker's **Settings → Variables and secrets**, add `ALLOWED_ORIGIN` = `https://murfsterboy.github.io`. This makes the helper refuse every website except your app.
5. Copy the Worker's address (`https://….workers.dev`) into **Settings → Web articles** in Voice Reader.

If your helper ever fails, the app falls back to Jina Reader.

## Notes and limitations

- Android may stop the free device voice when the screen turns off, so the app keeps the screen on while it reads with that voice. Cloud voices keep playing with the screen off.
- Text recognition works best on clear, flat, well-lit photos. Handwriting won't come out well.
- The free-book sources, Jina Reader and Google Drive weren't tested against the live services, because they were blocked from the build environment. They were tested against faithful fakes.
- Some sites block automated readers or put articles behind paywalls. For those, copy the text and paste it instead.

## Project layout

```
index.html, styles.css     UI
js/app.js                  library, reader, controls, settings
js/player.js               device-voice player and cloud-audio player
js/engines.js              ElevenLabs / OpenAI API calls
js/importers.js            PDF, ePub, docx, HTML and photo text extraction, plus chapter detection
js/ocr.js                  on-device text recognition (Tesseract) and scan languages
js/books.js                free-book search and download (Gutendex, Project Gutenberg, Internet Archive)
js/segments.js             splits a book into audio parts and detects dialogue
js/download.js             download audio ahead of time
js/articles.js             web articles (own helper + Readability, or Jina Reader)
js/sync.js                 Google Drive sync (appDataFolder)
workers/article-proxy.js   optional Cloudflare Worker for private article fetching
js/text.js                 paragraph and sentence splitting
js/db.js                   IndexedDB storage and audio cache
js/display.js              theme, font, spacing and focus-mode options
js/stats.js                listening time, streaks and finished books
js/backup.js               export and merge-restore of documents, settings and stats
sw.js                      offline cache
vendor/                    pdf.js 4.10 (Apache-2.0), JSZip 3.10 (MIT), mammoth 1.13 (BSD-2),
                           tesseract.js 5.1 + English data (Apache-2.0), Readability 0.6 (Apache-2.0); other scan languages load from the jsDelivr CDN
```

When you change any file, bump `VERSION` in `sw.js` so installed copies pick up the update.
