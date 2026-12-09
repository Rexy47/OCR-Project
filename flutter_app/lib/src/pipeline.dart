// pipeline.dart — the per-sheet OCR pipeline (port of js/app.js).
//
//   1. bubble detection on a downscaled copy (≤ 8 MP) in a background
//      isolate
//   2. OCR in vertical tiles at native resolution, word boxes mapped
//      back into bubbles through the detection label mask
//   3. deep scan: per-bubble re-OCR on a masked, upscaled crop (dark
//      bubbles inverted, border ring erased)
//   4. loose words (outside bubbles) clustered into OT / ST blocks
//   5. text cleanup + garbage filtering, reading order, numbering
import 'dart:async';
import 'dart:io';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'bubbles.dart';
import 'model.dart';
import 'ocr_engine.dart';

const double maxDetPixels = 8e6;
const int tileHeight = 1400;
const int tileOverlap = 130;
const int ocrMaxWidth = 1400;

class IdGen {
  int _next = 1;
  int take() => _next++;
}

class OcrPipeline {
  final OcrEngine engine;
  final AppSettings settings;
  final void Function(String message, double? fraction) onStatus;
  final bool Function() isCancelled;
  final IdGen ids;

  bool _langReady = false;
  Directory? _workDir;

  OcrPipeline({
    required this.engine,
    required this.settings,
    required this.onStatus,
    required this.isCancelled,
    required this.ids,
  });

  Future<Directory> _getWorkDir() async {
    if (_workDir != null) return _workDir!;
    final tmp = await getTemporaryDirectory();
    final d = Directory(p.join(tmp.path, 'manhwa_ocr', 'work'));
    await d.create(recursive: true);
    _workDir = d;
    return d;
  }

  // ------------------------------------------------------------ decode

  Future<ui.Image> _decode(String path) async {
    final bytes = await File(path).readAsBytes();
    final codec = await ui.instantiateImageCodec(bytes);
    final frame = await codec.getNextFrame();
    try {
      codec.dispose();
    } catch (_) {}
    return frame.image;
  }

  /// Draw a region of [src] into a dw×dh bitmap with optional
  /// inversion and an interior polygon mask (kept region inset 0.90
  /// toward its centroid so the inked border ring is erased).
  Future<File> _renderCrop(
    ui.Image src,
    int sx, int sy, int sw, int sh,
    int dw, int dh, {
    bool invert = false,
    List<List<double>>? keepPolygon,
  }) async {
    final recorder = ui.PictureRecorder();
    final canvas = ui.Canvas(recorder);
    final paint = ui.Paint()
      ..filterQuality = ui.FilterQuality.high
      ..isAntiAlias = true;
    if (invert) {
      paint.colorFilter = const ui.ColorFilter.matrix(<double>[
        -1, 0, 0, 0, 255, //
        0, -1, 0, 0, 255, //
        0, 0, -1, 0, 255, //
        0, 0, 0, 1, 0, //
      ]);
    }
    canvas.drawImageRect(
      src,
      ui.Rect.fromLTWH(sx.toDouble(), sy.toDouble(), sw.toDouble(), sh.toDouble()),
      ui.Rect.fromLTWH(0, 0, dw.toDouble(), dh.toDouble()),
      paint,
    );
    if (keepPolygon != null && keepPolygon.length >= 3) {
      // inset toward the polygon centroid by 0.90
      var cx = 0.0, cy = 0.0;
      for (final pt in keepPolygon) {
        cx += pt[0];
        cy += pt[1];
      }
      cx /= keepPolygon.length;
      cy /= keepPolygon.length;
      const inset = 0.90;
      final path = ui.Path();
      path.moveTo(cx + (keepPolygon[0][0] - cx) * inset,
          cy + (keepPolygon[0][1] - cy) * inset);
      for (var i = 1; i < keepPolygon.length; i++) {
        path.lineTo(cx + (keepPolygon[i][0] - cx) * inset,
            cy + (keepPolygon[i][1] - cy) * inset);
      }
      path.close();
      canvas.drawPath(
        path,
        ui.Paint()
          ..blendMode = ui.BlendMode.dstIn
          ..color = const ui.Color(0xFFFFFFFF),
      );
      canvas.drawRect(
        ui.Rect.fromLTWH(0, 0, dw.toDouble(), dh.toDouble()),
        ui.Paint()
          ..blendMode = ui.BlendMode.dstOver
          ..color = const ui.Color(0xFFFFFFFF),
      );
    }
    final pic = recorder.endRecording();
    final img = await pic.toImage(dw, dh);
    final data = await img.toByteData(format: ui.ImageByteFormat.png);
    img.dispose();
    pic.dispose();
    final dir = await _getWorkDir();
    final f = File(p.join(dir.path, 'c-${DateTime.now().microsecondsSinceEpoch}-${ids.take()}.png'));
    await f.writeAsBytes(data!.buffer.asUint8List(), flush: true);
    return f;
  }

