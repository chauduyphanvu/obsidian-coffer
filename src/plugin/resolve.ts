// Settling files changed on two devices, one after another: change by change when they are text, otherwise by keeping
// whole files. Decisions and wording live in settle.ts; this file only shows them.
import { Modal, Notice, Platform, TFile, type App, type Modifier } from 'obsidian';
import { applyChoices, hunks, type Choice, type DiffRegion, type Hunk, type Piece } from '../core/merge.ts';
import { conflictOriginal, fileName, vaultKey } from '../core/paths.ts';
import { errorText } from '../core/text.ts';
import { marksAloud } from './aloud.ts';
import type CofferPlugin from './main.ts';
import { lookup } from './obsidianfs.ts';
import {
  Choices, PICKER_KEYS, Round, conflictWords, foldSide, isTextBox, markedLines, settle, startingAt, undoSettled, undoneText, unfoldLabel, waitingCopies,
  type ConflictWords, type How, type MarkedLine, type Pair, type PickerKey, type PickerLabels, type SettleFiles, type Settled,
} from './settle.ts';
import { MAX_COMPARE_BYTES, compareConflict, type Comparison, type WholeReason } from './status.ts';
import { button, buttonRow, choice, keepPlace, keyOf, message, openLink, unseen } from './ui.ts';

/** Shared lines shown above and below a change. */
const CONTEXT = 3;

/** Opens the resolver for one conflict copy, then for the others on this device's list. */
export function resolveConflict(plugin: CofferPlugin, copy: string): void {
  const listed = plugin.allConflictCopies().filter((p) => lookup(plugin.app, p) instanceof TFile);
  new ConflictModal(plugin.app, plugin, startingAt(copy, listed)).open();
}

/** Opens the resolver for every conflict copy in the vault, one after another, or says there is none. */
export function resolveFirstConflict(plugin: CofferPlugin): void {
  const copies = waitingCopies(plugin.allConflictCopies(), plugin.app.vault.getFiles().map((f) => f.path));
  if (copies.length) new ConflictModal(plugin.app, plugin, copies).open();
  else new Notice('No files are waiting to be resolved.');
}

/** A line's text, the words that changed in it marked. */
export function showPieces(el: HTMLElement, pieces: Piece[], whole = false): void {
  for (const p of pieces) {
    if (p.changed) el.createSpan({ cls: 'coffer-word', text: p.text });
    else el.appendText(p.text);
  }
  const marks = marksAloud(pieces, whole);
  if (marks) unseen(el, marks);
}

/** Lines as written, one block each. */
function showLines(parent: HTMLElement, lines: MarkedLine[], cls: string): HTMLElement {
  const box = parent.createDiv({ cls: `coffer-lines ${cls}` });
  for (const l of lines) showPieces(box.createDiv({ cls: l.whole ? 'coffer-line is-whole' : 'coffer-line' }), l.pieces, l.whole);
  return box;
}

/** What a button does, and the keys that do it too. */
export const saveTip = (text: string) => `${text} (${Platform.isMacOS ? 'Cmd' : 'Ctrl'}+Enter)`;

/**
 * Two texts compared change by change, one change at a time, choosing what to keep at each: the conflict resolver's,
 * the owner's when a suggestion and the note both changed the same lines, and an earlier version's beside the note as
 * it is now. `text` is the result once every change has a choice.
 */
export class ChangePicker {
  private regions: DiffRegion[];
  private labels: PickerLabels;
  private hunks: Hunk[];
  private choices: Choices;
  /** Each change's lines with the words that changed marked, once it was on show. */
  private marked: ReturnType<typeof markedLines>[] = [];
  /** The long sides shown whole, as "change:side". */
  private unfolded = new Set<string>();
  private screen?: { c: HTMLElement; redraw: () => void; busy: boolean };

  /** With `start`, every change has that choice to begin with. */
  constructor(regions: DiffRegion[], labels: PickerLabels, start?: Choice) {
    this.regions = regions;
    this.labels = labels;
    this.hunks = hunks(regions, CONTEXT);
    this.choices = new Choices(this.hunks.map((h) => h.change), start);
  }

