# Manhwa OCR Studio — Flutter app

The same engine as the [web app](https://rexy47.github.io/OCR-Project/), as a
native app for **Android** and **Windows**:

* speech-bubble detection (pure Dart port of the web engine — ellipse,
  thought-cloud, shout-burst, narration-box and dark system-panel
  classification)
* **two OCR engines, switchable in Settings:**
  * **Gemini AI** (default) — reads each detected bubble with Google's
    Gemini models, which handle stylized comic lettering far better than
    classic OCR; needs a free [Google AI Studio](https://aistudio.google.com/)
    API key (`AIzaSy…` / `AQ…`), which is **saved automatically on the
    device** and can be changed anytime
  * **Tesseract (offline)** — tesseract4android on Android, a bundled
    portable `tesseract.exe` on Windows; no key, no internet
* **SFX detection (`//:`)** — stylized sound-effect lettering (BOOM!, KRAK)
  is tagged with the `//` marker; a toggle in Settings includes or excludes
  it from the script
* **letter case** — original / all-lowercase / ALL-UPPERCASE output
* **page label** — `Page 1`, `Panel 1` or `Halaman 1` headers in the script
* **natural file ordering** — pick `page10`, `page2`, `page1` in any order;
  they are processed as `page1, page2, page10`
* long webtoon strips up to **100,000 px** tall are auto-sliced
  (Gemini mode) / tiled (Tesseract mode) and merged in reading order
* **English / Bahasa Indonesia** interface (switcher in Settings)
* PDF chapters are rasterized with pdfium (pdfrx)
* the familiar editable tag table and `MARKER:TEXT` script output
  (`“”` dialogue, `()` thought, `::` scream, `[]` narration, `~` connector,
  `//` sound effect, `OT` outer, `ST` side)
* export to clipboard, `.txt` and a real Word `.docx` (built offline,
  no CDN needed)

## Gemini model auto-fallback

Like other Gemini-based OCR tools, the app walks a fallback list when a
model is busy — selected model first, then
`gemini-3.5-flash-lite → gemini-3.6-flash → gemini-3.1-flash-lite →
gemini-4-hydrogen` (one same-model retry on HTTP 429 before moving on).
Pick the default (`gemini-3.5-flash-lite`) for the best free-tier
experience.

## Downloads

Grab the latest builds from the
[GitHub release](https://github.com/Rexy47/OCR-Project/releases/tag/app-latest)
or from the *Actions* artifacts:

* **ManhwaOcrStudio-Android.apk** — sideload on Android
* **ManhwaOcrStudio-Windows-portable.zip** — unzip anywhere and run
  `manhwa_ocr_studio.exe`; Tesseract OCR (eng + kor) is bundled

The first offline (Tesseract) run downloads the selected language's
traineddata (4.0.0, same models as the web app) with mirror fallbacks;
Windows builds ship `eng` + `kor` inside the zip.

## Building from source

```bash
cd flutter_app
flutter create --platforms=android,windows --org com.rexy47 --project-name manhwa_ocr_studio .
flutter pub get
flutter test
flutter build apk --release        # Android
flutter build windows --release    # Windows
```

`flutter create` only fills in the files that are not committed (gradle
wrapper, windows runner, launcher mipmaps). Pinned to Flutter 3.24.5
in CI — see `.github/workflows/build.yml`.

## Notes

* Traineddata files live in `<app data>/tesseract/tessdata` and are
  downloaded on demand from tessdata 4.0.0 mirrors (offline mode only).
* Settings — including the Gemini API key — persist in
  `<app data>/settings.json`; nothing is ever uploaded anywhere except the
  bubble crops sent to Google's API in Gemini mode.
* Very long webtoon-strip PDFs are rasterized at a capped resolution
  (≤ 8192 px on the long side, ≤ 12 MP) — prefer per-page PDFs for
  best quality.
* In Gemini mode, extras (SFX / outer text) are placed in reading order by
  slice; the block ordering is approximate for text spanning slice
  boundaries.