  Future<ui.Image> _downscale(ui.Image src, int dw, int dh) async {
    final recorder = ui.PictureRecorder();
    final canvas = ui.Canvas(recorder);
    canvas.drawImageRect(
      src,
      ui.Rect.fromLTWH(0, 0, src.width.toDouble(), src.height.toDouble()),
      ui.Rect.fromLTWH(0, 0, dw.toDouble(), dh.toDouble()),
      ui.Paint()..filterQuality = ui.FilterQuality.high,
    );
    final pic = recorder.endRecording();
    final img = await pic.toImage(dw, dh);
    pic.dispose();
    return img;
  }

  // ------------------------------------------------------------ pipeline

  Future<void> processImageFile({
    required String path,
    required List<Sheet> sheets,
    required List<Entry> entries,
    int? pdfPage,
  }) async {
    if (isCancelled()) return;
    final pageNum = sheets.length + 1;
    onStatus(
      pdfPage == null
          ? 'Decoding image (page $pageNum)…'
          : 'Decoding PDF page $pdfPage…',
      null,
    );
    final source = await _decode(path);
    try {
      await processSheet(
        source: source,
        sourcePath: path,
        pageNum: pageNum,
        pdfPage: pdfPage,
        sheets: sheets,
        entries: entries,
      );
    } finally {
      source.dispose();
    }
  }

  Future<void> processSheet({
    required ui.Image source,
    required String sourcePath,
    required int pageNum,
    required int? pdfPage,
    required List<Sheet> sheets,
    required List<Entry> entries,
  }) async {
    final W = source.width;
    final H = source.height;
    final sheet = Sheet(
      id: ids.take(),
      page: pageNum,
      pdfPage: pdfPage,
      width: W,
      height: H,
      sourcePath: sourcePath,
    );
    sheets.add(sheet);

    // ---- 1. detection at reduced resolution (isolate)
    onStatus('Page $pageNum: detecting bubbles…', null);
    final detScale = math.min(1.0, math.sqrt(maxDetPixels / (W * H)));
    final dw = math.max(1, (W * detScale).round());
    final dh = math.max(1, (H * detScale).round());
    final detImg = await _downscale(source, dw, dh);
    final rgba = await detImg.toByteData(format: ui.ImageByteFormat.rawRgba);
    detImg.dispose();
    final pixels = rgba!.buffer.asUint8List();
    final sens = AppSettings.sensitivityTable[settings.sensitivity] ??
        AppSettings.sensitivityTable['normal']!;
    final opts = DetectOptions(minArea: sens[0], chromaMax: sens[1]);
    final det = await Isolate.run(() => detectBubbles(
          PixelImage(pixels, dw, dh),
          opts,
        ));
    if (isCancelled()) return;
    if (det.bubbles.isEmpty) {
      onStatus('Page $pageNum: no bubbles detected (try higher sensitivity)', null);
    }

    // build entries for detected bubbles — tag is only a smart default
    final detEntries = <Entry>[];
    for (final b in det.bubbles) {
      var baseTag = typeToTag[b.type] ?? 'NORMAL';
      var tag = baseTag;
      if (b.linkedTo != null && b.linkedTo! >= 0) {
        final up = det.bubbles[b.linkedTo!];
        if ((typeToTag[up.type] ?? 'NORMAL') == baseTag) {
          tag = 'CONNECT';
        }
      }
      final e = Entry(
        id: ids.take(),
        sheetId: sheet.id,
        page: pageNum,
        tag: tag,
        confidence: b.confidence,
        dark: b.dark,
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        cx: b.cx,
        cy: b.cy,
        polygon: b.polygon,
        labelId: b.labelId,
      );
      detEntries.add(e);
      entries.add(e);
    }

    // ---- 2. OCR tiles at native resolution
    await _ocrSheet(source, sheet, detEntries, det);

    if (isCancelled()) return;

    // ---- 3. assemble text per bubble from mapped words
    _assembleText(sheet, detEntries, det);
    // ---- 3b. split fused connector bubbles into // blocks
    _splitConnected(sheet, entries, detEntries);
    // ---- 4. deep scan
    await _deepScan(source, sheet, detEntries);
    if (isCancelled()) return;
    // ---- 5. loose text (OT / ST blocks)
    if (settings.loose) _collectLooseText(sheet, entries);
    // ---- 6. drop empty / garbage blocks
    _applyAutoHide(sheet, entries);
    // ---- 7. reading order + numbering
    renumberBlocks(sheets, entries, rtl: settings.dir == 'rtl');
    onStatus('Page $pageNum done', null);
  }

