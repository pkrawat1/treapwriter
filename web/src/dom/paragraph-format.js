// Line and paragraph spacing and text direction: the commands, the toolbar
// menus and the shortcuts.
import { setBlockAttrIn, setBlockAttrBy } from './format-commands.js';
import { runFormat } from './formatting.js';
import { CODE, isHeading } from './model.js';
import { t } from './phrases.js';

const spacings = () => [
  ['default', null, t('paragraph.default')],
  ['single', '1', t('paragraph.single')],
  ['oneFifteen', '1.15', t('paragraph.oneFifteen')],
  ['oneAndHalf', '1.5', t('paragraph.oneAndHalf')],
  ['double', '2', t('paragraph.double')],
];
const ADDED_SPACE = '12';

export function setLineSpacing(view, value) {
  return runFormat(view, (ctx, from, to) => setBlockAttrIn(ctx, from, to, 'lineheight', value), 'block');
}

// Headings are drawn with space above them, everything but code with space
// below.
const spaceByDefault = (kind, side) => (side === 'before' ? isHeading(kind) : kind !== CODE);

export function hasSpace(kind, attrs, side) {
  const own = attrs[`space${side}`];
  return own === undefined ? spaceByDefault(kind, side) : own !== '0';
}

export function setParagraphSpace(view, side, on) {
  return runFormat(view, (ctx, from, to) => setBlockAttrBy(ctx, from, to, `space${side}`, (r) => {
    if (hasSpace(r.kind, r.attrs, side) === on) return undefined;
    if (!on) return '0';
    return spaceByDefault(r.kind, side) ? null : ADDED_SPACE;
  }), 'block');
}

// 'auto' is what a block with no direction does.
export function setDirection(view, dir) {
  return runFormat(view, (ctx, from, to) => setBlockAttrIn(ctx, from, to, 'dir', dir === 'auto' ? null : dir), 'block');
}

// The block the menus describe.
const focused = (view) => view.index.leafAt(view.sel.head);

function spacingMenu(view) {
  const leaf = focused(view);
  const spacing = spacings().map(([name, value, label]) => ({
    id: `spacing-${name}`,
    label,
    run: (v) => setLineSpacing(v, value),
    isActive: () => (leaf?.attrs.lineheight ?? null) === value,
  }));
  const space = [
    ['before', t('paragraph.addBefore'), t('paragraph.removeBefore')],
    ['after', t('paragraph.addAfter'), t('paragraph.removeAfter')],
  ].map(([side, add, remove]) => {
    const on = !leaf || !hasSpace(leaf.kind, leaf.attrs, side);
    return { id: `space-${side}`, label: on ? add : remove, run: (v) => setParagraphSpace(v, side, on) };
  });
  return [...spacing, ...space];
}

function directionMenu(view) {
  const current = focused(view)?.attrs.dir ?? 'auto';
  return [['ltr', t('paragraph.ltr')], ['rtl', t('paragraph.rtl')], ['auto', t('paragraph.auto')]].map(([dir, label]) => ({
    id: `direction-${dir}`,
    label,
    run: (v) => setDirection(v, dir),
    isActive: () => current === dir,
  }));
}

const icon = (body) => `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

// In a group of their own, at the end, so that a narrow toolbar moves these
// behind its overflow button before the everyday ones.
export function addParagraphItems(toolbar, typography = null) {
  toolbar.addItem({
    id: 'line-spacing',
    group: 'paragraph',
    label: t('paragraph.spacing'),
    icon: icon('<path d="M8 3h6M8 8h6M8 13h6M3.5 3v10M1.8 4.7 3.5 3l1.7 1.7M1.8 11.3 3.5 13l1.7-1.7"/>'),
    menu: spacingMenu,
  });
  toolbar.addItem({
    id: 'text-direction',
    group: 'paragraph',
    label: t('paragraph.direction'),
    icon: icon('<path d="M7 9V3M10 9V3M12 3H6a2.5 2.5 0 0 0 0 5h1M2.5 12.5h11M11.5 10.5l2 2-2 2"/>'),
    menu: directionMenu,
  });
  if (!typography) return;
  toolbar.addItem({
    id: 'typography',
    group: 'paragraph',
    label: t('paragraph.typography'),
    icon: '\u201cA\u201d',
    isActive: () => typography.enabled,
    run: () => {
      typography.enabled = !typography.enabled;
    },
  });
}

// Word's keys for single, double and one and a half line spacing. Each is
// used up even in a read-only view, or the browser would switch tabs.
export const paragraphKeymap = {
  name: 'paragraph-keys',
  keymap: Object.fromEntries([['1', '1'], ['2', '2'], ['5', '1.5']].map(([key, value]) => [
    `Mod-${key}`,
    (view) => (setLineSpacing(view, value), true),
  ])),
};
