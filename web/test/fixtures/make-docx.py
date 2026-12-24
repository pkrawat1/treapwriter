"""Writes the .docx fixtures of export.test.mjs, in the markup Word itself
writes. Run from anywhere after changing one: python3 make-docx.py"""
import base64
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
NS = (f'xmlns:w="{W}" xmlns:r="{R}" '
      'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
      'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
      'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" '
      'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" '
      'xmlns:v="urn:schemas-microsoft-com:vml"')
DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==')


def p(text='', style=None, num=None, ppr='', rpr=''):
    pr = (f'<w:pStyle w:val="{style}"/>' if style else '')
    if num:
        pr += f'<w:numPr><w:ilvl w:val="{num[1]}"/><w:numId w:val="{num[0]}"/></w:numPr>'
    pr += ppr
    run = f'<w:r w:rsidR="00A77B3E">{f"<w:rPr>{rpr}</w:rPr>" if rpr else ""}<w:t xml:space="preserve">{text}</w:t></w:r>' if text else ''
    return f'<w:p w:rsidR="00A77B3E" w:rsidRDefault="00A77B3E">{f"<w:pPr>{pr}</w:pPr>" if pr else ""}{run}</w:p>'


def tc(body, width, extra=''):
    return f'<w:tc><w:tcPr><w:tcW w:w="{width}" w:type="dxa"/>{extra}</w:tcPr>{body}</w:tc>'


SECT = '<w:sectPr w:rsidR="00A77B3E"><w:headerReference w:type="default" r:id="rId8"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

STYLES = f'''{DECL}<w:styles {NS}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="berschrift1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="2F5496"/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>
<w:style w:type="paragraph" w:customStyle="1" w:styleId="Warning"><w:name w:val="Warning"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:rPr><w:b/><w:bCs/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
</w:styles>'''


def levels(kind):
    out = ''
    for i in range(9):
        fmt = 'bullet' if kind == 'bullet' else ['decimal', 'lowerLetter', 'lowerRoman'][i % 3]
        text = '\uf0b7' if kind == 'bullet' else f'%{i + 1}.'
        out += (f'<w:lvl w:ilvl="{i}" w:tplc="04090001"><w:start w:val="{5 if kind == "five" and i == 0 else 1}"/><w:numFmt w:val="{fmt}"/>'
                f'<w:lvlText w:val="{text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="{720 * (i + 1)}" w:hanging="360"/></w:pPr></w:lvl>')
    return out


NUMBERING = (f'{DECL}<w:numbering {NS}>'
             f'<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>{levels("number")}</w:abstractNum>'
             f'<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>{levels("bullet")}</w:abstractNum>'
             f'<w:abstractNum w:abstractNumId="2"><w:multiLevelType w:val="hybridMultilevel"/>{levels("five")}</w:abstractNum>'
             '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
             '<w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num></w:numbering>')


def rels(items):
    body = ''.join(f'<Relationship Id="{i}" Type="{t if "/" in t else R + "/" + t}" Target="{target}"{mode}/>' for i, t, target, mode in items)
    return f'{DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{body}</Relationships>'


