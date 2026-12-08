// exporters.dart — MARKER:TEXT script + Word (.docx) export.
//
// The docx is a real OOXML package built locally with the archive
// package (no network needed, unlike the web version): title heading,
// an italic meta line, "Page N" headings and one bold colored marker
// run + text run per block — the same structure the web app produces
// through the docx JS library.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:archive/archive.dart';

import 'model.dart';

String _esc(String s) {
  return s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&apos;');
}

String _colorHex(int color) {
  final c = color & 0xFFFFFF;
  return c.toRadixString(16).toUpperCase().padLeft(6, '0');
}

String _docxParagraph({
  String? style,
  List<String> runs = const [],
  String? spacingAfter,
}) {
  final pPr = <String>[
    if (style != null) '<w:pStyle w:val="$style"/>',
    if (spacingAfter != null)
      '<w:spacing w:after="$spacingAfter"/>',
  ].join();
  final runsXml = runs.isEmpty ? '<w:r><w:t xml:space="preserve"></w:t></w:r>' : runs.join();
  return '<w:p><w:pPr>$pPr</w:pPr>$runsXml</w:p>';
}

String _docxRun(String text,
    {bool bold = false, bool italics = false, String? color, int? sizeHalfPoints}) {
  final rPr = <String>[
    if (bold) '<w:b/>',
    if (italics) '<w:i/>',
    if (color != null) '<w:color w:val="$color"/>',
    if (sizeHalfPoints != null) '<w:sz w:val="$sizeHalfPoints"/>',
  ].join();
  return '<w:r><w:rPr>$rPr</w:rPr><w:t xml:space="preserve">${_esc(text)}</w:t></w:r>';
}

/// Build the Word document for the current entries.
Uint8List buildDocx({
  required String fileName,
  required List<Entry> entries,
  required TagTable tags,
}) {
  final es = List<Entry>.from(entries)..sort((a, b) => a.num.compareTo(b.num));
  es.removeWhere((e) => flatten(e.text).isEmpty);

  final title = 'Manhwa OCR — ${fileName.isEmpty ? 'transcript' : fileName}';
  final now = DateTime.now();
  final meta = '${now.year}-${now.month.toString().padLeft(2, '0')}-${now.day.toString().padLeft(2, '0')} '
      '${now.hour.toString().padLeft(2, '0')}:${now.minute.toString().padLeft(2, '0')} · ${es.length} blocks';

  final body = <String>[
    _docxParagraph(style: 'Heading1', runs: [_docxRun(title)]),
    _docxParagraph(runs: [
      _docxRun(meta, italics: true, color: '888888', sizeHalfPoints: 18),
    ]),
  ];
  int? lastPage;
  for (final e in es) {
    if (e.page != lastPage) {
      body.add(_docxParagraph(style: 'Heading2', runs: [_docxRun('Page ${e.page}')]));
      lastPage = e.page;
    }
    final custom = e.customSym;
    final sym = (custom != null && custom.isNotEmpty) ? custom : tags.tags[e.tag]!.sym;
    body.add(_docxParagraph(
      spacingAfter: '120',
      runs: [
        _docxRun(prefixForSym(sym), bold: true, color: _colorHex(tags.tags[e.tag]!.color)),
        _docxRun(flatten(e.text)),
      ],
    ));
  }

  const documentXml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>''';

  const contentTypes = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>''';

  const rels = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>''';

  const docRels = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>''';

  final coreXml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Manhwa OCR Studio</dc:creator><dc:title>${_esc(title)}</dc:title><dcterms:created xsi:type="dcterms:W3CDTF">${now.toUtc().toIso8601String()}</dcterms:created></cp:coreProperties>''';

  const appXml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Manhwa OCR Studio</Application></Properties>''';

  const stylesXml = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Malgun Gothic"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="36"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="2E74B5"/><w:sz w:val="28"/></w:rPr></w:style></w:styles>''';

  final document = documentXml + body.join() + '</w:body></w:document>';

  final archive = Archive();
  void add(String name, String content) {
    final bytes = utf8.encode(content);
    archive.addFile(ArchiveFile(name, bytes.length, bytes));
  }

  add('[Content_Types].xml', contentTypes);
  add('_rels/.rels', rels);
  add('docProps/core.xml', coreXml);
  add('docProps/app.xml', appXml);
  add('word/_rels/document.xml.rels', docRels);
  add('word/styles.xml', stylesXml);
  add('word/document.xml', document);

  final encoded = ZipEncoder().encode(archive);
  return Uint8List.fromList(encoded ?? <int>[]);
}

/// Write the .txt script.
Future<File> writeScriptTxt(String path, String script) async {
  final f = File(path);
  await f.writeAsString(script.endsWith('\n') ? script : '$script\n',
      flush: true);
  return f;
}

/// Write the .docx document.
Future<File> writeDocx(String path,
    {required String fileName, required List<Entry> entries, required TagTable tags}) async {
  final bytes = buildDocx(fileName: fileName, entries: entries, tags: tags);
  final f = File(path);
  await f.writeAsBytes(bytes, flush: true);
  return f;
}
