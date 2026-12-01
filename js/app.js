/* ============================================================
 * app.js — Manhwa OCR application logic
 * ------------------------------------------------------------
 * Pipeline: file → decode (image / pdf.js) → per sheet:
 *   1. bubble detection (Bubbles.detectBubbles on a downscaled
 *      copy, ≤ 8 MP)
 *   2. OCR in vertical tiles at native resolution (handles
 *      20,000 px strips), word boxes mapped back into bubbles
 *      through the detection label mask
 *   3. deep scan: per-bubble re-OCR (inverted for black
 *      bubbles) when the tile pass found nothing
 *   4. reading order + pin numbering + UI rendering
 * All heavy libraries load on demand from CDN.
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

  var DEFAULT_SETTINGS = {
    lang: 'kor+eng',
    dir: 'ltr',
    sensitivity: 'normal',
    deepScan: true,
    detectDark: true,
    includeLoose: false,
    outlines: true,
    template: '[{pin}|{label}] {text}',
    labels: {
      SPEECH: 'SPEAKING',
      THOUGHT: 'THINKING',
      SHOUT: 'SHOUT',
      WHISPER: 'WHISPER',
      NARRATION: 'NARRATION',
      SFX: 'SFX',
      UNKNOWN: 'UNKNOWN'
    }
  };
  var APP_TYPES = ['SPEECH', 'THOUGHT', 'SHOUT', 'WHISPER', 'NARRATION', 'SFX', 'UNKNOWN'];
  var TYPE_CSS = {
    SPEECH: 't-speech', THOUGHT: 't-thought', SHOUT: 't-shout',
    WHISPER: 't-whisper', NARRATION: 't-narration', SFX: 't-sfx', UNKNOWN: 't-unknown'
  };
  var TYPE_COLOR_HEX = {
    SPEECH: '#4da3ff', THOUGHT: '#b07cff', SHOUT: '#ff5c6c',
    WHISPER: '#ffd166', NARRATION: '#3ddc97', SFX: '#ff9f5c', UNKNOWN: '#98a2b3'
  };
  var SENSITIVITY = {
    low:    { minArea: 2600, chromaMax: 30 },
    normal: { minArea: 1000, chromaMax: 36 },
    high:   { minArea: 420,  chromaMax: 46 }
  };

  /* ---------------- state ---------------- */

  var state = {
    fileName: '',
    sheets: [],   // {id, page, width, height, previewUrl, sheetEl, pinsLayer, outlinesSvg}
    entries: [],  // {id, sheetId, page, pin, type, confidence, dark, manual, x,y,w,h,cx,cy, polygon, text}
    nextPin: 1,
    nextId: 1,
    running: false,
    cancelFlag: false
  };
  var settings = loadSettings();
  var ocrWorker = null, ocrWorkerLang = null;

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
    try {
      var raw = localStorage.getItem('manhwaocr-settings');
      if (!raw) return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
      var s = JSON.parse(raw);
      var merged = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
      Object.keys(s).forEach(function (k) { merged[k] = s[k]; });
      merged.labels = Object.assign({}, DEFAULT_SETTINGS.labels, s.labels || {});
      return merged;
    } catch (e) {
      return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
  }
  function saveSettings() {
    try { localStorage.setItem('manhwaocr-settings', JSON.stringify(settings)); } catch (e) { /* private mode */ }
  }

  function bindSettingsUI() {
    $('langSel').value = settings.lang;
    $('dirSel').value = settings.dir;
    $('sensSel').value = settings.sensitivity;
    $('deepScanChk').checked = settings.deepScan;
    $('darkChk').checked = settings.detectDark;
    $('looseChk').checked = settings.includeLoose;
    $('outlinesChk').checked = settings.outlines;
    $('templateInput').value = settings.template;

    $('langSel').addEventListener('change', function () { settings.lang = this.value; saveSettings(); });
    $('dirSel').addEventListener('change', function () { settings.dir = this.value; saveSettings(); renumberPins(); });
    $('sensSel').addEventListener('change', function () { settings.sensitivity = this.value; saveSettings(); });
    $('deepScanChk').addEventListener('change', function () { settings.deepScan = this.checked; saveSettings(); });
    $('darkChk').addEventListener('change', function () { settings.detectDark = this.checked; saveSettings(); });
    $('looseChk').addEventListener('change', function () { settings.includeLoose = this.checked; saveSettings(); });
    $('outlinesChk').addEventListener('change', function () {
      settings.outlines = this.checked; saveSettings();
      state.sheets.forEach(function (sh) {
        sh.outlinesSvg.style.display = settings.outlines ? '' : 'none';
      });
    });

    $('templateInput').addEventListener('input', function () {
      settings.template = this.value; saveSettings(); updateTemplatePreview();
    });
    Array.prototype.forEach.call(document.querySelectorAll('#tokenChips button'), function (b) {
      b.addEventListener('click', function () {
        var ta = $('templateInput');
        var pos = ta.selectionStart || ta.value.length;
        ta.value = ta.value.slice(0, pos) + b.dataset.token + ta.value.slice(ta.selectionEnd || pos);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = pos + b.dataset.token.length;
        settings.template = ta.value; saveSettings(); updateTemplatePreview();
      });
    });

    // labels editor
    var grid = $('labelsGrid');
    grid.innerHTML = '';
    APP_TYPES.forEach(function (t) {
      var chip = el('div', 'label-chip');
      var dot = el('span', 'dot');
      dot.style.background = TYPE_COLOR_HEX[t];
      var input = el('input');
      input.type = 'text';
      input.value = settings.labels[t];
      input.title = 'Label used for ' + t + ' bubbles';
      input.addEventListener('input', function () {
        settings.labels[t] = this.value; saveSettings(); updateTemplatePreview();
      });
      chip.appendChild(dot); chip.appendChild(input);
      grid.appendChild(chip);
    });

    // legend
    var lg = $('legend');
    lg.innerHTML = '';
    APP_TYPES.forEach(function (t) {
      var s = el('span');
      var i = el('i'); i.style.background = TYPE_COLOR_HEX[t];
      s.appendChild(i);
      s.appendChild(document.createTextNode(settings.labels[t]));
      s.dataset.type = t;
      lg.appendChild(s);
    });

    updateTemplatePreview();
  }

  function updateTemplatePreview() {
    var sample = { pin: 12, index: 12, page: 3, type: 'THOUGHT', text: 'He seems familiar somehow…' };
    var out = Exporters.applyTemplate(settings.template, sample, settings) || '(empty)';
    $('tplPreview').textContent = out.split('\n')[0].slice(0, 200);
    // refresh legend labels too
    Array.prototype.forEach.call($('legend').children, function (s) {
      var t = s.dataset.type;
      s.lastChild.textContent = settings.labels[t];
    });
  }

  /* ---------------- script loading ---------------- */

  var loadedScripts = {};
  function loadScript(url) {
    if (loadedScripts[url]) return loadedScripts[url];
    loadedScripts[url] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = url;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('Failed to load ' + url)); };
      document.head.appendChild(s);
    });
    return loadedScripts[url];
  }

  /* ---------------- OCR worker ---------------- */

  function getWorker() {
    if (ocrWorker && ocrWorkerLang === settings.lang) return Promise.resolve(ocrWorker);
    var p = ocrWorker ? ocrWorker.terminate() : Promise.resolve();
    return p.then(function () {
      return loadScript(CDN.tesseract);
    }).then(function () {
      setStatus('Loading OCR engine (' + settings.lang + ')…', true, null);
      return Tesseract.createWorker(settings.lang, 1, {
        logger: function (m) {
          if (m && m.status === 'recognizing text' && m.progress != null) {
            workerProgress = m.progress;
          }
        }
      });
    }).then(function (w) {
      ocrWorker = w; ocrWorkerLang = settings.lang;
      return w.setParameters({ tessedit_pageseg_mode: '3' }); // auto layout — finds text inside bordered boxes that sparse mode misses
    }).then(function () { return ocrWorker; });
  }
  var workerProgress = 0;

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
      else { setStatus('Done — ' + state.entries.length + ' pins', false); toast('Finished: ' + state.entries.length + ' bubbles found.', 'success'); }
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
        // draw the <img> once to a canvas we control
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
    return loadScript(CDN.pdfjs).then(function () {
      pdfjsLib.GlobalWorkerOptions.workerSrc = CDN.pdfjsWorker;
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
      var opts = Object.assign({ detectDark: settings.detectDark }, SENSITIVITY[settings.sensitivity] || SENSITIVITY.normal);
      var t0 = performance.now();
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

      // build entries for detected bubbles
      det.bubbles.forEach(function (b) {
        state.entries.push({
          id: state.nextId++, sheetId: sheet.id, page: pageNum,
          pin: 0, // assigned later in reading order
          type: b.type, confidence: b.confidence, dark: !!b.dark, manual: false,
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
      // ---- 4. deep scan bubbles that ended up empty
      if (settings.deepScan) return deepScan(sheet);
    }).then(function () {
      if (state.cancelFlag) return;
      // ---- 5. loose text (SFX / signs)
      if (settings.includeLoose) collectLooseText(sheet);
      // ---- 6. reading order + pins + render
      renumberPins();
      renderSheetContent(sheet);
      renderResults();
      updateStats();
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
  // A "word" made only of brackets and symbols is almost always the
  // OCR engine reading a bubble border or artwork strokes — not text.
  function hasLetterOrDigit(t) { return LETTER_RE.test(t); }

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
    var entries = state.entries.filter(function (e) { return e.sheetId === sheet.id && !e.manual && e.type !== 'SFX'; });
    if (!entries.length) return;
    var entryByIdx = entries; // parallel to det.bubbles
    (sheet.words || []).forEach(function (w) {
      var idx = wordBubbleIndex(sheet, w);
      if (idx >= 0 && entryByIdx[idx]) entryByIdx[idx].words.push(w);
      else w.loose = true;
    });
    entries.forEach(function (e) { e.text = wordsToText(e.words); });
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
    var empties = state.entries.filter(function (e) {
      return e.sheetId === sheet.id && !e.manual && !e.text;
    });
    if (!empties.length) return Promise.resolve();
    return getWorker().then(function (worker) {
      return worker.setParameters({ tessedit_pageseg_mode: '6' }).then(function () { return worker; });
    }).then(function (worker) {
      var chain = Promise.resolve();
      empties.forEach(function (e, i) {
        chain = chain.then(function () {
          if (state.cancelFlag) return;
          setStatus('Page ' + sheet.page + ': deep scan ' + (i + 1) + '/' + empties.length + '…', true, i / empties.length);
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
            var t = (res.data.text || '').replace(/\s+\n/g, '\n').trim();
            if (t && hasLetterOrDigit(t)) e.text = t;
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

  /* ---------------- loose text (SFX / signs) ---------------- */

  function collectLooseText(sheet) {
    var loose = (sheet.words || []).filter(function (w) { return w.loose; });
    if (!loose.length) return;
    // cluster words by proximity into pseudo-entries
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
      var text = wordsToText(c.words);
      if (!text || text.length < 2) return;
      state.entries.push({
        id: state.nextId++, sheetId: sheet.id, page: sheet.page, pin: 0,
        type: 'SFX', confidence: 0.5, dark: false, manual: false,
        x: c.x0 / sheet.width, y: c.y0 / sheet.height,
        w: (c.x1 - c.x0) / sheet.width, h: (c.y1 - c.y0) / sheet.height,
        cx: (c.x0 + c.x1) / 2 / sheet.width, cy: (c.y0 + c.y1) / 2 / sheet.height,
        polygon: null, text: text
      });
    });
  }

  /* ---------------- reading order & pins ---------------- */

  function renumberPins() {
    var pin = 1;
    state.sheets.forEach(function (sheet) {
      var es = state.entries.filter(function (e) { return e.sheetId === sheet.id; });
      // vertical bands: bubbles whose vertical ranges overlap form a band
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
          e.pin = pin++;
          updateEntryPinNumber(e);
        });
      });
    });
    $('pinCount').textContent = String(pin - 1);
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

    // manual pin placement
    wrap.addEventListener('click', function (ev) {
      if (!wrap.classList.contains('adding')) return;
      var rect = wrap.getBoundingClientRect();
      var cx = (ev.clientX - rect.left) / rect.width;
      var cy = (ev.clientY - rect.top) / rect.height;
      if (cx < 0 || cx > 1 || cy < 0 || cy > 1) return;
      state.entries.push({
        id: state.nextId++, sheetId: sheet.id, page: sheet.page, pin: 0,
        type: 'UNKNOWN', confidence: 1, dark: false, manual: true,
        x: Math.max(0, cx - 0.05), y: Math.max(0, cy - 0.03),
        w: 0.1, h: 0.06, cx: cx, cy: cy, polygon: null, text: ''
      });
      toggleAddPin(false);
      renumberPins();
      renderSheetContent(sheet);
      renderResults();
      updateStats();
    });
  }

  function renderSheetContent(sheet) {
    var entries = state.entries.filter(function (e) { return e.sheetId === sheet.id; });
    // pins
    sheet.pinsLayer.innerHTML = '';
    entries.forEach(function (e) {
      var p = el('button', 'pin ' + (TYPE_CSS[e.type] || 't-unknown'));
      p.type = 'button';
      p.style.left = (e.cx * 100) + '%';
      p.style.top = (e.cy * 100) + '%';
      p.appendChild(el('span', null, String(e.pin)));
      p.title = '#' + e.pin + ' ' + settings.labels[e.type];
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
      var poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      var pts = e.polygon.map(function (pt) {
        return (pt[0] * 1000).toFixed(1) + ',' + (pt[1] * 1000).toFixed(1);
      }).join(' ');
      poly.setAttribute('points', pts);
      poly.setAttribute('stroke', TYPE_COLOR_HEX[e.type] || '#98a2b3');
      poly.dataset.entryId = String(e.id);
      sheet.outlinesSvg.appendChild(poly);
    });
  }

  function updateEntryPinNumber(e) {
    if (e.pinEl && e.pinEl.firstChild) e.pinEl.firstChild.textContent = String(e.pin);
    if (e.headPinEl) e.headPinEl.textContent = String(e.pin);
  }

  /* ---------------- UI: results list ---------------- */

  function renderResults() {
    var box = $('results');
    box.innerHTML = '';
    var entries = state.entries.slice().sort(function (a, b) { return a.pin - b.pin; });
    if (!entries.length) {
      box.appendChild(el('p', 'dim padded', 'Detected bubbles will appear here, one pin per bubble.'));
      return;
    }
    entries.forEach(function (e) {
      var card = el('div', 'entry ' + (TYPE_CSS[e.type] || 't-unknown'));
      card.dataset.entryId = String(e.id);

      var head = el('div', 'entry-head');
      var pinBadge = el('span', 'entry-pin', String(e.pin));
      var sel = document.createElement('select');
      sel.className = 'entry-type';
      APP_TYPES.forEach(function (t) {
        var o = document.createElement('option');
        o.value = t;
        o.textContent = settings.labels[t] || t;
        if (t === e.type) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener('change', function () {
        e.type = this.value;
        e.manual = true;
        card.className = 'entry ' + (TYPE_CSS[e.type] || 't-unknown');
        if (e.pinEl) e.pinEl.className = 'pin ' + (TYPE_CSS[e.type] || 't-unknown');
        renderSheetContent(findSheet(e.sheetId));
        updateStats();
      });
      var conf = el('span', 'entry-conf', e.manual ? 'manual' : Math.round(e.confidence * 100) + '%');
      var del = el('button', 'entry-del', '✕');
      del.type = 'button';
      del.title = 'Remove this pin';
      del.addEventListener('click', function () { deleteEntry(e.id); });

      head.appendChild(pinBadge); head.appendChild(sel); head.appendChild(conf); head.appendChild(del);

      var ta = document.createElement('textarea');
      ta.rows = Math.max(2, Math.min(8, (e.text || '').split('\n').length + 1));
      ta.value = e.text || '';
      ta.placeholder = '(no text detected — type here)';
      ta.addEventListener('input', function () { e.text = this.value; });

      var foot = el('div', 'entry-foot');
      foot.appendChild(el('span', null, 'page ' + e.page));
      if (e.dark) foot.appendChild(el('span', 'flag', 'black bubble'));
      if (e.manual && e.type === 'UNKNOWN') foot.appendChild(el('span', 'flag', 'manual pin'));

      card.appendChild(head); card.appendChild(ta); card.appendChild(foot);
      card.addEventListener('mouseenter', function () {
        if (e.pinEl) e.pinEl.classList.add('active');
      });
      card.addEventListener('mouseleave', function () {
        if (e.pinEl) e.pinEl.classList.remove('active');
      });
      box.appendChild(card);
      e.headPinEl = pinBadge;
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
    renumberPins();
    renderResults();
    updateStats();
  }

  function updateStats() {
    var counts = {};
    state.entries.forEach(function (e) { counts[e.type] = (counts[e.type] || 0) + 1; });
    var parts = [];
    APP_TYPES.forEach(function (t) {
      if (counts[t]) parts.push(counts[t] + ' ' + (settings.labels[t] || t).toLowerCase());
    });
    $('bubbleStats').textContent = parts.length
      ? state.entries.length + ' bubbles — ' + parts.join(' · ')
      : '';
  }

  /* ---------------- add-pin mode ---------------- */

  var addingPin = false;
  function toggleAddPin(force) {
    addingPin = force != null ? force : !addingPin;
    $('addPinBtn').classList.toggle('primary', addingPin);
    state.sheets.forEach(function (s) { s.sheetEl.classList.toggle('adding', addingPin); });
    if (addingPin) toast('Click anywhere on the preview to place a pin.');
  }

  /* ---------------- exports ---------------- */

  function exportState() {
    return {
      fileName: state.fileName,
      entries: state.entries.map(function (e) {
        return {
          pin: e.pin, index: e.pin, page: e.page, type: e.type,
          label: settings.labels[e.type], confidence: e.confidence,
          dark: e.dark, manual: e.manual,
          x: e.x, y: e.y, w: e.w, h: e.h, text: e.text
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
      Exporters.copyText(Exporters.toText(exportState(), settings).replace(/\n$/, '')).then(function (ok) {
        toast(ok ? 'Copied to clipboard.' : 'Copy failed — try the .txt download.', ok ? 'success' : 'error');
      });
    });
    $('dlTxtBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.download(new Blob([Exporters.toText(exportState(), settings)], { type: 'text/plain;charset=utf-8' }),
        Exporters.baseName(state.fileName) + '-ocr.txt');
    });
    $('dlJsonBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.download(new Blob([Exporters.toJson(exportState())], { type: 'application/json' }),
        Exporters.baseName(state.fileName) + '-ocr.json');
    });
    $('dlMdBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.download(new Blob([Exporters.toMarkdown(exportState(), settings)], { type: 'text/markdown' }),
        Exporters.baseName(state.fileName) + '-ocr.md');
    });
    $('dlCsvBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      Exporters.download(new Blob([Exporters.toCsv(exportState(), settings)], { type: 'text/csv' }),
        Exporters.baseName(state.fileName) + '-ocr.csv');
    });
    $('dlDocxBtn').addEventListener('click', function () {
      if (!guardExport()) return;
      setStatus('Building Word document…', true, null);
      loadScript(CDN.docx).then(function () {
        return Exporters.toDocxBlob(exportState(), settings, window.docx);
      }).then(function (blob) {
        setStatus('Done', false);
        Exporters.download(blob, Exporters.baseName(state.fileName) + '-ocr.docx');
        toast('Word document downloaded.', 'success');
      }).catch(function (err) {
        console.warn(err);
        // offline fallback: Word opens this HTML-flavoured .doc fine
        Exporters.download(Exporters.toWordHtmlBlob(exportState(), settings),
          Exporters.baseName(state.fileName) + '-ocr.doc');
        setStatus('Done', false);
        toast('DOCX library unavailable — saved a Word-compatible .doc instead.');
      });
    });
  }

  /* ---------------- clear / cancel ---------------- */

  function clearAll() {
    if (state.running) { toast('Cancel processing first.'); return; }
    state.sheets.forEach(function (s) { URL.revokeObjectURL(s.previewUrl); });
    state.sheets = []; state.entries = []; state.nextPin = 1; state.fileName = '';
    if (ocrWorker) { ocrWorker.terminate(); ocrWorker = null; ocrWorkerLang = null; }
    $('sheets').innerHTML = '';
    $('emptyState').classList.remove('hidden');
    renderResults();
    updateStats();
    $('pinCount').textContent = '0';
    setStatus('Ready', false);
  }

  /* ---------------- init ---------------- */

  function init() {
    bindSettingsUI();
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

    $('cancelBtn').addEventListener('click', function () { state.cancelFlag = true; });
    $('clearBtn').addEventListener('click', clearAll);
    $('addPinBtn').addEventListener('click', function () { toggleAddPin(); });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        if (state.running) state.cancelFlag = true;
        if (addingPin) toggleAddPin(false);
      }
    });

    setStatus('Ready', false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // debug / power-user handle
  window.__manhwaOcr = { state: state, settings: settings };
})();
