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

  // CDN mirrors. jsDelivr is blocked or unreliable on some networks
  // (several Indonesian ISPs among them), so every library carries a
  // fallback mirror list — loadScript() walks it until one loads, and
  // the OCR worker tries the same mirrors before giving up. Versions
  // are pinned so script / worker / wasm core / traineddata match.
  var TESS_VERSION = '5.1.1';
  var CORE_VERSION = '5.1.1';
  var PDFJS_VERSION = '3.11.174';
  var CDN = {
    tesseract: [
      'https://cdn.jsdelivr.net/npm/tesseract.js@' + TESS_VERSION + '/dist/tesseract.min.js',
      'https://unpkg.com/tesseract.js@' + TESS_VERSION + '/dist/tesseract.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/' + TESS_VERSION + '/tesseract.min.js'
    ],
    pdfjs: [
      'https://cdn.jsdelivr.net/npm/pdfjs-dist@' + PDFJS_VERSION + '/build/pdf.min.js',
      'https://unpkg.com/pdfjs-dist@' + PDFJS_VERSION + '/build/pdf.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/' + PDFJS_VERSION + '/pdf.min.js'
    ],
    pdfjsWorker: [
      'https://cdn.jsdelivr.net/npm/pdfjs-dist@' + PDFJS_VERSION + '/build/pdf.worker.min.js',
      'https://unpkg.com/pdfjs-dist@' + PDFJS_VERSION + '/build/pdf.worker.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/' + PDFJS_VERSION + '/pdf.worker.min.js'
    ],
    docx: [
      'https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js',
      'https://unpkg.com/docx@8.5.0/build/index.umd.js'
    ]
  };

  // Explicit path sets for the OCR worker itself: tesseract.js fetches
  // worker.min.js, the wasm core and the traineddata files on its own,
  // so each attempt gets a matching mirror of all three.
  var OCR_MIRRORS = [
    {
      workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@' + TESS_VERSION + '/dist/worker.min.js',
      corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@' + CORE_VERSION,
      langPath: 'https://tessdata.projectnaptha.com/4.0.0'
    },
    {
      workerPath: 'https://unpkg.com/tesseract.js@' + TESS_VERSION + '/dist/worker.min.js',
      corePath: 'https://unpkg.com/tesseract.js-core@' + CORE_VERSION,
      langPath: 'https://tessdata.projectnaptha.com/4.0.0'
    },
    {
      workerPath: 'https://unpkg.com/tesseract.js@' + TESS_VERSION + '/dist/worker.min.js',
      corePath: 'https://unpkg.com/tesseract.js-core@' + CORE_VERSION,
      langPath: 'https://cdn.jsdelivr.net/gh/naptha/tessdata@gh-pages/4.0.0'
    }
  ];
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

  function loadTagSymbols() {
    try {
      var raw = localStorage.getItem('manhwaocr-tags-v1');
      if (!raw) return;
      var s = JSON.parse(raw);
      TAG_KEYS.forEach(function (k) {
        if (typeof s[k] === 'string' && s[k].trim()) TAGS[k].sym = s[k].trim();
      });
    } catch (e) { /* private mode / corrupt json */ }
  }
  function saveTagSymbols() {
    var s = {};
    TAG_KEYS.forEach(function (k) { s[k] = TAGS[k].sym; });
    try { localStorage.setItem('manhwaocr-tags-v1', JSON.stringify(s)); } catch (e) {}
  }
  loadTagSymbols();

  var DEFAULT_SETTINGS = {
    lang: 'kor+eng',
    dir: 'ltr',
    sensitivity: 'normal',
    loose: true,      // capture text outside bubbles → OT / ST
    autoHide: true,   // drop empty / garbage blocks
    outlines: true
  };
  var SENSITIVITY = {
    low:    { minArea: 2600, chromaMax: 30 },
    normal: { minArea: 1000, chromaMax: 36 },
    high:   { minArea: 420,  chromaMax: 46 }
  };

  /* ---------------- state ---------------- */

  var state = {
    fileName: '',
    sheets: [],   // {id, page, pdfPage, width, height, previewUrl, sheetEl, pinsLayer, outlinesSvg, det, detScale, detW, detH, words}
    entries: [],  // {id, sheetId, page, num, tag, confidence, dark, manual, looseEntry, x,y,w,h,cx,cy,polygon,labelId,words,text}
    nextId: 1,
    running: false,
    cancelFlag: false
  };
  var settings = loadSettings();
  var ocrWorker = null, ocrWorkerLang = null;
  var workerProgress = 0;

  /* ---------------- tiny DOM helpers ---------------- */

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function toast(msg, kind) {
    var t = el('div', 'toast' + (kind ? ' ' + kind : ''), msg);
    $('toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, kind === 'error' ? 6500 : 3800);
  }

  function setStatus(text, busy, frac) {
    var s = $('statusText');
    s.textContent = text;
    s.className = 'status ' + (busy ? 'busy' : 'ready');
    $('progressWrap').classList.toggle('hidden', !busy || frac == null);
    if (frac != null) $('progressBar').style.width = Math.round(frac * 100) + '%';
    $('cancelBtn').classList.toggle('hidden', !busy);
  }

  /* ---------------- settings ---------------- */

  function loadSettings() {
    var base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    try {
      var raw = localStorage.getItem('manhwaocr-settings-v2');
      if (!raw) return base;
      var s = JSON.parse(raw);
      Object.keys(base).forEach(function (k) {
        if (s[k] !== undefined) base[k] = s[k];
      });
    } catch (e) { /* private mode / corrupt json */ }
    return base;
  }
  function saveSettings() {
    try { localStorage.setItem('manhwaocr-settings-v2', JSON.stringify(settings)); } catch (e) {}
  }

  function bindSettingsUI() {
    $('langSel').value = settings.lang;
    $('dirSel').value = settings.dir;
    $('sensSel').value = settings.sensitivity;
    $('looseChk').checked = settings.loose;
    $('autoHideChk').checked = settings.autoHide;
    $('outlinesChk').checked = settings.outlines;

    $('langSel').addEventListener('change', function () { settings.lang = this.value; saveSettings(); });
    $('dirSel').addEventListener('change', function () { settings.dir = this.value; saveSettings(); renumberBlocks(); updateStats(); updateOutput(); });
    $('sensSel').addEventListener('change', function () { settings.sensitivity = this.value; saveSettings(); });
    $('looseChk').addEventListener('change', function () { settings.loose = this.checked; saveSettings(); });
    $('autoHideChk').addEventListener('change', function () { settings.autoHide = this.checked; saveSettings(); });
    $('outlinesChk').addEventListener('change', function () {
      settings.outlines = this.checked; saveSettings();
      state.sheets.forEach(function (sh) {
        sh.outlinesSvg.style.display = settings.outlines ? '' : 'none';
      });
    });
  }

  // Tag format editor: one row per tag, the symbol is a text input.
  // Editing a symbol updates every button, pin and output line live.
  function bindTagEditorUI() {
    var box = $('tagEditor');
    if (!box) return;
    box.innerHTML = '';
    TAG_KEYS.forEach(function (k) {
      var t = TAGS[k];
      var row = el('div', 'trow');
      var swatch = el('span', 'tswatch ' + t.css);
      var input = document.createElement('input');
      input.className = 'tsym';
      input.type = 'text';
      input.value = t.sym;
      input.spellcheck = false;
      input.setAttribute('aria-label', 'Symbol for ' + t.name);
      input.title = 'Editable symbol — used as SYMBOL: before the text';
      var label = el('div', 'tinfo');
      label.appendChild(el('b', null, t.name));
      label.appendChild(el('span', null, t.hint));

      input.addEventListener('input', function () {
        var v = this.value;
        t.sym = v.trim() || DEFAULT_TAG_SYMS[k];
        saveTagSymbols();
        renderResults();
        state.sheets.forEach(function (sh) { renderSheetContent(sh); });
        updateStats();
        updateOutput();
      });
      input.addEventListener('blur', function () {
        this.value = t.sym; // show the effective symbol again
      });

      row.appendChild(swatch);
      row.appendChild(input);
      row.appendChild(label);
      box.appendChild(row);
    });
  }

  /* ---------------- script loading ---------------- */

  var loadedScripts = {};
  // Load a script from the first URL that works. `urls` may be a
  // single URL or a mirror list; resolves with the URL that loaded so
  // callers can pick matching resources (pdf.js worker, …).
  function loadScript(urls) {
    if (typeof urls === 'string') urls = [urls];
    var key = urls.join('|');
    if (loadedScripts[key]) return loadedScripts[key];
    loadedScripts[key] = urls.reduce(function (chain, url) {
      return chain.catch(function () {
        return new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src = url;
          s.onload = function () { resolve(url); };
          s.onerror = function () {
            s.remove();
            reject(new Error('Failed to load ' + url));
          };
          document.head.appendChild(s);
        });
      });
    }, Promise.reject()).catch(function () {
      delete loadedScripts[key]; // allow a retry on the next run
      throw new Error('Could not load library from any CDN — check your internet connection.');
    });
    return loadedScripts[key];
  }

  /* ---------------- OCR worker ---------------- */

  function createWorkerWith(mirror) {
    return Tesseract.createWorker(settings.lang, 1, {
      workerPath: mirror.workerPath,
      corePath: mirror.corePath,
      langPath: mirror.langPath,
      logger: function (m) {
        if (m && m.status === 'recognizing text' && m.progress != null) {
          workerProgress = m.progress;
        }
      }
    });
  }

  function getWorker() {
    if (ocrWorker && ocrWorkerLang === settings.lang) return Promise.resolve(ocrWorker);
    var p = ocrWorker ? ocrWorker.terminate() : Promise.resolve();
    return p.then(function () {
      return loadScript(CDN.tesseract);
    }).then(function () {
      setStatus('Loading OCR engine (' + settings.lang + ')…', true, null);
      // try every mirror in order — the first one that can build a
      // worker (script + wasm core + traineddata) wins
      return OCR_MIRRORS.reduce(function (chain, mirror) {
        return chain.catch(function () { return createWorkerWith(mirror); });
      }, Promise.reject());
    }).then(function (w) {
      ocrWorker = w; ocrWorkerLang = settings.lang;
      return w.setParameters({
        tessedit_pageseg_mode: '3',  // auto layout — finds text inside bordered boxes
        user_defined_dpi: '300'      // stop DPI guessing on upscaled crops
      });
    }).then(function () { return ocrWorker; }).catch(function (err) {
      console.error(err);
      throw new Error('Could not start the OCR engine — the engine files load from a CDN. Check your internet connection and retry.');
    });
  }

  /* ---------------- file ingestion ---------------- */

  function handleFiles(fileList) {
    if (state.running) { toast('Still processing — please wait or cancel first.'); return; }
    var files = Array.prototype.slice.call(fileList).filter(function (f) {
      var ok = /^image\//.test(f.type) || /\.pdf$/i.test(f.name) || f.type === 'application/pdf';
      if (!ok) toast('Unsupported file: ' + f.name, 'error');
      return ok;
    });
    if (!files.length) return;
    if (!state.fileName) state.fileName = files[0].name;
    runPipeline(files);
  }

  function runPipeline(files) {
    state.running = true; state.cancelFlag = false;
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
        if (state.cancelFlag) return;
        if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') return processPdf(f);
        return processImage(f);
      });
    });
    chain.then(function () {
      state.running = false;
      if (state.cancelFlag) { setStatus('Cancelled', false); toast('Processing cancelled.'); }
      else { setStatus('Done — ' + state.entries.length + ' blocks', false); toast('Finished: ' + state.entries.length + ' text blocks.', 'success'); }
    }).catch(function (err) {
      console.error(err);
      state.running = false;
      setStatus('Error', false);
      toast('Error: ' + (err && err.message ? err.message : err), 'error');
    });
  }

  function decodeImage(file) {
    // createImageBitmap respects EXIF orientation and handles huge images
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(file, { imageOrientation: 'from-image' })
        .catch(function () { return decodeViaImg(file); });
    }
    return decodeViaImg(file);
  }
  function decodeViaImg(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { resolve({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not decode ' + file.name)); };
      img.src = url;
    });
  }

  function processImage(file) {
    setStatus('Decoding ' + file.name + '…', true, null);
    var previewUrl = URL.createObjectURL(file);
    return decodeImage(file).then(function (src) {
      if (src.img) {
        var c = document.createElement('canvas');
        c.width = src.img.naturalWidth; c.height = src.img.naturalHeight;
        var ctx = c.getContext('2d');
        ctx.drawImage(src.img, 0, 0);
        URL.revokeObjectURL(src.url);
        return processSheet(c, previewUrl, file.name);
      }
      var bmp = src;
      return processSheet(bmp, previewUrl, file.name).then(function (r) {
        try { bmp.close(); } catch (e) {}
        return r;
      });
    }).catch(function (e) {
      URL.revokeObjectURL(previewUrl);
      throw e;
    });
  }

  function processPdf(file) {
    return loadScript(CDN.pdfjs).then(function (loaded) {
      // pair the worker with the mirror that actually served pdf.min.js
      var i = CDN.pdfjs.indexOf(loaded);
      pdfjsLib.GlobalWorkerOptions.workerSrc = (i >= 0 && CDN.pdfjsWorker[i]) ? CDN.pdfjsWorker[i] : CDN.pdfjsWorker[0];
      setStatus('Reading PDF…', true, null);
      return file.arrayBuffer();
    }).then(function (buf) {
      return pdfjsLib.getDocument({ data: buf }).promise;
    }).then(function (doc) {
      var pages = Math.min(doc.numPages, 100);
      if (doc.numPages > pages) toast('PDF has ' + doc.numPages + ' pages; processing the first ' + pages + '.');
      var chain = Promise.resolve();
      var _loop = function (i) {
        chain = chain.then(function () {
          if (state.cancelFlag) return;
          setStatus('Rendering PDF page ' + i + '/' + pages + '…', true, (i - 1) / pages);
          return doc.getPage(i).then(function (page) {
            var vp = page.getViewport({ scale: 1 });
            var scale = Math.min(3, Math.max(1.2, 1400 / vp.width));
            vp = page.getViewport({ scale: scale });
            var c = document.createElement('canvas');
            c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
            return page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise.then(function () {
              return new Promise(function (resolve) {
                c.toBlob(function (blob) {
                  var url = URL.createObjectURL(blob);
                  processSheet(c, url, file.name, i).then(resolve);
                }, 'image/jpeg', 0.85);
              });
            });
          });
        });
      };
      for (var i = 1; i <= pages; i++) _loop(i);
      return chain;
    });
  }

  /* ---------------- core sheet pipeline ---------------- */

  function processSheet(source, previewUrl, fileName, pdfPage) {
    var sheetW = source.width, sheetH = source.height;
    var pageNum = state.sheets.length + 1;
    var sheet = {
      id: state.nextId++, page: pageNum, pdfPage: pdfPage || null,
      width: sheetW, height: sheetH, previewUrl: previewUrl,
      source: source
    };
    state.sheets.push(sheet);
    renderSheetSkeleton(sheet);

    // ---- 1. detection at reduced resolution
    setStatus('Page ' + pageNum + ': detecting bubbles…', true, null);
    return tick().then(function () {
      var detScale = Math.min(1, Math.sqrt(MAX_DET_PIXELS / (sheetW * sheetH)));
      var dw = Math.max(1, Math.round(sheetW * detScale));
      var dh = Math.max(1, Math.round(sheetH * detScale));
      var detCanvas = document.createElement('canvas');
      detCanvas.width = dw; detCanvas.height = dh;
      var dctx = detCanvas.getContext('2d', { willReadFrequently: true });
      dctx.imageSmoothingEnabled = true;
      dctx.drawImage(source, 0, 0, dw, dh);
      var detImg = dctx.getImageData(0, 0, dw, dh);
      var opts = Object.assign({ detectDark: true }, SENSITIVITY[settings.sensitivity] || SENSITIVITY.normal);
      var det = Bubbles.detectBubbles(detImg, opts);
      detImg = null;
      sheet.det = det;
      sheet.detScale = detScale;
      sheet.detW = dw; sheet.detH = dh;
      return tick().then(function () { return det; });
    }).then(function (det) {
      if (state.cancelFlag) return;
      if (!det.bubbles.length) {
        toast('Page ' + pageNum + ': no bubbles detected. Try higher sensitivity.');
      }

      // build entries for detected bubbles — the tag is only a smart
      // default (spiky burst → ::, dark rect → ""), the user refines
      // it with the tag buttons or a custom symbol
      det.bubbles.forEach(function (b) {
        var baseTag = TYPE_TO_TAG[b.type] || 'NORMAL';
        var tag = baseTag;
        // connector: this bubble overlaps the bubble above it and
        // carries the same container style (scream links to scream,
        // ellipse links to ellipse) → second, linked bubble (//)
        if (b.linkedTo != null && b.linkedTo >= 0) {
          var up = det.bubbles[b.linkedTo];
          if (up && (TYPE_TO_TAG[up.type] || 'NORMAL') === baseTag) tag = 'CONNECT';
        }
        state.entries.push({
          id: state.nextId++, sheetId: sheet.id, page: pageNum,
          num: 0,
          tag: tag, customSym: null,
          confidence: b.confidence, dark: !!b.dark,
          manual: false, looseEntry: false, splitFrom: null,
          x: b.x, y: b.y, w: b.w, h: b.h, cx: b.cx, cy: b.cy,
          polygon: b.polygon, labelId: b.labelId,
          words: [], text: ''
        });
      });

      // ---- 2. OCR tiles
      return ocrSheet(sheet);
    }).then(function () {
      if (state.cancelFlag) return;
      // ---- 3. assemble text per bubble from mapped words
      assembleText(sheet);
      // ---- 3b. split fused connector bubbles into // blocks
      splitConnected(sheet);
      // ---- 4. deep scan bubbles that ended up empty
      return deepScan(sheet);
    }).then(function () {
      if (state.cancelFlag) return;
      // ---- 5. loose text (OT / ST blocks)
      if (settings.loose) collectLooseText(sheet);
      // ---- 6. drop empty / garbage blocks (empty regions, noise)
      applyAutoHide(sheet);
      // ---- 7. reading order + render
      renumberBlocks();
      renderSheetContent(sheet);
      renderResults();
      updateStats();
      updateOutput();
      sheet.source = null; // release the drawable
      setStatus('Page ' + pageNum + ' done', true, null);
    });
  }

  /* ---------------- OCR over tiles ---------------- */

  function ocrSheet(sheet) {
    var W = sheet.width, H = sheet.height;
    var tileH = TILE_HEIGHT, step = tileH - TILE_OVERLAP;
    var tiles = [];
    for (var y = 0; y < H; y += step) {
      var th = Math.min(tileH, H - y);
      if (th < 36) break;
      tiles.push({ y: y, h: th });
      if (y + th >= H) break;
    }
    if (!tiles.length) tiles.push({ y: 0, h: H });

    return getWorker().then(function (worker) {
      var chain = Promise.resolve();
      var allWords = [];
      tiles.forEach(function (tile, i) {
        chain = chain.then(function () {
          if (state.cancelFlag) return;
          setStatus('Page ' + sheet.page + ': OCR tile ' + (i + 1) + '/' + tiles.length + '…', true,
            (i + workerProgress) / tiles.length);
          var tw = Math.min(W, OCR_MAX_WIDTH);
          var scale = tw / W;
          var c = document.createElement('canvas');
          c.width = Math.round(W * scale); c.height = Math.round(tile.h * scale);
          var ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.imageSmoothingQuality = 'high';
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.drawImage(sheet.source, 0, tile.y, W, tile.h, 0, 0, c.width, c.height);
          return worker.recognize(c, {}, { blocks: true, text: false }).then(function (res) {
            var words = extractWords(res.data, tile.y, scale);
            allWords = allWords.concat(words);
            c.width = c.height = 1; // free
          });
        });
      });
      return chain.then(function () {
        sheet.words = dedupeWords(allWords);
      });
    });
  }

  var LETTER_RE = (function () {
    try { if (/\p{L}/u.test('a')) return /\p{L}|\p{N}/u; } catch (e) {}
    return /[A-Za-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/;
  })();
  var WORDCH_RE = (function () {
    try { if (/\p{L}/u.test('a')) return /[\p{L}\p{N}]/gu; } catch (e) {}
    return /[A-Za-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/g;
  })();

  // A "word" made only of brackets and symbols is almost always the
  // OCR engine reading a bubble border or artwork strokes — not text.
  function hasLetterOrDigit(t) { return LETTER_RE.test(t); }

  // Number of letters/digits (any script) — the garbage meter.
  function wordCharCount(t) {
    var m = String(t == null ? '' : t).match(WORDCH_RE);
    return m ? m.length : 0;
  }

  // tesseract.js v5 nests words in blocks → paragraphs → lines → words;
  // older builds expose data.words directly. Handle both.
  function extractWords(data, yOff, scale) {
    var out = [];
    function push(w) {
      if (!w || !w.text) return;
      var t = w.text.replace(/\s+/g, ' ').trim();
      if (!t) return;
      if (!hasLetterOrDigit(t)) return;
      if (w.confidence != null && w.confidence < 40) return;
      var bb = w.bbox;
      if (!bb) return;
      out.push({
        text: t,
        conf: w.confidence || 0,
        x0: bb.x0 / scale, y0: (bb.y0 + yOff) / scale,
        x1: bb.x1 / scale, y1: (bb.y1 + yOff) / scale
      });
    }
    if (data && data.words && data.words.length) {
      data.words.forEach(push);
      return out;
    }
    (data && data.blocks || []).forEach(function (b) {
      (b.paragraphs || []).forEach(function (p) {
        (p.lines || []).forEach(function (l) {
          (l.words || []).forEach(push);
        });
      });
    });
    return out;
  }

  // tiles overlap, so words in the overlap are recognized twice:
  // drop near-duplicates (same text + overlapping boxes)
  function dedupeWords(words) {
    words.sort(function (a, b) { return a.y0 - b.y0 || a.x0 - b.x0; });
    var out = [];
    for (var i = 0; i < words.length; i++) {
      var w = words[i], dup = false;
      for (var j = out.length - 1; j >= 0; j--) {
        var v = out[j];
        if (w.y0 - v.y1 > 14) break; // sorted by y — no older candidate can overlap
        if (v.text !== w.text) continue;
        var ix = Math.max(0, Math.min(w.x1, v.x1) - Math.max(w.x0, v.x0));
        var iy = Math.max(0, Math.min(w.y1, v.y1) - Math.max(w.y0, v.y0));
        if (ix > 0 && iy > 0) {
          var inter = ix * iy;
          var a1 = (w.x1 - w.x0) * (w.y1 - w.y0);
          var a2 = (v.x1 - v.x0) * (v.y1 - v.y0);
          if (inter / Math.min(a1, a2) > 0.4) { dup = true; break; }
        }
      }
      if (!dup) out.push(w);
    }
    return out;
  }

  /* ---------------- word → bubble mapping ---------------- */

  function wordBubbleIndex(sheet, w) {
    var det = sheet.det;
    if (!det) return -1;
    var sx = sheet.detW / sheet.width, sy = sheet.detH / sheet.height;
    // 4×4 grid across the word box: bold glyph strokes cover much of a
    // word, so a few probe points often land on ink — the grid plus
    // majority vote survives that
    var counts = {};
    for (var gx = 0; gx < 4; gx++) {
      for (var gy = 0; gy < 4; gy++) {
        var px = (w.x0 + (w.x1 - w.x0) * (gx + 0.5) / 4) * sx;
        var py = (w.y0 + (w.y1 - w.y0) * (gy + 0.5) / 4) * sy;
        var idx = Bubbles.bubbleAt(det, px, py);
        if (idx >= 0) counts[idx] = (counts[idx] || 0) + 1;
      }
    }
    var best = -1, bestN = 0;
    Object.keys(counts).forEach(function (k) {
      if (counts[k] > bestN) { bestN = counts[k]; best = +k; }
    });
    if (bestN >= 2) return best;
    // geometric fallback: smallest detected bubble whose bbox contains
    // the word centre (handles words that sit over glyph holes)
    var cx = (w.x0 + w.x1) / 2 / sheet.width;
    var cy = (w.y0 + w.y1) / 2 / sheet.height;
    var bestB = -1, bestArea = Infinity;
    for (var i = 0; i < det.bubbles.length; i++) {
      var b = det.bubbles[i];
      if (cx >= b.x - 0.01 && cx <= b.x + b.w + 0.01 &&
          cy >= b.y - 0.01 && cy <= b.y + b.h + 0.01) {
        var area = b.w * b.h;
        if (area < bestArea) { bestArea = area; bestB = i; }
      }
    }
    return bestB;
  }

  function assembleText(sheet) {
    var entries = state.entries.filter(function (e) {
      return e.sheetId === sheet.id && !e.manual && !e.looseEntry;
    });
    if (!entries.length) return;
    (sheet.words || []).forEach(function (w) {
      var idx = wordBubbleIndex(sheet, w);
      if (idx >= 0 && entries[idx]) entries[idx].words.push(w);
      else w.loose = true;
    });
    entries.forEach(function (e) { e.text = cleanText(wordsToText(e.words)); });
  }

  // group words into lines (vertical overlap), sort each line,
  // keep reading order top → bottom
  function wordsToText(words) {
    if (!words || !words.length) return '';
    var ws = words.slice().sort(function (a, b) {
      return (a.y0 + a.y1) - (b.y0 + b.y1);
    });
    var lines = [];
    ws.forEach(function (w) {
      var mid = (w.y0 + w.y1) / 2;
      var placed = false;
      // lines are in top→bottom order; scan from the bottom-most
      // backwards and stop once we have moved above the word
      for (var i = lines.length - 1; i >= 0; i--) {
        var L = lines[i];
        if (mid >= L.top && mid <= L.bottom) { L.words.push(w); placed = true; break; }
        if (mid - L.bottom > 4) break; // line lies above the word — stop
      }
      if (!placed) {
        var h = w.y1 - w.y0;
        lines.push({ top: mid - h * 0.6, bottom: mid + h * 0.6, words: [w] });
      }
    });
    lines.forEach(function (L) {
      L.words.sort(function (a, b) { return settings.dir === 'rtl' ? b.x0 - a.x0 : a.x0 - b.x0; });
    });
    return lines.map(function (L) {
      return L.words.map(function (w) { return w.text; }).join(' ');
    }).join('\n').replace(/[ \t]+/g, ' ').trim();
  }

  /* ---------------- text cleanup ---------------- */

  // Normalise OCR output:
  //  - strip glyphs Tesseract only produces when it is reading noise
  //    (border fragments, artwork strokes)
  //  - tidy whitespace
  //  - fix the classic all-caps comic confusions 1→I and 0→O, but
  //    only when the surrounding text is clearly letter-dominant so
  //    real numbers ("3 PM", "10 YEARS") survive
  function cleanText(t) {
    t = String(t == null ? '' : t);
    t = t.replace(/[{}\[\]|\\<>~`^¬«»▪◦●]/g, '');
    t = t.replace(/[ \t]+/g, ' ');
    t = t.replace(/ ?\n ?/g, '\n');
    t = t.replace(/\n{2,}/g, '\n');
    var latin = (t.match(/[A-Za-z]/g) || []).length;
    if (latin >= 4) {
      t = t.replace(/\b1\b/g, 'I');
      t = t.replace(/\b0\b/g, 'O');
    }
    return t.trim();
  }

  /* ---------------- deep scan ---------------- */

  // Path2D of the bubble interior in deep-scan crop coordinates,
  // inset toward the centroid so the inked border stroke is erased.
  // Falls back to an inset bbox for entries without a polygon.
  function bubbleInteriorPath(e, sheet, cropX, cropY, up) {
    var INSET = 0.90;
    var pts = [], i;
    if (e.polygon && e.polygon.length >= 3) {
      for (i = 0; i < e.polygon.length; i++) {
        pts.push([(e.polygon[i][0] * sheet.width - cropX) * up,
                  (e.polygon[i][1] * sheet.height - cropY) * up]);
      }
    } else {
      var bx0 = (e.x * sheet.width - cropX) * up, by0 = (e.y * sheet.height - cropY) * up;
      var bx1 = ((e.x + e.w) * sheet.width - cropX) * up, by1 = ((e.y + e.h) * sheet.height - cropY) * up;
      if (bx1 - bx0 < 16 * up || by1 - by0 < 16 * up) return null;
      var iw = (bx1 - bx0) * 0.10, ih = (by1 - by0) * 0.10;
      pts = [[bx0 + iw, by0 + ih], [bx1 - iw, by0 + ih], [bx1 - iw, by1 - ih], [bx0 + iw, by1 - ih]];
    }
    if (pts.length < 3) return null;
    var cx = 0, cy = 0;
    for (i = 0; i < pts.length; i++) { cx += pts[i][0]; cy += pts[i][1]; }
    cx /= pts.length; cy /= pts.length;
    var path = new Path2D();
    path.moveTo(cx + (pts[0][0] - cx) * INSET, cy + (pts[0][1] - cy) * INSET);
    for (i = 1; i < pts.length; i++) {
      path.lineTo(cx + (pts[i][0] - cx) * INSET, cy + (pts[i][1] - cy) * INSET);
    }
    path.closePath();
    return path;
  }

  function deepScan(sheet) {
    // Re-OCR every detected bubble on a clean, border-masked, upscaled
    // crop. The tile pass reads at native resolution and can miss faint
    // or tinted areas of a bubble (verified: the top half of a tinted
    // bubble went unread at 720 px, while the isolated 2× crop reads it
    // at 93 % confidence). Keep whichever result has more text.
    var targets = state.entries.filter(function (e) {
      return e.sheetId === sheet.id && !e.manual && !e.looseEntry;
    });
    if (!targets.length) return Promise.resolve();
    return getWorker().then(function (worker) {
      return worker.setParameters({ tessedit_pageseg_mode: '6' }).then(function () { return worker; });
    }).then(function (worker) {
      var chain = Promise.resolve();
      targets.forEach(function (e, i) {
        chain = chain.then(function () {
          if (state.cancelFlag) return;
          setStatus('Page ' + sheet.page + ': deep scan ' + (i + 1) + '/' + targets.length + '…', true, i / targets.length);
          var pad = 10;
          var x = Math.max(0, Math.floor(e.x * sheet.width) - pad);
          var y = Math.max(0, Math.floor(e.y * sheet.height) - pad);
          var w = Math.min(sheet.width - x, Math.ceil(e.w * sheet.width) + pad * 2);
          var h = Math.min(sheet.height - y, Math.ceil(e.h * sheet.height) + pad * 2);
          if (w < 8 || h < 8) return;
          var up = Math.max(1, Math.min(3, 320 / Math.min(w, h)));
          var c = document.createElement('canvas');
          c.width = Math.round(w * up); c.height = Math.round(h * up);
          var ctx = c.getContext('2d', { willReadFrequently: true });
          ctx.imageSmoothingQuality = 'high';
          if (e.dark) ctx.filter = 'invert(1)'; // black bubble → light text becomes dark
          ctx.drawImage(sheet.source, x, y, w, h, 0, 0, c.width, c.height);
          ctx.filter = 'none';
          // Erase everything outside the bubble interior (border ring,
          // artwork): Tesseract reads curved borders as brackets and a
          // ring around the text can stop it finding the text at all.
          var maskPath = bubbleInteriorPath(e, sheet, x, y, up);
          if (maskPath) {
            ctx.globalCompositeOperation = 'destination-in';
            ctx.fill(maskPath);
            ctx.globalCompositeOperation = 'destination-over';
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.globalCompositeOperation = 'source-over';
          }
          return worker.recognize(c, {}, { text: true }).then(function (res) {
            var t = cleanText((res.data.text || '').replace(/\s+\n/g, '\n'));
            if (wordCharCount(t) > wordCharCount(e.text)) e.text = t;
            c.width = c.height = 1;
          });
        });
      });
      return chain.then(function () {
        return worker.setParameters({ tessedit_pageseg_mode: '3' });
      });
    }).catch(function (err) {
      console.warn('deep scan failed', err);
      return getWorker().then(function (w) { return w.setParameters({ tessedit_pageseg_mode: '3' }); })
        .catch(function () {});
    });
  }

  /* ---------------- connector split (fused bubbles) ---------------- */

  // Two bubbles fused into one outline (balon penghubung) come back
  // from detection as ONE bubble whose words sit in two clearly
  // separated line groups. Split those blocks: the first group keeps
  // the bubble's tag, every later group becomes a // connector block.
  function splitConnected(sheet) {
    var entries = state.entries.filter(function (e) {
      return e.sheetId === sheet.id && !e.manual && !e.looseEntry && !e.splitFrom;
    });
    entries.forEach(function (e) {
      var words = e.words || [];
      if (words.length < 4) return;
      var ws = words.slice().sort(function (a, b) {
        return (a.y0 + a.y1) - (b.y0 + b.y1);
      });
      // rebuild the line grouping exactly like wordsToText
      var lines = [];
      ws.forEach(function (w) {
        var mid = (w.y0 + w.y1) / 2;
        var placed = false;
        for (var i = lines.length - 1; i >= 0; i--) {
          var L = lines[i];
          if (mid >= L.top && mid <= L.bottom) { L.words.push(w); placed = true; break; }
          if (mid - L.bottom > 4) break;
        }
        if (!placed) {
          var h = w.y1 - w.y0;
          lines.push({ top: mid - h * 0.6, bottom: mid + h * 0.6, words: [w] });
        }
      });
      if (lines.length < 2) return;
      var hs = lines.map(function (L) { return L.bottom - L.top; })
        .sort(function (a, b) { return a - b; });
      var medH = hs[Math.floor(hs.length / 2)];
      if (!(medH > 0)) return;
      var span = lines[lines.length - 1].bottom - lines[0].top;
      // only trust the split on a genuinely tall bubble
      if (span < medH * 2.3) return;
      // split at large vertical gaps between line groups
      var groups = [], cur = [lines[0]];
      for (var j = 1; j < lines.length; j++) {
        var gap = lines[j].top - cur[cur.length - 1].bottom;
        if (gap > medH * 1.8) { groups.push(cur); cur = [lines[j]]; }
        else cur.push(lines[j]);
      }
      groups.push(cur);
      if (groups.length < 2) return;

      var inserted = [];
      groups.forEach(function (g, gi) {
        var gw = [];
        g.forEach(function (L) { gw = gw.concat(L.words); });
        var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        gw.forEach(function (w) {
          if (w.x0 < x0) x0 = w.x0; if (w.y0 < y0) y0 = w.y0;
          if (w.x1 > x1) x1 = w.x1; if (w.y1 > y1) y1 = w.y1;
        });
        var norm = {
          x: x0 / sheet.width, y: y0 / sheet.height,
          w: (x1 - x0) / sheet.width, h: (y1 - y0) / sheet.height,
          cx: (x0 + x1) / 2 / sheet.width, cy: (y0 + y1) / 2 / sheet.height
        };
        if (gi === 0) {
          e.words = gw;
          e.text = cleanText(wordsToText(gw));
          // deep scan must crop to this group only, not the whole
          // fused outline
          e.polygon = null;
          e.x = norm.x; e.y = norm.y; e.w = norm.w; e.h = norm.h;
          e.cx = norm.cx; e.cy = norm.cy;
          return;
        }
        inserted.push({
          id: state.nextId++, sheetId: sheet.id, page: sheet.page, num: 0,
          tag: 'CONNECT', customSym: null,
          confidence: e.confidence, dark: e.dark,
          manual: false, looseEntry: false, splitFrom: e.id,
          x: norm.x, y: norm.y, w: norm.w, h: norm.h,
          cx: norm.cx, cy: norm.cy,
          polygon: null, labelId: e.labelId,
          words: gw, text: cleanText(wordsToText(gw))
        });
      });
      if (inserted.length) {
        var at = state.entries.indexOf(e) + 1;
        var args = [at, 0].concat(inserted);
        Array.prototype.splice.apply(state.entries, args);
      }
    });
  }

  /* ---------------- loose text (OT / ST) ---------------- */

  function collectLooseText(sheet) {
    var loose = (sheet.words || []).filter(function (w) { return w.loose; });
    if (!loose.length) return;
    var bubbles = state.entries.filter(function (e) {
      return e.sheetId === sheet.id && !e.manual && !e.looseEntry;
    });
    // "near a bubble" margin for the ST tag — ST is SMALL text
    // tucked into the corner of / right beside a bubble; anything
    // bigger (SFX, titles) or further out is OT
    var m = Math.max(sheet.width, sheet.height) * 0.06;
    // cluster words by proximity into pseudo-blocks
    var clusters = [];
    loose.forEach(function (w) {
      var best = null, bestD = 1e9;
      clusters.forEach(function (c) {
        var dx = Math.max(0, Math.max(c.x0 - w.x1, w.x0 - c.x1));
        var dy = Math.max(0, Math.max(c.y0 - w.y1, w.y0 - c.y1));
        var d = Math.sqrt(dx * dx + dy * dy);
        if (d < bestD) { bestD = d; best = c; }
      });
      if (best && bestD < 70) {
        best.words.push(w);
        best.x0 = Math.min(best.x0, w.x0); best.y0 = Math.min(best.y0, w.y0);
        best.x1 = Math.max(best.x1, w.x1); best.y1 = Math.max(best.y1, w.y1);
      } else {
        clusters.push({ x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1, words: [w] });
      }
    });
    clusters.forEach(function (c) {
      var text = cleanText(wordsToText(c.words));
      if (wordCharCount(text) < 3) return; // noise cluster
      var near = bubbles.some(function (b) {
        var bx0 = b.x * sheet.width - m, by0 = b.y * sheet.height - m;
        var bx1 = (b.x + b.w) * sheet.width + m, by1 = (b.y + b.h) * sheet.height + m;
        return c.x0 < bx1 && c.x1 > bx0 && c.y0 < by1 && c.y1 > by0;
      });
      // ST = small (character expression / aside) AND close to a
      // bubble; a big cluster even when near one is floating text
      var small = (c.y1 - c.y0) < sheet.height * 0.10 &&
                  (c.x1 - c.x0) < sheet.width * 0.30;
      state.entries.push({
        id: state.nextId++, sheetId: sheet.id, page: sheet.page, num: 0,
        tag: (near && small) ? 'ST' : 'OT', customSym: null,
        confidence: 0.5, dark: false, manual: false, looseEntry: true, splitFrom: null,
        x: c.x0 / sheet.width, y: c.y0 / sheet.height,
        w: (c.x1 - c.x0) / sheet.width, h: (c.y1 - c.y0) / sheet.height,
        cx: (c.x0 + c.x1) / 2 / sheet.width, cy: (c.y0 + c.y1) / 2 / sheet.height,
        polygon: null, text: text
      });
    });
  }

  /* ---------------- garbage filtering ---------------- */

  // Empty regions and artwork fragments come back from OCR as
  // 0–2 character junk ("널", "i", "ay"). Real dialogue never does.
  function applyAutoHide(sheet) {
    if (!settings.autoHide) return;
    for (var i = state.entries.length - 1; i >= 0; i--) {
      var e = state.entries[i];
      if (e.sheetId !== sheet.id || e.manual) continue;
      if (wordCharCount(e.text) < 3) {
        state.entries.splice(i, 1);
      }
    }
  }

  /* ---------------- reading order & block numbers ---------------- */

  function renumberBlocks() {
    var num = 1;
    state.sheets.forEach(function (sheet) {
      var es = state.entries.filter(function (e) { return e.sheetId === sheet.id; });
      // vertical bands: blocks whose vertical ranges overlap form a band
      var sorted = es.slice().sort(function (a, b) { return a.cy - b.cy; });
      var bands = [], cur = null;
      sorted.forEach(function (e) {
        var top = e.cy - e.h / 2, bot = e.cy + e.h / 2;
        if (cur && top > cur.bot - Math.min(cur.medH, e.h) * 0.35) {
          bands.push(cur); cur = null;
        }
        if (!cur) cur = { top: top, bot: bot, medH: e.h, items: [] };
        cur.items.push(e);
        cur.bot = Math.max(cur.bot, bot);
        cur.medH = cur.items.reduce(function (s, x) { return s + x.h; }, 0) / cur.items.length;
      });
      if (cur) bands.push(cur);
      bands.forEach(function (band) {
        band.items.sort(function (a, b) {
          return settings.dir === 'rtl' ? b.cx - a.cx : a.cx - b.cx;
        });
        band.items.forEach(function (e) {
          e.num = num++;
          updateEntryNum(e);
        });
      });
    });
    $('blockCount').textContent = String(num - 1);
  }

  /* ---------------- UI: sheets & pins ---------------- */

  function renderSheetSkeleton(sheet) {
    $('emptyState').classList.add('hidden');
    var wrap = el('div', 'sheet');
    wrap.dataset.sheetId = sheet.id;
    var label = el('p', 'sheet-label');
    label.appendChild(document.createTextNode(
      sheet.pdfPage ? 'PDF page ' + sheet.pdfPage : 'Sheet ' + sheet.page));
    var size = el('span', null, sheet.width + ' × ' + sheet.height + ' px');
    label.appendChild(size);

    var img = new Image();
    img.src = sheet.previewUrl;
    img.alt = 'preview';
    img.draggable = false;

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'outlines');
    svg.setAttribute('viewBox', '0 0 1000 1000');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.style.display = settings.outlines ? '' : 'none';

    var pins = el('div', 'pins-layer');

    wrap.appendChild(label);
    wrap.appendChild(img);
    wrap.appendChild(svg);
    wrap.appendChild(pins);
    $('sheets').appendChild(wrap);

    sheet.sheetEl = wrap;
    sheet.outlinesSvg = svg;
    sheet.pinsLayer = pins;

    // manual block placement
    wrap.addEventListener('click', function (ev) {
      if (!wrap.classList.contains('adding')) return;
      var rect = wrap.getBoundingClientRect();
      var cx = (ev.clientX - rect.left) / rect.width;
      var cy = (ev.clientY - rect.top) / rect.height;
      if (cx < 0 || cx > 1 || cy < 0 || cy > 1) return;
      var id = state.nextId++;
      state.entries.push({
        id: id, sheetId: sheet.id, page: sheet.page, num: 0,
        tag: 'NORMAL', customSym: null, confidence: 1, dark: false,
        manual: true, looseEntry: false, splitFrom: null,
        x: Math.max(0, cx - 0.05), y: Math.max(0, cy - 0.03),
        w: 0.1, h: 0.06, cx: cx, cy: cy, polygon: null, text: ''
      });
      toggleAddBlock(false);
      renumberBlocks();
      renderSheetContent(sheet);
      renderResults();
      updateStats();
      updateOutput();
      // focus the fresh card so the user can type straight away
      var ta = document.querySelector('.entry[data-entry-id="' + id + '"] textarea');
      if (ta) { ta.focus(); ta.scrollIntoView({ block: 'nearest' }); }
    });
  }

  function renderSheetContent(sheet) {
    var entries = state.entries.filter(function (e) { return e.sheetId === sheet.id; });
    // pins
    sheet.pinsLayer.innerHTML = '';
    entries.forEach(function (e) {
      var tg = TAGS[e.tag] || TAGS.NORMAL;
      var p = el('button', 'pin ' + tg.css);
      p.type = 'button';
      p.style.left = (e.cx * 100) + '%';
      p.style.top = (e.cy * 100) + '%';
      p.appendChild(el('span', null, String(e.num)));
      p.title = '#' + e.num + ' ' + tg.name;
      p.dataset.entryId = String(e.id);
      p.addEventListener('click', function (ev) {
        ev.stopPropagation();
        focusEntry(e.id);
      });
      sheet.pinsLayer.appendChild(p);
      e.pinEl = p;
    });
    // outlines
    sheet.outlinesSvg.innerHTML = '';
    entries.forEach(function (e) {
      if (!e.polygon || !e.polygon.length) return;
      var tg = TAGS[e.tag] || TAGS.NORMAL;
      var poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      var pts = e.polygon.map(function (pt) {
        return (pt[0] * 1000).toFixed(1) + ',' + (pt[1] * 1000).toFixed(1);
      }).join(' ');
      poly.setAttribute('points', pts);
      poly.setAttribute('stroke', tg.color);
      poly.dataset.entryId = String(e.id);
      sheet.outlinesSvg.appendChild(poly);
    });
  }

  function updateEntryNum(e) {
    if (e.pinEl && e.pinEl.firstChild) e.pinEl.firstChild.textContent = String(e.num);
    if (e.numEl) e.numEl.textContent = String(e.num);
  }

  /* ---------------- UI: results list ---------------- */

  function renderResults() {
    var box = $('results');
    box.innerHTML = '';
    var entries = state.entries.slice().sort(function (a, b) { return a.num - b.num; });
    if (!entries.length) {
      box.appendChild(el('p', 'dim padded', 'Detected blocks appear here — one card per bubble or text group.'));
      return;
    }
    entries.forEach(function (e) {
      var tg = TAGS[e.tag] || TAGS.NORMAL;
      var card = el('div', 'entry ' + tg.css);
      card.dataset.entryId = String(e.id);

      var head = el('div', 'entry-head');
      var numBadge = el('span', 'entry-num', String(e.num));
      e.numEl = numBadge;

      // one button per tag — click to set it
      var btns = el('div', 'tagbtns');
      TAG_KEYS.forEach(function (k) {
        var b = el('button', 'tb ' + TAGS[k].css, TAGS[k].sym);
        b.type = 'button';
        b.dataset.tag = k;
        b.title = TAGS[k].name + ' — ' + TAGS[k].hint;
        b.addEventListener('click', function () {
          e.tag = k;
          e.customSym = null;
          symInput.value = '';
          refreshCard();
          renderSheetContent(findSheet(e.sheetId));
          updateStats();
          updateOutput();
        });
        btns.appendChild(b);
      });

      // custom marker for this block only — type any symbol and
      // press Enter / blur: the line becomes CUSTOMSYMBOL:text
      var symInput = document.createElement('input');
      symInput.className = 'sym-input';
      symInput.type = 'text';
      symInput.value = e.customSym || '';
      symInput.placeholder = 'custom…';
      symInput.spellcheck = false;
      symInput.title = 'Custom marker for this block only (e.g. PR/N)';
      symInput.setAttribute('aria-label', 'Custom marker for block ' + e.num);
      symInput.addEventListener('change', function () {
        var v = this.value.trim();
        e.customSym = v ? v : null;
        refreshCard();
        renderSheetContent(findSheet(e.sheetId));
        updateOutput();
      });

      function refreshCard() {
        card.className = 'entry ' + (TAGS[e.tag] || TAGS.NORMAL).css +
          (e.customSym ? ' custom' : '');
        Array.prototype.forEach.call(btns.children, function (x) {
          x.classList.toggle('active', !e.customSym && x.dataset.tag === e.tag);
        });
        if (e.pinEl) e.pinEl.className = 'pin ' + (TAGS[e.tag] || TAGS.NORMAL).css;
      }
      refreshCard();

      var del = el('button', 'entry-del', '✕');
      del.type = 'button';
      del.title = 'Remove this block';
      del.addEventListener('click', function () { deleteEntry(e.id); });

      head.appendChild(numBadge);
      head.appendChild(btns);
      head.appendChild(symInput);
      head.appendChild(del);

      var ta = document.createElement('textarea');
      ta.rows = Math.max(2, Math.min(8, (e.text || '').split('\n').length + 1));
      ta.value = e.text || '';
      ta.placeholder = '(no text detected — type here)';
      ta.spellcheck = false;
      ta.addEventListener('input', function () { e.text = this.value; updateOutput(); });

      var foot = el('div', 'entry-foot');
      foot.appendChild(el('span', null, 'page ' + e.page));
      if (e.manual) foot.appendChild(el('span', null, 'manual'));
      if (e.looseEntry) foot.appendChild(el('span', null, 'outside bubble'));
      if (e.splitFrom) foot.appendChild(el('span', null, 'split'));

      card.appendChild(head);
      card.appendChild(ta);
      card.appendChild(foot);
      card.addEventListener('mouseenter', function () {
        if (e.pinEl) e.pinEl.classList.add('active');
      });
      card.addEventListener('mouseleave', function () {
        if (e.pinEl) e.pinEl.classList.remove('active');
      });
      box.appendChild(card);
    });
  }

  function findSheet(id) {
    for (var i = 0; i < state.sheets.length; i++) if (state.sheets[i].id === id) return state.sheets[i];
    return null;
  }

  function focusEntry(id) {
    var card = document.querySelector('.entry[data-entry-id="' + id + '"]');
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.add('flash');
    setTimeout(function () { card.classList.remove('flash'); }, 900);
  }

  function deleteEntry(id) {
    var idx = -1;
    for (var i = 0; i < state.entries.length; i++) if (state.entries[i].id === id) idx = i;
    if (idx < 0) return;
    var e = state.entries[idx];
    state.entries.splice(idx, 1);
    var sheet = findSheet(e.sheetId);
    if (sheet) renderSheetContent(sheet);
    renumberBlocks();
    renderResults();
    updateStats();
    updateOutput();
  }

  function updateStats() {
    var counts = {};
    state.entries.forEach(function (e) { counts[e.tag] = (counts[e.tag] || 0) + 1; });
    var parts = TAG_KEYS.filter(function (k) { return counts[k]; })
      .map(function (k) { return counts[k] + ' ' + TAGS[k].sym; });
    $('bubbleStats').textContent = state.entries.length
      ? state.entries.length + ' blocks — ' + parts.join(' · ')
      : '';
    $('blockCount').textContent = String(state.entries.length);
  }

  // live preview of the exported script — Page N headers, blank
  // line between pages, one SYMBOL:TEXT line per block
  function updateOutput() {
    var es = state.entries.slice().sort(function (a, b) { return a.num - b.num; });
    var lines = [], lastPage = null;
    es.forEach(function (e) {
      var t = Exporters.flatten(e.text);
      if (!t) return;
      if (e.page !== lastPage) {
        if (lastPage != null) lines.push('');
        lines.push('Page ' + e.page);
        lastPage = e.page;
      }
      lines.push(entryPrefix(e) + t);
    });
    $('outPreview').textContent = lines.length ? lines.join('\n') : '— nothing yet —';
  }

  /* ---------------- add-block mode ---------------- */

  var addingBlock = false;
  function toggleAddBlock(force) {
    addingBlock = force != null ? force : !addingBlock;
    $('addBlockBtn').classList.toggle('primary', addingBlock);
    state.sheets.forEach(function (s) { s.sheetEl.classList.toggle('adding', addingBlock); });
    if (addingBlock) toast('Click anywhere on the preview to add a block.');
  }

  /* ---------------- exports ---------------- */

  function exportState() {
    return {
      fileName: state.fileName,
      tags: (function () {
        var t = {};
        TAG_KEYS.forEach(function (k) {
          t[k] = { sym: TAGS[k].sym, name: TAGS[k].name, color: TAGS[k].color };
        });
        return t;
      })(),
      entries: state.entries.map(function (e) {
        return {
          num: e.num, page: e.page, tag: e.tag,
          sym: (e.customSym != null && e.customSym !== '') ? e.customSym : TAGS[e.tag].sym,
          text: e.text
        };
      })
    };
  }

  function guardExport() {
    if (!state.entries.length) { toast('Nothing to export yet.'); return false; }
    return true;
  }

  function bindExports() {
    $('copyBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.copyText(Exporters.toScript(exportState()).replace(/\n$/, '')).then(function (ok) {
        toast(ok ? 'Script copied to clipboard.' : 'Copy failed — try the .txt download.', ok ? 'success' : 'error');
      });
    });
    $('dlTxtBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.download(new Blob([Exporters.toScript(exportState())], { type: 'text/plain;charset=utf-8' }),
        Exporters.baseName(state.fileName) + '-script.txt');
    });
    $('dlDocxBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      setStatus('Building Word document…', true, null);
      loadScript(CDN.docx).then(function () {
        return Exporters.toDocxBlob(exportState(), window.docx);
      }).then(function (blob) {
        setStatus('Done', false);
        Exporters.download(blob, Exporters.baseName(state.fileName) + '-script.docx');
        toast('Word document downloaded.', 'success');
      }).catch(function (err) {
        console.warn(err);
        // offline fallback: Word opens this HTML-flavoured .doc fine
        Exporters.download(Exporters.toWordHtmlBlob(exportState()),
          Exporters.baseName(state.fileName) + '-script.doc');
        setStatus('Done', false);
        toast('DOCX library unavailable — saved a Word-compatible .doc instead.');
      });
    });
  }

  /* ---------------- clear / cancel ---------------- */

  function clearAll() {
    if (state.running) { toast('Cancel processing first.'); return; }
    state.sheets.forEach(function (s) { URL.revokeObjectURL(s.previewUrl); });
    state.sheets = []; state.entries = []; state.fileName = '';
    if (ocrWorker) { ocrWorker.terminate(); ocrWorker = null; ocrWorkerLang = null; }
    $('sheets').innerHTML = '';
    $('emptyState').classList.remove('hidden');
    renderResults();
    updateStats();
    updateOutput();
    setStatus('Ready', false);
  }

  /* ---------------- init ---------------- */

  // Optional deep-link: index.html?src=/path/to/image.jpg loads and
  // processes that image straight away (same-origin or CORS-enabled).
  function loadFromQuery() {
    var m = location.search.match(/[?&]src=([^&]+)/);
    if (!m) return;
    var url = decodeURIComponent(m[1]);
    fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    }).then(function (blob) {
      var name = url.split('/').pop().replace(/\?.*$/, '') || 'image';
      handleFiles([new File([blob], name, { type: blob.type || 'image/jpeg' })]);
    }).catch(function (err) {
      toast('Could not load ?src image: ' + err.message, 'error');
    });
  }

  function init() {
    bindSettingsUI();
    bindTagEditorUI();
    bindExports();

    var dz = $('dropzone');
    $('browseBtn').addEventListener('click', function (ev) { ev.stopPropagation(); $('fileInput').click(); });
    dz.addEventListener('click', function () { $('fileInput').click(); });
    dz.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') $('fileInput').click(); });
    $('fileInput').addEventListener('change', function () {
      if (this.files && this.files.length) handleFiles(this.files);
      this.value = '';
    });
    ['dragenter', 'dragover'].forEach(function (n) {
      dz.addEventListener(n, function (ev) { ev.preventDefault(); dz.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (n) {
      dz.addEventListener(n, function (ev) { ev.preventDefault(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (ev) {
      if (ev.dataTransfer && ev.dataTransfer.files.length) handleFiles(ev.dataTransfer.files);
    });
    // also allow dropping straight onto the preview
    var prev = document.querySelector('.center');
    ['dragover', 'drop'].forEach(function (n) {
      prev.addEventListener(n, function (ev) { ev.preventDefault(); });
    });
    prev.addEventListener('drop', function (ev) {
      if (ev.dataTransfer && ev.dataTransfer.files.length) handleFiles(ev.dataTransfer.files);
    });
    // …and pasting a screenshot straight into the page
    document.addEventListener('paste', function (ev) {
      if (ev.clipboardData && ev.clipboardData.files.length) handleFiles(ev.clipboardData.files);
    });

    $('cancelBtn').addEventListener('click', function () { state.cancelFlag = true; });
    $('clearBtn').addEventListener('click', clearAll);
    $('addBlockBtn').addEventListener('click', function () { toggleAddBlock(); });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        if (state.running) state.cancelFlag = true;
        if (addingBlock) toggleAddBlock(false);
      }
    });

    setStatus('Ready', false);
    loadFromQuery();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // debug / power-user handle
  window.__manhwaOcr = { state: state, settings: settings };
})();
