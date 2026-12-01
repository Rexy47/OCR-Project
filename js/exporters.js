/* ============================================================
 * exporters.js — structured output & download helpers
 * ------------------------------------------------------------
 * TXT   : fully template-driven (the "exact format" the user
 *         defines), tokens {pin} {index} {page} {type} {TYPE}
 *         {label} {text} {newline}
 * JSON  : complete structured dump (geometry + types + text)
 * MD    : readable Markdown
 * CSV   : spreadsheet-friendly
 * DOCX  : real Word document via the docx UMD build (loaded
 *         on demand); falls back to a Word-compatible .doc
 *         HTML file when the CDN is unavailable
 * ============================================================ */
(function (global) {
  'use strict';

  var TYPE_COLORS = {
    SPEECH: '4DA3FF',
    THOUGHT: 'B07CFF',
    SHOUT: 'FF5C6C',
    WHISPER: 'FFD166',
    NARRATION: '3DDC97',
    SFX: 'FF9F5C',
    UNKNOWN: '98A2B3'
  };

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function escCsv(s) {
    s = String(s == null ? '' : s);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  // Flatten the app state into an ordered list of output entries.
  // state = { fileName, entries: [{pin, index, page, type, text, ...}] }
  function orderedEntries(state) {
    return (state.entries || []).slice().sort(function (a, b) {
      return a.pin - b.pin;
    });
  }

  function labelFor(e, settings) {
    var labels = (settings && settings.labels) || {};
    return labels[e.type] != null && labels[e.type] !== '' ? labels[e.type] : e.type;
  }

  // Apply the user's template to one entry — the "exact format" rule.
  function applyTemplate(tpl, e, settings) {
    var line = String(tpl == null ? '' : tpl);
    return line.replace(/\{(pin|index|page|type|TYPE|typeLower|label|text|newline)\}/g, function (m, k) {
      switch (k) {
        case 'pin': return String(e.pin);
        case 'index': return String(e.index);
        case 'page': return String(e.page);
        case 'type': return e.type;
        case 'TYPE': return String(e.type).toUpperCase();
        case 'typeLower': return String(e.type).toLowerCase();
        case 'label': return labelFor(e, settings);
        case 'text': return e.text || '';
        case 'newline': return '\n';
      }
      return m;
    });
  }

  function toText(state, settings) {
    return orderedEntries(state).map(function (e) {
      return applyTemplate(settings.template, e, settings);
    }).join('\n') + '\n';
  }

  function toJson(state) {
    var es = orderedEntries(state);
    var pages = {};
    es.forEach(function (e) {
      if (!pages[e.page]) pages[e.page] = [];
      pages[e.page].push({
        pin: e.pin,
        type: e.type,
        label: e.label || null,
        confidence: e.confidence != null ? +e.confidence.toFixed(3) : null,
        dark: !!e.dark,
        manual: !!e.manual,
        bbox: {
          x: +e.x.toFixed(4), y: +e.y.toFixed(4),
          w: +e.w.toFixed(4), h: +e.h.toFixed(4)
        },
        text: e.text || ''
      });
    });
    var out = {
      tool: 'Manhwa OCR',
      source: state.fileName || null,
      exportedAt: new Date().toISOString(),
      bubbleCount: es.length,
      pages: []
    };
    Object.keys(pages).map(Number).sort(function (a, b) { return a - b; }).forEach(function (p) {
      out.pages.push({ page: p, bubbles: pages[p] });
    });
    return JSON.stringify(out, null, 2);
  }

  function toMarkdown(state, settings) {
    var es = orderedEntries(state);
    var lines = ['# Manhwa OCR — ' + (state.fileName || 'transcript'), ''];
    var lastPage = null;
    es.forEach(function (e) {
      if (e.page !== lastPage) {
        lines.push('## Page ' + e.page, '');
        lastPage = e.page;
      }
      lines.push('**[' + e.pin + ' · ' + labelFor(e, settings) + ']** ' + (e.text || '*(no text detected)*'));
      lines.push('');
    });
    return lines.join('\n');
  }

  function toCsv(state, settings) {
    var es = orderedEntries(state);
    var rows = [['pin', 'page', 'type', 'label', 'text'].join(',')];
    es.forEach(function (e) {
      rows.push([e.pin, e.page, e.type, escCsv(labelFor(e, settings)), escCsv(e.text || '')].join(','));
    });
    return rows.join('\r\n') + '\r\n';
  }

  // ---- DOCX (real Word file) ----
  function toDocxBlob(state, settings, docxLib) {
    var d = docxLib;
    var children = [];
    var es = orderedEntries(state);
    var title = 'Manhwa OCR — ' + (state.fileName || 'transcript');
    children.push(new d.Paragraph({
      text: title,
      heading: d.HeadingLevel.HEADING_1
    }));
    children.push(new d.Paragraph({
      children: [new d.TextRun({
        text: new Date().toLocaleString() + ' · ' + es.length + ' bubbles',
        color: '888888', size: 18, italics: true
      })]
    }));

    var lastPage = null;
    es.forEach(function (e) {
      if (e.page !== lastPage) {
        if (lastPage !== null) {
          children.push(new d.Paragraph({ children: [new d.PageBreak()] }));
        }
        children.push(new d.Paragraph({
          text: 'Page ' + e.page,
          heading: d.HeadingLevel.HEADING_2
        }));
        lastPage = e.page;
      }
      children.push(new d.Paragraph({
        children: [
          new d.TextRun({
            text: '[' + e.pin + ' · ' + labelFor(e, settings) + ']  ',
            bold: true,
            color: TYPE_COLORS[e.type] || '888888'
          }),
          new d.TextRun({ text: e.text || '(no text detected)' })
        ],
        spacing: { after: 140 }
      }));
    });

    var doc = new d.Document({
      creator: 'Manhwa OCR',
      title: title,
      sections: [{ children: children }]
    });
    return d.Packer.toBlob(doc);
  }

  // ---- fallback: Word-compatible HTML saved as .doc ----
  function toWordHtmlBlob(state, settings) {
    var es = orderedEntries(state);
    var h = ['<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><title>Manhwa OCR</title></head><body>'];
    h.push('<h1>' + escHtml(state.fileName || 'transcript') + '</h1>');
    var lastPage = null;
    es.forEach(function (e) {
      if (e.page !== lastPage) {
        h.push('<h2>Page ' + e.page + '</h2>');
        lastPage = e.page;
      }
      var color = '#' + (TYPE_COLORS[e.type] || '888888');
      h.push('<p><b style="color:' + color + '">[' + e.pin + ' · ' + escHtml(labelFor(e, settings)) + ']</b> ' +
             escHtml(e.text || '(no text detected)') + '</p>');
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
    return (name || 'manhwa-ocr').replace(/\.[^.]+$/, '').replace(/[^\w\-가-힣ㄱ-ㅎㅏ-ㅣぁ-んァ-ヶ一-龯a-zA-Z0-9 _-]/g, '_').slice(0, 60) || 'manhwa-ocr';
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // fallback for non-secure contexts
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
    applyTemplate: applyTemplate,
    toText: toText,
    toJson: toJson,
    toMarkdown: toMarkdown,
    toCsv: toCsv,
    toDocxBlob: toDocxBlob,
    toWordHtmlBlob: toWordHtmlBlob,
    download: download,
    copyText: copyText,
    baseName: baseName,
    TYPE_COLORS: TYPE_COLORS,
    labelFor: labelFor,
    orderedEntries: orderedEntries
  };
})(typeof self !== 'undefined' ? self : globalThis);
