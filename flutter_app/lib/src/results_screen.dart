// results_screen.dart — block editor + script export UI.
//
// One card per block: number badge, the seven tag buttons (editable
// symbols), a custom-marker field, the text and a delete button — the
// mobile equivalent of the web app's results panel. Bottom bar with a
// live script preview and Copy / .txt / .docx / Share actions.
import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

import 'exporters.dart';
import 'model.dart';

class ResultsScreen extends StatefulWidget {
  final List<Sheet> sheets;
  final List<Entry> entries;
  final AppSettings settings;
  final String fileName;
  final void Function() onChanged;

  const ResultsScreen({
    super.key,
    required this.sheets,
    required this.entries,
    required this.settings,
    required this.fileName,
    required this.onChanged,
  });

  @override
  State<ResultsScreen> createState() => _ResultsScreenState();
}

class _ResultsScreenState extends State<ResultsScreen> {
  final Map<int, TextEditingController> _controllers = {};
  final Map<int, TextEditingController> _symControllers = {};
  int _nextManualId = 1000000;

  @override
  void dispose() {
    for (final c in _controllers.values) {
      c.dispose();
    }
    for (final c in _symControllers.values) {
      c.dispose();
    }
    super.dispose();
  }

  TextEditingController _textControllerFor(Entry e) {
    return _controllers.putIfAbsent(e.id, () => TextEditingController(text: e.text));
  }

  TextEditingController _symControllerFor(Entry e) {
    return _symControllers.putIfAbsent(e.id, () => TextEditingController(text: e.customSym ?? ''));
  }

  void _refresh() {
    setState(() {});
    widget.onChanged();
  }

  void _delete(Entry e) {
    widget.entries.remove(e);
    _controllers.remove(e.id)?.dispose();
    _symControllers.remove(e.id)?.dispose();
    renumberBlocks(widget.sheets, widget.entries,
        rtl: widget.settings.dir == 'rtl');
    _refresh();
  }

  void _addManualBlock() {
    if (widget.sheets.isEmpty) return;
    final sheet = widget.sheets.last;
    widget.entries.add(Entry(
      id: _nextManualId++,
      sheetId: sheet.id,
      page: sheet.page,
      tag: 'NORMAL',
      manual: true,
      cx: 0.5,
      cy: 0.97,
      w: 0.1,
      h: 0.03,
      x: 0.45,
      y: 0.955,
      text: '',
    ));
    renumberBlocks(widget.sheets, widget.entries,
        rtl: widget.settings.dir == 'rtl');
    _refresh();
  }

  Future<void> _editTags() async {
    await showDialog<void>(
      context: context,
      builder: (ctx) => _TagEditorDialog(settings: widget.settings),
    );
    await widget.settings.save(File(_settingsPath()));
    _refresh();
  }

  String _settingsPath() {
    // stored in the documents dir chosen by the home screen
    return _settingsFilePathGlobal ?? p.join(Directory.systemTemp.path, 'settings.json');
  }

  Future<void> _copyScript() async {
    final script = buildScript(widget.entries, widget.settings.tags);
    if (script.isEmpty) {
      _toast('Nothing to export yet.');
      return;
    }
    await Clipboard.setData(ClipboardData(text: script));
    _toast('Script copied to clipboard.');
  }

  Future<(String, List<int>)> _exportBytes(bool docx) async {
    final base = baseName(widget.fileName);
    if (docx) {
      final bytes = buildDocx(
        fileName: widget.fileName,
        entries: widget.entries,
        tags: widget.settings.tags,
      );
      return ('$base-script.docx', bytes);
    }
    final script = buildScript(widget.entries, widget.settings.tags);
    final bytes = utf8.encode(script.isEmpty ? '' : '$script\n');
    return ('$base-script.txt', bytes);
  }

  Future<void> _save(bool docx) async {
    if (buildScript(widget.entries, widget.settings.tags).isEmpty) {
      _toast('Nothing to export yet.');
      return;
    }
    try {
      final (name, bytes) = await _exportBytes(docx);
      if (Platform.isAndroid) {
        // app-specific external dir, then share sheet
        final dir = await getExternalStorageDirectory();
        final outDir = Directory(p.join(dir?.path ??
            (await getApplicationDocumentsDirectory()).path, 'ocr-scripts'));
        await outDir.create(recursive: true);
        final f = File(p.join(outDir.path, name));
        await f.writeAsBytes(bytes, flush: true);
        await Share.shareXFiles([XFile(f.path)],
            subject: 'Manhwa OCR script');
      } else {
        final String? path = await FilePicker.platform.saveFile(
            dialogTitle: 'Save script',
            fileName: name,
            type: FileType.custom,
            allowedExtensions: [docx ? 'docx' : 'txt'],
        );
        if (path == null) return;
        if (!path.toLowerCase().endsWith(docx ? '.docx' : '.txt')) {
          await File(path + (docx ? '.docx' : '.txt')).writeAsBytes(bytes, flush: true);
        } else {
          await File(path).writeAsBytes(bytes, flush: true);
        }
        _toast('Saved.');
      }
    } catch (e) {
      _toast('Export failed: $e');
    }
  }

