// model.dart — script data model, tag table and text utilities.
//
// Faithful port of the browser app's core scripting rules
// (js/app.js + js/exporters.js):
//   * seven script tags with EDITABLE symbols:
//       “”:dialogue  ():thought  ::scream  []:narration
//       //:connector  OT:outer   ST:side
//   * a symbol that already ends with ":" is used verbatim, anything
//     else gains one (“” → “”:)  — prefixForSym()
//   * output is MARKER:TEXT, one line per block, "Page N" headers and
//     a blank line between pages.
import 'dart:convert';
import 'dart:io';

/// One recognized word with its box in SOURCE pixel coordinates
/// (already divided by the tile scale and offset-corrected).
class OcrWord {
  String text;
  double conf;
  double x0, y0, x1, y1;
  bool loose; // not claimed by any bubble (OT / ST candidate)
  OcrWord(this.text, this.conf, this.x0, this.y0, this.x1, this.y1)
      : loose = false;
}

/// A text block (one bubble, one loose cluster, one manual entry).
class Entry {
  int id;
  int sheetId;
  int page;
  int num;
  String tag;
  String? customSym;
  double confidence;
  bool dark;
  bool manual;
  bool looseEntry;
  int? splitFrom;
  // normalized (0..1) geometry
  double x, y, w, h, cx, cy;
  List<List<double>>? polygon; // normalized outline points
  int? labelId;
  List<OcrWord> words;
  String text;

  Entry({
    required this.id,
    required this.sheetId,
    required this.page,
    this.num = 0,
    this.tag = 'NORMAL',
    this.customSym,
    this.confidence = 0,
    this.dark = false,
    this.manual = false,
    this.looseEntry = false,
    this.splitFrom,
    this.x = 0,
    this.y = 0,
    this.w = 0,
    this.h = 0,
    this.cx = 0,
    this.cy = 0,
    this.polygon,
    this.labelId,
    List<OcrWord>? words,
    this.text = '',
  }) : words = words ?? [];
}

/// One processed sheet (an image file or one page of a PDF).
class Sheet {
  final int id;
  final int page;
  final int? pdfPage;
  final int width;
  final int height;
  final String sourcePath; // image file fed into the pipeline
  Sheet({
    required this.id,
    required this.page,
    this.pdfPage,
    required this.width,
    required this.height,
    required this.sourcePath,
  });
}

/// Definition of a script tag. `sym` is editable and persisted.
class TagDef {
  final String key;
  String sym;
  final String name;
  final String hint;
  final int color; // 0xAARRGGBB
  TagDef(this.key, this.sym, this.name, this.hint, this.color);
}

const String _dq = '\u201C'; // “
const String _dq2 = '\u201D'; // ”

const Map<String, String> defaultTagSyms = {
  'NORMAL': '$_dq$_dq2',
  'THOUGHT': '()',
  'SCREAM': '::',
  'NARRATION': '[]',
  'CONNECT': '//',
  'OT': 'OT',
  'ST': 'ST',
};

const List<String> tagKeys = [
  'NORMAL', 'THOUGHT', 'SCREAM', 'NARRATION', 'CONNECT', 'OT', 'ST',
];

const Map<String, String> typeToTag = {
  'SPEECH': 'NORMAL',
  'THOUGHT': 'THOUGHT',
  'SHOUT': 'SCREAM',
  'NARRATION': 'NARRATION',
  'SYSTEM': 'NORMAL',
};

final Map<String, TagDef> defaultTags = {
  for (final k in tagKeys)
    k: TagDef(
      k,
      defaultTagSyms[k]!,
      _tagNames[k]!,
      _tagHints[k]!,
      _tagColors[k]!,
    ),
};

const Map<String, String> _tagNames = {
  'NORMAL': 'Dialogue',
  'THOUGHT': 'Thought',
  'SCREAM': 'Scream',
  'NARRATION': 'Narration',
  'CONNECT': 'Connector',
  'OT': 'Outer text',
  'ST': 'Side text',
};

const Map<String, String> _tagHints = {
  'NORMAL': 'speech bubble / phone / system text',
  'THOUGHT': 'thinking / cloud bubble',
  'SCREAM': 'jagged / spiky bubble',
  'NARRATION': 'rectangular caption box',
  'CONNECT': 'second bubble linked to the one above',
  'OT': 'floating text, no bubble',
  'ST': 'small text in the corner of a bubble',
};

const Map<String, int> _tagColors = {
  'NORMAL': 0xFF4DA3FF,
  'THOUGHT': 0xFF2BB3A3,
  'SCREAM': 0xFFFF5C6C,
  'NARRATION': 0xFF9AA7BD,
  'CONNECT': 0xFFB07CFF,
  'OT': 0xFFFF9F5C,
  'ST': 0xFFD946EF,
};

