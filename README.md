# Manhwa OCR Studio

A fast, private, browser-based OCR tool for **manhwa / webtoons**. Drop in a strip
(JPG, PNG, WebP, GIF, BMP, AVIF or PDF — including vertical webtoon strips up to
**20,000 px tall**), and the app finds every speech bubble, reads the text, and
exports a clean **MARKER:TEXT script** with `Page N` headers.

## The output format

Every text block becomes one line: `MARKER:TEXT`, grouped under `Page N`
headers. All seven markers are **editable** in the “Tag format” card — the table
below shows the defaults (a marker ending in `:` like `::` is used as-is, any
other marker automatically gets `:` appended):

| Tag | Marker | Line looks like | Meaning |
|---|---|---|---|
| Dialogue | `“”` | `“”:Tap tap` | normal speech bubble · phone / system text |
| Thought | `()` | `():(I should go)` | thinking / cloud bubble |
| Scream | `::` | `::N-No!!` | jagged / spiky bubble |
| Narration | `[]` | `[]:Last night's practice…` | rectangular caption box |
| Connector | `//` | `//:He was under me…` | 2nd bubble linked to the one above |
| Outer text | `OT` | `OT:We're going shopping!` | floating text, nowhere near a bubble |
| Side text | `ST` | `ST:I'm really thirsty.` | small text in the corner of a bubble |

One-off markers (e.g. `TL/N` for a reader note) can be typed into a block's
*custom…* field — only that block uses it.

Example script:

```
Page 1
“”:Tap tap
“”:Sir!
“”:It's been hard to catch you lately. You've been so busy.
//:He was under me for over ten years, so i know him well enough.
[]:Gyuwan Jeon CEO of Parang Entertainment

Page 2
“”:Yes, sir.
():What, does he think i'm baekjun's secretary or something?
OT:We're going shopping!
ST:I'm really thirsty.
```

## Workflow

1. **Upload** — drag & drop, browse, or paste a screenshot straight into the page.
   Multiple files are processed in order; PDFs are rendered page by page.
2. **Review** — every detected block gets a card on the right:
   - one click on a tag button sets the block's tag,
   - the **custom…** field gives this block its own one-off marker,
   - the text is fully editable — fix any OCR slip inline,
   - delete false positives with the ✕ button,
   - `+ Add block` drops a manual block anywhere on the preview,
   - the numbered pins on the preview match the card numbers.
3. **Export** — the live preview at the bottom shows the exact script.
   **Copy script** (clipboard), **.txt**, or **.docx** (real Word file).

Smart defaults do most of the tagging: spiky bursts start as `::`, rectangular
boxes as `[]`, dark rectangular panels (phone / system screens) as `“”`, scalloped
clouds (or trail-dot bubbles) as `()`, a bubble that overlaps the one above it as
`//`, regular bubbles as `“”`, and loose text outside bubbles becomes `ST` when
it is small and sits in the corner of / beside a bubble, `OT` otherwise. Nothing
is ever left “unknown” — whatever the geometric rules can't pin down simply
starts as `“”` for you to re-tag.

## Accuracy features

- **Border masking** — before a bubble is deep-scanned, everything outside the
  bubble interior is erased. Inked borders used to make Tesseract read garbage
  like `({}[".
- **Garbage filter** — empty regions and artwork fragments come back as
  0–2 character junk (널, i, ay); blocks with fewer than 3 letters/digits are hidden
  automatically (switchable in Settings).
- **Text cleanup** — noise glyphs are stripped and the classic all-caps comic
  confusions are fixed (`1` → `I`, `0` → `O`) only when the surrounding text is
  letter-dominant, so real numbers like "10 YEARS" survive.
- **Deep scan** — bubbles the fast tile pass misses are re-OCR'd individually,
  upscaled, with inverted contrast for dark bubbles and panels.
- **Connector detection** — bubbles that overlap the bubble above them are
  tagged //, and two bubbles fused into one outline are split into separate
  blocks automatically.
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

1. builds binary masks of bright bubble fills (plus a dark mask for dark
   bubbles and system panels),
2. morphological opening to denoise and separate weak merges,
3. connected-component labeling with gutter/background rejection,
4. per-bubble geometric features: moment-fitted ellipse IoU,
   row-width variance (rectangularity), chord-smoothed perimeter,
   convex-hull roughness, spike events, radial prominence peaks,
   trail-dot confirmation, tail evidence,
5. a rule-based decision tree classifies the bubble into exactly one of
   SPEECH / THOUGHT / SHOUT / NARRATION / SYSTEM (never "unknown";
   SYSTEM = dark phone/system panel, exported as normal dialogue `“”`),
   and overlapping bubble pairs are marked as connector candidates.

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

## Phone & desktop app (Flutter)

The same engine is available as a native app for **Android** and **Windows** —
see [`flutter_app/`](flutter_app/). Ready-made builds are published by GitHub
Actions to the
[`app-latest` release](https://github.com/Rexy47/OCR-Project/releases/tag/app-latest):
an installable APK for Android and a portable Windows zip (Tesseract OCR with
English + Korean models bundled — nothing to install, no internet needed for
the default languages).

The app also supports **Gemini AI OCR** (bring your own free Google AI Studio
API key, saved on-device), **SFX detection (`//:`)** with a settings toggle,
letter-case output options (original / lowercase / UPPERCASE), `Page` /
`Panel` / `Halaman` labels, natural file ordering (`page2` before `page10`),
ebtoon strips up to 100,000 px tall, and an **English / Bahasa Indonesia**
interface switcher.

## Tech

Vanilla **HTML / CSS / JavaScript**, no build step.
[Tesseract.js 5](https://github.com/naptha/tesseract.js) (OCR),
[pdf.js](https://github.com/mozilla/pdf.js) (PDF),
[docx](https://github.com/dolanmiu/docx) (Word export) — all loaded on demand
from CDN with graceful fallbacks. Everything runs 100% client-side; files never
leave your device.