  get total(): number {
    return this.hunks.length;
  }

  /** How many changes still have no choice. */
  get left(): number {
    return this.choices.left;
  }

  /** At how many changes lines of the second text are taken. */
  get taken(): number {
    return this.choices.taken;
  }

  /** The text the choices make; undefined while a change has none. */
  text(): string | undefined {
    const all = this.choices.all;
    return all && applyChoices(this.regions, all);
  }

  /**
   * Draws the change on show into `c`, each side to be tapped to keep it; `redraw` draws the whole screen again after a
   * choice. The buttons are drawn apart, by `controls`.
   */
  render(c: HTMLElement, redraw: () => void, busy: boolean): void {
    this.screen = { c, redraw, busy };
    const { at } = this.choices;
    const h = this.hunks[at];
    const { mine, theirs } = (this.marked[at] ??= markedLines(h.change));
    c.createDiv({ cls: 'coffer-change-top' });
    const card = c.createDiv({ cls: 'coffer-hunk' });
    const context = (lines: string[]) => {
      if (lines.length) showLines(card, markedLines({ a: lines, b: [] }).mine, 'coffer-context');
    };
    context(h.before);
    this.side(card, 'mine', mine);
    this.side(card, 'theirs', theirs);
    context(h.after);

    if (this.choices.offered.includes('both')) c.createDiv({ cls: 'coffer-hint', text: this.labels.both });
    if (this.total > 1) {
      const all = buttonRow(c);
      button(all, this.labels.allMine, () => this.act(() => this.choices.chooseAll('mine'))).setDisabled(busy);
      button(all, this.labels.allTheirs, () => this.act(() => this.choices.chooseAll('theirs'))).setDisabled(busy);
    }
  }

  /** Draws the way from change to change and what to keep at the one `render` drew, for the bar at the bottom of the screen. */
  controls(parent: HTMLElement): void {
    const { busy } = this.screen!;
    const { at, left, offered, picked } = this.choices;
    if (this.total > 1) {
      const nav = parent.createDiv({ cls: 'coffer-resolve-nav' });
      const count = nav.createDiv({ cls: 'coffer-resolve-count', text: `Change ${(at + 1).toLocaleString()} of ${this.total.toLocaleString()}` });
      const say = this.labels.taken?.(this.taken, this.total) ?? (left && `${left.toLocaleString()} still to choose`);
      if (say) count.createSpan({ cls: 'coffer-resolve-left', text: ` · ${say}` });
      button(nav, '', () => this.press('ArrowLeft')).setIcon('chevron-left').setTooltip('Previous change (Left arrow)').setDisabled(at === 0);
      button(nav, '', () => this.press('ArrowRight')).setIcon('chevron-right').setTooltip('Next change (Right arrow)').setDisabled(at === this.total - 1);
    }
    const keep = parent.createDiv({ cls: 'coffer-keep', attr: { role: 'group', 'aria-label': 'Keep' } });
    keep.createDiv({ cls: 'coffer-pick-label', text: 'Keep' });
    const pick = keep.createDiv({ cls: 'coffer-pick' });
    offered.forEach((value, i) => {
      const text = value === 'both' ? 'Both' : (value === 'mine' && this.labels.keepMine) || this.labels[value];
      const b = button(pick, text, () => this.choose(value)).setTooltip(`${text} (${i + 1})`).setDisabled(busy);
      b.buttonEl.toggleClass('is-selected', picked[at] === value);
      b.buttonEl.setAttr('aria-pressed', String(picked[at] === value));
    });
  }

  press(key: PickerKey): void {
    this.act(() => this.choices.press(key));
  }

  private choose(value: Choice): void {
    this.act(() => this.choices.choose(value));
  }

  /** Runs `change`, draws the screen again, and brings the beginning of a change newly on show into view. */
  private act(change: () => void): void {
    const { c, redraw, busy } = this.screen!;
    if (busy) return;
    const before = this.choices.at;
    change();
    redraw();
    if (this.choices.at !== before) c.querySelector('.coffer-change-top')?.scrollIntoView({ block: 'nearest' });
  }

