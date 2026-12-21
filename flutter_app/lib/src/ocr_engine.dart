// ocr_engine.dart — Tesseract access for Android and Windows.
//
//   * Android: Tesseract4Android (cz.adaptech.tesseract4android) via a
//     MethodChannel — word boxes come from the ResultIterator.
//   * Windows: the tesseract.exe CLI (bundled next to the app in the
//     portable zip, or installed / on PATH), using TSV output for
//     word boxes.
// Traineddata (4.0.0, matching the web app) is downloaded on first
// use with mirror fallbacks, exactly like the web engine.
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'gemini_engine.dart';
import 'model.dart';

class OcrWordResult {
  final String text;
  final double conf;
  final double x, y, w, h; // pixels inside the given image
  OcrWordResult(this.text, this.conf, this.x, this.y, this.w, this.h);
}

/// A piece of text a semantic (AI) engine found OUTSIDE the detected
/// bubbles on a page slice — a sound effect ('SFX') or floating/caption
/// text ('OT') — in top-to-bottom reading order.
class ExtraText {
  final String kind; // 'SFX' | 'OT'
  final String text;
  ExtraText(this.kind, this.text);
}

abstract class OcrEngine {
  String get name;
  Future<void> ensureLanguage(String lang, {void Function(String)? onLog});
  Future<List<OcrWordResult>> recognizeWords(String imagePath, {int psm = 3});
  Future<String> recognizeText(String imagePath, {int psm = 3});
  Future<void> dispose();

  /// True for engines that read a whole bubble crop directly (Gemini).
  /// The pipeline then skips tile OCR + word mapping and asks the engine
  /// for each bubble's text instead.
  bool get supportsBubbleRecognition => false;

  /// Read the text of one bubble crop (already masked / inverted).
  Future<String> recognizeBubble(String imagePath) =>
      recognizeText(imagePath, psm: 6);

  /// True for engines that understand page semantics and can report
  /// sound effects / outside-bubble text with markers.
  bool get supportsSemanticExtras => false;

  /// Report SFX / outside-bubble text for a page slice, in reading order.
  Future<List<ExtraText>> recognizeExtras(String imagePath) async =>
      const <ExtraText>[];
}

const List<String> _traineddataMirrors = [
  'https://tessdata.projectnaptha.com/4.0.0',
  'https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata@4.0.0',
  'https://raw.githubusercontent.com/tesseract-ocr/tessdata/4.0.0',
];

/// Download a traineddata file into [dir], trying every mirror.
Future<File> _downloadTraineddata(String lang, Directory dir) async {
  final target = File(p.join(dir.path, '$lang.traineddata'));
  if (await target.exists()) return target;
  await dir.create(recursive: true);
  Object? lastErr;
  final client = http.Client();
  try {
    for (final mirror in _traineddataMirrors) {
      try {
        final uri = Uri.parse('$mirror/$lang.traineddata');
        final res = await client.get(uri).timeout(const Duration(minutes: 10));
        if (res.statusCode == 200 && res.bodyBytes.length > 100000) {
          await target.writeAsBytes(res.bodyBytes, flush: true);
          return target;
        }
        lastErr = StateError('HTTP ${res.statusCode} from $mirror');
      } catch (e) {
        lastErr = e;
      }
    }
  } finally {
    client.close();
  }
  throw StateError(
      'Could not download the "$lang" OCR language data from any mirror. '
      'Check your internet connection and try again. ($lastErr)');
}

/// Ensure every component of "kor+eng" style language list exists in [dir].
Future<void> _ensureLangsIn(String lang, Directory dir,
    {void Function(String)? onLog}) async {
  await dir.create(recursive: true);
  for (final part in lang.split('+')) {
    final l = part.trim();
    if (l.isEmpty) continue;
    final f = File(p.join(dir.path, '$l.traineddata'));
    if (await f.exists()) continue;
    onLog?.call('Downloading OCR language data: $l…');
    await _downloadTraineddata(l, dir);
  }
}

bool _hasAllLangs(String lang, Directory dir) {
  for (final part in lang.split('+')) {
    final l = part.trim();
    if (l.isEmpty) continue;
    if (!File(p.join(dir.path, '$l.traineddata')).existsSync()) return false;
  }
  return true;
}

