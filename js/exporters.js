/* ============================================================
 * exporters.js — MARKER:TEXT script output & download helpers
 * ------------------------------------------------------------
 * Script format (matches the official OCR format sheet):
 *   Page N
 *   “”:dialogue   ():thought    ::scream     []:narration
 *   //:connector  OT:outer      ST:side
 *   (phone / system text = normal dialogue “”)
 * one line per block, blank line between pages. Markers come from
 * the app's editable tag table (state.tags) or a block's custom
 * marker (entry.sym) — nothing is hardcoded here.
 * DOCX : real Word document via the docx UMD build (loaded on
 *       demand); falls back to a Word-compatible .doc HTML file
 *       when the CDN is unavailable.
 * ============================================================ */
(function (global) {
  'use strict';

  // A symbol that already ends with ":" is used verbatim ("::"
  // stays exactly two colons); anything else gains one.
  function prefixForSym(sym) {
    sym = String(sym == null ? '' : sym).trim();
    if (!sym) return ':';
    return /:$/.test(sym) ? sym : sym + ':';
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function orderedEntries(state) {
    return (state.entries || []).slice().sort(function (a, b) {
      return (a.num || 0) - (b.num || 0);
    });
  }

  // A block's text may contain line breaks from the OCR grouping;
  // the script wants one flowing line per block.
  function flatten(text) {
    return String(text == null ? '' : text)
      .replace(/\r/g, '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/ {2,}/g, ' ')
      .trim();
  }

  function lineFor(e) {
    return prefixForSym(e.sym) + flatten(e.text);
  }

  // The main deliverable: the SYMBOL:TEXT script with Page N
  // headers and a blank line between pages.
  function toScript(state) {
    var lines = [], lastPage = null;
    orderedEntries(state).forEach(function (e) {
      if (!flatten(e.text)) return;
      if (e.page !== lastPage) {
        if (lastPage != null) lines.push('');
        lines.push('Page ' + e.page);
        lastPage = e.page;
      }
      lines.push(lineFor(e));
    });
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  function tagColor(state, tag) {
    var t = state.tags && state.tags[tag];
    return t && t.color ? t.color.replace('#', '').toUpperCase() : '4DA3FF';
  }

  // ---- DOCX (real Word file) ----
  function toDocxBlob(state, docxLib) {
    var d = docxLib;
    var es = orderedEntries(state).filter(function (e) { return flatten(e.text); });
    var title = 'Manhwa OCR — ' + (state.fileName || 'transcript');
    var children = [
      new d.Paragraph({ text: title, heading: d.HeadingLevel.HEADING_1 }),
      new d.Paragraph({
        children: [new d.TextRun({
          text: new Date().toLocaleString() + ' · ' + es.length + ' blocks',
          color: '888888', size: 18, italics: true
        })]
      })
    ];
    var lastPage = null;
    es.forEach(function (e) {
      if (e.page !== lastPage) {
        children.push(new d.Paragraph({
          text: 'Page ' + e.page,
          heading: d.HeadingLevel.HEADING_2
        }));
        lastPage = e.page;
      }
      children.push(new d.Paragraph({
        children: [
          new d.TextRun({
            text: prefixForSym(e.sym),
            bold: true,
            color: tagColor(state, e.tag)
          }),
          new d.TextRun({ text: flatten(e.text) })
        ],
        spacing: { after: 120 }
      }));
    });
    var doc = new d.Document({
      creator: 'Manhwa OCR Studio',
      title: title,
      sections: [{ children: children }]
    });
    return d.Packer.toBlob(doc);
  }

  // ---- fallback: Word-compatible HTML saved as .doc ----
  function toWordHtmlBlob(state) {
    var es = orderedEntries(state).filter(function (e) { return flatten(e.text); });
    var h = ['<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>Manhwa OCR</title></head><body>'];
    h.push('<h1>' + escHtml(state.fileName || 'transcript') + '</h1>');
    var lastPage = null;
    es.forEach(function (e) {
      if (e.page !== lastPage) {
        h.push('<h2>Page ' + e.page + '</h2>');
        lastPage = e.page;
      }
      var color = '#' + tagColor(state, e.tag);
      h.push('<p><b style="color:' + color + '">' + escHtml(prefixForSym(e.sym)) + '</b> ' +
             escHtml(flatten(e.text)) + '</p>');
    });
    h.push('</body></html>');
    return new Blob([h.join('\n')], { type: 'application/msword' });
  }

  function download(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      a.remove();
    }, 1500);
  }

  function baseName(name) {
    return (name || 'manhwa-ocr').replace(/\.[^.]+$/, '')
      .replace(/[^\w\-가-힣ㄱ-ㅎㅏ-ㅣぁ-んァ-ヶ一-龯a-zA-Z0-9 _-]/g, '_')
      .slice(0, 60) || 'manhwa-ocr';
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  global.Exporters = {
    prefixForSym: prefixForSym,
    flatten: flatten,
    lineFor: lineFor,
    toScript: toScript,
    toDocxBlob: toDocxBlob,
    toWordHtmlBlob: toWordHtmlBlob,
    download: download,
    copyText: copyText,
    baseName: baseName,
    orderedEntries: orderedEntries
  };
})(typeof self !== 'undefined' ? self : globalThis);
if (typeof module !== 'undefined' && module.exports) module.exports = global.Exporters;
