// Every string the DOM view's UI shows, and the lookup the UI goes through.
// Controls read their labels when they are built, so a host translates by
// calling setPhrases before it creates them.
//
//   setPhrases({ 'find.count': '{0} von {1}', 'table.menu': 'Tabelle' });
//
// {0}, {1}, ... stand for the arguments of t(). A phrase may instead be a
// function of those arguments, for languages whose plurals need more than
// the singular and plural keys below.
export const PHRASES = {
  'editor.label': 'Document',

  'toolbar.label': 'Text formatting',
  'toolbar.more': 'More',
  'toolbar.moreLabel': 'More formatting options',
  'toolbar.style': 'Paragraph style',
  'toolbar.font': 'Font',
  'toolbar.fontDefault': 'Default font',
  'toolbar.size': 'Font size',
  'toolbar.sizeDefault': 'Size',
  'toolbar.bold': 'Bold',
  'toolbar.italic': 'Italic',
  'toolbar.underline': 'Underline',
  'toolbar.strike': 'Strikethrough',
  'toolbar.sub': 'Subscript',
  'toolbar.sup': 'Superscript',
  'toolbar.code': 'Inline code',
  'toolbar.link': 'Insert link',
  'toolbar.table': 'Insert table',
  'toolbar.undo': 'Undo',
  'toolbar.redo': 'Redo',
  'toolbar.color': 'Text colour',
  'toolbar.colorNone': 'Automatic',
  'toolbar.highlight': 'Highlight colour',
  'toolbar.highlightNone': 'None',
  'toolbar.alignLeft': 'Align left',
  'toolbar.alignCenter': 'Center',
  'toolbar.alignRight': 'Align right',
  'toolbar.alignJustify': 'Justify',
  'toolbar.outdent': 'Decrease indent',
  'toolbar.indent': 'Increase indent',
  'paragraph.spacing': 'Line and paragraph spacing',
  'paragraph.default': 'Default line spacing',
  'paragraph.single': 'Single',
  'paragraph.oneFifteen': '1.15',
  'paragraph.oneAndHalf': '1.5',
  'paragraph.double': 'Double',
  'paragraph.addBefore': 'Add space before paragraph',
  'paragraph.removeBefore': 'Remove space before paragraph',
  'paragraph.addAfter': 'Add space after paragraph',
  'paragraph.removeAfter': 'Remove space after paragraph',
  'paragraph.direction': 'Text direction',
  'paragraph.ltr': 'Left to right',
  'paragraph.rtl': 'Right to left',
  'paragraph.auto': 'Automatic direction',
  'paragraph.typography': 'Smart typography',
  'list.menu': 'Numbering',
  'list.restart': 'Restart numbering',
  'list.continue': 'Continue numbering',
  'list.startAt': 'Start at...',
  'list.startAtValue': 'Start numbering at',
  'list.apply': 'Apply',
  'toolbar.clear': 'Clear formatting',

  'style.normal': 'Normal text',
  'style.heading': 'Heading {0}',
  'style.quote': 'Quote',
  'style.code': 'Code',
  'style.bullet': 'Bulleted list',
  'style.ordered': 'Numbered list',
  'style.task': 'Checklist',

  'color.black': 'Black',
  'color.darkGrey': 'Dark grey',
  'color.grey': 'Grey',
  'color.red': 'Red',
  'color.orange': 'Orange',
  'color.darkYellow': 'Dark yellow',
  'color.green': 'Green',
  'color.teal': 'Teal',
  'color.blue': 'Blue',
  'color.purple': 'Purple',
  'color.magenta': 'Magenta',
  'color.white': 'White',
  'color.yellow': 'Yellow',
  'color.lightOrange': 'Light orange',
  'color.lightYellow': 'Light yellow',
  'color.lightGreen': 'Light green',
  'color.lightTeal': 'Light teal',
  'color.lightBlue': 'Light blue',
  'color.lightPurple': 'Light purple',
  'color.lightRed': 'Light red',
  'color.cyan': 'Cyan',
  'color.pink': 'Pink',

  'link.label': 'Link',
  'link.text': 'Text',
  'link.textLabel': 'Text to display',
  'link.url': 'Paste or type a link',
  'link.urlLabel': 'Link address',
  'link.apply': 'Apply',
  'link.edit': 'Edit',
  'link.remove': 'Remove',

  'image.insert': 'Insert image',
  'image.label': 'Image',
  'image.choose': 'Upload from computer',
  'image.url': 'Paste an image address',
  'image.urlLabel': 'Image address',
  'image.alt': 'Alt text',
  'image.altLabel': 'Alternative text',
  'image.apply': 'Insert',
  'image.width': 'Width',
  'image.percent': '{0}%',
  'image.original': 'Original size',
  'image.delete': 'Delete image',
  'image.resize': 'Drag to resize',
  'image.unnamed': 'The image',
  'image.tooBig': '{0} is too big. An image can be up to {1} MB.',
  'image.badType': '{0} is not a kind of image that can be inserted.',
  'image.unreadable': '{0} could not be read.',
  'image.uploadFailed': '{0} could not be uploaded.',

  'table.label': 'Table',
  'table.rowAbove': 'Insert row above',
  'table.rowAboveShort': 'Row above',
  'table.rowBelow': 'Insert row below',
  'table.rowBelowShort': 'Row below',
  'table.paraAbove': 'Insert paragraph above',
  'table.paraBelow': 'Insert paragraph below',
  'table.colLeft': 'Insert column left',
  'table.colLeftShort': 'Col left',
  'table.colRight': 'Insert column right',
  'table.colRightShort': 'Col right',
  'table.deleteRow': 'Delete row',
  'table.deleteRows': 'Delete rows',
  'table.deleteRowShort': 'Delete row',
  'table.deleteCol': 'Delete column',
  'table.deleteCols': 'Delete columns',
  'table.deleteColShort': 'Delete col',
  'table.deleteTable': 'Delete table',
  'table.deleteTableShort': 'Delete table',
  'table.merge': 'Merge cells',
  'table.mergeShort': 'Merge',
  'table.split': 'Split cell',
  'table.splitShort': 'Split',
  'table.header': 'Header row',
  'table.headerShort': 'Header',

  'find.label': 'Find and replace',
  'find.find': 'Find',
  'find.replaceWith': 'Replace with',
  'find.showReplace': 'Show replace',
  'find.hideReplace': 'Hide replace',
  'find.matchCase': 'Match case (Alt+C)',
  'find.wholeWord': 'Whole word (Alt+W)',
  'find.regex': 'Regular expression (Alt+R)',
  'find.previous': 'Previous match (Shift+Enter)',
  'find.next': 'Next match (Enter)',
  'find.close': 'Close (Escape)',
  'find.replace': 'Replace',
  'find.replaceTitle': 'Replace this match',
  'find.replaceAll': 'Replace all',
  'find.replaceAllTitle': 'Replace all matches',
  'find.searching': 'Searching\u2026',
  'find.invalid': 'Invalid pattern',
  'find.none': 'No results',
  'find.count': '{0} of {1}',
  'find.countMore': '{0} of {1}+',
  'find.replaced': 'Replaced {0}',

  'comments.label': 'Comments',
  'comments.by': 'Comment by {0}',
  'comments.showResolved': 'Show resolved ({0})',
  'comments.hideResolved': 'Hide resolved',
  'comments.resolve': 'Resolve',
  'comments.reopen': 'Reopen',
  'comments.delete': 'Delete',
  'comments.reply': 'Reply',
  'comments.new': 'New comment',
  'comments.comment': 'Comment',
  'comments.cancel': 'Cancel',
  'comments.you': 'You',

  'suggest.label': 'Suggestions',
  'suggest.mode': 'Editing mode',
  'suggest.modeEdit': 'Editing',
  'suggest.modeSuggest': 'Suggesting',
  'suggest.modeView': 'Viewing',
  'suggest.by': 'Suggestion by {0}',
  'suggest.someone': 'Another author',
  'suggest.add': 'Add \u201c{0}\u201d',
  'suggest.delete': 'Delete \u201c{0}\u201d',
  'suggest.replace': 'Replace \u201c{0}\u201d with \u201c{1}\u201d',
  'suggest.split': 'New paragraph',
  'suggest.join': 'Merge paragraphs',
  'suggest.addTable': 'Add table',
  'suggest.addImage': 'Add image',
  'suggest.addFormula': 'Add formula',
  'suggest.removeTable': 'Remove table',
  'suggest.removeImage': 'Remove image',
  'suggest.removeFormula': 'Remove formula',
  'suggest.accept': 'Accept',
  'suggest.reject': 'Reject',
  'suggest.acceptAll': 'Accept all suggestions',
  'suggest.rejectAll': 'Reject all suggestions',
  'suggest.next': 'Next suggestion',
  'suggest.previous': 'Previous suggestion',

  'wordcount.word': '{0} word',
  'wordcount.words': '{0} words',
  'wordcount.character': '{0} character',
  'wordcount.characters': '{0} characters',
  'wordcount.partOf': '{0} of {1}',
  'wordcount.noSpaces': '{0} characters excluding spaces',

  'export.label': 'File',
  'export.markdown': 'Export as Markdown (.md)',
  'export.html': 'Export as HTML (.html)',
  'export.docx': 'Export as Word (.docx)',
  'export.open': 'Open file (replace document)...',
  'export.insert': 'Insert file at cursor...',
  'export.print': 'Print...',
  'export.badDocx': 'This .docx file could not be read. It may be damaged or password-protected.',
  'export.oldWord': 'This file has a password or is in the old .doc format. In Word, take the password off or save it as .docx, then open it again.',
  'export.notWord': 'This is not a Word document, though its name ends in .docx.',
  'export.tooLarge': 'This file is too large to open.',
  'export.encoding': 'The text of this file could not be read. Save it as UTF-8 and open it again.',
  'export.skipped': 'Not everything in the file could be imported: {0}.',
  'export.cannotOpen': 'Cannot open .{0} files. Word (.docx), HTML, Markdown and text files can be opened.',
  'export.noType': 'Cannot open a file with no type in its name. Word (.docx), HTML, Markdown and text files can be opened.',
  'export.empty': 'The file has nothing to import.',
  'export.tooLongToPrint': 'This document has {0} blocks, too many to print in one go. Only the part on screen is printed; export to Word or HTML to print all of it.',

  // What export.skipped lists, each with how many there were.
  'docx.textBoxes': 'text boxes ({0})',
  'docx.footnotes': 'footnotes and endnotes ({0})',
  'docx.notes': 'footnotes and endnotes, now at the end of the text ({0})',
  'docx.margins': 'headers and footers ({0})',
  'docx.fields': 'fields, kept as plain text ({0})',
  'docx.comments': 'comments ({0})',
  'docx.changes': 'tracked changes to formatting or table rows, accepted ({0})',
  'docx.equations': 'equations, kept in a simpler form ({0})',
  'docx.drawings': 'drawings and charts ({0})',
  'docx.embedded': 'embedded objects ({0})',
  'docx.images': 'images that are too large or of an unknown type ({0})',
  'docx.linked': 'images stored outside the file ({0})',
  'docx.symbols': 'symbols ({0})',
  'docx.nestedTables': 'tables inside tables, kept as text ({0})',
  'docx.tableRows': 'table rows past the limit ({0})',
  'docx.tableColumns': 'table rows cut to 64 columns ({0})',

  'cursors.anonymous': 'Anonymous',
};

let overrides = {};

// Replaces every earlier override, so setPhrases({}) is English again. Keys
// PHRASES lacks are kept for add-ons that bring strings of their own.
export function setPhrases(map) {
  overrides = { ...map };
}

// The language the page declares, or the browser's when it declares none.
export function pageLocale() {
  return globalThis.document?.documentElement?.lang || undefined;
}

export function formatNumber(n) {
  try {
    return n.toLocaleString(pageLocale());
  } catch {
    // A lang attribute that is no language tag.
    return n.toLocaleString();
  }
}

// The phrase for `key` with `args` filled in, numbers in the page's locale.
// An unknown key shows as itself, which is easier to spot than a blank.
export function t(key, ...args) {
  const phrase = overrides[key] ?? PHRASES[key] ?? key;
  if (typeof phrase === 'function') return phrase(...args);
  return phrase.replace(/\{(\d+)\}/g, (m, i) => {
    const arg = args[i];
    if (arg === undefined) return m;
    return typeof arg === 'number' ? formatNumber(arg) : String(arg);
  });
}