  // ------------------------------------------------------------- tiles

  Future<void> _ocrSheet(ui.Image source, Sheet sheet, List<Entry> detEntries,
      DetectionResult det) async {
    final W = sheet.width, H = sheet.height;
    final step = tileHeight - tileOverlap;
    final tiles = <_Tile>[];
    for (var y = 0; y < H; y += step) {
      final th = math.min(tileHeight, H - y);
      if (th < 36) break;
      tiles.add(_Tile(y, th));
      if (y + th >= H) break;
    }
    if (tiles.isEmpty) tiles.add(_Tile(0, H));

    if (!_langReady) {
      onStatus('Loading OCR engine (${settings.lang})…', null);
      await engine.ensureLanguage(settings.lang, onLog: (m) => onStatus(m, null));
      _langReady = true;
    }

    final allWords = <OcrWord>[];
    for (var i = 0; i < tiles.length; i++) {
      if (isCancelled()) return;
      final tile = tiles[i];
      onStatus('Page ${sheet.page}: OCR tile ${i + 1}/${tiles.length}…',
          tiles.length > 0 ? i / tiles.length : 0);
      final tw = math.min(W, ocrMaxWidth);
      final scale = tw / W;
      final dh = math.max(1, (tile.h * scale).round());
      final f = await _renderCrop(source, 0, tile.y, W, tile.h, tw, dh);
      List<OcrWordResult> res;
      try {
        res = await engine.recognizeWords(f.path, psm: 3);
      } finally {
        try {
          await f.delete();
        } catch (_) {}
      }
      for (final w in res) {
        final t = w.text.replaceAll(RegExp(r'\s+'), ' ').trim();
        if (t.isEmpty) continue;
        if (!hasLetterOrDigit(t)) continue;
        if (w.conf < 40) continue;
        allWords.add(OcrWord(
          t,
          w.conf,
          w.x / scale,
          w.y / scale + tile.y,
          (w.x + w.w) / scale,
          (w.y + w.h) / scale + tile.y,
        ));
      }
    }
    final words = _dedupeWords(allWords);
    _mapWordsToBubbles(sheet, detEntries, det, words);
  }

  // ------------------------------------------------- word → bubble map

  void _mapWordsToBubbles(Sheet sheet, List<Entry> detEntries,
      DetectionResult det, List<OcrWord> words) {
    _lastLooseWords.clear();
    final sx = det.width / sheet.width;
    final sy = det.height / sheet.height;
    for (final w in words) {
      // 4×4 probe grid across the word box with majority vote
      final counts = <int, int>{};
      for (var gx = 0; gx < 4; gx++) {
        for (var gy = 0; gy < 4; gy++) {
          final px = (w.x0 + (w.x1 - w.x0) * (gx + 0.5) / 4) * sx;
          final py = (w.y0 + (w.y1 - w.y0) * (gy + 0.5) / 4) * sy;
          final idx = bubbleAt(det, px, py);
          if (idx >= 0) counts[idx] = (counts[idx] ?? 0) + 1;
        }
      }
      var best = -1, bestN = 0;
      counts.forEach((k, v) {
        if (v > bestN) {
          bestN = v;
          best = k;
        }
      });
      if (bestN < 2) {
        // geometric fallback: smallest bubble bbox containing the centre
        final cx = (w.x0 + w.x1) / 2 / sheet.width;
        final cy = (w.y0 + w.y1) / 2 / sheet.height;
        var bestB = -1;
        var bestArea = double.infinity;
        for (var i = 0; i < det.bubbles.length; i++) {
          final b = det.bubbles[i];
          if (cx >= b.x - 0.01 &&
              cx <= b.x + b.w + 0.01 &&
              cy >= b.y - 0.01 &&
              cy <= b.y + b.h + 0.01) {
            final area = b.w * b.h;
            if (area < bestArea) {
              bestArea = area;
              bestB = i;
            }
          }
        }
        best = bestB;
      }
      if (best >= 0 && best < detEntries.length) {
        detEntries[best].words.add(w);
      } else {
        w.loose = true;
        _lastLooseWords.add(w);
      }
    }
  }

