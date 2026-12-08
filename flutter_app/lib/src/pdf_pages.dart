// pdf_pages.dart — PDF → PNG page files via pdfrx (pdfium).
//
// Renders each PDF page to a PNG at ~200 dpi, capped at 8192 px on
// the long side and 12 MP total (Flutter texture limits), then hands
// the files to the standard image pipeline.
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:pdfrx/pdfrx.dart';

class RenderedPage {
  final String path;
  final int width;
  final int height;
  RenderedPage(this.path, this.width, this.height);
}

Future<List<RenderedPage>> renderPdfToPngs(
  String pdfPath, {
  int maxPages = 100,
  void Function(String message, double? fraction)? onStatus,
  bool Function()? isCancelled,
}) async {
  final doc = await PdfDocument.openFile(pdfPath);
  try {
    final pages = doc.pages;
    final count = math.min(pages.length, maxPages);
    final tmp = await getTemporaryDirectory();
    final outDir = Directory(p.join(tmp.path, 'manhwa_ocr', 'pdfpages'));
    await outDir.create(recursive: true);
    final out = <RenderedPage>[];
    for (var i = 0; i < count; i++) {
      if (isCancelled?.call() ?? false) break;
      onStatus?.call('Rendering PDF page ${i + 1} / $count…', count > 0 ? i / count : 0);
      final page = pages[i];
      // target size: ~200 dpi with hard caps
      var w = page.width * 200 / 72;
      var h = page.height * 200 / 72;
      const maxDim = 8192.0;
      const maxPixels = 12e6;
      var scale = 1.0;
      if (w > maxDim || h > maxDim) {
        scale = math.min(scale, maxDim / math.max(w, h));
      }
      if (w * h > maxPixels) {
        scale = math.min(scale, math.sqrt(maxPixels / (w * h)));
      }
      final iw = (w * scale).round();
      final ih = (h * scale).round();
      final image = await page.render(
        width: iw,
        height: ih,
        fullWidth: iw.toDouble(),
        fullHeight: ih.toDouble(),
      );
      if (image == null) continue;
      final uiImage = await image.createImage();
      image.dispose();
      final data = await uiImage.toByteData(format: ui.ImageByteFormat.png);
      uiImage.dispose();
      if (data == null) continue;
      final f = File(p.join(outDir.path, 'page-${i + 1}.png'));
      await f.writeAsBytes(data.buffer.asUint8List(), flush: true);
      out.add(RenderedPage(f.path, iw, ih));
    }
    return out;
  } finally {
    await doc.dispose();
  }
}
