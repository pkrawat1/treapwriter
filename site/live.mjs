// The live examples on the page of docs/plugins.md, by the heading in the
// guide that their code is under. scripts/build-site.mjs puts each one right
// below that code.
//
//   module  what starts it, as site/live/`module`.js. The code itself is only in
//           the guide: the build writes it into the module, letter by letter and
//           so with its own indentation, at the comments
//             // {{code}}              all of it, or what is left of it
//             // {{code before text}}  the lines above the one that starts so
//   names   the names that the module and the code share. The build stops when
//           the code no longer has one of them.
//   shows   for an example whose code is in a file of its own, which the
//           section has to link to
//   say     what to try, and what is to be seen then
export const LIVE = {
  'A first plugin': {
    module: 'live/first',
    names: ['today', 'editor', 'window.ed'],
    say: 'Click behind the words and press Cmd+Shift+Option+D on a Mac or Ctrl+Shift+Alt+D elsewhere. Today\'s date appears at the caret.',
  },
  'Add it and take it out': {
    module: 'live/add',
    names: ['ed', 'today', 'remove'],
    say: 'This editor starts without the plugin, so the key from above does nothing here. Add the plugin and press the key, then take the plugin out and press it again.',
  },
  Hooks: {
    module: 'live/hooks',
    names: ['ed', 'insertText'],
    say: 'Click behind the last word and type <code>=&gt;</code>. It turns into an arrow, and Backspace right after that brings back what you typed.',
  },
  'Change the document': {
    module: 'live/change',
    names: ['ed'],
    say: 'Select a few words and press the button. They turn bold, and Cmd+Z on a Mac or Ctrl+Z elsewhere takes that back in one step.',
  },
  'Toolbar buttons and menus': {
    module: 'live/toolbar',
    names: ['ed', 'insertText', 'removeButton'],
    say: 'Click behind the words and press Date, which is behind the three dots of the toolbar, as this row has no room for it. Today\'s date appears at the caret.',
  },
  Decorations: {
    module: 'live/decorations',
    names: ['ed'],
    say: 'Type <code>TODO</code> anywhere in the text. It is painted at its last letter, and plain again as soon as you change one.',
  },
  'Your own attributes': {
    module: 'live/attributes',
    names: ['ed', 'x-term', 'x-id'],
    say: 'Select a word and press the button. The style sheet of this page underlines what has <code>data-x-term</code> and draws a line beside what has <code>data-x-id</code>, and the HTML of the document is below the text.',
  },
  Atoms: {
    module: 'live/atoms',
    names: ['ed', 'parent', 'createEditor'],
    say: 'Press the button in the text to vote. Then click to the right of it, press Enter and type <code>poll: Coffee?</code>, which turns into a second one at the question mark.',
  },
  'Clean up': {
    module: 'live/cleanup',
    names: ['warn', 'ed'],
    say: 'Type something and press "Try to leave". The browser would ask first, as it now does when you close this page. Take the plugin out and try again, and it would not.',
  },
  'A complete example': {
    module: 'examples/plugin',
    shows: 'examples/plugin/blanks.js',
    say: 'Fill in the blanks, or select a word and press Cmd+Shift+Option+B on a Mac or Ctrl+Shift+Alt+B elsewhere to make a blank of it. Take the plugin out, and the paint goes with it.',
  },
};