  private side(parent: HTMLElement, which: 'mine' | 'theirs', lines: MarkedLine[]): void {
    const picked = this.choices.picked[this.choices.at];
    const kept = picked === which || picked === 'both';
    const box = parent.createDiv({ cls: `coffer-side is-${which}`, attr: { role: 'button', tabindex: '0', 'aria-pressed': String(kept), 'aria-disabled': String(this.screen!.busy) } });
    keyOf(box, which);
    if (picked) box.addClass(kept ? 'is-kept' : 'is-dropped');
    const head = box.createDiv({ cls: 'coffer-side-label' });
    head.createSpan({ text: this.labels[which] });
    if (picked) head.createSpan({ cls: 'coffer-side-state', text: kept ? 'Keeping' : 'Not keeping' });
    if (lines.length) this.fold(parent, which, showLines(box, lines, 'coffer-changed'));
    else box.createDiv({ cls: 'coffer-none', text: (which === 'mine' && this.labels.noMine) || 'Not in this version' });
    box.addEventListener('click', (e) => {
      // Selecting text ends in a click too, and the second click of a double one would choose at the change after this.
      const selection = box.win.getSelection();
      if (e.detail > 1 || (selection && !selection.isCollapsed && selection.containsNode(box, true))) return;
      this.choose(which);
    });
    box.addEventListener('keydown', (e) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      if (!e.repeat) this.choose(which);
    });
  }

  /** Shows only the beginning of a long side, with a button for the rest that says when there are marked words in it. */
  private fold(parent: HTMLElement, which: 'mine' | 'theirs', lines: HTMLElement): void {
    const key = `${this.choices.at}:${which}`;
    if (this.unfolded.has(key)) return;
    const ends = () => Array.from(lines.querySelectorAll<HTMLElement>('.coffer-word, .is-whole'), (w) => w.offsetTop + w.offsetHeight);
    const fold = foldSide(lines.scrollHeight, lines.win.innerHeight, ends);
    if (!fold) return;
    lines.addClass('is-folded');
    lines.setCssProps({ '--coffer-fold': `${fold.height}px` });
    const more = button(parent, unfoldLabel(fold.below), () => {
      this.unfolded.add(key);
      lines.removeClass('is-folded');
      keepPlace(parent, () => more.buttonEl.remove());
    });
    more.buttonEl.addClass('coffer-unfold');
  }
}

/**
 * The keys of the picker `on` gives: 1, 2 and 3 keep a side or both, Left and Right go from change to change, and
 * Mod+Enter runs `save` once every change has a choice. They do nothing while a text box has the focus.
 */
export function pickerKeys(modal: Modal, on: () => ChangePicker | undefined, save: () => unknown): void {
  const key = (modifiers: Modifier[], name: string, run: (picker: ChangePicker) => void) =>
    modal.scope.register(modifiers, name, (e) => {
      const picker = on();
      if (!picker || isTextBox(modal.contentEl.doc.activeElement)) return;
      if (!e.repeat) run(picker);
      return false;
    });
  for (const k of PICKER_KEYS) key([], k, (picker) => picker.press(k));
  key(['Mod'], 'Enter', (picker) => {
    if (!picker.left) void save();
  });
}

function vaultFiles(app: App): SettleFiles {
  const { vault, fileManager } = app;
  const find = (path: string) => {
    const f = lookup(app, path);
    return f instanceof TFile ? f : undefined;
  };
  const there = (path: string) => {
    const f = find(path);
    if (!f) throw new Error(`“${path}” is not there any more`);
    return f;
  };
  return {
    look: async (path) => {
      const file = find(path);
      const stat = file && (await vault.adapter.stat(file.path));
      if (!file || !stat) return undefined;
      const data = stat.size <= MAX_COMPARE_BYTES ? new Uint8Array(await vault.readBinary(file)) : undefined;
      return { size: stat.size, mtime: stat.mtime, data };
    },
    read: async (path) => new Uint8Array(await vault.readBinary(there(path))),
    write: async (path, data, mtime) => {
      const file = find(path);
      const options = mtime === undefined ? undefined : { mtime };
      const buffer = data.slice().buffer;
      if (file) await vault.modifyBinary(file, buffer, options);
      else await vault.createBinary(path, buffer, options);
    },
    putBack: (copy, original) => fileManager.renameFile(there(copy), original),
    // Not through the file manager, which would point links meant for the original at the copy.
    move: (from, to) => vault.rename(there(from), to),
    remove: (path) => fileManager.trashFile(there(path)),
  };
}