  /// tiles overlap, so words in the overlap are recognized twice: drop
  /// near-duplicates (same text + overlapping boxes).
  List<OcrWord> _dedupeWords(List<OcrWord> words) {
    final list = List<OcrWord>.from(words)
      ..sort((a, b) {
        final c = a.y0.compareTo(b.y0);
        return c != 0 ? c : a.x0.compareTo(b.x0);
      });
    final out = <OcrWord>[];
    for (final w in list) {
      var dup = false;
      for (var j = out.length - 1; j >= 0; j--) {
        final v = out[j];
        if (w.y0 - v.y1 > 14) break;
        if (v.text != w.text) continue;
        final ix = math.max(0.0, math.min(w.x1, v.x1) - math.max(w.x0, v.x0));
        final iy = math.max(0.0, math.min(w.y1, v.y1) - math.max(w.y0, v.y0));
        if (ix > 0 && iy > 0) {
          final inter = ix * iy;
          final a1 = (w.x1 - w.x0) * (w.y1 - w.y0);
          final a2 = (v.x1 - v.x0) * (v.y1 - v.y0);
          if (inter / math.min(a1, a2) > 0.4) {
            dup = true;
            break;
          }
        }
      }
      if (!dup) out.add(w);
    }
    return out;
  }

  // ------------------------------------------------------------ assemble

  void _assembleText(Sheet sheet, List<Entry> detEntries, DetectionResult det) {
    // words were already mapped onto entries by _mapWordsToBubbles;
    // loose words (no bubble) were stashed for OT/ST clustering.
    final rtl = settings.dir == 'rtl';
    for (final e in detEntries) {
      e.text = cleanText(wordsToText(e.words, rtl: rtl));
    }
  }

  final List<OcrWord> _lastLooseWords = [];

  // ------------------------------------------------------ connector split

  void _splitConnected(Sheet sheet, List<Entry> entries, List<Entry> detEntries) {
    final rtl = settings.dir == 'rtl';
    for (final e in List<Entry>.from(detEntries)) {
      if (e.splitFrom != null) continue;
      final words = e.words;
      if (words.length < 4) continue;
      final lines = groupLinesPublic(words);
      if (lines.length < 2) continue;
      final hs = (lines.map((l) => l.bottom - l.top).toList()..sort());
      final medH = hs[hs.length ~/ 2];
      if (medH <= 0) continue;
      final span = lines.last.bottom - lines.first.top;
      // only trust the split on a genuinely tall bubble
      if (span < medH * 2.3) continue;
      // split at large vertical gaps between line groups
      final groups = <List<_Line>>[];
      var cur = <_Line>[lines[0]];
      for (var j = 1; j < lines.length; j++) {
        final gap = lines[j].top - cur[cur.length - 1].bottom;
        if (gap > medH * 1.8) {
          groups.add(cur);
          cur = [lines[j]];
        } else {
          cur.add(lines[j]);
        }
      }
      groups.add(cur);
      if (groups.length < 2) continue;

      final inserted = <Entry>[];
      for (var gi = 0; gi < groups.length; gi++) {
        final gw = <OcrWord>[];
        for (final l in groups[gi]) {
          gw.addAll(l.words);
        }
        var x0 = double.infinity, y0 = double.infinity;
        var x1 = double.negativeInfinity, y1 = double.negativeInfinity;
        for (final w in gw) {
          if (w.x0 < x0) x0 = w.x0;
          if (w.y0 < y0) y0 = w.y0;
          if (w.x1 > x1) x1 = w.x1;
          if (w.y1 > y1) y1 = w.y1;
        }
        if (gi == 0) {
          e.words = gw;
          e.text = cleanText(wordsToText(gw, rtl: rtl));
          // deep scan must crop to this group only
          e.polygon = null;
          e.x = x0 / sheet.width;
          e.y = y0 / sheet.height;
          e.w = (x1 - x0) / sheet.width;
          e.h = (y1 - y0) / sheet.height;
          e.cx = (x0 + x1) / 2 / sheet.width;
          e.cy = (y0 + y1) / 2 / sheet.height;
          continue;
        }
        inserted.add(Entry(
          id: ids.take(),
          sheetId: sheet.id,
          page: sheet.page,
          tag: 'CONNECT',
          confidence: e.confidence,
          dark: e.dark,
          splitFrom: e.id,
          x: x0 / sheet.width,
          y: y0 / sheet.height,
          w: (x1 - x0) / sheet.width,
          h: (y1 - y0) / sheet.height,
          cx: (x0 + x1) / 2 / sheet.width,
          cy: (y0 + y1) / 2 / sheet.height,
          words: gw,
          text: cleanText(wordsToText(gw, rtl: rtl)),
        ));
      }
      if (inserted.isNotEmpty) {
        entries.insertAll(entries.indexOf(e) + 1, inserted);
        detEntries.insertAll(detEntries.indexOf(e) + 1, inserted);
      }
    }
  }

