# Manhwa OCR — Webtoon Bubble Reader

A fast, private, browser-based OCR tool for **manhwa / webtoons**. Drop in a strip
(JPG, PNG, WebP, GIF, BMP, AVIF or PDF — including vertical webtoon strips up to
**20,000 px tall**), and the app:

1. **Finds every speech bubble** and classifies its type:
   | Type | Look | Pin color |
   |---|---|---|
   | `SPEECH` | smooth oval with a tail — normal speaking | blue |
   | `THOUGHT` | scalloped cloud, often with trail dots | purple |
   | `SHOUT` | spiky burst | red |
   | `WHISPER` | dashed / broken outline | yellow |
   | `NARRATION` | rectangular caption box | green |
   | `SFX` | loose text outside bubbles (optional) | orange |
   | `UNKNOWN` | detected but not confidently classified | gray |
2. **Pins every bubble** with a numbered, color-coded pin on the preview, so you
   always know which text came from which bubble and what kind of bubble it is.
3. **Reads the text** with Tesseract OCR (Korean + English by default; Japanese
   and both Chinese variants included) and maps each word back into its bubble.
4. **Exports structured output** in the **exact format you define**, plus
   JSON / Markdown / CSV / Word (.docx).

Everything runs 100% client-side. Files never leave your device.

## Use it

**GitHub Pages** (recommended):

1. Repo **Settings → Pages → Source: Deploy from a branch**, branch **main**,
   folder **/(root)** — every push to `main` updates the site automatically.
2. Open `https://<your-user>.github.io/OCR-Project/`.

**Locally**: open `index.html` in a modern browser, or run a tiny server
(`python3 -m http.server`) — not strictly required, but some browsers restrict
`file://` pages from certain features.

OCR engine and PDF support load on demand from jsDelivr, so the first run needs
an internet connection (the language model is cached afterwards).

## Workflow

1. **Upload** — drag & drop or browse. Multiple files are processed in order;
   PDFs are rendered page by page.
2. **Settings** — OCR language, reading direction (LTR manhwa / RTL manga),
   detection sensitivity, deep scan, black-bubble detection, loose SFX text.
3. **Review** — every pin has an entry on the right:
   - click a pin to jump to its text (and vice versa),
   - change the bubble type from the dropdown if the classifier got it wrong,
   - edit the text freely,
   - delete false positives,
   - `＋ Add pin` lets you drop a pin manually anywhere on the page.
4. **Export** — the **template** box defines your output format, e.g.

   ```
   [{pin}|{label}] {text}
   ```

   produces `[1|SPEAKING] Have you heard about the new student?`.

   Available tokens:

   | Token | Replaced by |
   |---|---|
   | `{pin}` | pin number (reading order) |
   | `{index}` | same as pin |
   | `{page}` | sheet / PDF page number |
   | `{type}` | raw type (`SPEECH`, `THOUGHT`, …) |
   | `{TYPE}` | uppercase type |
   | `{typeLower}` | lowercase type |
   | `{label}` | your custom label for the type |
   | `{text}` | the bubble's text |
   | `{newline}` | a line break |

   Bubble labels are editable per type (e.g. `SPEAKING` → `💬`, `THINKING` → `💭`).

### Export formats

- **Copy / .txt** — your template, one bubble per line
- **.docx** — real Word document with colored pin headers (falls back to a
  Word-compatible `.doc` when the DOCX library can't be loaded)
- **.json** — full structure: pin, type, confidence, normalized bounding box, text
- **.md** — Markdown grouped per page
- **.csv** — pin, page, type, label, text

## How bubble recognition works

`js/bubbles.js` is a dependency-free computer-vision module (works in the
browser and in Node):

1. builds binary masks of bright bubble fills (plus a dark mask for
   black "villain" bubbles),
2. morphological opening to denoise and separate weak merges,
3. connected-component labeling with gutter/background rejection,
4. per-bubble geometric features: moment-fitted ellipse IoU,
   row-width variance, chord-smoothed perimeter, convex-hull roughness,
   ink-ring coverage (also detects dashed whisper outlines), tail evidence,
   spike events, radial prominence peaks, trail-dot confirmation,
5. a rule-based decision tree classifies the bubble.

The engine is unit-tested against a synthetic webtoon page containing all
bubble types plus decoys (white gutters, borderless bright patches) and passes
**10/10 at every scale from 100% down to 40%** resolution — the same robustness
that lets it downscale 20,000 px strips for detection while staying accurate.

## Tips

- Vertical strips are sliced into overlapping OCR tiles automatically; long
  strips just take a while (roughly 3–6 s per 1,400 px of height).
- Faint or tinted bubbles missed? Try **High sensitivity**.
- Black bubbles are OCR'd with inverted contrast automatically.
- Bubbles that physically touch a white panel gutter merge with it and get
  rejected — crop the image slightly if that happens.

## Tech

Vanilla **HTML / CSS / JavaScript**, no build step.
[Tesseract.js 5](https://github.com/naptha/tesseract.js) (OCR),
[pdf.js](https://github.com/mozilla/pdf.js) (PDF),
[docx](https://github.com/dolanmiu/docx) (Word export) — all loaded on demand
from CDN with graceful fallbacks.