/// Editable tag table (loaded from / persisted to settings.json).
class TagTable {
  final Map<String, TagDef> tags = {
    for (final e in defaultTags.entries) e.key: e.value,
  };

  TagTable();

  factory TagTable.fromJson(Map<String, dynamic>? json) {
    final t = TagTable();
    if (json == null) return t;
    for (final k in tagKeys) {
      final v = json[k];
      if (v is String && v.trim().isNotEmpty) t.tags[k]!.sym = v.trim();
    }
    return t;
  }

  Map<String, dynamic> toJson() => {
        for (final k in tagKeys) k: tags[k]!.sym,
      };
}

/// Resolve the output prefix for a symbol: symbols ending in ":" pass
/// through ("::" stays "::"), everything else gains one ("OT" → "OT:").
String prefixForSym(String? sym) {
  final s = (sym ?? '').trim();
  if (s.isEmpty) return ':';
  return s.endsWith(':') ? s : '$s:';
}

/// The effective prefix for an entry (custom marker wins).
String entryPrefix(Entry e, TagTable table) {
  final custom = e.customSym;
  final sym = (custom != null && custom.isNotEmpty) ? custom : table.tags[e.tag]!.sym;
  return prefixForSym(sym);
}

// ---------------------------------------------------------------- text

final RegExp _wordChRe = RegExp(
    r'[A-Za-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]');
final RegExp _letterRe = RegExp(
    r'[A-Za-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]');
final RegExp _latinRe = RegExp(r'[A-Za-z]');
final RegExp _spaceRun = RegExp(r'[ \t]+');
final RegExp _spaceNl = RegExp(r' ?\n ?');
final RegExp _nlRun = RegExp(r'\n{2,}');
final RegExp _b1 = RegExp(r'\b1\b');
final RegExp _b0 = RegExp(r'\b0\b');

/// A "word" made only of brackets and symbols is almost always the OCR
/// engine reading a bubble border — not text.
bool hasLetterOrDigit(String t) => _letterRe.hasMatch(t);

/// Number of letters/digits (any script) — the garbage meter.
int wordCharCount(String? t) {
  if (t == null) return 0;
  return _wordChRe.allMatches(t).length;
}

/// A block's text may contain line breaks from the OCR grouping; the
/// script wants one flowing line per block.
String flatten(String? text) {
  var t = text ?? '';
  t = t.replaceAll('\r', '');
  t = t.replaceAll(RegExp(r'\s*\n\s*'), ' ');
  t = t.replaceAll(RegExp(' {2,}'), ' ');
  return t.trim();
}

/// Normalize OCR output: strip noise glyphs, tidy whitespace, fix the
/// classic all-caps comic confusions 1→I / 0→O (only when the text is
/// clearly letter-dominant so real numbers survive).
String cleanText(String? t) {
  var s = t ?? '';
  s = s.replaceAll(RegExp(r'[{}\[\]|\\<>~`^«»▪◦●]'), '');
  s = s.replaceAll(_spaceRun, ' ');
  s = s.replaceAll(_spaceNl, '\n');
  s = s.replaceAll(_nlRun, '\n');
  final latin = _latinRe.allMatches(s).length;
  if (latin >= 4) {
    s = s.replaceAll(_b1, 'I');
    s = s.replaceAll(_b0, 'O');
  }
  return s.trim();
}

// ------------------------------------------------- line grouping (shared)

class _LineGroup {
  final double top, bottom;
  final List<OcrWord> words;
  _LineGroup(this.top, this.bottom, this.words);
}

/// Group words into lines (vertical overlap), same algorithm as the
/// browser app: scan existing lines bottom-up, stop once above the word.
List<_LineGroup> groupLines(List<OcrWord> words) {
  final ws = List<OcrWord>.from(words)
    ..sort((a, b) => (a.y0 + a.y1).compareTo(b.y0 + b.y1));
  final lines = <_LineGroup>[];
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
      lines.add(_LineGroup(mid - h * 0.6, mid + h * 0.6, [w]));
    }
  }
  return lines;
}

/// Reading-order text for a set of words (top→bottom lines, each line
/// sorted left→right or right→left for RTL).
String wordsToText(List<OcrWord> words, {bool rtl = false}) {
  if (words.isEmpty) return '';
  final lines = groupLines(words);
  for (final l in lines) {
    l.words.sort((a, b) => rtl ? b.x0.compareTo(a.x0) : a.x0.compareTo(b.x0));
  }
  final out = lines
      .map((l) => l.words.map((w) => w.text).join(' '))
      .join('\n')
      .replaceAll(_spaceRun, ' ')
      .trim();
  return out;
}

// ------------------------------------------------------- script building