// ------------------------------------------------------------------ Android

class AndroidTesseractEngine implements OcrEngine {
  static const MethodChannel _channel = MethodChannel('app.ocrstudio/tesseract');
  String? _initedLang;

  @override
  String get name => 'Tesseract (Android)';

  Directory _tessRoot(Directory appDocs) =>
      Directory(p.join(appDocs.path, 'tesseract'));

  @override
  Future<void> ensureLanguage(String lang, {void Function(String)? onLog}) async {
    final appDocs = await getApplicationDocumentsDirectory();
    final root = _tessRoot(appDocs);
    await _ensureLangsIn(lang, Directory(p.join(root.path, 'tessdata')),
        onLog: onLog);
    if (_initedLang != lang) {
      final ok = await _channel.invokeMethod<bool>('init', {
            'dataPath': root.path,
            'lang': lang,
          }) ??
          false;
      if (!ok) {
        throw StateError('Could not initialize the OCR engine for "$lang".');
      }
      _initedLang = lang;
    }
  }

  @override
  Future<List<OcrWordResult>> recognizeWords(String imagePath,
      {int psm = 3}) async {
    final raw = await _channel.invokeMethod<dynamic>('words', {
      'path': imagePath,
      'psm': psm,
    });
    final out = <OcrWordResult>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          final text = (item['text'] as String?) ?? '';
          final conf = (item['conf'] as num?)?.toDouble() ?? 0;
          final x = (item['x'] as num?)?.toDouble() ?? 0;
          final y = (item['y'] as num?)?.toDouble() ?? 0;
          final w = (item['w'] as num?)?.toDouble() ?? 0;
          final h = (item['h'] as num?)?.toDouble() ?? 0;
          out.add(OcrWordResult(text, conf, x, y, w, h));
        }
      }
    }
    return out;
  }

  @override
  Future<String> recognizeText(String imagePath, {int psm = 3}) async {
    final res = await _channel.invokeMethod<String>('text', {
      'path': imagePath,
      'psm': psm,
    });
    return res ?? '';
  }

  @override
  bool get supportsBubbleRecognition => false;

  @override
  Future<String> recognizeBubble(String imagePath) =>
      recognizeText(imagePath, psm: 6);

  @override
  bool get supportsSemanticExtras => false;

  @override
  Future<List<ExtraText>> recognizeExtras(String imagePath) async =>
      const <ExtraText>[];

  @override
  Future<void> dispose() async {
    if (_initedLang != null) {
      try {
        await _channel.invokeMethod<bool>('dispose');
      } catch (_) {}
      _initedLang = null;
    }
  }
}

// ------------------------------------------------------------------ Windows

class WindowsTesseractEngine implements OcrEngine {
  String? _exePath;
  Directory? _bundledTessdata;
  Directory? _userTessdata;
  String? _lang;

  @override
  String get name => 'Tesseract (Windows)';

  Future<String> _findExe() async {
    if (_exePath != null) return _exePath!;
    final candidates = <String>[];
    try {
      final exeDir = File(Platform.resolvedExecutable).parent.path;
      candidates.add(p.join(exeDir, 'tesseract', 'tesseract.exe'));
    } catch (_) {}
    candidates.addAll([
      r'C:\Program Files\Tesseract-OCR\tesseract.exe',
      r'C:\Program Files (x86)\Tesseract-OCR\tesseract.exe',
    ]);
    for (final c in candidates) {
      if (File(c).existsSync()) {
        _exePath = c;
        return c;
      }
    }
    // try PATH
    try {
      final res = await Process.run('tesseract', ['--version']);
      if (res.exitCode == 0) {
        _exePath = 'tesseract';
        return 'tesseract';
      }
    } catch (_) {}
    throw StateError(
        'Tesseract OCR was not found. Use the portable zip from the release '
        '(Tesseract is bundled), or install Tesseract OCR and make sure '
        '"tesseract.exe" is on your PATH.');
  }