/** Undoes what was settled and puts the copy back on this device's list if it was `listed`; says how it went, and returns whether it did. */
async function undo(plugin: CofferPlugin, s: Settled, listed: boolean): Promise<boolean> {
  const name = fileName(s.original);
  try {
    if (!(await undoSettled(vaultFiles(plugin.app), s))) {
      new Notice(`Nothing was undone: “${name}” or its copy changed since.`, 8000);
      return false;
    }
    if (listed) {
      const { share, path } = plugin.placeOf(s.copy);
      const rec = share ?? plugin.settings;
      rec.conflictCopies = [...rec.conflictCopies.filter((p) => vaultKey(p) !== vaultKey(path)), path];
      await plugin.saveSettings();
    }
    new Notice(undoneText(s, name));
    return true;
  } catch (e) {
    new Notice(`Could not undo it: ${errorText(e)}`, 8000);
    return false;
  }
}

class ConflictModal extends Modal {
  private plugin: CofferPlugin;
  private files: SettleFiles;
  private round: Round;
  /** The version kept aside by a sync, on this device or another. */
  private copy = '';
  /** The version under the original name. */
  private original = '';
  private name = '';
  private words!: ConflictWords;
  /** Whether the copy is on this device's list, which it is taken off once settled. */
  private listed = false;
  /** Both files as they were compared; nothing is written unless they are still so. */
  private shown?: Pair;
  private comparison?: Comparison;
  private picker?: ChangePicker;
  private error = '';
  private stale = '';
  private busy = false;
  private closed = false;

