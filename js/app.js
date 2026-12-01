/* ============================================================
 * app.js — Manhwa OCR Studio
 * ------------------------------------------------------------
 * Pipeline: file → decode (image / pdf.js) → per sheet:
 *   1. bubble detection (Bubbles.detectBubbles on a downscaled
 *      copy, ≤ 8 MP)
 *   2. OCR in vertical tiles at native resolution (handles
 *      20,000 px strips), word boxes mapped back into bubbles
 *      through the detection label mask
 *   3. deep scan: per-bubble re-OCR with everything outside the
 *      bubble interior masked out (the inked border ring made
 *      Tesseract read brackets like "({}[" before)
 *   4. loose text (words outside bubbles) → OT / ST blocks
 *   5. text cleanup (noise glyphs, 1→I / 0→O fixes) and garbage
 *      filtering (empty regions, 1-2 char fragments)
 *   6. reading order + block numbering + UI
 * Output: MARKER:TEXT, one line per block with Page N headers —
 *   "":dialogue  ():thought  ::scream  []:narration  //:connector
 *   OT:outer  ST:side    (phone / system text = normal dialogue "")
 * Every marker is user-editable (Tag format card); each block can
 * also carry its own custom marker. All libraries load on demand.
 * ============================================================ */
(function () {
  'use strict';

  /* ---------------- constants ---------------- */

  var CDN = {
    tesseract: 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js',
    pdfjs: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
    pdfjsWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
    docx: 'https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js'
  };
  var MAX_DET_PIXELS = 8e6;   // detection resolution cap
  var TILE_HEIGHT = 1400;     // OCR tile height (native px)
  var TILE_OVERLAP = 130;
  var OCR_MAX_WIDTH = 1400;   // downscale very wide tiles for speed

  // The seven script tags. `sym` is the EDITABLE marker — what the
  // user sees on buttons and what lands in front of the text:
  //   "":dialogue   ():thought   ::scream   []:narration
  //   //:connector  OT:outer     ST:side
  // Phone / system panels are normal dialogue → "". A symbol that
  // already ends with ":" is used verbatim ("::" stays exactly two
  // colons); any other symbol gets ":" appended.
  var DEFAULT_TAG_SYMS = {
    NORMAL: '""', THOUGHT: '()', SCREAM: '::', NARRATION: '[]',
    CONNECT: '//', OT: 'OT', ST: 'ST'
  };
  var TAGS = {
    NORMAL:    { sym: '""', name: 'Dialogue',    hint: 'speech bubble · phone / system text',     css: 'g-normal',    color: '#4da3ff' },
    THOUGHT:   { sym: '()', name: 'Thought',     hint: 'thinking / cloud bubble',                css: 'g-thought',   color: '#2bb3a3' },
    SCREAM:    { sym: '::', name: 'Scream',      hint: 'jagged / spiky bubble',                  css: 'g-scream',    color: '#ff5c6c' },
    NARRATION: { sym: '[]', name: 'Narration',   hint: 'rectangular caption box',                css: 'g-narration', color: '#9aa7bd' },
    CONNECT:   { sym: '//', name: 'Connector',   hint: 'second bubble linked to the one above',  css: 'g-connect',   color: '#b07cff' },
    OT:        { sym: 'OT', name: 'Outer text',  hint: 'floating text, no bubble',               css: 'g-ot',        color: '#ff9f5c' },
    ST:        { sym: 'ST', name: 'Side text',   hint: 'small text in the corner of a bubble',   css: 'g-st',        color: '#d946ef' }
  };
  var TAG_KEYS = Object.keys(TAGS);
  // bubble-engine container type → script tag key. Dark rectangular
  // panels (phone / system UI) are NORMAL dialogue per the format
  // sheet — they keep dark=true so deep scan still inverts them.
  var TYPE_TO_TAG = {
    SPEECH: 'NORMAL', THOUGHT: 'THOUGHT', SHOUT: 'SCREAM',
    NARRATION: 'NARRATION', SYSTEM: 'NORMAL'
  };

  // Resolve the output prefix for a symbol: symbols ending in ":"
  // pass through ("::" → "::"), everything else gains one ("OT" →
  // "OT:", '""' → '"":'). A block may override the tag symbol with
  // its own custom marker via e.customSym.
  function prefixForSym(sym) {
    sym = String(sym == null ? '' : sym).trim();
    if (!sym) return ':';
    return /:$/.test(sym) ? sym : sym + ':';
  }
  function entryPrefix(e) {
    var sym = (e.customSym != null && e.customSym !== '') ? e.customSym : TAGS[e.tag].sym;
    return prefixForSym(sym);
  }
