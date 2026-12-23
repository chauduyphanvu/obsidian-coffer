// Small building blocks for the plugin's screens, laid out to work at phone width.
import { ButtonComponent, FuzzySuggestModal, Notice, TFile, setIcon, type App, type TFolder } from 'obsidian';
import { generatePassphrase } from '../core/crypto.ts';
import { qrCode } from '../core/qr.ts';
import { errorText } from '../core/text.ts';
import { Aloud, type Line } from './aloud.ts';
import { guideAddress, type GuideTopic } from './guides.ts';
import { newPassphraseBox } from './joining.ts';
import { lookup } from './obsidianfs.ts';
import { nextPlace, type Control, type Place } from './place.ts';

/** Picks one of the vault's folders, leaving out those `skip` refuses (given as "path/"). */
export class FolderSuggest extends FuzzySuggestModal<TFolder> {
  private skip: (path: string) => boolean;
  private chosen: (folder: TFolder) => void;

  constructor(app: App, placeholder: string, skip: (path: string) => boolean, chosen: (folder: TFolder) => void) {
    super(app);
    this.skip = skip;
    this.chosen = chosen;
    this.setPlaceholder(placeholder);
  }

  getItems(): TFolder[] {
    return this.app.vault.getAllFolders(false).filter((f) => !this.skip(`${f.path}/`));
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    this.chosen(folder);
  }
}

export interface FieldOptions {
  value?: string;
  placeholder?: string;
  hint?: string;
  password?: boolean;
  /** What the eye button of a password box says it shows, when the label does not say it: "Show repeated passphrase". */
  shows?: string;
  multiline?: boolean;
  /** What Return does in it. */
  onEnter?: () => unknown;
}

export type Box = HTMLInputElement | HTMLTextAreaElement;

/** What makes a control known when its screen is drawn again: `data-coffer-key` where its label changes, and `data-coffer-row` on a row, with what the row is about. */
const KEY = 'data-coffer-key';
const ROW = 'data-coffer-row';
const CONTROLS = 'button, a[href], input, textarea, select, summary, [contenteditable="true"], [tabindex="0"]';

/** `key` stands for what `el` does, whatever its label says. */
export function keyOf(el: HTMLElement, key: string): void {
  el.setAttribute(KEY, key);
}

/** Marks `row` of a list as the one about `what`, whatever place it has when the list is drawn again. */
export function rowOf(row: HTMLElement, what: string): void {
  row.setAttribute(ROW, what);
}

/** The first that fits. */
const KINDS: [Control['kind'], string][] = [
  ['summary', 'summary'],
  ['link', 'a'],
  ['check', 'select, input[type="checkbox"], input[type="radio"], .checkbox-container'],
  ['text', 'input, textarea, [contenteditable="true"]'],
  ['warning', '.mod-destructive, .mod-warning'],
  ['main', '.mod-cta, .coffer-choice'],
];
const kindOf = (el: HTMLElement) => KINDS.find(([, which]) => el.matches(which))?.[0] ?? 'button';

function controlOf(el: HTMLElement): Control {
  const box = el as HTMLInputElement;
  return {
    kind: kindOf(el),
    label: el.getAttribute('aria-label') ?? (box.labels?.[0] ?? el).textContent.trim(),
    key: el.getAttribute(KEY) ?? undefined,
    row: el.closest(`[${ROW}]`)?.getAttribute(ROW) ?? undefined,
    group: el.parentElement,
    off: !!box.disabled,
  };
}

const controlsIn = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>(CONTROLS)];

/** A control that is away while it is at work, or while the rest of its list is being drawn, and what has the focus until it is back. */
let away: { el: HTMLElement; place: Place; on: HTMLElement } | undefined;

/**
 * Draws a screen again with `redraw`, which changes what is in `el`, and leaves the focus where it was: on the control
 * that takes the place of the one that had it (`nextPlace`), in a text box with its cursor. A focus that is somewhere
 * else, or that `redraw` itself puts somewhere, stays there.
 */