def write(name, body, extra_rels=(), extra=()):
    external = ' TargetMode="External"'
    doc_rels = rels([
        ('rId1', 'styles', 'styles.xml', ''), ('rId2', 'numbering', 'numbering.xml', ''), ('rId8', 'header', 'header1.xml', ''),
        *[(i, t, target, external if ext else '') for i, t, target, ext in extra_rels]])
    parts = [
        ('[Content_Types].xml', f'{DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
        ('_rels/.rels', rels([('rId1', 'officeDocument', 'word/document.xml', '')])),
        ('word/document.xml', f'{DECL}<w:document {NS}><w:body>{body}{SECT}</w:body></w:document>'),
        ('word/_rels/document.xml.rels', doc_rels),
        ('word/styles.xml', STYLES),
        ('word/numbering.xml', NUMBERING),
        ('word/header1.xml', f'{DECL}<w:hdr {NS}><w:p/></w:hdr>'),
        *extra,
    ]
    with zipfile.ZipFile(os.path.join(HERE, name), 'w', zipfile.ZIP_DEFLATED) as z:
        for part, data in parts:
            z.writestr(zipfile.ZipInfo(part, (1980, 1, 1, 0, 0, 0)), data, zipfile.ZIP_DEFLATED)


def field(code, shown):
    mark = lambda kind: f'<w:r><w:fldChar w:fldCharType="{kind}"/></w:r>'
    return f'{mark("begin")}<w:r><w:instrText xml:space="preserve"> {code} </w:instrText></w:r>{mark("separate")}<w:r><w:t>{shown}</w:t></w:r>{mark("end")}'


PICTURE = ('<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1" descr="A dot"/><a:graphic>'
           '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip {}/></pic:blipFill></pic:pic>'
           '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>')

TEXT_BOX = ('<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent>'
            '<w:p><w:r><w:t>Boxed text</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>'
            '<mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Boxed text</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r>')

LINK = '<w:hyperlink {}><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>{}</w:t></w:r></w:hyperlink>'

word = ''.join([
    p('\u00dcberschrift', 'berschrift1'),
    '<w:p><w:r><w:t xml:space="preserve">Plain </w:t></w:r><w:r><w:rPr><w:rStyle w:val="Strong"/></w:rPr><w:t>strong</w:t></w:r>'
    '<w:r><w:rPr><w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/><w:i/><w:color w:val="C00000"/><w:sz w:val="28"/><w:highlight w:val="yellow"/></w:rPr><w:t xml:space="preserve"> styled</w:t></w:r>'
    '<w:r><w:tab/><w:t>tab</w:t><w:br/><w:t>\U0001F600 line</w:t></w:r></w:p>',
    p('First', 'ListParagraph', (1, 0)),
    p('Nested', 'ListParagraph', (1, 1)),
    p('Second', 'ListParagraph', (1, 0)),
    p('A note between', 'ListParagraph'),
    p('Third', 'ListParagraph', (1, 0)),
    p('Bullet', 'ListParagraph', (2, 0)),
    p('From five', 'ListParagraph', (3, 0)),
    p('Six', 'ListParagraph', (3, 0)),
    '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="3000"/><w:gridCol w:w="1500"/></w:tblGrid>'
    '<w:tr><w:trPr><w:tblHeader/></w:trPr>' + tc(p('Wide'), 4500, '<w:gridSpan w:val="2"/>') + tc(p('Tall'), 1500, '<w:vMerge w:val="restart"/>') + '</w:tr>'
    '<w:tr>' + tc(p('a'), 1500) + tc(p('b') + p('one', 'ListParagraph', (2, 0)), 3000) + tc(p(), 1500, '<w:vMerge/>') + '</w:tr>'
    '<w:tr>' + tc(p('c'), 1500) + tc(p(), 3000) + tc(p(), 1500, '<w:vMerge/>') + '</w:tr></w:tbl>',
    p(),
    p('Watch out', 'Warning'),
    f'<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r>{LINK.format(chr(114) + ":id=" + chr(34) + "rId20" + chr(34), "site")}<w:r><w:t xml:space="preserve"> or </w:t></w:r>{LINK.format("r:id=" + chr(34) + "rId21" + chr(34), "script")}'
    f'<w:r><w:t xml:space="preserve"> on </w:t></w:r>{field("PAGE", "7")}<w:r><w:t xml:space="preserve"> </w:t></w:r>{field("HYPERLINK &quot;https://example.com/f&quot;", "field")}</w:p>',
    f'<w:p><w:pPr><w:jc w:val="right"/></w:pPr>{PICTURE.format("r:embed=" + chr(34) + "rId22" + chr(34))}</w:p>',
    f'<w:p>{PICTURE.format("r:link=" + chr(34) + "rId23" + chr(34))}</w:p>',
    f'<w:p>{TEXT_BOX}<w:r><w:t>After the box</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>',
])
write('word-lists-table.docx', word, [
    ('rId20', 'hyperlink', 'https://example.com/a', True), ('rId21', 'hyperlink', 'javascript:alert(1)', True),
    ('rId22', 'image', 'media/image1.png', False), ('rId23', 'image', 'https://tracker.example/p.png', True),
], [('word/media/image1.png', PNG)])

WHO = 'w:id="1" w:author="Ada" w:date="2026-01-01T00:00:00Z"'
changes = ''.join([
    f'<w:p><w:r><w:t xml:space="preserve">Kept </w:t></w:r><w:ins {WHO}><w:r><w:t xml:space="preserve">added </w:t></w:r></w:ins>'
    f'<w:del {WHO}><w:r><w:delText xml:space="preserve">removed </w:delText></w:r></w:del><w:r><w:t>end.</w:t></w:r></w:p>',
    f'<w:p><w:pPr><w:rPr><w:del {WHO}/></w:rPr></w:pPr><w:r><w:t xml:space="preserve">Joined </w:t></w:r></w:p>',
    '<w:p><w:r><w:t>to this.</w:t></w:r></w:p>',
    f'<w:p><w:r><w:rPr><w:i/><w:rPrChange {WHO}><w:rPr><w:b/></w:rPr></w:rPrChange></w:rPr><w:t>Restyled</w:t></w:r></w:p>',
    '<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr>' + tc(p('stays'), 2000) + '</w:tr>'
    f'<w:tr><w:trPr><w:del {WHO}/></w:trPr>' + tc(p(), 2000) + '</w:tr></w:tbl>',
    p('Last'),
])
write('word-tracked-changes.docx', changes)

MS = 'http://schemas.microsoft.com/office'
CNS = (f'{NS} xmlns:w14="{MS}/word/2010/wordml" xmlns:w15="{MS}/word/2012/wordml" xmlns:w16cid="{MS}/word/2016/wordml/cid" '
       f'xmlns:w16cex="{MS}/word/2018/wordml/cex" mc:Ignorable="w14 w15 w16cid w16cex"')


def comment(cid, author, date, lines, paras):
    body = ''
    for i, (line, para) in enumerate(zip(lines, paras)):
        ref = '<w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:annotationRef/></w:r>' if i == 0 else ''
        body += f'<w:p w14:paraId="{para}" w14:textId="77777777" w:rsidR="00A77B3E" w:rsidRDefault="00A77B3E"><w:pPr><w:pStyle w:val="CommentText"/></w:pPr>{ref}<w:r><w:t>{line}</w:t></w:r></w:p>'
    return f'<w:comment w:id="{cid}" w:author="{author}" w:date="{date}" w:initials="{author[0]}">{body}</w:comment>'


def ranges(kind, *ids):
    if kind == 'Start':
        return ''.join(f'<w:commentRangeStart w:id="{i}"/>' for i in ids)
    return ''.join(f'<w:commentRangeEnd w:id="{i}"/><w:r><w:rPr><w:rStyle w:val="CommentReference"/></w:rPr><w:commentReference w:id="{i}"/></w:r>' for i in ids)


def r(text):
    return f'<w:r><w:t xml:space="preserve">{text}</w:t></w:r>'


commented = ''.join([
    f'<w:p>{r("The ")}{ranges("Start", 0, 1)}{r("quick ")}{ranges("Start", 2)}{r("brown")}{ranges("End", 0, 1)}{r(" fox")}{ranges("End", 2)}{r(" jumps.")}</w:p>',
    f'<w:p>{r("From ")}{ranges("Start", 3)}{r("here")}</w:p>',
    f'<w:p>{r("to here")}{ranges("End", 3)}{r(" and on.")}</w:p>',
    f'<w:p>{ranges("Start", 4)}{PICTURE.format("r:embed=" + chr(34) + "rId22" + chr(34))}{ranges("End", 4)}</w:p>',
    p('A caption'),
    f'<w:p>{r("At a caret")}{ranges("End", 5)}</w:p>',
])
COMMENTS = ''.join([
    # As Word 365 keeps them: the time on the author's clock, with a Z.
    comment(0, 'Ada Lovelace', '2026-02-03T09:35:00Z', ['Which fox?', 'There are two.'], ['1A000001', '1A000002']),
    comment(1, 'Grace', '2026-02-03T10:00:00Z', ['The brown one &amp; only'], ['1A000003']),
    comment(2, 'Grace', '2026-02-03T11:00:00Z', ['Overlapping'], ['1A000004']),
    comment(3, 'Ada Lovelace', '2026-02-04T11:00:00Z', ['Settled'], ['1A000005']),
    comment(4, 'Grace', '2026-02-05T11:00:00Z', ['On the picture'], ['1A000006']),
    comment(5, 'Grace', '2026-02-06T11:00:00Z', ['Nowhere in particular'], ['1A000007']),
])
EXTENDED = ''.join(f'<w15:commentEx w15:paraId="1A00000{n}"{parent} w15:done="{done}"/>' for n, parent, done in [
    (2, '', 0), (3, ' w15:paraIdParent="1A000002"', 0), (4, '', 0), (5, '', 1), (6, '', 0), (7, '', 0)])
write('word-comments.docx', commented, [
    ('rId22', 'image', 'media/image1.png', False), ('rId30', 'comments', 'comments.xml', False),
    ('rId31', f'{MS}/2011/relationships/commentsExtended', 'commentsExtended.xml', False),
    ('rId32', f'{MS}/2016/09/relationships/commentsIds', 'commentsIds.xml', False),
    ('rId33', f'{MS}/2018/08/relationships/commentsExtensible', 'commentsExtensible.xml', False),
], [
    ('word/media/image1.png', PNG),
    ('docProps/app.xml', f'{DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Office Word</Application></Properties>'),
    ('word/comments.xml', f'{DECL}<w:comments {CNS}>{COMMENTS}</w:comments>'),
    ('word/commentsExtended.xml', f'{DECL}<w15:commentsEx {CNS}>{EXTENDED}</w15:commentsEx>'),
    ('word/commentsIds.xml', f'{DECL}<w16cid:commentsIds {CNS}><w16cid:commentId w16cid:paraId="1A000002" w16cid:durableId="2B000001"/></w16cid:commentsIds>'),
    ('word/commentsExtensible.xml', f'{DECL}<w16cex:commentsExtensible {CNS}><w16cex:commentExtensible w16cex:durableId="2B000001" w16cex:dateUtc="2026-02-03T04:05:00Z"/></w16cex:commentsExtensible>'),
])


# As Word writes notes: two separators nothing refers to, then the notes, each
# beginning with its own number.
def note(kind, nid, first, more='', mark=None):
    style = f'{kind.capitalize()}Text'
    number = f'<w:r><w:rPr><w:rStyle w:val="{kind.capitalize()}Reference"/></w:rPr>{mark or f"<w:{kind}Ref/>"}</w:r>'
    return (f'<w:{kind} w:id="{nid}"><w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr>{number}{first}</w:p>{more}</w:{kind}>')


def notes(kind, items):
    line = lambda nid, t, el: f'<w:{kind} w:type="{t}" w:id="{nid}"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:{el}/></w:r></w:p></w:{kind}>'
    return f'{DECL}<w:{kind}s {NS}>{line(-1, "separator", "separator")}{line(0, "continuationSeparator", "continuationSeparator")}{items}</w:{kind}s>'


def ref(kind, nid, custom=''):
    mark = f'<w:t>{custom}</w:t>' if custom else ''
    follows = ' w:customMarkFollows="1"' if custom else ''
    return f'<w:r><w:rPr><w:rStyle w:val="{kind.capitalize()}Reference"/></w:rPr><w:{kind}Reference{follows} w:id="{nid}"/>{mark}</w:r>'


NOTE_STYLES = ''.join(
    f'<w:style w:type="paragraph" w:styleId="{k}Text"><w:name w:val="{k.lower()} text"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>'
    f'<w:style w:type="character" w:styleId="{k}Reference"><w:name w:val="{k.lower()} reference"/><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>'
    for k in ('Footnote', 'Endnote'))
STYLES = STYLES.replace('</w:styles>', f'{NOTE_STYLES}</w:styles>')
CELL = f'<w:p>{r("Ants")}{ref("footnote", 2)}</w:p>'
noted = ''.join([
    f'<w:p>{r("Bees dance")}{ref("footnote", 1)}{r(" to talk")}{ref("endnote", 1)}{r(".")}</w:p>',
    f'<w:p>{r("Wasps do not")}{ref("footnote", 3, "*")}{r(".")}</w:p>',
    f'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr>{tc(CELL, 3000)}</w:tr></w:tbl>',
    p('The end'),
])
write('word-footnotes.docx', noted, [
    ('rId20', 'footnotes', 'footnotes.xml', False), ('rId21', 'endnotes', 'endnotes.xml', False),
], [
    ('word/footnotes.xml', notes('footnote', ''.join([
        note('footnote', 1, r(' See ') + f'<w:hyperlink r:id="rId1">{r("Frisch")}</w:hyperlink>' + r('.'), p('Chapter two.', 'FootnoteText')),
        note('footnote', 2, r(' Some species.')),
        note('footnote', 3, r(' Mostly.'), mark='<w:t>*</w:t>'),
    ]))),
    ('word/_rels/footnotes.xml.rels', rels([('rId1', 'hyperlink', 'https://example.com/frisch', ' TargetMode="External"')])),
    ('word/endnotes.xml', notes('endnote', note('endnote', 1, r(' At the back.')))),
])
