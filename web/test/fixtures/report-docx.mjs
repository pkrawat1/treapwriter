// A report as Word writes one, for the tests of headers and footers: three
// sections (the second landscape, the third with the headers of the second),
// other headers on first and even pages, a logo, a watermark, page numbers in
// fields, a text box, and headers that lean on the file's own styles, theme
// and defaults. The browser tests load this too.
import { zipStore } from '../../src/export/zip.js';

const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const O = 'http://schemas.openxmlformats.org';
const REL = `${O}/officeDocument/2006/relationships`;
const TYPE = 'application/vnd.openxmlformats-officedocument';
export const NS = `xmlns:w="${O}/wordprocessingml/2006/main" xmlns:r="${REL}" xmlns:mc="${O}/markup-compatibility/2006" `
  + `xmlns:wp="${O}/drawingml/2006/wordprocessingDrawing" xmlns:a="${O}/drawingml/2006/main" xmlns:pic="${O}/drawingml/2006/picture" `
  + 'xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" '
  + 'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" mc:Ignorable="w14"';

export const LOGO = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
export const EMF = Uint8Array.from({ length: 120 }, (_, i) => (i * 7) & 0xff);

export const para = (text, ppr = '') => `<w:p w:rsidR="00A1"><w:pPr>${ppr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const picture = (rid) => `<w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Logo"/><a:graphic><a:graphicData uri="${O}/drawingml/2006/picture">`
  + `<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
  + '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
const field = (code, shown) => `<w:r><w:rPr><w:rStyle w:val="PageNumber"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${code} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${shown}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;

export const HEADERS = {
  'header1.xml': `<w:hdr ${NS}><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr>${picture('rId1')}<w:r><w:tab/><w:t>Annual report</w:t></w:r><w:r><w:tab/></w:r>`
    + `<w:hyperlink r:id="rId2"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>Site</w:t></w:r></w:hyperlink></w:p>`
    + '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>In a table</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p/></w:hdr>',
  'header2.xml': `<w:hdr ${NS}><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>First page</w:t></w:r></w:p>`
    + `<w:p><w:r><w:pict><v:shape id="WordPictureWatermark1" type="#_x0000_t75" style="width:400pt;height:200pt" o:spid="_x0000_s2050"><v:imagedata r:id="rId1" o:title="mark"/></v:shape></w:pict></w:r></w:p></w:hdr>`,
  'header3.xml': `<w:hdr ${NS}><w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr><w:r><w:t>Tables &amp; figures caf\u00e9</w:t></w:r></w:p></w:hdr>`,
  'footer1.xml': `<w:ftr ${NS}><w:p><w:pPr><w:pStyle w:val="Footer"/><w:framePr w:wrap="around"/></w:pPr><w:r><w:t xml:space="preserve">Page </w:t></w:r>${field('PAGE', '1')}<w:r><w:t xml:space="preserve"> of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p></w:ftr>`,
  'footer2.xml': `<w:ftr ${NS}><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>${field('PAGE \\* roman', 'ii')}</w:p>`
    + '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="2" name="Box"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr/><wps:txbx><w:txbxContent><w:p><w:r><w:t>Even</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback><w:r><w:t>Even</w:t></w:r></mc:Fallback></mc:AlternateContent></w:r></w:p></w:ftr>',
};

const STYLES = `<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/><w:sz w:val="24"/><w14:ligatures w14:val="standardContextual"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>`
  + '<w:latentStyles w:count="376"/>'
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:rsid w:val="00A1"/><w:rPr><w:rFonts w:ascii="Garamond" w:hAnsi="Garamond"/></w:rPr></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/></w:style>'
  + '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/></w:style>'
  + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Header"><w:name w:val="header"/><w:basedOn w:val="Normal"/><w:link w:val="HeaderChar"/><w:uiPriority w:val="99"/><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr><w:tabs><w:tab w:val="center" w:pos="4680"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr></w:style>'
  + '<w:style w:type="character" w:customStyle="1" w:styleId="HeaderChar"><w:name w:val="Header Char"/><w:link w:val="Header"/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:rPr><w:color w:val="4472C4" w:themeColor="accent1"/></w:rPr></w:style>'
  + '<w:style w:type="character" w:styleId="PageNumber"><w:name w:val="page number"/><w:basedOn w:val="DefaultParagraphFont"/></w:style>'
  + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:color w:val="C00000"/></w:rPr></w:style>'
  + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:pPr><w:spacing w:after="0"/></w:pPr></w:style></w:styles>';