  Future<Directory> _tessdataDir(String lang,
      {void Function(String)? onLog}) async {
    if (_bundledTessdata == null) {
      try {
        final exeDir = File(Platform.resolvedExecutable).parent.path;
        final d = Directory(p.join(exeDir, 'tesseract', 'tessdata'));
        if (await d.exists()) _bundledTessdata = d;
      } catch (_) {}
    }
    if (_userTessdata == null) {
      final appDocs = await getApplicationDocumentsDirectory();
      _userTessdata = Directory(p.join(appDocs.path, 'tesseract', 'tessdata'));
    }
    final bundled = _bundledTessdata;
    if (bundled != null && _hasAllLangs(lang, bundled)) return bundled;
    if (_hasAllLangs(lang, _userTessdata!)) return _userTessdata!;
    await _ensureLangsIn(lang, _userTessdata!, onLog: onLog);
    return _userTessdata!;
  }

  Future<List<String>> _baseArgs(String lang, int psm, Directory tessdata) async {
    final exe = await _findExe();
    return [
      exe,
      '-l', lang,
      '--oem', '1',
      '--psm', '$psm',
      '-c', 'user_defined_dpi=300',
      '--tessdata-dir', tessdata.path,
    ];
  }

  @override
  Future<void> ensureLanguage(String lang, {void Function(String)? onLog}) async {
    await _findExe();
    await _tessdataDir(lang, onLog: onLog);
    _lang = lang;
  }

  @override
  Future<List<OcrWordResult>> recognizeWords(String imagePath,
      {int psm = 3}) async {
    final lang = _lang ?? 'eng';
    final tessdata = await _tessdataDir(lang);
    final args = await _baseArgs(lang, psm, tessdata);
    args.addAll([imagePath, 'stdout', 'tsv']);
    final res = await Process.run(args[0], args.sublist(1),
        stdoutEncoding: utf8, stderrEncoding: utf8);
    if (res.exitCode != 0) {
      throw StateError('Tesseract failed: ${res.stderr}');
    }
    return _parseTsv(res.stdout as String);
  }

  @override
  Future<String> recognizeText(String imagePath, {int psm = 3}) async {
    final lang = _lang ?? 'eng';
    final tessdata = await _tessdataDir(lang);
    final args = await _baseArgs(lang, psm, tessdata);
    args.addAll([imagePath, 'stdout']);
    final res = await Process.run(args[0], args.sublist(1),
        stdoutEncoding: utf8, stderrEncoding: utf8);
    if (res.exitCode != 0) {
      throw StateError('Tesseract failed: ${res.stderr}');
    }
    return (res.stdout as String).trim();
  }

  @override
  bool get supportsBubbleRecognition => false;

  @override
  Future<String> recognizeBubble(String imagePath) =>
      recognizeText(imagePath, psm: 6);

  @override
  bool get supportsSemanticExtras => false;

  @override
  Future<List<ExtraText>> recognizeExtras(String imagePath) async =>
      const <ExtraText>[];

  String? get lastLang => _lang;

  @override
  Future<void> dispose() async {}

  /// Parse Tesseract TSV output (word rows: level 5).
  static List<OcrWordResult> _parseTsv(String tsv) {
    final out = <OcrWordResult>[];
    for (final line in tsv.split('\n')) {
      if (line.isEmpty) continue;
      final cols = line.split('\t');
      if (cols.length < 12) continue;
      if (cols[0] != '5') continue; // word level rows only
      final left = int.tryParse(cols[6]);
      final top = int.tryParse(cols[7]);
      final width = int.tryParse(cols[8]);
      final height = int.tryParse(cols[9]);
      final conf = double.tryParse(cols[10]);
      if (left == null || top == null || width == null || height == null) {
        continue;
      }
      final text = cols.sublist(11).join('\t').trim();
      if (text.isEmpty) continue;
      out.add(OcrWordResult(
        text,
        conf ?? 0,
        left.toDouble(),
        top.toDouble(),
        width.toDouble(),
        height.toDouble(),
      ));
    }
    return out;
  }
}

/// The engine factory — picks the Gemini AI engine or the platform
/// Tesseract engine from the user's saved settings.
OcrEngine createOcrEngine(AppSettings settings) {
  if (settings.engine == 'gemini') return GeminiEngine(settings);
  if (Platform.isAndroid) return AndroidTesseractEngine();
  return WindowsTesseractEngine();
}
