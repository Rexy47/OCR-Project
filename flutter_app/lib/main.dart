// main.dart — Manhwa OCR Studio (Flutter port).
//
// Home screen: pick images / PDFs, choose OCR language, direction and
// detection sensitivity, run the pipeline with live progress, then
// open the block editor to review tags and export the MARKER:TEXT
// script (.txt / .docx / clipboard).
//
// The whole pipeline runs on-device: bubble detection (bubbles.dart),
// Tesseract OCR (tesseract4android on Android, tesseract.exe on
// Windows) and PDF rasterization (pdfrx / pdfium).
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'src/model.dart';
import 'src/ocr_engine.dart';
import 'src/pdf_pages.dart';
import 'src/pipeline.dart';
import 'src/results_screen.dart';
import 'src/strings.dart';

void main() {
  runApp(const ManhwaOcrApp());
}

class ManhwaOcrApp extends StatelessWidget {
  const ManhwaOcrApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Manhwa OCR Studio',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        brightness: Brightness.dark,
        useMaterial3: true,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF4DA3FF),
          brightness: Brightness.dark,
        ),
      ),
      home: const HomeScreen(),
    );
  }
}

class _PendingFile {
  final String path;
  _PendingFile(this.path);
}

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  AppSettings settings = AppSettings();
  File? settingsFile;

  final List<Sheet> sheets = [];
  final List<Entry> entries = [];
  final IdGen ids = IdGen();

  final List<_PendingFile> pending = [];
  String fileName = '';
  final TextEditingController _apiKeyController = TextEditingController();

  bool running = false;
  bool cancelRequested = false;
  String statusText = 'Ready';
  double? progressFraction;
  final List<String> log = [];

  static const Map<String, String> languages = {
    'kor+eng': 'lang_kor_eng',
    'eng': 'lang_eng',
    'jpn+eng': 'lang_jpn_eng',
    'chi_sim+eng': 'lang_chis',
    'chi_tra+eng': 'lang_chit',
    'jpn': 'lang_jpn',
    'kor': 'lang_kor',
  };

  static String modelLabel(String m, String lang) {
    switch (m) {
      case 'gemini-3.5-flash-lite':
        return uiText('model_35lite', lang);
      case 'gemini-3.6-flash':
        return uiText('model_36', lang);
      case 'gemini-3.1-flash-lite':
        return uiText('model_31lite', lang);
      default:
        return uiText('model_4h', lang);
    }
  }

  @override
  void initState() {
    super.initState();
    _loadSettings();
  }

  @override
  void dispose() {
    _apiKeyController.dispose();
    super.dispose();
  }

  Future<void> _loadSettings() async {
    try {
      final docs = await getApplicationDocumentsDirectory();
      final f = File(p.join(docs.path, 'settings.json'));
      setSettingsFilePath(f.path);
      final s = await AppSettings.load(f);
      setState(() {
        settingsFile = f;
        settings = s;
        _apiKeyController.text = s.apiKey;
        if (!running) {
          statusText = uiText('ready', s.uiLang);
        }
      });
    } catch (_) {}
  }

  Future<void> _persistSettings() async {
    await settings.save(settingsFile ?? File('settings.json'));
  }

  Future<void> _pickFiles() async {
    if (running) {
      _toast(uiText('still_busy', settings.uiLang));
      return;
    }
    final result = await FilePicker.platform.pickFiles(
      type: FileType.custom,
      allowedExtensions: const ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'pdf'],
      allowMultiple: true,
      withData: false,
    );
    if (result == null) return;
    final paths = result.files
        .map((f) => f.path)
        .whereType<String>()
        .where((path) => path.isNotEmpty)
        .toList();
    if (paths.isEmpty) return;
    // natural order: page2 < page10, ch1_p5 < ch1_p21 — even if the
    // files were picked in a mixed order
    paths.sort((a, b) => naturalCompare(p.basename(a), p.basename(b)));
    setState(() {
      pending.addAll(paths.map(_PendingFile.new));
      if (fileName.isEmpty) fileName = p.basename(paths.first);
    });
  }

  void _setStatus(String message, double? fraction) {
    if (!mounted) return;
    setState(() {
      statusText = message;
      progressFraction = fraction;
      if (message != 'Ready' && message.isNotEmpty) {
        if (log.isEmpty || log.last != message) {
          log.add(message);
          if (log.length > 200) log.removeAt(0);
        }
      }
    });
  }

  Future<void> _start() async {
    if (running || pending.isEmpty) return;
    if (settings.engine == 'gemini' && settings.apiKey.trim().isEmpty) {
      _toast(uiText('err_no_key', settings.uiLang));
      return;
    }
    setState(() {
      running = true;
      cancelRequested = false;
    });
    final engine = createOcrEngine(settings);
    final pipeline = OcrPipeline(
      engine: engine,
      settings: settings,
      onStatus: _setStatus,
      isCancelled: () => cancelRequested,
      ids: ids,
    );
    try {
      for (final f in List<_PendingFile>.from(pending)) {
        if (cancelRequested) break;
        final path = f.path;
        var failed = false;
        try {
          if (path.toLowerCase().endsWith('.pdf')) {
            final pages = await renderPdfToPngs(
              path,
              onStatus: (m, frac) => _setStatus(m, frac),
              isCancelled: () => cancelRequested,
            );
            for (final page in pages) {
              if (cancelRequested) break;
              await pipeline.processImageFile(
                path: page.path,
                sheets: sheets,
                entries: entries,
                pdfPage: sheets.length + 1,
              );
            }
          } else {
            await pipeline.processImageFile(
              path: path,
              sheets: sheets,
              entries: entries,
            );
          }
        } catch (e) {
          failed = true;
          if (mounted) {
            _toast(uiTextFmt('err_file', settings.uiLang, {
              'f': p.basename(path),
              'e': '$e',
            }));
          }
        }
        if (!cancelRequested && !failed) {
          setState(() {
            pending.remove(f);
          });
        }
      }
      renumberBlocks(sheets, entries, rtl: settings.dir == 'rtl');
      _setStatus(
        cancelRequested
            ? uiText('cancelled', settings.uiLang)
            : uiTextFmt('done_summary', settings.uiLang, {
                'b': '${entries.length}',
                'p': '${sheets.length}',
              }),
        null,
      );
      if (!cancelRequested && entries.isNotEmpty && mounted) {
        _openResults();
      }
    } catch (e) {
      _setStatus(uiText('error', settings.uiLang), null);
      if (mounted) {
        _toast('Error: $e');
      }
    } finally {
      await engine.dispose();
      if (mounted) {
        setState(() {
          running = false;
        });
      }
    }
  }

  void _cancel() {
    setState(() {
      cancelRequested = true;
      statusText = uiText('cancelling', settings.uiLang);
    });
  }

  void _clearAll() {
    if (running) {
      _toast(uiText('clear_first', settings.uiLang));
      return;
    }
    setState(() {
      sheets.clear();
      entries.clear();
      pending.clear();
      fileName = '';
      statusText = uiText('ready', settings.uiLang);
      progressFraction = null;
      log.clear();
    });
  }

  void _openResults() {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => ResultsScreen(
          sheets: sheets,
          entries: entries,
          settings: settings,
          fileName: fileName,
          onChanged: () {
            if (mounted) setState(() {});
          },
        ),
      ),
    );
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(msg)));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final lang = settings.uiLang;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Manhwa OCR Studio'),
        actions: [
          IconButton(
            tooltip: uiText('open_results', lang),
            icon: const Icon(Icons.list_alt),
            onPressed: entries.isEmpty ? null : _openResults,
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(14),
        children: [
          // ---------------------------------------------------- upload
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(uiText('upload', lang),
                      style: Theme.of(context)
                          .textTheme
                          .titleMedium
                          ?.copyWith(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 8),
                  FilledButton.icon(
                    onPressed: running ? null : _pickFiles,
                    icon: const Icon(Icons.add_photo_alternate_outlined),
                    label: Text(uiText('add_files', lang)),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    uiText('upload_hint', lang),
                    style: TextStyle(fontSize: 12, color: scheme.outline),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    settings.engine == 'gemini'
                        ? uiText('privacy_cloud', lang)
                        : uiText('privacy_local', lang),
                    style: TextStyle(fontSize: 12, color: scheme.outline),
                  ),
                  if (pending.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    for (final f in List<_PendingFile>.from(pending))
                      ListTile(
                        dense: true,
                        leading: const Icon(Icons.image_outlined, size: 20),
                        title: Text(
                          p.basename(f.path),
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 13),
                        ),
                        trailing: IconButton(
                          icon: const Icon(Icons.close, size: 18),
                          onPressed: running
                              ? null
                              : () => setState(() => pending.remove(f)),
                        ),
                      ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 10),
          // -------------------------------------------------- settings
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(uiText('settings', lang),
                      style: Theme.of(context)
                          .textTheme
                          .titleMedium
                          ?.copyWith(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 4),
                  // ------------------------------------------ engine
                  DropdownButtonFormField<String>(
                    value: settings.engine,
                    decoration: InputDecoration(
                        labelText: uiText('ocr_engine', lang)),
                    items: [
                      DropdownMenuItem(
                          value: 'tesseract',
                          child: Text(uiText('engine_tesseract', lang))),
                      DropdownMenuItem(
                          value: 'gemini',
                          child: Text(uiText('engine_gemini', lang))),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.engine = v);
                            _persistSettings();
                          },
                  ),
                  if (settings.engine == 'gemini') ...[
                    const SizedBox(height: 4),
                    TextField(
                      controller: _apiKeyController,
                      enabled: !running,
                      decoration: InputDecoration(
                        labelText: uiText('api_key', lang),
                        hintText: uiText('api_key_hint', lang),
                        isDense: true,
                        border: const OutlineInputBorder(),
                      ),
                      style: const TextStyle(fontSize: 13),
                      onChanged: (v) {
                        setState(() => settings.apiKey = v.trim());
                        _persistSettings();
                      },
                    ),
                    const SizedBox(height: 4),
                    DropdownButtonFormField<String>(
                      value: AppSettings.geminiModels.contains(
                              settings.geminiModel)
                          ? settings.geminiModel
                          : AppSettings.geminiModels.first,
                      decoration: InputDecoration(
                          labelText: uiText('gemini_model', lang)),
                      items: [
                        for (final m in AppSettings.geminiModels)
                          DropdownMenuItem(
                              value: m, child: Text(modelLabel(m, lang))),
                      ],
                      onChanged: running
                          ? null
                          : (v) {
                              if (v == null) return;
                              setState(() => settings.geminiModel = v);
                              _persistSettings();
                            },
                    ),
                  ],
                  if (settings.engine != 'gemini') ...[
                    const SizedBox(height: 4),
                    DropdownButtonFormField<String>(
                      value: settings.lang,
                      decoration: InputDecoration(
                          labelText: uiText('ocr_language', lang)),
                      items: [
                        for (final e in languages.entries)
                          DropdownMenuItem(
                              value: e.key, child: Text(uiText(e.value, lang))),
                      ],
                      onChanged: running
                          ? null
                          : (v) {
                              if (v == null) return;
                              setState(() => settings.lang = v);
                              _persistSettings();
                            },
                    ),
                  ],
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.dir,
                    decoration: InputDecoration(
                        labelText: uiText('reading_dir', lang)),
                    items: [
                      DropdownMenuItem(
                          value: 'ltr', child: Text(uiText('dir_ltr', lang))),
                      DropdownMenuItem(
                          value: 'rtl', child: Text(uiText('dir_rtl', lang))),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.dir = v);
                            renumberBlocks(sheets, entries,
                                rtl: settings.dir == 'rtl');
                            _persistSettings();
                          },
                  ),
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.sensitivity,
                    decoration: InputDecoration(
                        labelText: uiText('sensitivity', lang)),
                    items: [
                      DropdownMenuItem(
                          value: 'low', child: Text(uiText('sens_low', lang))),
                      DropdownMenuItem(
                          value: 'normal',
                          child: Text(uiText('sens_normal', lang))),
                      DropdownMenuItem(
                          value: 'high', child: Text(uiText('sens_high', lang))),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.sensitivity = v);
                            _persistSettings();
                          },
                  ),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(uiText('loose', lang)),
                    value: settings.loose,
                    onChanged: running
                        ? null
                        : (v) {
                            setState(() => settings.loose = v);
                            _persistSettings();
                          },
                  ),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(uiText('sfx', lang)),
                    subtitle: Text(uiText('sfx_hint', lang),
                        style: const TextStyle(fontSize: 11)),
                    value: settings.sfx,
                    onChanged: running
                        ? null
                        : (v) {
                            setState(() => settings.sfx = v);
                            _persistSettings();
                          },
                  ),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(uiText('auto_hide', lang)),
                    value: settings.autoHide,
                    onChanged: running
                        ? null
                        : (v) {
                            setState(() => settings.autoHide = v);
                            _persistSettings();
                          },
                  ),
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.letterCase,
                    decoration: InputDecoration(
                        labelText: uiText('letter_case', lang)),
                    items: [
                      DropdownMenuItem(
                          value: 'original',
                          child: Text(uiText('case_original', lang))),
                      DropdownMenuItem(
                          value: 'lower',
                          child: Text(uiText('case_lower', lang))),
                      DropdownMenuItem(
                          value: 'upper',
                          child: Text(uiText('case_upper', lang))),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.letterCase = v);
                            _persistSettings();
                          },
                  ),
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.pageLabel,
                    decoration: InputDecoration(
                        labelText: uiText('page_label', lang)),
                    items: const [
                      DropdownMenuItem(value: 'Page', child: Text('Page')),
                      DropdownMenuItem(value: 'Panel', child: Text('Panel')),
                      DropdownMenuItem(value: 'Halaman', child: Text('Halaman')),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.pageLabel = v);
                            _persistSettings();
                          },
                  ),
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.uiLang,
                    decoration: InputDecoration(
                        labelText: uiText('ui_language', lang)),
                    items: const [
                      DropdownMenuItem(value: 'en', child: Text('English')),
                      DropdownMenuItem(
                          value: 'id', child: Text('Bahasa Indonesia')),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() {
                              settings.uiLang = v;
                              if (!running) {
                                statusText = uiText('ready', v);
                              }
                            });
                            _persistSettings();
                          },
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 10),
          // --------------------------------------------------- progress
          Card(
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          statusText,
                          style: TextStyle(
                            fontSize: 14,
                            color: running
                                ? scheme.primary
                                : scheme.onSurface,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                      if (running)
                        TextButton(
                          onPressed: _cancel,
                          child: Text(uiText('cancel', lang)),
                        ),
                    ],
                  ),
                  if (progressFraction != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: LinearProgressIndicator(
                          value: progressFraction!.clamp(0.0, 1.0)),
                    ),
                  if (log.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    Container(
                      constraints: const BoxConstraints(maxHeight: 110),
                      child: ListView(
                        shrinkWrap: true,
                        children: [
                          for (final line in log.length <= 6
                              ? log
                              : log.sublist(log.length - 6))
                            Text(line,
                                style: TextStyle(
                                    fontSize: 11, color: scheme.outline)),
                        ],
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
          const SizedBox(height: 10),
          // ----------------------------------------------------- actions
          Row(
            children: [
              Expanded(
                child: FilledButton.icon(
                  onPressed: (running || pending.isEmpty) ? null : _start,
                  icon: const Icon(Icons.play_arrow),
                  label: Text(uiText('start_ocr', lang)),
                ),
              ),
              const SizedBox(width: 8),
              OutlinedButton(
                onPressed: (running ||
                        (entries.isEmpty && pending.isEmpty && sheets.isEmpty))
                    ? null
                    : _clearAll,
                child: Text(uiText('clear_all', lang)),
              ),
            ],
          ),
          if (entries.isNotEmpty) ...[
            const SizedBox(height: 10),
            Card(
              child: ListTile(
                leading: Icon(Icons.check_circle_outline,
                    color: scheme.primary),
                title: Text(uiTextFmt('blocks_pages', lang, {
                  'b': '${entries.length}',
                  'p': '${sheets.length}',
                })),
                subtitle: Text(uiText('review_hint', lang)),
                trailing: const Icon(Icons.chevron_right),
                onTap: _openResults,
              ),
            ),
          ],
        ],
      ),
    );
  }
}