  constructor(app: App, plugin: CofferPlugin, copies: string[]) {
    super(app);
    this.plugin = plugin;
    this.files = vaultFiles(app);
    this.round = new Round(copies);
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-resolve');
    pickerKeys(this, () => (this.busy || this.stale ? undefined : this.picker), () => this.saveLines());
    void this.load();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async load(): Promise<void> {
    const copy = (this.copy = this.round.file);
    const original = (this.original = conflictOriginal(copy));
    this.name = fileName(original);
    this.listed = this.plugin.allConflictCopies().some((p) => vaultKey(p) === vaultKey(copy));
    this.words = conflictWords(copy, this.plugin.settings.deviceName, this.listed, Date.now());
    this.shown = this.comparison = this.picker = undefined;
    this.error = this.stale = '';
    this.busy = false;
    const c = this.contentEl;
    keepPlace(c, () => {
      this.setTitle(this.name);
      c.empty();
      this.place(c);
      c.createEl('p', { cls: 'coffer-intro', text: 'Comparing the two versions…' });
    });
    try {
      const mine = await this.files.look(copy);
      if (!mine) {
        if (this.listed) await this.plugin.forgetConflictCopy(copy);
        this.next('gone', `The conflict copy of “${this.name}” is already gone.`);
        return;
      }
      const theirs = await this.files.look(original);
      this.shown = { copy: mine, original: theirs };
      this.comparison = compareConflict(original, mine, theirs);
      if (this.comparison.kind === 'lines') this.picker = new ChangePicker(this.comparison.regions, this.words.labels);
    } catch (e) {
      this.comparison = undefined;
      this.error = `Could not read the two versions: ${errorText(e)}`;
    }
    if (!this.closed) this.render();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    this.place(c);
    if (this.comparison?.kind === 'lines') this.renderChanges(c);
    else if (this.comparison) this.renderWhole(c, this.comparison.reason);
    this.foot(c);
  }

  private place(c: HTMLElement): void {
    if (this.round.several) c.createDiv({ cls: 'coffer-place', text: this.round.place });
  }

  private renderChanges(c: HTMLElement): void {
    const total = this.picker!.total;
    c.createEl('p', {
      cls: 'coffer-intro',
      text: total === 1 ? 'The two versions differ in one place. Choose what to keep.' : `The two versions differ in ${total.toLocaleString()} places. Choose what to keep at each.`,
    });
    this.picker!.render(c, () => this.render(), this.busy);
  }

  private async saveLines(): Promise<void> {
    const text = this.picker?.text();
    if (text !== undefined) await this.settle({ text }, `Saved “${this.name}”.`);
  }

  private renderWhole(c: HTMLElement, reason: WholeReason): void {
    const { labels, why, choices } = this.words;
    c.createEl('p', { cls: 'coffer-intro', text: why(reason) });
    const files = c.createDiv({ cls: 'coffer-files' });
    this.fileRow(files, labels.mine, this.copy);
    if (reason !== 'missing') this.fileRow(files, labels.theirs, this.original);
    const options = c.createDiv({ cls: 'coffer-options' });
    for (const o of choices(reason)) choice(options, o.title, o.hint, () => void this.settle(o.how, o.done)).disabled = this.busy || !!this.stale;
  }

  private fileRow(parent: HTMLElement, label: string, path: string): void {
    const row = parent.createDiv({ cls: 'coffer-file' });
    row.createSpan({ text: `${label}: ${fileName(path)}` });
    openLink(row, this.app, 'Open', path, () => this.close());
  }

  /**
   * The bar at the bottom: what to keep, errors, a way on without settling and, for changes, Save; after a file changed
   * underneath, Compare again instead.
   */
  private foot(c: HTMLElement): void {
    const foot = c.createDiv({ cls: 'coffer-foot' });
    if (!this.stale) this.picker?.controls(foot);
    message(foot, this.error);
    message(foot, this.stale);
    const row = buttonRow(foot);
    if (this.round.several) button(row, 'Skip for now', () => this.next('skipped')).setDisabled(this.busy);
    else button(row, this.comparison ? 'Cancel' : 'Close', () => this.close());
    if (this.stale) button(row, 'Compare again', () => this.load(), 'cta');
    else if (this.picker) {
      button(row, this.busy ? 'Saving…' : 'Save', () => this.saveLines(), 'cta', 'save')
        .setTooltip(saveTip('Save'))
        .setDisabled(this.busy || this.picker.left > 0);
    }
  }

  /** Settles the file on show if neither version changed since they were compared, takes the copy off the list and goes on to the next. */
  private async settle(how: How, done: string): Promise<void> {
    const { copy, original, shown, listed, plugin, round } = this;
    if (this.busy || !shown) return;
    this.busy = true;
    this.error = '';
    this.render();
    try {
      const { changed, undo: settled } = await settle(this.files, copy, original, shown, how);
      if (changed) {
        this.stale = this.words.stale(changed);
        this.busy = false;
        this.render();
        return;
      }
      if (listed) await plugin.forgetConflictCopy(copy);
      const back = async () => {
        if (await undo(plugin, settled!, listed)) round.undone(copy);
      };
      // A copy that stays and was on no list leaves nothing to undo.
      this.next('settled', done, settled && (listed || settled.did !== 'kept') ? back : undefined);
    } catch (e) {
      this.busy = false;
      this.error = `Could not finish: ${errorText(e)}`;
      this.render();
    }
  }

  /** Done with the file on show: says so, with a way back when there is one, and shows the next or closes after the last. */
  private next(how: 'settled' | 'skipped' | 'gone', done = '', back?: () => Promise<void>): void {
    const { round } = this;
    const more = round.next(how) && !this.closed;
    const summary = more || this.closed || !round.several ? '' : round.summary;
    if (back) {
      const n = new Notice(this.plugin.fragment(done, ['Tap to undo.', summary].filter(Boolean).join('\n')), 10_000);
      n.containerEl.addClass('coffer-notice');
      n.containerEl.addEventListener(
        'click',
        () => {
          n.hide();
          void back();
        },
        { once: true },
      );
    } else if (done || summary) new Notice([done, summary].filter(Boolean).join('\n'));
    if (more) void this.load();
    else this.close();
  }
}
