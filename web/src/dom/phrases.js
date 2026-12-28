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
  // Heard with a screen reader only, as are the others named here.
  'editor.leave': 'To leave the text, press Escape and then Tab',
  'editor.locked': 'The document is now read-only',
  'editor.unlocked': 'The document can be edited',
  'editor.offline': 'Connection lost',
  'editor.online': 'Connection restored',
  'editor.undone': 'Undone',
  'editor.redone': 'Redone',
  'editor.undoneAt': 'Undone: {0}',
  'editor.redoneAt': 'Redone: {0}',
  'editor.ticked': 'Ticked',
  'editor.unticked': 'Not ticked',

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
  'link.url': 'Paste a link or find a heading',
  'link.urlLabel': 'Link address or heading',
  'link.apply': 'Apply',
  'link.edit': 'Edit',
  'link.remove': 'Remove',
  'link.wordsGone': 'The text you were linking is gone.',
  'link.headings': 'Headings',
  'link.heading': '{0}, level {1}',
  'link.foundOne': '1 heading',
  'link.found': '{0} headings',
  'place.at': 'Went to \u201c{0}\u201d',
  'place.there': 'Went to the place of the link',
  'place.gone': 'The heading this link leads to is gone.',

  'image.insert': 'Insert image',
  'image.label': 'Image',
  'image.choose': 'Upload from computer',
  'image.url': 'Paste an image address',
  'image.urlLabel': 'Image address',
  'image.alt': 'Alt text',
  'image.altLabel': 'Alternative text',
  'image.noAlt': 'Image without a description',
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
  'image.inPaste': 'Images in the pasted text ({0})',
  'image.gone': 'The image you were describing is gone.',
  'image.uploadFailed': '{0} could not be uploaded.',

  'math.label': 'Formula: {0}',

  'format.copy': 'Copy formatting',
  'format.copyTitle': 'Copy formatting (double-click to use it more than once)',
  'format.copied': 'Formatting copied',
  'format.applied': 'Formatting applied',
  'format.armed': 'Formatting copied. Select the text to put it on.',
  'format.armedOn': 'Formatting copied. Select each text to put it on, and press Escape to stop.',
  'format.stopped': 'Stopped copying formatting',
  'case.menu': 'Change case',
  'case.lower': 'lowercase',
  'case.upper': 'UPPERCASE',
  'case.title': 'Capitalise Each Word',
  'note.insert': 'Footnote',
  'note.footnote': 'Footnote {0}',
  'note.endnote': 'Endnote {0}',
  'note.missing': 'Note {0}, whose text is gone',
  'note.orphan': 'Note without a reference',
  'note.added': 'Footnote {0} added',
  'note.toReference': 'Back to reference {0}',
  'note.back': 'Back at the reference',
  'note.empty': 'This note is empty.',
  'note.gone': 'The note went with its reference. Undo brings it back.',
  'note.goneMany': '{0} notes went with their references. Undo brings them back.',
  'note.inNote': 'A note cannot have a footnote of its own.',
  'note.notHere': 'A footnote cannot go here.',
  'note.noTable': 'A table cannot go in a footnote.',
  'break.menu': 'Insert',
  'break.menuOutline': 'Insert and outline',
  'break.menuVersions': 'Insert, outline and versions',
  'break.page': 'Page break',
  'break.line': 'Horizontal line',
  'break.pageAdded': 'Page break added',
  'break.lineAdded': 'Horizontal line added',
  'toc.label': 'Table of contents',
  'toc.added': 'Table of contents added',
  'toc.empty': 'The headings of the document will be listed here.',
  'symbols.label': 'Special characters',
  'symbols.menu': 'Special character\u2026',
  'symbols.search': 'Search by name',
  'symbols.recent': 'Used lately',
  'symbols.none': 'No character has that name.',
  'symbols.found': '{0} characters',
  'symbols.foundOne': '1 character',
  'symbols.punctuation': 'Punctuation',
  'symbols.currency': 'Currency',
  'symbols.maths': 'Mathematics',
  'symbols.arrows': 'Arrows',
  'symbols.greek': 'Greek',
  'symbols.latin': 'Accented Latin letters',
  // What each group offers: the code of a character and its names.
  'symbols.punctuationNames': `
    2013 en dash
    2014 em dash
    2026 ellipsis
    201C left double quotation mark
    201D right double quotation mark
    201E low double quotation mark
    2018 left single quotation mark
    2019 right single quotation mark, apostrophe
    201A low single quotation mark
    AB left angle quotation mark, guillemet
    BB right angle quotation mark, guillemet
    2039 left single angle quotation mark
    203A right single angle quotation mark
    BF inverted question mark
    A1 inverted exclamation mark
    2022 bullet
    B7 middle dot
    A7 section sign
    B6 paragraph sign, pilcrow
    2020 dagger
    2021 double dagger
    2032 prime, minutes, feet
    2033 double prime, seconds, inches
    A9 copyright sign
    AE registered sign
    2122 trade mark sign
    2116 numero sign
    AA feminine ordinal
    BA masculine ordinal
    2713 check mark
    2717 cross mark
    2605 star
    2011 non-breaking hyphen
    A0 non-breaking space`,
  'symbols.currencyNames': `
    20AC euro sign
    A3 pound sign
    A5 yen sign, yuan sign
    24 dollar sign
    A2 cent sign
    20B9 Indian rupee sign
    20A9 won sign
    20BD rouble sign
    20BA Turkish lira sign
    20AA new shekel sign
    20AB dong sign
    20A6 naira sign
    20B1 peso sign
    20B4 hryvnia sign
    20BF bitcoin sign
    192 florin sign, guilder
    A4 currency sign`,
  'symbols.mathsNames': `
    B1 plus or minus sign
    D7 multiplication sign, times
    F7 division sign
    2212 minus sign
    B0 degree sign
    2260 not equal to
    2248 almost equal to, approximately
    2261 identical to
    2264 less than or equal to
    2265 greater than or equal to
    221E infinity
    221A square root
    2211 sum
    220F product
    222B integral
    2202 partial differential
    2206 increment, delta
    2207 nabla
    BC one quarter, fraction
    BD one half, fraction
    BE three quarters, fraction
    2153 one third, fraction
    2154 two thirds, fraction
    B9 superscript one
    B2 superscript two, squared
    B3 superscript three, cubed
    2030 per mille sign
    2208 element of
    2209 not an element of
    2282 subset of
    2286 subset of or equal to
    222A union
    2229 intersection
    2205 empty set
    2200 for all
    2203 there exists
    AC not sign
    2227 logical and
    2228 logical or
    2234 therefore
    2220 angle
    22A5 perpendicular
    221D proportional to
    B5 micro sign`,
  'symbols.arrowsNames': `
    2190 left arrow
    2192 right arrow
    2191 up arrow
    2193 down arrow
    2194 left right arrow
    2195 up down arrow
    2196 up left arrow
    2197 up right arrow
    2198 down right arrow
    2199 down left arrow
    21D0 left double arrow
    21D2 right double arrow, implies
    21D4 left right double arrow, if and only if
    21A9 left arrow with hook, return
    21AA right arrow with hook
    21B5 down arrow with corner, enter
    25B2 up triangle
    25BC down triangle
    25C0 left triangle
    25B6 right triangle`,
  'symbols.greekNames': `
    3B1 alpha
    3B2 beta
    3B3 gamma
    3B4 delta
    3B5 epsilon
    3B6 zeta
    3B7 eta
    3B8 theta
    3B9 iota
    3BA kappa
    3BB lambda
    3BC mu
    3BD nu
    3BE xi
    3BF omicron
    3C0 pi
    3C1 rho
    3C3 sigma
    3C2 final sigma
    3C4 tau
    3C5 upsilon
    3C6 phi
    3C7 chi
    3C8 psi
    3C9 omega
    391 capital alpha
    392 capital beta
    393 capital gamma
    394 capital delta
    395 capital epsilon
    396 capital zeta
    397 capital eta
    398 capital theta
    399 capital iota
    39A capital kappa
    39B capital lambda
    39C capital mu
    39D capital nu
    39E capital xi
    39F capital omicron
    3A0 capital pi
    3A1 capital rho
    3A3 capital sigma
    3A4 capital tau
    3A5 capital upsilon
    3A6 capital phi
    3A7 capital chi
    3A8 capital psi
    3A9 capital omega`,
  'symbols.latinNames': `
    E1 a with acute
    C1 capital A with acute
    E0 a with grave
    C0 capital A with grave
    E2 a with circumflex
    C2 capital A with circumflex
    E4 a with diaeresis
    C4 capital A with diaeresis
    E3 a with tilde
    C3 capital A with tilde
    E5 a with ring above
    C5 capital A with ring above
    101 a with macron
    100 capital A with macron
    105 a with ogonek
    104 capital A with ogonek
    103 a with breve
    102 capital A with breve
    E6 ae ligature
    C6 capital ae ligature
    E7 c with cedilla
    C7 capital C with cedilla
    107 c with acute
    106 capital C with acute
    10D c with caron
    10C capital C with caron
    10F d with caron
    10E capital D with caron
    111 d with stroke
    110 capital D with stroke
    F0 eth
    D0 capital eth
    E9 e with acute
    C9 capital E with acute
    E8 e with grave
    C8 capital E with grave
    EA e with circumflex
    CA capital E with circumflex
    EB e with diaeresis
    CB capital E with diaeresis
    113 e with macron
    112 capital E with macron
    119 e with ogonek
    118 capital E with ogonek
    11B e with caron
    11A capital E with caron
    11F g with breve
    11E capital G with breve
    ED i with acute
    CD capital I with acute
    EC i with grave
    CC capital I with grave
    EE i with circumflex
    CE capital I with circumflex
    EF i with diaeresis
    CF capital I with diaeresis
    12B i with macron
    12A capital I with macron
    131 dotless i
    142 l with stroke
    141 capital L with stroke
    144 n with acute
    143 capital N with acute
    F1 n with tilde
    D1 capital N with tilde
    148 n with caron
    147 capital N with caron
    F3 o with acute
    D3 capital O with acute
    F2 o with grave
    D2 capital O with grave
    F4 o with circumflex
    D4 capital O with circumflex
    F6 o with diaeresis
    D6 capital O with diaeresis
    F5 o with tilde
    D5 capital O with tilde
    F8 o with stroke
    D8 capital O with stroke
    151 o with double acute
    150 capital O with double acute
    14D o with macron
    14C capital O with macron
    153 oe ligature
    152 capital oe ligature
    159 r with caron
    158 capital R with caron
    15B s with acute
    15A capital S with acute
    161 s with caron
    160 capital S with caron
    15F s with cedilla
    15E capital S with cedilla
    219 s with comma below
    218 capital S with comma below
    DF sharp s, eszett
    165 t with caron
    164 capital T with caron
    21B t with comma below
    21A capital T with comma below
    FE thorn
    DE capital thorn
    FA u with acute
    DA capital U with acute
    F9 u with grave
    D9 capital U with grave
    FB u with circumflex
    DB capital U with circumflex
    FC u with diaeresis
    DC capital U with diaeresis
    16F u with ring above
    16E capital U with ring above
    171 u with double acute
    170 capital U with double acute
    16B u with macron
    16A capital U with macron
    FD y with acute
    DD capital Y with acute
    FF y with diaeresis
    178 capital Y with diaeresis
    17A z with acute
    179 capital Z with acute
    17E z with caron
    17D capital Z with caron
    17C z with dot above
    17B capital Z with dot above
    130 capital I with dot above`,

  'outline.label': 'Outline',
  'outline.close': 'Close outline',
  'outline.empty': 'The document has no headings yet.',
  'toc.reading': 'Looking for headings\u2026',

  'versions.menu': 'Version history...',
  'versions.label': 'Version history',
  'versions.close': 'Close version history',
  'versions.now': 'The document now',
  'versions.today': 'Today',
  'versions.yesterday': 'Yesterday',
  'versions.reading': 'Looking for versions\u2026',
  'versions.empty': 'There are no versions yet. One is made by itself when you have written something and pause.',
  'versions.more': 'Show earlier versions',
  'versions.beforeFile': 'before a file took its place',
  'versions.beforeRestore': 'before going back',
  'versions.saveNow': 'Name the document as it is now',
  'versions.name': 'Name...',
  'versions.nameLabel': 'Name of the version',
  'versions.ok': 'Save',
  'versions.cancel': 'Cancel',
  'versions.saved': 'Version saved',
  'versions.noName': 'The version could not be saved. Try again.',
  'versions.noSave': 'The last version could not be saved. This is tried again after your next pause.',
  'versions.noList': 'The versions could not be read.',
  'versions.retry': 'Try again',
  'versions.noLoad': 'This version could not be read. Try again.',
  'versions.damaged': 'This version is damaged and cannot be shown.',
  'versions.newer': 'This version was made by a newer release of the editor and cannot be shown here.',
  'versions.old': 'Earlier version, read-only',
  'versions.showing': 'Showing the version {0}. It cannot be edited.',
  'versions.back': 'Back to the document',
  'versions.left': 'Back in the document',
  'versions.all': 'All versions',
  'versions.restore': 'Go back to this version',
  'versions.restored': 'The document is this version again. Undo takes that back.',
  'versions.restoredBy': '{0} went back to this version at the same moment. It is theirs to undo.',
  'versions.already': 'The document is the same as this version',
  'versions.noSuggestion': 'Going back to a version cannot be suggested. Switch to editing first.',
  'versions.noRestore': 'Going back did not work. Try again.',
  'versions.noSaveBefore': 'What the document was before could not be kept as a version. Undo still brings it back.',
  'versions.changes': 'Changes',
  'versions.withNone': 'not shown',
  'versions.withBefore': 'since the version before',
  'versions.withNow': 'from here to the document now',
  'versions.comparing': 'Comparing\u2026',
  'versions.count': '{0} to look at',
  'versions.at': '{0} of {1}',
  'versions.previous': 'Previous change',
  'versions.next': 'Next change',
  'versions.same': 'Nothing is different',
  'versions.onlyPage': 'Only the page setup is different',
  'versions.alsoPage': 'The page setup is different too',
  'versions.noOlder': 'There is no version before this one',
  'versions.noCompare': 'The two could not be compared',
  // {0} and {1} are text in quotes, or one of the four below.
  'versions.added': 'added {0}',
  'versions.removed': 'removed {0}',
  'versions.replaced': '{0} became {1}',
  'versions.changed': 'changed {0}',
  'versions.movedHere': 'moved {0} here',
  'versions.movedAway': 'moved {0} away from here',
  'versions.aTable': 'a table',
  'versions.aPicture': 'a picture or a formula',
  'versions.aLine': 'an empty line',
  'versions.aSpace': 'a space',
  'versions.suggestion': 'a suggestion',
  'versions.otherFormat': 'Other formatting',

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
  'table.wider': 'Make column wider',
  'table.narrower': 'Make column narrower',
  // Screen readers: an action of the menu or the bar, and a cell selection.
  'table.done': '{0}, done',
  'table.headerOn': 'Header row on',
  'table.headerOff': 'Header row off',
  'table.cells': '{0} cells selected',
  'table.unmarkedMerge': 'Cells merged. This cannot be a suggestion, so it applies right away.',
  'table.mergeStays': 'Cells merged. The suggested column has no cell of its own left, so it stays. Undo brings the suggestion back.',
  'table.unmarkedSplit': 'Cell split. This cannot be a suggestion, so it applies right away.',
  'table.unmarkedWidths': 'Column width changed. This cannot be a suggestion, so it applies right away.',
  'table.unmarkedColumns': 'Column changed. With its cells merged this cannot be a suggestion, so it applies right away.',
  'table.rowsLeftOut': 'The table is full. Rows left out: {0}. Paste below the table to keep them all.',
  'table.columnsLeftOut': 'The table is full. Columns left out: {0}. Paste below the table to keep them all.',
  'table.bothLeftOut': 'The table is full. Left out: {0} rows and {1} columns. Paste below the table to keep them all.',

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
  'find.slow': 'Pattern takes too long',
  'find.slowHint': 'This pattern can match the same text in too many ways. A simpler one will do.',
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
  // Screen readers.
  'comments.added': 'Comment added',
  'comments.replied': 'Reply added',
  'comments.resolved': 'Comment resolved',
  'comments.reopened': 'Comment reopened',
  'comments.deleted': 'Comment deleted',
  'comments.full': 'These words have {0} comments, as many as they can. Reply to one of them, or select other text and press Comment.',
  'comments.wordsGone': 'The text this comment was on is gone. Select other text and press Comment.',

  'suggest.label': 'Suggestions',
  'suggest.menu': 'Suggestions (Alt+F12 goes to the card of the one at the caret)',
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
  'suggest.addPageBreak': 'Add page break',
  'suggest.addLine': 'Add horizontal line',
  'suggest.addContents': 'Add table of contents',
  'suggest.removeTable': 'Remove table',
  'suggest.removeImage': 'Remove image',
  'suggest.removeFormula': 'Remove formula',
  'suggest.removePageBreak': 'Remove page break',
  'suggest.removeLine': 'Remove horizontal line',
  'suggest.removeContents': 'Remove table of contents',
  'suggest.addRow': 'Add row',
  'suggest.addRows': 'Add {0} rows',
  'suggest.removeRow': 'Remove row',
  'suggest.removeRows': 'Remove {0} rows',
  'suggest.addColumn': 'Add column',
  'suggest.addColumns': 'Add {0} columns',
  'suggest.removeColumn': 'Remove column',
  'suggest.removeColumns': 'Remove {0} columns',
  'suggest.format': 'Format: {0}',
  'suggest.bold': 'bold',
  'suggest.boldOff': 'not bold',
  'suggest.italic': 'italic',
  'suggest.italicOff': 'not italic',
  'suggest.underline': 'underlined',
  'suggest.underlineOff': 'not underlined',
  'suggest.strike': 'strikethrough',
  'suggest.strikeOff': 'no strikethrough',
  'suggest.sub': 'subscript',
  'suggest.subOff': 'not subscript',
  'suggest.superscript': 'superscript',
  'suggest.superscriptOff': 'not superscript',
  'suggest.code': 'inline code',
  'suggest.codeOff': 'not inline code',
  'suggest.color': 'text colour {0}',
  'suggest.colorOff': 'automatic text colour',
  'suggest.highlight': 'highlight {0}',
  'suggest.highlightOff': 'no highlight',
  'suggest.font': 'font {0}',
  'suggest.fontOff': 'default font',
  'suggest.size': 'size {0}',
  'suggest.sizeOff': 'default size',
  'suggest.link': 'link to {0}',
  'suggest.linkOff': 'no link',
  'suggest.left': 'align left',
  'suggest.center': 'centered',
  'suggest.right': 'align right',
  'suggest.justify': 'justified',
  'suggest.indent': 'more indent',
  'suggest.outdent': 'less indent',
  'suggest.checked': 'ticked',
  'suggest.unchecked': 'not ticked',
  'suggest.lang': 'code in {0}',
  'suggest.langOff': 'code in no set language',
  'suggest.startAt': 'number from {0}',
  'suggest.continue': 'continue numbering',
  'suggest.lineheight': 'line spacing {0}',
  'suggest.lineheightOff': 'default line spacing',
  'suggest.spacebefore': 'space before {0} pt',
  'suggest.spacebeforeOff': 'no extra space before',
  'suggest.spaceafter': 'space after {0} pt',
  'suggest.spaceafterOff': 'no extra space after',
  'suggest.ltr': 'left to right',
  'suggest.rtl': 'right to left',
  'suggest.autoDir': 'automatic direction',
  'suggest.imageWidth': 'image {0} px wide',
  'suggest.imageFull': 'image at its own size',
  'suggest.imageAlt': 'alternative text \u201c{0}\u201d',
  'suggest.imageNoAlt': 'no alternative text',
  'suggest.headerRow': 'header row',
  'suggest.headerRowOff': 'no header row',
  'suggest.accept': 'Accept',
  'suggest.reject': 'Reject',
  'suggest.acceptAll': 'Accept all suggestions',
  'suggest.rejectAll': 'Reject all suggestions',
  // Screen readers. The first is said of an action in suggest mode, the second
  // where the caret comes into a suggestion.
  'suggest.made': 'Suggested: {0}',
  'suggest.at': 'Suggestion by {0}: {1}',
  'suggest.accepted': 'Suggestion accepted',
  'suggest.rejected': 'Suggestion rejected',
  'suggest.allAccepted': 'All suggestions accepted',
  'suggest.allRejected': 'All suggestions rejected',
  'suggest.next': 'Next suggestion',
  'suggest.previous': 'Previous suggestion',

  'wordcount.word': '{0} word',
  'wordcount.words': '{0} words',
  'wordcount.character': '{0} character',
  'wordcount.characters': '{0} characters',
  'wordcount.partOf': '{0} of {1}',
  'wordcount.noSpaces': '{0} characters excluding spaces',

  'page.menu': 'Page setup...',
  'page.label': 'Page setup',
  'page.paper': 'Paper size',
  // The width, the height and the unit.
  'page.paperSize': '{0} \u00d7 {1} {2}',
  'page.orientation': 'Orientation',
  'page.portrait': 'Portrait',
  'page.landscape': 'Landscape',
  'page.margins': 'Margins',
  'page.marginsIn': 'Margins ({0})',
  'page.marginsDefault': 'Default',
  'page.marginsNormal': 'Normal',
  'page.marginsNarrow': 'Narrow',
  'page.marginsModerate': 'Moderate',
  'page.marginsWide': 'Wide',
  'page.marginsCustom': 'Custom',
  'page.top': 'Top',
  'page.right': 'Right',
  'page.bottom': 'Bottom',
  'page.left': 'Left',
  'page.center': 'Middle',
  'page.cm': 'cm',
  'page.inch': 'in',
  'page.header': 'Header',
  'page.footer': 'Footer',
  'page.firstHeader': 'Header of the first page',
  'page.firstFooter': 'Footer of the first page',
  'page.differentFirst': 'Different first page',
  'page.firstHint': 'Leave its fields empty for a first page without a header or footer.',
  'page.firstNumber': 'Number of the first page',
  'page.insert': 'Insert',
  'page.fieldPage': 'Page number',
  'page.fieldPages': 'Number of pages',
  'page.fieldTitle': 'Title',
  'page.fieldDate': 'Date',
  'page.fieldHint': 'Words in braces, such as {page}, are filled in on paper.',
  'page.replaces': 'The Word file has more than text here, such as a picture or a table. A change of the text takes the place of all of it.',
  'page.noBoxes': 'This browser does not print headers and footers. They stay in the document and are in the Word files saved from it.',
  'page.badMargin': 'The margins have to be numbers that leave room for text on the page.',
  'page.badNumber': 'The first page can have a number from 0 to 9999.',
  'page.apply': 'Apply',
  'page.cancel': 'Cancel',
  'page.changed': 'Page setup changed',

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
  'export.lost': 'Word cannot track everything that is suggested here: {0}.',
  'export.kept': 'Headers and footers ({0}) are not shown here, but stay in the document, in its page setup and in the Word files saved from it.',
  'export.richHeader': 'One or more of them has more than text, such as a picture or a table. The page setup and what you print have the text only.',
  'export.sections': 'The page setup and what you print go by the first of the {0} sections of the file. The others are only kept for Word files.',
  'export.cannotOpen': 'Cannot open .{0} files. Word (.docx), HTML, Markdown and text files can be opened.',
  'export.noType': 'Cannot open a file with no type in its name. Word (.docx), HTML, Markdown and text files can be opened.',
  'export.empty': 'The file has nothing to import.',
  'export.tooLongToPrint': 'This document has {0} blocks, too many to print in one go. Only the part on screen is printed; export to Word or HTML to print all of it.',

  'paste.changed': 'Not everything that was pasted looks as it did: {0}.',

  // What export.skipped and paste.changed list, each with how many there were.
  'docx.textBoxes': 'text boxes, now in the text ({0})',
  'docx.footnotes': 'footnotes and endnotes ({0})',
  'docx.noteNumbers': 'the numbering style of notes, now 1, 2, 3 for footnotes and i, ii, iii for endnotes ({0})',
  'docx.margins': 'headers and footers ({0})',
  'docx.fields': 'fields, kept as plain text ({0})',
  'docx.comments': 'comments ({0})',
  'docx.changes': 'tracked changes to formatting or table cells, accepted ({0})',
  'docx.mergedFormats': 'changes of format by several people in one place, now under one name ({0})',
  'docx.mergedCells': 'rows and columns that several people would add or remove, now under one name ({0})',
  'docx.pictureChanges': 'other sizes, texts or links for pictures that are suggested themselves, now accepted ({0})',
  'docx.equations': 'equations, kept in a simpler form ({0})',
  'docx.drawings': 'drawings and charts ({0})',
  'docx.embedded': 'embedded objects ({0})',
  'docx.images': 'images that are too large or of an unknown type ({0})',
  'docx.linked': 'images stored outside the file ({0})',
  'docx.symbols': 'symbols ({0})',
  'docx.nestedTables': 'tables inside tables, kept as text ({0})',
  'docx.holedTables': 'tables with hardly anything in them, kept as text ({0})',
  'docx.headingNumbers': 'numbers of headings, now typed in their text ({0})',
  'docx.listNumbers': 'list numbers of another kind, such as (a) or 1.1 ({0})',
  'docx.bullets': 'list bullets of another kind, such as dashes or arrows ({0})',
  'docx.caps': 'all caps and small caps, now as they were typed ({0})',
  'docx.damaged': 'damaged parts of the file, which can hold its styles, lists or links ({0})',

  'cursors.anonymous': 'Anonymous',

  // {0} is one of the two reasons, or what the server said.
  'kept.replaced': "Your document was replaced by the server's version ({0}).",
  'kept.lostHistory': 'the server lost the history of this document',
  'kept.lostEnd': 'the server lost the latest changes to this document',
  'kept.unsent': '{0} of your changes had not reached it.',
  'kept.until': 'Your copy from before is kept until you close the page.',
  'kept.restore': 'Restore my copy',
  'kept.notRestored': 'Your copy could not be restored ({0}). Download it to keep it.',
  'kept.download': 'Download',
  'kept.dismiss': 'Dismiss',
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
