# Voice Reader

A personal read-aloud app that runs in the browser and installs to your tablet's home screen. Import a document and it reads it to you, highlighting each sentence as it goes.

## Features

- **Import:** PDF (with a text layer), ePub, Word (.docx), HTML, plain text and Markdown. You can also paste text, or share text from another Android app once the app is installed.
- **Voices: free or premium, chosen per document**
  - *Device voice:* free, works offline, highlights word by word.
  - *ElevenLabs:* uses your own API key. You can use any voice on your account, including cloned ones.
  - *OpenAI:* uses your own API key. 11 voices, plus an optional reading-style prompt such as "warm audiobook narrator".
  - Set a default voice in Settings, and override it for any document from the menu at the top of the reader.
- **Reading:** the current sentence is highlighted and the page scrolls along. Tap any sentence to jump there. Your place is saved for each document.
- **Controls:** play/pause, previous/next sentence, a position slider with time left, speed from 0.75× to 3×, a sleep timer, text size, and lock-screen and headset buttons.
- **Saves money:** audio from the cloud voices is kept on your device, so re-listening to a passage costs nothing. Playback starts with a short request so it begins quickly, and the next part loads while the current one plays.
- **Works offline:** once installed, the app and your library work without internet. Only the cloud voices need a connection.

Everything stays on your device: documents in IndexedDB, and settings and API keys in localStorage. Keys are sent only to the provider they belong to.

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

## Notes and limitations

- Android may stop the free device voice when the screen turns off, so the app keeps the screen on while it reads with that voice. Cloud voices keep playing with the screen off.
- Scanned PDFs (images with no text layer) can't be read yet. Adding text recognition (OCR) would be the next step.
- Web links can't be fetched directly, because the browser blocks requests to other websites. Copy the article text and paste or share it instead.

## Project layout

```
index.html, styles.css     UI
js/app.js                  library, reader, controls, settings
js/player.js               device-voice player and cloud-audio player
js/engines.js              ElevenLabs / OpenAI API calls
js/importers.js            PDF, ePub, docx and HTML text extraction
js/text.js                 paragraph and sentence splitting
js/db.js                   IndexedDB storage and audio cache
sw.js                      offline cache
vendor/                    pdf.js 4.10 (Apache-2.0), JSZip 3.10 (MIT), mammoth 1.13 (BSD-2)
```

When you change any file, bump `VERSION` in `sw.js` so installed copies pick up the update.