const THEME = `<a:theme xmlns:a="${O}/drawingml/2006/main" name="Office"><a:themeElements><a:clrScheme name="Office"><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont><a:minorFont><a:latin typeface="Aptos"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`;

const ref = (kind, type, id) => `<w:${kind}Reference w:type="${type}" r:id="${id}"/>`;
export const PAGE1 = '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="720"/><w:titlePg/><w:docGrid w:linePitch="360"/>';
export const PAGE2 = '<w:type w:val="nextPage"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/><w:pgNumType w:start="1"/>';
export const PAGE3 = '<w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/>';
const SECT1 = `<w:sectPr w:rsidR="00A1">${ref('header', 'default', 'rId10')}${ref('header', 'first', 'rId11')}${ref('footer', 'default', 'rId13')}${ref('footer', 'even', 'rId14')}${PAGE1}</w:sectPr>`;
const SECT2 = `<w:sectPr>${ref('header', 'default', 'rId12')}${PAGE2}</w:sectPr>`;
const SECT3 = `<w:sectPr>${PAGE3}</w:sectPr>`;
export const BODY = para('Summary', '<w:pStyle w:val="Heading1"/>') + para('It went well.') + para('Last of one', SECT1)
  + para('Wide things') + para('Last of two', SECT2) + para('In columns') + para('The end') + SECT3;

const relsXml = (rels) => `${DECL}<Relationships xmlns="${O}/package/2006/relationships">${rels.map(([id, type, to, external]) => `<Relationship Id="${id}" Type="${/^http/.test(type) ? type : `${REL}/${type}`}" Target="${to}"${external ? ' TargetMode="External"' : ''}/>`).join('')}</Relationships>`;

// The report, with `parts` in place of its own by name, null to leave one out,
// and more `styles` and relationships of the document (`link`).
export function report({ body = BODY, parts = {}, rels = {}, styles = '', link = [] } = {}) {
  const word = (name, data) => [`word/${name}`, DECL + data];
  const files = {
    '[Content_Types].xml': `${DECL}<Types xmlns="${O}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="emf" ContentType="image/x-emf"/><Override PartName="/word/document.xml" ContentType="${TYPE}.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': relsXml([['rId1', 'officeDocument', 'word/document.xml']]),
    ...Object.fromEntries([
      word('document.xml', `<w:document ${NS}><w:body>${body}</w:body></w:document>`),
      word('styles.xml', STYLES.replace('</w:styles>', `${styles}</w:styles>`)),
      word('settings.xml', `<w:settings ${NS}><w:evenAndOddHeaders/></w:settings>`),
      word('theme/theme1.xml', THEME),
      ...Object.entries(HEADERS).map(([name, data]) => word(name, data)),
    ]),
    'word/_rels/document.xml.rels': relsXml([
      ['rId1', 'styles', 'styles.xml'], ['rId2', 'settings', 'settings.xml'], ['rId3', 'theme', 'theme/theme1.xml'],
      ['rId10', 'header', 'header1.xml'], ['rId11', 'header', 'header2.xml'], ['rId12', 'header', 'header3.xml'], ['rId13', 'footer', 'footer1.xml'], ['rId14', 'footer', 'footer2.xml'], ...link,
    ]),
    'word/_rels/header1.xml.rels': relsXml(rels['header1.xml'] ?? [['rId1', 'image', 'media/image1.png'], ['rId2', 'hyperlink', 'https://example.com/?a=1&amp;b=2', true]]),
    'word/_rels/header2.xml.rels': relsXml([['rId1', 'image', 'media/image2.emf']]),
    'word/media/image1.png': LOGO,
    'word/media/image2.emf': EMF,
    ...parts,
  };
  return zipStore(Object.entries(files).filter(([, data]) => data !== null).map(([name, data]) => ({ name, data })));
}