export function keepPlace(el: HTMLElement, redraw: () => void): void {
  const aloud = listen(el);
  const { doc } = el;
  const title = el.closest('.coffer-modal')?.querySelector<HTMLElement>('.modal-title');
  const whole = !!title && el.matches('.modal-content');
  const says = () => (whole ? title.textContent : '');
  const rest = title ?? el;
  const had = doc.activeElement as HTMLElement | null;
  if (away?.on !== had) away = undefined;
  const waited = away && (el.contains(away.el) || away.el.contains(el)) ? away.place : undefined;
  if (!had || (!waited && (had === rest || !el.contains(had)))) return redraw();

  const before = controlsIn(el);
  const at = before.indexOf(had);
  const place = waited ?? (at < 0 ? undefined : { title: says(), controls: before.map(controlOf), at });
  const [from, to] = at >= 0 && kindOf(had) === 'text' ? [(had as Box).selectionStart, (had as Box).selectionEnd] : [];
  const seen = inView(had);
  const ring = had.matches(':focus-visible');
  redraw();

  const now = doc.activeElement;
  if (now === had ? !waited && !controlOf(had).off : now && now !== doc.body) return;
  away = undefined;
  const after = controlsIn(el);
  const next = place && nextPlace(place, { title: says(), controls: after.map(controlOf) });
  const same = next?.same === undefined ? undefined : after[next.same];
  // Once at the title of a window drawn as a whole, it waits for that one control only: what is new is read from the top.
  const others = waited && whole ? [] : (next?.others ?? []);
  const take = (to: HTMLElement) => {
    // What was out of sight had been scrolled away from, and is not brought back.
    to.focus({ preventScroll: !seen || to === rest, focusVisible: ring } as FocusOptions);
    return doc.activeElement === to;
  };
  const target = [...(same && !controlOf(same).off ? [same] : []), ...others.map((i) => after[i])].find(take);
  if (target) {
    ignoreHeldReturn(target);
    if (target === same && typeof from === 'number') (same as Box).setSelectionRange(from, to ?? from);
  } else if (now !== rest) {
    rest.setAttribute('tabindex', '-1');
    take(rest);
    if (title) aloud?.heard(title.textContent);
  }
  const late = target === same && !next?.exact && [...drawing.keys()].some((list) => el.contains(list));
  if (place && place.title === says() && (!target || late)) away = { el, place, on: target ?? rest };
}

function inView(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  const pane = el.closest('.modal-content, .vertical-tab-content, .view-content')?.getBoundingClientRect();
  return r.bottom > (pane?.top ?? 0) && r.top < (pane?.bottom ?? el.win.innerHeight);
}