  // ------------------------------------------------------------ deep scan

  Future<void> _deepScan(ui.Image source, Sheet sheet, List<Entry> detEntries) async {
    final targets = detEntries.where((e) => !e.manual && !e.looseEntry).toList();
    if (targets.isEmpty) return;
    for (var i = 0; i < targets.length; i++) {
      if (isCancelled()) return;
      final e = targets[i];
      onStatus('Page ${sheet.page}: deep scan ${i + 1}/${targets.length}…',
          targets.length > 0 ? i / targets.length : 0);
      const pad = 10;
      final x = math.max(0, (e.x * sheet.width).floor() - pad);
      final y = math.max(0, (e.y * sheet.height).floor() - pad);
      final w = math.min(sheet.width - x, (e.w * sheet.width).ceil() + pad * 2);
      final h = math.min(sheet.height - y, (e.h * sheet.height).ceil() + pad * 2);
      if (w < 8 || h < 8) continue;
      final up = math.max(1.0, math.min(3.0, 320 / math.min(w, h)));
      final dw = (w * up).round();
      final dh = (h * up).round();

      // interior polygon in crop coordinates (normalized → px)
      List<List<double>>? keep;
      final poly = e.polygon;
      if (poly != null && poly.length >= 3) {
        keep = poly
            .map((pt) => [
                  (pt[0] * sheet.width - x) * up,
                  (pt[1] * sheet.height - y) * up,
                ])
            .toList();
      } else {
        final bx0 = (e.x * sheet.width - x) * up;
        final by0 = (e.y * sheet.height - y) * up;
        final bx1 = ((e.x + e.w) * sheet.width - x) * up;
        final by1 = ((e.y + e.h) * sheet.height - y) * up;
        if (bx1 - bx0 >= 16 * up && by1 - by0 >= 16 * up) {
          final iw = (bx1 - bx0) * 0.10;
          final ih = (by1 - by0) * 0.10;
          keep = [
            [bx0 + iw, by0 + ih],
            [bx1 - iw, by0 + ih],
            [bx1 - iw, by1 - ih],
            [bx0 + iw, by1 - ih],
          ];
        }
      }

      final f = await _renderCrop(
        source, x, y, w, h, dw, dh,
        invert: e.dark, keepPolygon: keep,
      );
      String text;
      try {
        text = await engine.recognizeText(f.path, psm: 6);
      } catch (_) {
        text = '';
      } finally {
        try {
          await f.delete();
        } catch (_) {}
      }
      final t = cleanText(text.replaceAll(RegExp(r'\s+\n'), '\n'));
      if (wordCharCount(t) > wordCharCount(e.text)) e.text = t;
    }
  }

  // ----------------------------------------------------------- loose text

