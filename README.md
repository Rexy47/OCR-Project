# Manhwa OCR Studio

A fast, private, browser-based OCR tool for **manhwa / webtoons**. Drop in a strip
(JPG, PNG, WebP, GIF, BMP, AVIF or PDF — including vertical webtoon strips up to
**20,000 px tall**), and the app finds every speech bubble, reads the text, and
exports a clean **TAG:TEXT script**.

## The output format

Every text block becomes one line: `TAG:TEXT`

| Tag | Button | Meaning |
|---|---|---|
| `::` | `::` | **Scream** — jagged / spiky bubble |
| `""` | `""` | **Normal** — regular bubble text |
| `OT` | `OT` | **Outer text** — floating text with no bubble (SFX, signs, captions) |
| `ST` | `ST` | **Side text** — no bubble, right beside one (handwritten asides) |

Example script:

```
"":IT'S BEEN HARD TO CATCH YOU LATELY. YOU'VE BEEN SO BUSY.
"":SO, I HEARD YOU'VE BEEN HAVING A ROUGH TIME SINCE YOU MOVED OVER TO PLOUD?
OT:STEP
"":YOU KNOW, WHEN I FIRST STARTED THIS LABEL, THE THING I DOUBTED...
```

## Workflow

1. **Upload** — drag & drop, browse, or paste a screenshot straight into the page.
   Multiple files are processed in order; PDFs are rendered page by page.
2. **Review** — every detected block gets a card on the right:
   - one click on a tag button (`::` `""` `OT` `ST`) sets the block's tag,
   - the text is fully editable — fix any OCR slip inline,
   - delete false positives with the ✕ button,
   - `+ Add block` drops a manual block anywhere on the preview,
   - the numbered pins on the preview match the card numbers.
3. **Export** — the live preview at the bottom shows the exact script.
   **Copy script** (clipboard), **.txt**, or **.docx** (real Word file).

Smart defaults do most of the tagging for you: spiky shout bursts start as `::`,
regular bubbles (speech, thought, whisper, narration) as `""`, and loose text
outside bubbles becomes `ST` when it sits near a bubble, `OT` otherwise.

## Accuracy features

- **Border masking** — before a bubble is deep-scanned, everything outside the
  bubble interior is erased. Inked borders used to make Tesseract read garbage
  like `({}["`.
- **Garbage filter** — empty whisper clouds and artwork fragments come back as
  0–2 character junk; blocks with fewer than 3 letters/digits are hidden
  automatically (switchable in Settings).
- **Text cleanup** — noise glyphs are stripped and the classic all-caps comic
  confusions are fixed (`1` → `I`, `0` → `O`) only when the surrounding text is
  letter-dominant, so real numbers like "10 YEARS" survive.
- **Deep scan** — bubbles the fast tile pass misses are re-OCR'd individually,
  upscaled, with inverted contrast for black "villain" bubbles.
- **Multi-language** — Korean + English by default; Japanese and both Chinese
  variants available.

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

OCR then runs in overlapping vertical tiles at native resolution (so 20,000 px
strips work), and every recognized word is mapped back into its bubble through
the detection label mask.

## Tips

- Vertical strips are sliced into overlapping OCR tiles automatically; long
  strips just take a while (roughly 3–6 s per 1,400 px of height).
- Faint or tinted bubbles missed? Try **High sensitivity**.
- Text outside bubbles (SFX like "STEP", scene notes) is captured as `OT`/`ST`
  blocks — turn it off in Settings if you only want bubble text.
- Bubbles that physically touch a white panel gutter merge with it and get
  rejected — crop the image slightly if that happens.
- URL parameter `?src=path/to/image.jpg` loads and processes that image
  straight away (same-origin or CORS-enabled URLs).

## Tech

Vanilla **HTML / CSS / JavaScript**, no build step.
[Tesseract.js 5](https://github.com/naptha/tesseract.js) (OCR),
[pdf.js](https://github.com/mozilla/pdf.js) (PDF),
[docx](https://github.com/dolanmiu/docx) (Word export) — all loaded on demand
from CDN with graceful fallbacks. Everything runs 100% client-side; files never
leave your device.