/// The final MARKER:TEXT script: "Page N" headers, blank line between
/// pages, one SYMBOL:TEXT line per block (ordered by block number).
String buildScript(List<Entry> entries, TagTable table) {
  final es = List<Entry>.from(entries)..sort((a, b) => a.num.compareTo(b.num));
  final lines = <String>[];
  int? lastPage;
  for (final e in es) {
    final t = flatten(e.text);
    if (t.isEmpty) continue;
    if (e.page != lastPage) {
      if (lastPage != null) lines.add('');
      lines.add('Page ${e.page}');
      lastPage = e.page;
    }
    lines.add(entryPrefix(e, table) + t);
  }
  return lines.isEmpty ? '' : lines.join('\n');
}

/// Reading order + block numbering: vertical bands across each sheet,
/// blocks inside a band ordered left→right (or right→left).
void renumberBlocks(List<Sheet> sheets, List<Entry> entries, {bool rtl = false}) {
  var num = 1;
  for (final sheet in sheets) {
    final es = entries.where((e) => e.sheetId == sheet.id).toList()
      ..sort((a, b) => a.cy.compareTo(b.cy));
    final bands = <_Band>[];
    _Band? cur;
    for (final e in es) {
      final top = e.cy - e.h / 2;
      final bot = e.cy + e.h / 2;
      if (cur != null && top > cur.bot - (cur.medH < e.h ? cur.medH : e.h) * 0.35) {
        bands.add(cur);
        cur = null;
      }
      if (cur == null) {
        cur = _Band(top, bot, e.h, [e]);
      } else {
        cur.items.add(e);
      }
      if (bot > cur.bot) cur.bot = bot;
      var sum = 0.0;
      for (final x in cur.items) {
        sum += x.h;
      }
      cur.medH = sum / cur.items.length;
    }
    if (cur != null) bands.add(cur);
    for (final band in bands) {
      band.items.sort((a, b) => rtl ? b.cx.compareTo(a.cx) : a.cx.compareTo(b.cx));
      for (final e in band.items) {
        e.num = num++;
      }
    }
  }
}

class _Band {
  double top, bot, medH;
  final List<Entry> items;
  _Band(this.top, this.bot, this.medH, this.items);
}

// ------------------------------------------------------------ persistence

class AppSettings {
  String lang; // 'kor+eng' by default
  String dir; // 'ltr' | 'rtl'
  String sensitivity; // 'low' | 'normal' | 'high'
  bool loose; // capture text outside bubbles → OT / ST
  bool autoHide; // drop empty / garbage blocks
  TagTable tags;

  AppSettings({
    this.lang = 'kor+eng',
    this.dir = 'ltr',
    this.sensitivity = 'normal',
    this.loose = true,
    this.autoHide = true,
    TagTable? tags,
  }) : tags = tags ?? TagTable();

  static const Map<String, List<int>> sensitivityTable = {
    'low': [2600, 30],
    'normal': [1000, 36],
    'high': [420, 46],
  };

  factory AppSettings.fromJson(Map<String, dynamic>? json) {
    final s = AppSettings();
    if (json == null) return s;
    if (json['lang'] is String) s.lang = json['lang'] as String;
    if (json['dir'] is String) s.dir = json['dir'] as String;
    if (json['sensitivity'] is String) s.sensitivity = json['sensitivity'] as String;
    if (json['loose'] is bool) s.loose = json['loose'] as bool;
    if (json['autoHide'] is bool) s.autoHide = json['autoHide'] as bool;
    if (json['tags'] is Map<String, dynamic>) {
      s.tags = TagTable.fromJson(json['tags'] as Map<String, dynamic>);
    }
    return s;
  }

  Map<String, dynamic> toJson() => {
        'lang': lang,
        'dir': dir,
        'sensitivity': sensitivity,
        'loose': loose,
        'autoHide': autoHide,
        'tags': tags.toJson(),
      };

  static Future<AppSettings> load(File file) {
    return () async {
      try {
        if (await file.exists()) {
          final raw = await file.readAsString();
          return AppSettings.fromJson(jsonDecode(raw) as Map<String, dynamic>?);
        }
      } catch (_) {}
      return AppSettings();
    }();
  }

  Future<void> save(File file) async {
    try {
      await file.parent.create(recursive: true);
      await file.writeAsString(const JsonEncoder.withIndent('  ').convert(toJson()));
    } catch (_) {}
  }
}

/// Sanitized base name for exported files.
String baseName(String? name) {
  var n = (name ?? 'manhwa-ocr').replaceAll(RegExp(r'\.[^.]+$'), '');
  n = n.replaceAll(
      RegExp(
          r'[^\w\-가-힣ㄱ-ㅎㅏ-ㅣぁ-んァ-ヶ一-龯a-zA-Z0-9 _-]'),
      '_');
  if (n.length > 60) n = n.substring(0, 60);
  return n.isEmpty ? 'manhwa-ocr' : n;
}
