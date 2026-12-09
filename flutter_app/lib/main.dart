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

  bool running = false;
  bool cancelRequested = false;
  String statusText = 'Ready';
  double? progressFraction;
  final List<String> log = [];

  static const Map<String, String> languages = {
    'kor+eng': 'Korean + English',
    'eng': 'English',
    'jpn+eng': 'Japanese + English',
    'chi_sim+eng': 'Chinese (Simplified) + English',
    'chi_tra+eng': 'Chinese (Traditional) + English',
    'jpn': 'Japanese',
    'kor': 'Korean',
  };

  @override
  void initState() {
    super.initState();
    _loadSettings();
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
      });
    } catch (_) {}
  }

  Future<void> _persistSettings() async {
    await settings.save(settingsFile ?? File('settings.json'));
  }

  Future<void> _pickFiles() async {
    if (running) {
      _toast('Still processing — please wait or cancel first.');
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
    setState(() {
      running = true;
      cancelRequested = false;
    });
    final engine = createOcrEngine();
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
        if (!cancelRequested) {
          setState(() {
            pending.remove(f);
          });
        }
      }
      renumberBlocks(sheets, entries, rtl: settings.dir == 'rtl');
      _setStatus(
        cancelRequested
            ? 'Cancelled'
            : 'Done — ${entries.length} blocks on ${sheets.length} pages',
        null,
      );
      if (!cancelRequested && entries.isNotEmpty && mounted) {
        _openResults();
      }
    } catch (e) {
      _setStatus('Error', null);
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
      statusText = 'Cancelling…';
    });
  }

  void _clearAll() {
    if (running) {
      _toast('Cancel processing first.');
      return;
    }
    setState(() {
      sheets.clear();
      entries.clear();
      pending.clear();
      fileName = '';
      statusText = 'Ready';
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
    return Scaffold(
      appBar: AppBar(
        title: const Text('Manhwa OCR Studio'),
        actions: [
          IconButton(
            tooltip: 'Open results',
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
                  Text('Upload',
                      style: Theme.of(context)
                          .textTheme
                          .titleMedium
                          ?.copyWith(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 8),
                  FilledButton.icon(
                    onPressed: running ? null : _pickFiles,
                    icon: const Icon(Icons.add_photo_alternate_outlined),
                    label: const Text('Add images or PDF'),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    'JPG · PNG · WebP · GIF · BMP · PDF — everything runs on your device.',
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
                  Text('Settings',
                      style: Theme.of(context)
                          .textTheme
                          .titleMedium
                          ?.copyWith(fontWeight: FontWeight.bold)),
                  DropdownButtonFormField<String>(
                    value: settings.lang,
                    decoration:
                        const InputDecoration(labelText: 'OCR language'),
                    items: [
                      for (final e in languages.entries)
                        DropdownMenuItem(value: e.key, child: Text(e.value)),
                    ],
                    onChanged: running
                        ? null
                        : (v) {
                            if (v == null) return;
                            setState(() => settings.lang = v);
                            _persistSettings();
                          },
                  ),
                  const SizedBox(height: 4),
                  DropdownButtonFormField<String>(
                    value: settings.dir,
                    decoration:
                        const InputDecoration(labelText: 'Reading direction'),
                    items: const [
                      DropdownMenuItem(
                          value: 'ltr',
                          child: Text('Left → right (manhwa / webtoon)')),
                      DropdownMenuItem(
                          value: 'rtl', child: Text('Right ← left (manga)')),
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
                    decoration: const InputDecoration(
                        labelText: 'Detection sensitivity'),
                    items: const [
                      DropdownMenuItem(
                          value: 'low', child: Text('Low — only clear bubbles')),
                      DropdownMenuItem(
                          value: 'normal', child: Text('Normal')),
                      DropdownMenuItem(
                          value: 'high',
                          child: Text('High — catches faint / tinted bubbles')),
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
                    title: const Text('Capture text outside bubbles (OT / ST)'),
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
                    title: const Text('Hide empty & garbage blocks'),
                    value: settings.autoHide,
                    onChanged: running
                        ? null
                        : (v) {
                            setState(() => settings.autoHide = v);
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
                          child: const Text('Cancel'),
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
                  label: const Text('Start OCR'),
                ),
              ),
              const SizedBox(width: 8),
              OutlinedButton(
                onPressed: (running ||
                        (entries.isEmpty && pending.isEmpty && sheets.isEmpty))
                    ? null
                    : _clearAll,
                child: const Text('Clear all'),
              ),
            ],
          ),
          if (entries.isNotEmpty) ...[
            const SizedBox(height: 10),
            Card(
              child: ListTile(
                leading: Icon(Icons.check_circle_outline,
                    color: scheme.primary),
                title: Text('${entries.length} blocks on ${sheets.length} pages'),
                subtitle: const Text('Review tags, fix text, export the script'),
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