/** Return still held down from the control before does nothing on `el`. */
function ignoreHeldReturn(el: HTMLElement): void {
  const ignore = (e: KeyboardEvent) => {
    if (!e.repeat || e.key !== 'Enter') return el.removeEventListener('keydown', ignore, true);
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  el.addEventListener('keydown', ignore, true);
}

/** What is said aloud when it changes, and as which kind of line (`Line`). */
export const SAID = 'data-coffer-said';
const LINES = `[${SAID}], .coffer-error, .coffer-progress`;
/** What is listened to on its own: a window, a block of the settings, the Rewind view. */
const SCREENS = '.coffer-modal, .coffer-block, .coffer-rewind';
/** How long a status has to stand before it is said. */
const SETTLED_MS = 500;
/** A screen reader needs a moment to find a region before text comes into it, and then takes the text at once. */
const REGION_MS = 100;
const SAID_MS = 5000;

const screens = new WeakMap<HTMLElement, Aloud>();
const unsettled = new Set<HTMLElement>();
let settling = 0;
const regions: HTMLElement[] = [];

/**
 * From now on says aloud what changes in the lines of the screen `el` is on. A screen that is drawn again empties itself,
 * and text that comes with a new element is not read out, so the words go into regions that stay.
 */
function listen(el: HTMLElement): Aloud | undefined {
  const screen = el.closest<HTMLElement>(SCREENS);
  if (!screen) return undefined;
  let aloud = screens.get(screen);
  if (!aloud) {
    screens.set(screen, (aloud = new Aloud()));
    regionIn(screen.doc, 'polite');
    regionIn(screen.doc, 'assertive');
    new MutationObserver(() => {
      if (!screen.isConnected) return;
      const before = aloud!.shown;
      say(screen.doc, 'assertive', newsOf(screen, false));
      if (aloud!.shown === before) return;
      unsettled.add(screen);
      window.clearTimeout(settling);
      settling = window.setTimeout(settle, SETTLED_MS);
    }).observe(screen, { childList: true, characterData: true, subtree: true });
  }
  return aloud;
}

/** Says what has stood for a moment; once, when a window and the settings behind it both show it. */
function settle(): void {
  const all = [...unsettled].filter((s) => s.isConnected);
  unsettled.clear();
  for (const doc of new Set(all.map((s) => s.doc))) say(doc, 'polite', [...new Set(all.filter((s) => s.doc === doc).flatMap((s) => newsOf(s, true)))]);
}

function newsOf(screen: HTMLElement, settled: boolean): string[] {
  const lines = [...screen.querySelectorAll(LINES)].map((el): Line => ({
    text: el.textContent,
    kind: el.matches('.coffer-error') ? 'error' : el.getAttribute(SAID) === 'note' ? 'note' : 'status',
  }));
  return screens.get(screen)!.news(screen.querySelector('.modal-title')?.textContent ?? '', lines, settled);
}

function say(doc: Document, how: 'polite' | 'assertive', texts: string[]): void {
  if (!texts.length) return;
  const region = regionIn(doc, how);
  window.setTimeout(() => {
    for (const text of texts) {
      const line = region.createDiv({ text });
      window.setTimeout(() => line.remove(), SAID_MS);
    }
  }, REGION_MS);
}

function regionIn(doc: Document, how: 'polite' | 'assertive'): HTMLElement {
  const there = regions.find((r) => r.doc === doc && r.getAttribute('aria-live') === how);
  if (there) return there;
  const region = doc.body.createDiv({ cls: 'coffer-unseen', attr: { 'aria-live': how } });
  regions.push(region);
  return region;
}

/** Takes the regions away when the plugin is turned off. */
export function stopSaying(): void {
  for (const region of regions.splice(0)) region.remove();
}

/** Words that only a screen reader gets, where the others see a colour or a mark. */
export function unseen(parent: HTMLElement, text: string): void {
  parent.createSpan({ cls: 'coffer-unseen', text });
}

/** Rows drawn at once in a long list: more than fit on a screen. */
const AT_ONCE = 60;
/** How long the rest of a list may hold up each frame, and how many rows it draws between looks at the clock. */
const TURN_MS = 8;
const STEP = 20;
/** The lists of which rows are still to come, each with its newest drawing; an earlier one still under way stops. */
const drawing = new Map<HTMLElement, object>();

/**
 * Draws the `count` rows of `list` with `draw`, in order: a screenful now, the rest a few in each frame, so that a list
 * of thousands does not freeze the app. It ends when `list` leaves the screen or is drawn anew.
 */
export function drawRows(list: HTMLElement, count: number, draw: (i: number) => void, atOnce = AT_ONCE): void {
  const mine = {};
  drawing.set(list, mine);
  let i = 0;
  while (i < count && i < atOnce) draw(i++);
  const more = () => {
    if (drawing.get(list) !== mine) return;
    if (!list.isConnected) return void drawing.delete(list);
    const until = performance.now() + TURN_MS;
    do {
      for (const end = Math.min(count, i + STEP); i < end; ) draw(i++);
      // Laying rows out takes far longer than making them: asking for the height does it now, so that it counts.
      void list.offsetHeight;
    } while (i < count && performance.now() < until);
    if (i < count) return void list.win.requestAnimationFrame(more);
    drawing.delete(list);
    if (away?.el.contains(list)) keepPlace(away.el, () => {});
  };
  if (i < count) list.win.requestAnimationFrame(more);
  else drawing.delete(list);
}

/** How often a line that counts something up is worth writing again. */
const PACE_MS = 100;

/** `say` for progress that comes faster than anyone reads: called at once, then every so often with the newest value. `stop` drops one still waiting. */
export function paced<T>(say: (value: T) => void): ((value: T) => void) & { stop: () => void } {
  let timer = 0;
  let last = -Infinity;
  let value: T;
  const now = () => {
    window.clearTimeout(timer);
    timer = 0;
    last = performance.now();
    say(value);
  };
  const tell = (v: T) => {
    value = v;
    const wait = last + PACE_MS - performance.now();
    if (wait <= 0) now();
    else timer ||= window.setTimeout(now, wait);
  };
  return Object.assign(tell, {
    stop: () => {
      window.clearTimeout(timer);
      timer = 0;
    },
  });
}

/** A label above a full-width input. Keys and addresses must not be auto-corrected or capitalized. A password box has a button that shows what is in it. */
export function field(parent: HTMLElement, label: string, opts: FieldOptions, onInput: (value: string) => void): Box {
  const wrap = parent.createDiv({ cls: 'coffer-field' });
  const id = `coffer-${Math.random().toString(36).slice(2, 8)}`;
  wrap.createEl('label', { text: label, attr: { for: id } });
  const line = opts.password ? wrap.createDiv({ cls: 'coffer-secret' }) : wrap;
  const input = opts.multiline ? line.createEl('textarea', { attr: { id, rows: 4 } }) : line.createEl('input', { attr: { id, type: opts.password ? 'password' : 'text' } });
  input.setAttrs({ autocapitalize: 'off', autocorrect: 'off', autocomplete: opts.password ? 'new-password' : 'off', spellcheck: 'false' });
  input.placeholder = opts.placeholder ?? '';
  input.value = opts.value ?? '';
  input.addEventListener('input', () => onInput(input.value));
  if (opts.password) eyeButton(line, input as HTMLInputElement, opts.shows ?? label.charAt(0).toLowerCase() + label.slice(1));
  if (opts.onEnter) onReturn(input, 'go', opts.onEnter);
  if (opts.hint) wrap.createDiv({ cls: 'coffer-hint', text: opts.hint });
  return input;
}

/** Shows and hides what is typed in a password box. `what` is what that is. */
function eyeButton(parent: HTMLElement, input: HTMLInputElement, what: string): void {
  const eye = parent.createEl('button', { cls: 'clickable-icon coffer-eye', attr: { type: 'button' } });
  keyOf(eye, `eye ${what}`);
  const draw = (shown: boolean) => {
    input.type = shown ? 'text' : 'password';
    setIcon(eye, shown ? 'eye-off' : 'eye');
    eye.setAttrs({ 'aria-label': `${shown ? 'Hide' : 'Show'} ${what}`, 'aria-pressed': String(shown) });
  };
  // Leaves the cursor in the box, and with it a phone's keyboard open.
  eye.addEventListener('mousedown', (e) => e.preventDefault());
  eye.addEventListener('click', () => draw(input.type === 'password'));
  draw(false);
}

/**
 * Return in `box` does `act`; a phone's Return key says Next or Go. Not the one that ends composing a character, nor
 * one still held down from the box before. Shift+Return makes a new line where there can be one.
 */
function onReturn(box: Box, says: 'next' | 'go', act: () => unknown): void {
  box.setAttribute('enterkeyhint', says);
  (box as HTMLElement).addEventListener('keydown', (e) => {
    // Safari says that composing has ended before the Return that ended it, which only its key code still tells.
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    if (!e.repeat) void act();
  });
}

/** Return goes from each of `boxes` to the next, and in the last does `act`. */
export function returnThrough(boxes: Box[], act?: () => unknown): void {
  boxes.forEach((box, i) => {
    const next = boxes[i + 1];
    if (next) onReturn(box, 'next', () => next.focus());
    else if (act) onReturn(box, 'go', act);
  });
}

/** Says right under `box` what is wrong with what it holds, until that changes, and puts the cursor in it. '' takes it back. */
export function boxError(box: Box, text: string): void {
  const id = `${box.id}-error`;
  const wrap = box.closest('.coffer-field');
  wrap?.querySelector('.coffer-error')?.remove();
  for (const name of ['aria-invalid', 'aria-describedby']) box.removeAttribute(name);
  if (!wrap || !text) return;
  const note = createDiv({ cls: 'coffer-error', text, attr: { id } });
  (box.closest('.coffer-secret') ?? box).after(note);
  box.setAttrs({ 'aria-invalid': 'true', 'aria-describedby': id });
  box.addEventListener('input', () => boxError(box, ''), { once: true });
  // With the focus a box is read out along with what is wrong with it.
  if (box.doc.activeElement !== box) listen(box)?.heard(text);
  box.focus();
  note.scrollIntoView({ block: 'nearest' });
}

/** `text` as a QR code: dark on white with its margin in every theme, or a camera could not read it. `label` says what it is to a screen reader. */
export function qrImage(parent: HTMLElement, text: string, label: string): SVGSVGElement {
  const rows = qrCode(text);
  const margin = 4;
  const side = rows.length + 2 * margin;
  const svg = parent.createSvg('svg', { cls: 'coffer-qr', attr: { viewBox: `0 0 ${side} ${side}`, role: 'img', 'aria-label': label, 'shape-rendering': 'crispEdges' } });
  svg.createSvg('rect', { attr: { width: side, height: side, fill: '#ffffff' } });
  const runs = rows.flatMap((row, y) => [...row.map((dark) => (dark ? '1' : '0')).join('').matchAll(/1+/g)].map((m) => `M${m.index + margin} ${y + margin}h${m[0].length}v1h-${m[0].length}z`));
  svg.createSvg('path', { attr: { d: runs.join(''), fill: '#000000' } });
  return svg;
}

export interface PassphraseChoice {
  passphrase: string;
  repeat: string;
  /** The generated passphrase on show, until either field is edited away from it. */
  suggested?: string;
}

/**
 * The fields for choosing a new passphrase, and a button that fills both with a generated one. That one is shown in
 * plain text to copy, because nobody could remember it. `value` is kept current and `opts.changed`, when given, told after
 * each change, so a screen that redraws can start from it again. `opts.error` is shown until they change: under the one
 * it is about, with the cursor in it, or under both. Return goes on to the second one, and there does `opts.onEnter`.
 */
export function passphraseFields(
  parent: HTMLElement,
  value: PassphraseChoice,
  opts: { label?: string; hint?: string; error?: string; changed?: (value: PassphraseChoice) => void; onEnter?: () => unknown } = {},
): { passphrase: Box; repeat: Box } {
  const first = field(parent, opts.label ?? 'Passphrase', { value: value.passphrase, password: true, hint: opts.hint }, (v) => {
    value.passphrase = v;
    edited();
  });
  const second = field(parent, 'Repeat it', { value: value.repeat, password: true, shows: 'repeated passphrase' }, (v) => {
    value.repeat = v;
    edited();
  });
  returnThrough([first, second], opts.onEnter);
  button(buttonRow(parent), 'Suggest a passphrase', () => {
    value.suggested = generatePassphrase();
    first.value = value.passphrase = value.suggested;
    second.value = value.repeat = value.suggested;
    edited();
  });
  const shown = parent.createDiv({ cls: 'coffer-suggestion' });
  const problem = parent.createDiv();
  const boxes = { passphrase: first, repeat: second };
  const wrong = newPassphraseBox(value.passphrase, value.repeat, opts.error ?? '');
  if (wrong) boxError(boxes[wrong], opts.error!);
  else message(problem, opts.error ?? '');
  function edited(): void {
    problem.empty();
    for (const box of [first, second]) boxError(box, '');
    refresh();
  }
  function refresh(): void {
    if (value.suggested !== undefined && (value.passphrase !== value.suggested || value.repeat !== value.suggested)) value.suggested = undefined;
    shown.empty();
    if (value.suggested !== undefined) {
      const text = value.suggested;
      shown.createEl('code', { text });
      button(buttonRow(shown), 'Copy', async () => {
        try {
          await activeWindow.navigator.clipboard.writeText(text);
          new Notice('Passphrase copied.');
        } catch (e) {
          new Notice(`Could not copy it: ${errorText(e)}. Select it and copy it by hand.`, 8000);
        }
      });
      shown.createDiv({ cls: 'coffer-hint', text: 'Save it in your password manager now. Each of your other devices asks for it once, and a lost passphrase cannot be recovered.' });
    }
    opts.changed?.(value);
  }
  refresh();
  return boxes;
}

/** A large tappable option with a title and one line of explanation. */
export function choice(parent: HTMLElement, title: string, hint: string, onClick: () => void): HTMLButtonElement {
  const b = parent.createEl('button', { cls: 'coffer-choice' });
  b.createDiv({ cls: 'coffer-choice-title', text: title });
  b.createDiv({ cls: 'coffer-choice-hint', text: hint });
  b.addEventListener('click', onClick);
  return b;
}

export function buttonRow(parent: HTMLElement): HTMLElement {
  return parent.createDiv({ cls: 'coffer-buttons' });
}

/** `key` is for a button whose text changes, such as while it is at work: it says that it is still the same one. */
export function button(parent: HTMLElement, text: string, onClick: () => unknown, kind: 'cta' | 'warning' | 'plain' = 'plain', key?: string): ButtonComponent {
  const b = new ButtonComponent(parent).setButtonText(text).onClick(() => void onClick());
  if (key) keyOf(b.buttonEl, key);
  if (kind === 'cta') b.setCta();
  if (kind === 'warning') b.setDestructive().setCta();
  return b;
}

/** A link that opens a vault file in a new tab, after `before` (which closes the dialog); nothing when the file is gone. */
export function openLink(parent: HTMLElement, app: App, label: string, path: string, before: () => void): void {
  const file = lookup(app, path);
  if (!(file instanceof TFile)) return;
  const a = parent.createEl('a', { cls: 'coffer-open', text: label, href: '#' });
  a.addEventListener('click', (e) => {
    e.preventDefault();
    before();
    void app.workspace.getLeaf(true).openFile(file);
  });
}

/** A quiet link to a guide, which opens in the browser. `text` says what it answers. */
export function guideLink(parent: HTMLElement, text: string, topic: GuideTopic): void {
  parent.createEl('a', { cls: 'coffer-guide', text, href: guideAddress(topic), attr: { target: '_blank', rel: 'noopener' } });
}

export function message(parent: HTMLElement, text: string, cls = 'coffer-error'): void {
  if (!text) return;
  listen(parent);
  parent.createDiv({ cls, text, attr: { [SAID]: 'note' } });
}

/** A coloured dot and one line, the same on every screen that shows sync status. Returns the line's text, to update in place. */
export function statusLine(parent: HTMLElement, text: string, tone: string): HTMLElement {
  const line = parent.createDiv({ cls: `coffer-status-line is-${tone}` });
  line.createSpan({ cls: 'coffer-dot' });
  listen(parent);
  return line.createSpan({ text, attr: { [SAID]: 'status' } });
}
