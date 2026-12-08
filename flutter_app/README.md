# Manhwa OCR Studio — Flutter app

The same engine as the [web app](https://rexy47.github.io/OCR-Project/), as a
native app for **Android** and **Windows**:

* speech-bubble detection (pure Dart port of the web engine — ellipse,
  thought-cloud, shout-burst, narration-box and dark system-panel
  classification)
* on-device OCR with **Tesseract** (tesseract4android on Android, a bundled
  portable `tesseract.exe` on Windows) — no file ever leaves your device
* PDF chapters are rasterized with pdfium (pdfrx)
* the familiar editable tag table and `MARKER:TEXT` script output
  (`“”` dialogue, `()` thought, `::` scream, `[]` narration, `//` connector,
  `OT` outer, `ST` side)
* export to clipboard, `.txt` and a real Word `.docx` (built offline,
  no CDN needed)

## Downloads

Grab the latest builds from the
[GitHub release](https://github.com/Rexy47/OCR-Project/releases/tag/app-latest)
or from the *Actions* artifacts:

* **ManhwaOcrStudio-Android.apk** — sideload on Android
* **ManhwaOcrStudio-Windows-portable.zip** — unzip anywhere and run
  `manhwa_ocr_studio.exe`; Tesseract OCR (eng + kor) is bundled

The first OCR run downloads the selected language's traineddata
(4.0.0, same models as the web app) with mirror fallbacks; Windows
builds ship `eng` + `kor` inside the zip.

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
  downloaded on demand from tessdata 4.0.0 mirrors.
* Very long webtoon-strip PDFs are rasterized at a capped resolution
  (≤ 8192 px on the long side, ≤ 12 MP) — prefer per-page PDFs for
  best quality.
