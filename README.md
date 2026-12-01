# Manhwa OCR Studio

Browser-based OCR for **manhwa / webtoon** pages. Everything runs 100% client-side in your browser — no server, no uploads, your files never leave your device.

**Live app:** https://rexy47.github.io/OCR-Project/

## Features

- **File formats:** JPG, PNG, WEBP, GIF, BMP, PDF and DOCX (embedded images inside Word files are extracted automatically)
- **Tall webtoon strips up to 20,000 px and beyond:** the image is read in overlapping horizontal slices and duplicates from the overlap are merged automatically
- **Powerful bubble recognition** (shape analysis on every slice):
  - SPEECH — smooth ellipse-ish bubble
  - THOUGHT — scalloped cloud outline + trailing dots
  - SHOUT — jagged, spiky outline
  - NARRATION — straight-edged caption box
  - SFX — free-floating stylized text
- **Pin system:** every extracted text entry is pinned with its bubble type. Click a pin to re-tag the text if the detection guessed wrong. Filter by pin, search inside text, or group results by pin.
- **Exports:** copy to clipboard, `.txt`, `.json` (with confidence + position), and a real `.docx` Word file with color-coded pin tags
- **Languages:** Korean + English (default), Korean, English, Japanese, Korean + Simplified Chinese
- **Privacy:** OCR runs locally via Tesseract.js (WASM); PDF rendering via pdf.js; DOCX handling via JSZip. First run downloads the language data (~2–20 MB) from a CDN.

## How to use

1. Open the app, drop files in (or click Browse / paste with Ctrl+V).
2. Pick the OCR language and slice height (3000 px works well for most strips).
3. Press **Run OCR** and watch the progress.
4. Re-pin any mislabeled entry by clicking its pin tag.
5. Copy all, or export as TXT / JSON / DOCX.

## Publish it on GitHub Pages

1. Open **Settings → Pages** in this repository.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
3. Choose branch **main**, folder **/(root)**, and press **Save**.
4. The app goes live at the URL above within a minute or two — and every future push to `main` updates the site automatically.

The repo contains a `.nojekyll` file, so Pages serves `index.html` exactly as-is, with no Jekyll build step.

## Run it locally

No build step needed — the whole app (HTML + CSS + JS) lives in the single file `index.html`. Just open it in Chrome or Edge. Internet is required on first OCR run to download the language pack.

## Notes & limits

- Legacy `.doc` files are not supported — save them as `.docx` first.
- Very large files are best processed in Chrome/Edge (larger canvas memory limits).
- Bubble detection is heuristic; the pin system exists so you can correct any mislabeled entry in one click.