  void _toast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  @override
  Widget build(BuildContext context) {
    final entries = List<Entry>.from(widget.entries)
      ..sort((a, b) => a.num.compareTo(b.num));
    final tags = widget.settings.tags;
    final script = buildScript(widget.entries, tags);

    return Scaffold(
      appBar: AppBar(
        title: Text('Blocks — ${entries.length}'),
        actions: [
          IconButton(
            tooltip: 'Edit tag symbols',
            icon: const Icon(Icons.sell_outlined),
            onPressed: _editTags,
          ),
          IconButton(
            tooltip: 'Add a block manually',
            icon: const Icon(Icons.add),
            onPressed: widget.sheets.isEmpty ? null : _addManualBlock,
          ),
        ],
      ),
      body: entries.isEmpty
          ? const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text(
                  'Detected blocks appear here — one card per bubble or text group.',
                  textAlign: TextAlign.center,
                ),
              ),
            )
          : ListView.builder(
              padding: const EdgeInsets.fromLTRB(12, 12, 12, 12),
              itemCount: entries.length,
              itemBuilder: (ctx, i) => _EntryCard(
                entry: entries[i],
                tags: tags,
                textController: _textControllerFor(entries[i]),
                symController: _symControllerFor(entries[i]),
                onChanged: _refresh,
                onDelete: () => _delete(entries[i]),
              ),
            ),
      bottomNavigationBar: SafeArea(
        child: Container(
          color: Theme.of(context).colorScheme.surfaceContainerHighest
              .withAlpha(120),
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Container(
                constraints: const BoxConstraints(maxHeight: 110),
                padding: const EdgeInsets.all(8),
                decoration: BoxDecoration(
                  color: Theme.of(context).colorScheme.surface,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: SingleChildScrollView(
                  child: SelectableText(
                    script.isEmpty ? '— nothing yet —' : script,
                    style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                  ),
                ),
              ),
              const SizedBox(height: 8),
              Wrap(
                alignment: WrapAlignment.spaceEvenly,
                spacing: 8,
                runSpacing: 4,
                children: [
                  FilledButton.icon(
                    onPressed: _copyScript,
                    icon: const Icon(Icons.copy, size: 18),
                    label: const Text('Copy'),
                  ),
                  OutlinedButton.icon(
                    onPressed: () => _save(false),
                    icon: const Icon(Icons.description_outlined, size: 18),
                    label: const Text('.txt'),
                  ),
                  OutlinedButton.icon(
                    onPressed: () => _save(true),
                    icon: const Icon(Icons.article_outlined, size: 18),
                    label: const Text('.docx'),
                  ),
                  if (Platform.isAndroid)
                    OutlinedButton.icon(
                      onPressed: () => _save(false),
                      icon: const Icon(Icons.share, size: 18),
                      label: const Text('Share'),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String? _settingsFilePathGlobal;

/// Called by the home screen so the results screen can persist tags.
void setSettingsFilePath(String path) {
  _settingsFilePathGlobal = path;
}

// ------------------------------------------------------------------- card

class _EntryCard extends StatelessWidget {
  final Entry entry;
  final TagTable tags;
  final TextEditingController textController;
  final TextEditingController symController;
  final VoidCallback onChanged;
  final VoidCallback onDelete;

  const _EntryCard({
    required this.entry,
    required this.tags,
    required this.textController,
    required this.symController,
    required this.onChanged,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final tag = tags.tags[entry.tag] ?? tags.tags['NORMAL']!;
    final scheme = Theme.of(context).colorScheme;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 5),
      clipBehavior: Clip.antiAlias,
      child: Container(
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: Color(tag.color), width: 4)),
        ),
        padding: const EdgeInsets.fromLTRB(10, 8, 8, 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                  decoration: BoxDecoration(
                    color: Color(tag.color).withAlpha(60),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text('#${entry.num}',
                      style: const TextStyle(
                          fontWeight: FontWeight.bold, fontSize: 13)),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Wrap(
                    spacing: 4,
                    runSpacing: 4,
                    children: [
                      for (final k in tagKeys)
                        _TagChip(
                          label: tags.tags[k]!.sym,
                          tooltip: '${tags.tags[k]!.name} — ${tags.tags[k]!.hint}',
                          color: Color(tags.tags[k]!.color),
                          selected: entry.customSym == null && entry.tag == k,
                          onTap: () {
                            entry.tag = k;
                            entry.customSym = null;
                            symController.clear();
                            onChanged();
                          },
                        ),
                    ],
                  ),
                ),
                SizedBox(
                  width: 86,
                  child: TextField(
                    controller: symController,
                    decoration: const InputDecoration(
                      isDense: true,
                      hintText: 'custom…',
                      border: OutlineInputBorder(),
                      contentPadding:
                          EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                    ),
                    style: const TextStyle(fontSize: 13),
                    onEditingComplete: () {
                      final v = symController.text.trim();
                      entry.customSym = v.isEmpty ? null : v;
                      onChanged();
                    },
                    onChanged: (_) {},
                  ),
                ),
                IconButton(
                  tooltip: 'Remove this block',
                  icon: Icon(Icons.delete_outline,
                      size: 20, color: scheme.error),
                  onPressed: onDelete,
                ),
              ],
            ),
            TextField(
              controller: textController,
              maxLines: null,
              minLines: 1,
              decoration: const InputDecoration(
                isDense: true,
                border: InputBorder.none,
                hintText: '(no text detected — type here)',
              ),
              style: const TextStyle(fontSize: 14),
              onChanged: (v) {
                entry.text = v;
                onChanged();
              },
            ),
            const SizedBox(height: 2),
            Wrap(
              spacing: 10,
              children: [
                Text('page ${entry.page}',
                    style:
                        TextStyle(fontSize: 11, color: scheme.outline)),
                if (entry.manual)
                  Text('manual',
                      style: TextStyle(fontSize: 11, color: scheme.outline)),
                if (entry.looseEntry)
                  Text('outside bubble',
                      style: TextStyle(fontSize: 11, color: scheme.outline)),
                if (entry.splitFrom != null)
                  Text('split',
                      style: TextStyle(fontSize: 11, color: scheme.outline)),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _TagChip extends StatelessWidget {
  final String label;
  final String tooltip;
  final Color color;
  final bool selected;
  final VoidCallback onTap;

  const _TagChip({
    required this.label,
    required this.tooltip,
    required this.color,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(8),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
          decoration: BoxDecoration(
            color: selected ? color.withAlpha(80) : Colors.transparent,
            border: Border.all(
                color: selected ? color : color.withAlpha(90),
                width: selected ? 1.6 : 1),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Text(
            label,
            style: TextStyle(
                fontSize: 12,
                fontWeight: selected ? FontWeight.bold : FontWeight.w500,
                color: color),
          ),
        ),
      ),
    );
  }
}

// ------------------------------------------------------------- tag editor

class _TagEditorDialog extends StatefulWidget {
  final AppSettings settings;
  const _TagEditorDialog({required this.settings});

  @override
  State<_TagEditorDialog> createState() => _TagEditorDialogState();
}

class _TagEditorDialogState extends State<_TagEditorDialog> {
  late final Map<String, TextEditingController> _controllers;

  @override
  void initState() {
    super.initState();
    _controllers = {
      for (final k in tagKeys)
        k: TextEditingController(text: widget.settings.tags.tags[k]!.sym),
    };
  }

  @override
  void dispose() {
    for (final c in _controllers.values) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Tag format'),
      content: SizedBox(
        width: 380,
        child: ListView(
          shrinkWrap: true,
          children: [
            for (final k in tagKeys)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    Container(
                      width: 14,
                      height: 14,
                      decoration: BoxDecoration(
                        color: Color(widget.settings.tags.tags[k]!.color),
                        shape: BoxShape.circle,
                      ),
                    ),
                    const SizedBox(width: 10),
                    SizedBox(
                      width: 84,
                      child: TextField(
                        controller: _controllers[k],
                        decoration: const InputDecoration(
                          isDense: true,
                          border: OutlineInputBorder(),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(widget.settings.tags.tags[k]!.name,
                              style: const TextStyle(
                                  fontWeight: FontWeight.bold, fontSize: 13)),
                          Text(widget.settings.tags.tags[k]!.hint,
                              style:
                                  const TextStyle(fontSize: 11, color: Colors.grey)),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            const SizedBox(height: 6),
            const Text(
              'Every symbol is editable. The script uses SYMBOL: before the text '
              '(a symbol ending in ":" like :: is used as-is).',
              style: TextStyle(fontSize: 12, color: Colors.grey),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Close'),
        ),
        FilledButton(
          onPressed: () {
            for (final k in tagKeys) {
              final v = _controllers[k]!.text.trim();
              widget.settings.tags.tags[k]!.sym =
                  v.isEmpty ? defaultTagSyms[k]! : v;
            }
            Navigator.of(context).pop();
          },
          child: const Text('Apply'),
        ),
      ],
    );
  }
}