  void _collectLooseText(Sheet sheet, List<Entry> entries) {
    final loose = _lastLooseWords;
    if (loose.isEmpty) return;
    final bubbles = entries
        .where((e) => e.sheetId == sheet.id && !e.manual && !e.looseEntry)
        .toList();
    // "near a bubble" margin for the ST tag
    final m = math.max(sheet.width, sheet.height) * 0.06;
    // cluster words by proximity into pseudo-blocks
    final clusters = <_Cluster>[];
    for (final w in loose) {
      _Cluster? best;
      var bestD = 1e9;
      for (final c in clusters) {
        final dx = math.max(0.0, math.max(c.x0 - w.x1, w.x0 - c.x1));
        final dy = math.max(0.0, math.max(c.y0 - w.y1, w.y0 - c.y1));
        final d = math.sqrt(dx * dx + dy * dy);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (best != null && bestD < 70) {
        best.words.add(w);
        if (w.x0 < best.x0) best.x0 = w.x0;
        if (w.y0 < best.y0) best.y0 = w.y0;
        if (w.x1 > best.x1) best.x1 = w.x1;
        if (w.y1 > best.y1) best.y1 = w.y1;
      } else {
        clusters.add(_Cluster(w.x0, w.y0, w.x1, w.y1, w));
      }
    }
    final rtl = settings.dir == 'rtl';
    for (final c in clusters) {
      final text = cleanText(wordsToText(c.words, rtl: rtl));
      if (wordCharCount(text) < 3) continue; // noise cluster
      var near = false;
      for (final b in bubbles) {
        final bx0 = b.x * sheet.width - m;
        final by0 = b.y * sheet.height - m;
        final bx1 = (b.x + b.w) * sheet.width + m;
        final by1 = (b.y + b.h) * sheet.height + m;
        if (c.x0 < bx1 && c.x1 > bx0 && c.y0 < by1 && c.y1 > by0) {
          near = true;
          break;
        }
      }
      // ST = small AND close to a bubble; anything else is OT
      final small = (c.y1 - c.y0) < sheet.height * 0.10 &&
          (c.x1 - c.x0) < sheet.width * 0.30;
      entries.add(Entry(
        id: ids.take(),
        sheetId: sheet.id,
        page: sheet.page,
        tag: (near && small) ? 'ST' : 'OT',
        confidence: 0.5,
        looseEntry: true,
        x: c.x0 / sheet.width,
        y: c.y0 / sheet.height,
        w: (c.x1 - c.x0) / sheet.width,
        h: (c.y1 - c.y0) / sheet.height,
        cx: (c.x0 + c.x1) / 2 / sheet.width,
        cy: (c.y0 + c.y1) / 2 / sheet.height,
        text: text,
      ));
    }
  }

  // -------------------------------------------------------- garbage filter

  void _applyAutoHide(Sheet sheet, List<Entry> entries) {
    if (!settings.autoHide) return;
    entries.removeWhere((e) =>
        e.sheetId == sheet.id && !e.manual && wordCharCount(e.text) < 3);
  }
}

class _Tile {
  final int y, h;
  _Tile(this.y, this.h);
}

class _Cluster {
  double x0, y0, x1, y1;
  final List<OcrWord> words;
  _Cluster(this.x0, this.y0, this.x1, this.y1, OcrWord w) : words = [w];
}

/// Expose line grouping for the connector split.
class _Line {
  final double top, bottom;
  final List<OcrWord> words;
  _Line(this.top, this.bottom, this.words);
}

List<_Line> groupLinesPublic(List<OcrWord> words) {
  final ws = List<OcrWord>.from(words)
    ..sort((a, b) => (a.y0 + a.y1).compareTo(b.y0 + b.y1));
  final lines = <_Line>[];
  for (final w in ws) {
    final mid = (w.y0 + w.y1) / 2;
    var placed = false;
    for (var i = lines.length - 1; i >= 0; i--) {
      final l = lines[i];
      if (mid >= l.top && mid <= l.bottom) {
        l.words.add(w);
        placed = true;
        break;
      }
      if (mid - l.bottom > 4) break;
    }
    if (!placed) {
      final h = w.y1 - w.y0;
      lines.add(_Line(mid - h * 0.6, mid + h * 0.6, [w]));
    }
  }
  return lines;
}
