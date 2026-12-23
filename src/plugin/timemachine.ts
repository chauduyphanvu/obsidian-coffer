// Looking at the past and bringing it back: a file's versions, deleted files, the vault or a folder at an earlier
// time, and a check of what storage holds. Decisions live in restore.ts; this file only shows them.
import { Modal, Notice, Platform, TFile, type App } from 'obsidian';
import { changedWords, type DiffRegion, type Piece } from '../core/merge.ts';
import { fileName, vaultKey } from '../core/paths.ts';
import type { RepairReport } from '../core/repair.ts';
import { listVersions } from '../core/retention.ts';
import { isInside } from '../core/scopedfs.ts';
import { plural } from '../core/text.ts';
import { TooOldError, listActivity, listCommits, listDeleted, planRestore, tableAt, type CommitSummary, type DeletedFile, type Operation, type PastVault } from '../core/timeline.ts';
import { sameContent, type Version } from '../core/types.ts';
import type { VerifyReport } from '../core/verify.ts';
import { ActivityPages, FEW_ROWS, NEW_ABOVE, newAbove, operationRows, savedBy, settingsLine, spanLabel, type OperationRow, type RowFile, type Self } from './activity.ts';
import type CofferPlugin from './main.ts';
import type { Failed, Look, RestoreOutcome } from './main.ts';
import { ChangePicker, pickerKeys, saveTip, showPieces } from './resolve.ts';
import { folderShares, labelOf, type Share } from './settings.ts';
import { vaultPath } from './shares.ts';
import {
  BRING_BACK,
  BRING_BACK_STALE,
  MomentPages,
  bringBackLabel,
  byDay,
  canRepair,
  changesLabel,
  countSteps,
  countable,
  describeRepair,
  describeVerify,
  deviceLabel,
  folderQuery,
  historyFailure,
  leftNote,
  lineChanges,
  matchesFolderQuery,
  momentLabel,
  operationLabel,
  previewVersion,
  repeatsDay,
  restoreSteps,
  scopeName,
  sentNote,
  sizeLabel,
  skippedNote,
  stepSummary,
  timeLabels,
  verifyProgress,
  type DiffLine,
  type Preview,
  type Skipped,
  type Step,
} from './restore.ts';
import { MAX_COMPARE_BYTES, compareConflict, type Snapshot } from './status.ts';
import { FolderSuggest, button, buttonRow, drawRows, keepPlace, message, openLink, paced, statusLine, unseen } from './ui.ts';

/** Rows drawn at most in one list; typing narrows it. */
const MAX_ROWS = 300;
/** Diff lines and characters of whole text drawn at most, so a huge file cannot freeze the screen. */
const MAX_LINES = 3000;
const MAX_CHARS = 200_000;
const PAGE = 30;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Which synced place a screen is about, once the vault has shared folders: each has a history of its own. */
function placeLine(parent: HTMLElement, plugin: CofferPlugin, share: Share | undefined): void {
  const text = share ? (share.property ? `Shared notes “${share.property}”` : `Shared folder “${share.folder}”`) : folderShares(plugin.settings.shares).length ? 'This vault, without its shared folders' : '';
  if (text) parent.createDiv({ cls: 'coffer-place', text });
}

/** A row in a list: a title and a line under it, tappable when there is something to do. */
function row(parent: HTMLElement, title: string, sub: string, onClick?: () => void): HTMLElement {
  const el = parent.createEl(onClick ? 'button' : 'div', { cls: 'coffer-row' });
  el.createDiv({ cls: 'coffer-row-title', text: title });
  if (sub) el.createDiv({ cls: 'coffer-row-sub', text: sub });
  if (onClick) el.addEventListener('click', onClick);
  return el;
}

/** A whole-row checkbox with room for text beside it; returns where the text goes. */
function checkRow(parent: HTMLElement, checked: boolean, onChange: (checked: boolean) => void): HTMLElement {
  const label = parent.createEl('label', { cls: 'coffer-check-row' });
  const box = label.createEl('input', { attr: { type: 'checkbox' } });
  box.checked = checked;
  box.addEventListener('change', () => onChange(box.checked));
  return label.createDiv({ cls: 'coffer-check-body' });
}

/**
 * Items under a heading per day, each with its time of day. Shown again with more items at the end, it draws only those,
 * and any before them that say something else now.
 */
class DayList<T> {
  private el: HTMLElement;
  private timeOf: (item: T) => number;
  private each: (parent: HTMLElement, item: T, time: string) => void;
  private atOnce?: number;
  /** Tells items apart that a list shown again may have in each other's place, or that grew. */
  private id?: (item: T) => string;
  /** What the rows drawn say of their day and time, with what else tells them apart, and the first element of each. */
  private drawn: { label: string; first: Element }[] = [];
  private repeats = false;

  constructor(el: HTMLElement, timeOf: (item: T) => number, each: (parent: HTMLElement, item: T, time: string) => void, o: { atOnce?: number; id?: (item: T) => string } = {}) {
    this.el = el;
    this.timeOf = timeOf;
    this.each = each;
    this.atOnce = o.atOnce;
    this.id = o.id;
  }

  /** With `line`, its text stands above the item at `at`. */
  show(items: T[], line?: { at: number; text: string }): void {
    const { el, drawn } = this;
    const times = timeLabels(items.map(this.timeOf));
    const groups = byDay(items, this.timeOf, Date.now());
    const days = groups.flatMap((d) => d.items.map((_, i) => (i ? '' : d.day)));
    const label = (i: number) => [days[i], times[i], this.id?.(items[i]), line?.at === i].join('\n');
    const repeats = repeatsDay(groups);
    // More items can change what a row above them says: seconds, once another falls in the same minute.
    let same = 0;
    if (repeats === this.repeats) while (same < drawn.length && same < items.length && drawn[same].label === label(same)) same++;
    const from = drawn[same]?.first;
    while (from?.parentElement === el) el.lastElementChild!.remove();
    drawn.length = same;
    if (repeats !== this.repeats) {
      this.repeats = repeats;
      el.empty();
      if (repeats) el.createDiv({ cls: 'coffer-hint', text: "Your devices' clocks disagree, so a day can come up more than once: the list keeps the order things were synced in." });
    }
    drawRows(
      el,
      items.length - same,
      (n) => {
        const i = same + n;
        const before = el.lastElementChild;
        if (line?.at === i) el.createDiv({ cls: 'coffer-new-above', text: line.text });
        if (days[i]) el.createDiv({ cls: 'coffer-day', text: days[i] });
        this.each(el, items[i], times[i]);
        drawn.push({ label: label(i), first: before ? before.nextElementSibling! : el.firstElementChild! });
      },
      this.atOnce,
    );
  }
}

/** Comparisons drawn to the end: a screen drawn again after a tap shows the same element, whole and still scrolled to where it was. */
const drawnDiffs = new WeakMap<DiffLine[], HTMLElement>();

export function showDiff(parent: HTMLElement, lines: DiffLine[]): void {
  const count = Math.min(lines.length, MAX_LINES);
  const drawn = drawnDiffs.get(lines);
  const box = drawn ? parent.appendChild(drawn) : parent.createDiv({ cls: 'coffer-diff' });
  if (!drawn) {
    // Added lines come after the removed ones they are compared with, whose words are worked out along with theirs.
    const added = new Map<number, Piece[]>();
    drawRows(box, count, (i) => {
      const l = lines[i];
      if (l.kind === 'gap') box.createDiv({ cls: 'coffer-diff-gap', text: `⋯ ${plural(l.lines, 'line')} the same ⋯` });
      else {
        const el = box.createDiv({ cls: `coffer-diff-line is-${l.kind}` });
        el.createSpan({ cls: 'coffer-diff-mark', text: l.kind === 'added' ? '+' : l.kind === 'removed' ? '−' : '', attr: { 'aria-hidden': 'true' } });
        const text = el.createSpan({ cls: 'coffer-diff-text' });
        if (l.kind !== 'same') unseen(text, l.kind === 'added' ? 'Added: ' : 'Removed: ');
        const other = l.kind === 'removed' && l.partner !== undefined ? lines[l.partner] : undefined;
        const words = other && other.kind !== 'gap' ? changedWords(l.text, other.text) : undefined;
        if (words) added.set(l.partner!, words.added);
        showPieces(text, words?.removed ?? added.get(i) ?? [{ text: l.text, changed: false }]);
      }
      if (i === count - 1) drawnDiffs.set(lines, box);
    });
  }
  if (lines.length > MAX_LINES) parent.createDiv({ cls: 'coffer-hint', text: `Only the first ${MAX_LINES.toLocaleString()} lines are shown. “Whole text” shows all of this version.` });
}

export function showWhole(parent: HTMLElement, text: string): void {
  parent.createDiv({ cls: 'coffer-whole', text: text.slice(0, MAX_CHARS) });
  if (text.length > MAX_CHARS) parent.createDiv({ cls: 'coffer-hint', text: 'Only the beginning of this version is shown.' });
}

function showCounts(el: HTMLElement, c: { added: number; removed: number }): void {
  el.empty();
  if (!c.added && !c.removed) {
    el.setText('same text');
    return;
  }
  el.setAttr('aria-label', `${plural(c.added, 'line')} added, ${c.removed.toLocaleString()} removed`);
  el.createSpan({ cls: 'is-added', text: `+${c.added.toLocaleString()}` });
  el.createSpan({ cls: 'is-removed', text: `−${c.removed.toLocaleString()}` });
}

/** The paths a finding is about, the first few of them. */
function fileList(parent: HTMLElement, files: string[]): void {
  if (!files.length) return;
  const list = parent.createDiv({ cls: 'coffer-files' });
  for (const path of files.slice(0, 20)) list.createDiv({ cls: 'coffer-file', text: path });
  if (files.length > 20) list.createDiv({ cls: 'coffer-hint', text: `…and ${(files.length - 20).toLocaleString()} more` });
}

/** Runs jobs two at a time, newest first, so the rows just scrolled to come before ones scrolled past. */
class Lane {
  private jobs: (() => Promise<void>)[] = [];
  private active = 0;
  private stopped = false;

  add(job: () => Promise<void>): void {
    this.jobs.push(job);
    this.next();
  }

  stop(): void {
    this.stopped = true;
    this.jobs = [];
  }

  private next(): void {
    while (!this.stopped && this.active < 2 && this.jobs.length) {
      const job = this.jobs.pop()!;
      this.active++;
      void job()
        .catch(() => undefined)
        .finally(() => {
          this.active--;
          this.next();
        });
    }
  }
}

/**
 * One file's versions, newest first. Picking one shows it, and what restoring it would change, before anything is
 * written; where they can be compared change by change, only some of its lines can be brought back.
 */
export class VersionsModal extends Modal {
  private plugin: CofferPlugin;
  private path: string;
  /** The engine whose history the file is in, and its path there. */
  private place: { share?: Share; path: string };
  private name: string;
  private versions: Version[] = [];
  /** The newest version that matches the synced file, so the list can say which one the file is now. */
  private now?: Version;
  /** The file as it is: its bytes, null when there is none, undefined when too large to compare. */
  private current: Uint8Array | null | undefined = null;
  private picked?: Version;
  private preview?: Preview;
  /** The changes from the file as it is now to the version shown, when some of them can be brought back on their own. */
  private regions?: DiffRegion[];
  /** Choosing which: the changes, and the note as it was compared. */
  private choosing?: { picker: ChangePicker; shown: Snapshot };
  /** The note changed since then, so what was chosen was not written. */
  private stale = false;
  private whole = false;
  private error = '';
  private busy: '' | 'restoring' | 'comparing' | 'bringing back' = '';
  private closed = false;
  private bytes = new Map<number, Promise<Uint8Array>>();
  private rows = new Map<number, HTMLElement>();
  private lane = new Lane();
  private observer?: IntersectionObserver;
  private panes?: HTMLElement;
  private previewEl?: HTMLElement;
  /** What went wrong and the buttons, below the version shown: drawn again by themselves, as the version can be long. */
  private footEl?: HTMLElement;
  /** Where the list was scrolled when a version was picked, to return there on a phone. */
  private scrolled = 0;
  /** The change to show first, as Activity opens it: the version commit `seq` made, or for a deletion, the one before. */
  private first?: { seq: number; deleted: boolean };
  /** Who this device is in the history, for naming who saved each version (`savedBy`). */
  private self?: Self;

  constructor(app: App, plugin: CofferPlugin, path: string, first?: { seq: number; deleted: boolean }) {
    super(app);
    this.plugin = plugin;
    this.path = path;
    this.place = plugin.placeOf(path);
    this.name = fileName(path);
    this.first = first;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past', 'coffer-wide');
    this.setTitle(this.name);
    pickerKeys(this, () => (this.busy || this.stale ? undefined : this.choosing?.picker), () => this.bringBack());
    void this.load();
  }

  onClose(): void {
    this.closed = true;
    this.lane.stop();
    this.observer?.disconnect();
    this.contentEl.empty();
  }

  private async load(): Promise<void> {
    this.contentEl.createEl('p', { cls: 'coffer-intro', text: 'Loading versions…' });
    try {
      const look = await this.plugin.look(this.place.share);
      const key = vaultKey(this.place.path);
      this.self = this.place.share ? this.plugin.selfIn(this.place.share, look.members) : undefined;
      this.versions = await listVersions(look.repo, look.lastSeq, key, look.cfg, look.now);
      const synced = look.remote.get(key);
      const newest = this.versions.find((v) => v.entry);
      if (synced && newest && sameContent(newest.entry!, synced)) this.now = newest;
      const file = this.app.vault.getAbstractFileByPath(this.path);
      this.current = !(file instanceof TFile) ? null : file.stat.size <= MAX_COMPARE_BYTES ? new Uint8Array(await this.app.vault.readBinary(file)) : undefined;
    } catch (e) {
      this.error = `Could not load the versions: ${historyFailure(e)}`;
    }
    if (this.closed) return;
    this.render();
    const f = this.first;
    // A version thinned out of history is not offered: then the list is shown as it is.
    const shown = f && this.versions.find((v) => v.entry && (f.deleted ? v.seq < f.seq : v.seq === f.seq));
    if (shown) this.pick(shown);
  }

  /** A version's bytes, downloaded once while the dialog is open; only the last few are kept. */
  private read(v: Version): Promise<Uint8Array> {
    let p = this.bytes.get(v.seq);
    if (!p) {
      p = this.plugin.getEngine(this.place.share).readVersion(v.entry!);
      this.bytes.set(v.seq, p);
      p.catch(() => this.bytes.delete(v.seq));
      if (this.bytes.size > 24) this.bytes.delete(this.bytes.keys().next().value!);
    }
    return p;
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    if (!this.versions.length) {
      if (this.error) message(c, this.error);
      else c.createEl('p', { cls: 'coffer-intro', text: `No versions of “${this.name}” are stored. A file shows up here once it has synced.` });
      button(buttonRow(c), 'Close', () => this.close());
      return;
    }
    this.panes = c.createDiv({ cls: 'coffer-panes' });
    this.renderList(this.panes.createDiv({ cls: 'coffer-pane coffer-pane-list' }));
    this.previewEl = this.panes.createDiv({ cls: 'coffer-pane coffer-pane-preview' });
    this.renderPreview();
  }

  private renderList(parent: HTMLElement): void {
    const me = this.plugin.settings.deviceName;
    if (this.place.share) placeLine(parent, this.plugin, this.place.share);
    parent.createEl('p', {
      cls: 'coffer-intro',
      text: `Versions from the last ${plural(this.plugin.settings.retentionDays, 'day')}, newest first. Pick one to see it before restoring.`,
    });
    const list = parent.createDiv({ cls: 'coffer-list' });
    const jobs = new Map<Element, () => void>();
    this.observer = new IntersectionObserver((seen) => {
      for (const e of seen) {
        if (!e.isIntersecting) continue;
        this.observer?.unobserve(e.target);
        jobs.get(e.target)?.();
      }
    });
    new DayList<Version>(list, (v) => v.time, (el, v, time) => {
      if (!v.entry) {
        row(el, time, v.signer ? `Deleted by ${this.by(v)}` : `Deleted on ${deviceLabel(v.device, me)}`).addClass('is-deleted');
        return;
      }
      const r = row(el, time, '', () => this.pick(v));
      this.rows.set(v.seq, r);
      if (v === this.picked) this.mark(r, true);
      if (v === this.now) r.querySelector('.coffer-row-title')!.createSpan({ cls: 'coffer-tag', text: 'Now' });
      const sub = r.createDiv({ cls: 'coffer-row-sub' });
      sub.createSpan({ text: `${this.by(v)} · ${sizeLabel(v.entry.size)}` });
      const counts = sub.createSpan({ cls: 'coffer-counts' });
      jobs.set(r, () => this.count(v, counts));
      this.observer!.observe(r);
    }).show(this.versions);
  }

  private mark(r: HTMLElement, picked: boolean): void {
    r.toggleClass('is-selected', picked);
    r.setAttr('aria-current', picked ? 'true' : null);
  }

  /** Lines added and removed since the version before, for a row that has come on screen. */
  private count(v: Version, el: HTMLElement): void {
    const before = this.versions.slice(this.versions.indexOf(v) + 1).find((x) => x.entry);
    if (!before || !countable(this.path, v.entry!.size) || !countable(this.path, before.entry!.size)) return;
    this.lane.add(async () => {
      const c = lineChanges(await this.read(before), await this.read(v));
      if (c && !this.closed) showCounts(el, c);
    });
  }

  private pick(v: Version): void {
    if (this.busy === 'bringing back') return;
    if (this.picked !== v) {
      this.picked = v;
      this.preview = undefined;
      this.regions = this.choosing = undefined;
      this.stale = false;
      this.whole = false;
      this.error = '';
      void this.loadPreview(v);
    }
    for (const [seq, r] of this.rows) this.mark(r, seq === v.seq);
    this.scrolled = this.modalEl.scrollTop;
    this.panes?.addClass('is-picked');
    this.renderPreview();
    if (Platform.isPhone) this.modalEl.scrollTop = 0;
  }

  /** Who saved `v`: in a shared folder with members, the member, as Activity names them; elsewhere the device. */
  private by(v: Version): string {
    return savedBy(v, this.self ?? { device: this.plugin.settings.deviceName, changes: [] });
  }

  /** On a phone the preview takes the whole screen; this goes back to the list where it was. */
  private unpick(): void {
    this.panes?.removeClass('is-picked');
    this.modalEl.scrollTop = this.scrolled;
  }

  private async loadPreview(v: Version): Promise<void> {
    let data: Uint8Array | undefined;
    let error = '';
    try {
      data = v.entry!.size <= MAX_COMPARE_BYTES ? await this.read(v) : undefined;
    } catch (e) {
      error = `Could not download this version: ${historyFailure(e)}`;
    }
    if (this.picked !== v || this.closed) return;
    if (error) this.error = error;
    else this.compare(data);
    this.renderPreview();
  }

  /** Compares the version picked, as downloaded (undefined: too large to), with the file as it is now. */
  private compare(data: Uint8Array | undefined): void {
    const { current } = this;
    this.preview = previewVersion(data, current);
    this.regions = undefined;
    if (this.preview.kind !== 'changes') return;
    const snapshot = (d: Uint8Array): Snapshot => ({ size: d.length, mtime: 0, data: d });
    const c = compareConflict(this.path, snapshot(current!), snapshot(data!));
    if (c.kind === 'lines') this.regions = c.regions;
  }

  private renderPreview(): void {
    const p = this.previewEl;
    if (p) keepPlace(p, () => this.drawPreview(p));
  }

  private drawPreview(p: HTMLElement): void {
    const v = this.picked;
    p.empty();
    p.toggleClass('coffer-resolve', !!this.choosing);
    if (!v) {
      p.createDiv({ cls: 'coffer-hint', text: 'Pick a version to see it here.' });
      return;
    }
    if (!this.choosing) button(p, '‹ All versions', () => this.unpick()).buttonEl.addClass('coffer-back');
    p.createDiv({ cls: 'coffer-preview-title', text: `The version from ${momentLabel(v.time, Date.now())}` });
    p.createDiv({ cls: 'coffer-row-sub', text: `Saved by ${this.by(v)} · ${sizeLabel(v.entry!.size)}` });
    if (this.choosing) return this.renderChoosing(p, v, this.choosing.picker);
    const pv = this.preview;
    if (!pv) {
      if (this.error) message(p, this.error);
      else p.createEl('p', { cls: 'coffer-intro', text: 'Downloading this version…' });
      return;
    }
    if (pv.kind === 'changes') {
      p.createEl('p', {
        cls: 'coffer-intro',
        text: `Restoring it would add ${plural(pv.added, 'line')} to the file as it is now and remove ${pv.removed.toLocaleString()}.`,
      });
      const pick = p.createDiv({ cls: 'coffer-pick' });
      for (const [whole, text] of [[false, 'Changes'], [true, 'Whole text']] as const) {
        const b = button(pick, text, () => {
          this.whole = whole;
          this.renderPreview();
        });
        b.buttonEl.toggleClass('is-selected', this.whole === whole);
        b.buttonEl.setAttr('aria-pressed', String(this.whole === whole));
      }
      if (this.whole) showWhole(p, pv.text);
      else {
        p.createDiv({ cls: 'coffer-hint', text: '+ marks a line restoring adds, − a line it removes.' });
        showDiff(p, pv.lines);
      }
    } else if (pv.kind === 'same') {
      p.createEl('p', { cls: 'coffer-intro', text: 'This version is the same as the file is now.' });
    } else if (pv.kind === 'text') {
      p.createEl('p', {
        cls: 'coffer-intro',
        text: pv.why === 'missing' ? `There is no “${this.name}” now. Restoring brings it back with this text:` : "This version can't be compared line by line with the file as it is now. Here is all of it:",
      });
      showWhole(p, pv.text);
    } else {
      p.createEl('p', { cls: 'coffer-intro', text: pv.why === 'binary' ? "This kind of file can't be shown here." : 'This version is too large to show here.' });
    }

    this.footEl = p.createDiv();
    this.renderPreviewFoot(v);
  }

  private renderPreviewFoot(v: Version): void {
    const p = this.footEl!;
    keepPlace(p, () => this.drawPreviewFoot(p, v));
  }

  private drawPreviewFoot(p: HTMLElement, v: Version): void {
    p.empty();
    message(p, this.error);
    p.createDiv({
      cls: 'coffer-hint',
      text:
        (this.current === null ? `Restoring brings “${this.name}” back as it was then.` : `Restoring replaces “${this.name}” with this version. What it holds now stays in its version history.`) +
        (this.plugin.receivesOnly(this.place.share) ? ` ${sentNote(1, true)}` : ''),
    });
    const r = buttonRow(p);
    button(r, 'Close', () => this.close());
    if (this.regions) button(r, this.busy === 'comparing' ? 'Comparing…' : 'Choose what to bring back…', () => this.choose(v), 'plain', 'choose').setDisabled(!!this.busy);
    button(r, this.busy === 'restoring' ? 'Restoring…' : 'Restore this version', () => this.restore(v), 'cta', 'restore').setDisabled(!!this.busy || this.preview?.kind === 'same');
  }

  /** Compares `v` with the note as it is by now, an open editor's text included, to choose from; when there is nothing to choose, the version is shown again, which says why. */
  private async choose(v: Version): Promise<void> {
    if (this.busy) return;
    this.busy = 'comparing';
    this.error = '';
    if (!this.choosing) this.renderPreviewFoot(v);
    let now: Snapshot | undefined;
    let data: Uint8Array | undefined;
    try {
      [now, data] = await Promise.all([this.plugin.currentFile(this.place.share, this.place.path), this.read(v)]);
    } catch (e) {
      this.error = `Could not compare them: ${historyFailure(e)}`;
    }
    this.busy = '';
    if (this.closed) return;
    if (data && this.picked === v) {
      this.current = now ? now.data : null;
      this.compare(data);
      this.stale = false;
      this.choosing = now && this.regions && { picker: new ChangePicker(this.regions, BRING_BACK, 'mine'), shown: now };
    }
    this.renderPreview();
  }

  private renderChoosing(p: HTMLElement, v: Version, picker: ChangePicker): void {
    const { total, taken } = picker;
    p.createEl('p', {
      cls: 'coffer-intro',
      text: `This version and the note as it is now differ in ${total === 1 ? 'one place. Choose what to bring back.' : `${total.toLocaleString()} places. Choose what to bring back at each.`}`,
    });
    picker.render(p, () => this.renderPreview(), !!this.busy || this.stale);
    const foot = p.createDiv({ cls: 'coffer-foot' });
    if (!this.stale) picker.controls(foot);
    message(foot, this.error);
    if (this.stale) message(foot, BRING_BACK_STALE);
    const r = buttonRow(foot);
    button(r, 'Back', () => {
      this.choosing = undefined;
      this.stale = false;
      this.error = '';
      this.renderPreview();
    }).setDisabled(!!this.busy);
    if (this.stale) button(r, 'Compare again', () => this.choose(v), 'cta').setDisabled(!!this.busy);
    else {
      button(r, this.busy ? 'Bringing back…' : bringBackLabel(taken), () => this.bringBack(), 'cta', 'bring back')
        .setTooltip(saveTip('Bring back'))
        .setDisabled(!!this.busy || !taken);
    }
  }

  private async bringBack(): Promise<void> {
    const { picker, shown } = this.choosing!;
    const text = picker.text();
    if (this.busy || !picker.taken || text === undefined) return;
    this.busy = 'bringing back';
    this.error = '';
    this.renderPreview();
    try {
      if (await this.plugin.bringBack(this.path, this.picked!, shown, text, picker.taken)) return this.close();
      this.stale = true;
    } catch (e) {
      this.error = `Could not bring them back: ${historyFailure(e)}`;
    }
    this.busy = '';
    if (this.closed) new Notice(this.error || BRING_BACK_STALE, 10_000);
    else this.renderPreview();
  }

  private async restore(v: Version): Promise<void> {
    if (this.busy) return;
    this.busy = 'restoring';
    this.error = '';
    this.renderPreviewFoot(v);
    try {
      await this.plugin.restoreVersion(this.path, v);
      this.close();
    } catch (e) {
      this.busy = '';
      this.error = `Could not restore: ${historyFailure(e)}`;
      this.renderPreview();
    }
  }
}

/** Files deleted within the time versions are kept, newest first, to bring back one or several at once. */
export class DeletedModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  /** The folder the filter was filled in with, inside the vault or the shared folder; '' for none. */
  private folder: string;
  private files: DeletedFile[] = [];
  private picked = new Set<DeletedFile>();
  private query: string;
  private error = '';
  private busy = false;
  private loaded = false;
  private listEl?: HTMLElement;
  private footEl?: HTMLElement;

  constructor(app: App, plugin: CofferPlugin, share?: Share, folder = '') {
    super(app);
    this.plugin = plugin;
    this.share = share;
    this.folder = folder;
    this.query = folderQuery(folder);
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle('Restore deleted files');
    this.contentEl.createEl('p', { cls: 'coffer-intro', text: 'Looking for deleted files…' });
    void this.load();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async load(): Promise<void> {
    try {
      const look = await this.plugin.look(this.share);
      const kept = await this.plugin.keptOutFiles(this.share);
      this.files = (await listDeleted(look.repo, look.lastSeq, look.cfg, look.now)).filter((d) => !kept(d.path));
    } catch (e) {
      this.error = `Could not look for deleted files: ${historyFailure(e)}`;
    }
    this.loaded = true;
    this.render();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    placeLine(c, this.plugin, this.share);
    if (!this.files.length) {
      if (this.error) message(c, this.error);
      else if (this.loaded) {
        c.createEl('p', { cls: 'coffer-intro', text: `No deleted files can be brought back. Files deleted in the last ${plural(this.plugin.settings.retentionDays, 'day')} show up here.` });
      }
      button(buttonRow(c), 'Close', () => this.close());
      return;
    }
    c.createEl('p', {
      cls: 'coffer-intro',
      text: `${plural(this.files.length, 'file')} deleted in the last ${plural(this.plugin.settings.retentionDays, 'day')} can be brought back, newest first.`,
    });
    const search = c.createEl('input', {
      cls: 'coffer-search',
      attr: { type: 'search', placeholder: 'Filter by name or folder', 'aria-label': 'Filter by name or folder', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' },
    });
    search.value = this.query;
    search.addEventListener('input', () => {
      this.query = search.value;
      this.renderList();
      this.renderFoot();
    });
    this.listEl = c.createDiv();
    this.footEl = c.createDiv({ cls: 'coffer-foot' });
    this.renderList();
    this.renderFoot();
  }

  private renderList(): void {
    const l = this.listEl!;
    l.empty();
    const me = this.plugin.settings.deviceName;
    const matches = matchesFolderQuery(this.query, this.folder);
    const matching = this.files.filter((f) => matches(f.path));
    const shown = matching.slice(0, MAX_ROWS);
    if (!shown.length) {
      l.createDiv({ cls: 'coffer-hint', text: 'No deleted file matches.' });
      return;
    }
    const all = shown.every((f) => this.picked.has(f));
    checkRow(l, all, (on) => {
      for (const f of shown) {
        if (on) this.picked.add(f);
        else this.picked.delete(f);
      }
      for (const box of Array.from(list.querySelectorAll('input'))) box.checked = on;
      this.renderFoot();
    }).createDiv({ cls: 'coffer-row-title', text: shown.length === 1 ? 'Select the one shown' : `Select all ${shown.length.toLocaleString()} shown` });
    const list = l.createDiv({ cls: 'coffer-list' });
    new DayList<DeletedFile>(list, (f) => f.time, (el, f, time) => {
      const body = checkRow(el, this.picked.has(f), (on) => {
        if (on) this.picked.add(f);
        else this.picked.delete(f);
        this.renderFoot();
      });
      body.createDiv({ cls: 'coffer-row-title', text: fileName(f.path) });
      const folder = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      body.createDiv({ cls: 'coffer-row-sub', text: `${folder ? `in ${folder} · ` : ''}deleted at ${time} on ${deviceLabel(f.device, me)}` });
    }).show(shown);
    if (matching.length > shown.length) l.createDiv({ cls: 'coffer-hint', text: `Showing the newest ${shown.length.toLocaleString()} of ${matching.length.toLocaleString()}. Type to narrow the list.` });
  }

  private renderFoot(): void {
    const f = this.footEl!;
    keepPlace(f, () => this.drawFoot(f));
  }

  private drawFoot(f: HTMLElement): void {
    f.empty();
    message(f, this.error);
    const n = this.picked.size;
    f.createDiv({ cls: 'coffer-hint', text: 'Files come back where they were. If something has that name now, the file comes back beside it with “(restored)” in its name.' });
    const r = buttonRow(f);
    button(r, 'Cancel', () => this.close());
    button(r, this.busy ? 'Restoring…' : n ? `Restore ${plural(n, 'file')}` : 'Restore', () => this.restore(), 'cta', 'restore').setDisabled(!n || this.busy);
  }

  private async restore(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = '';
    this.renderFoot();
    try {
      const out = await this.plugin.restoreDeleted(this.files.filter((f) => this.picked.has(f)), this.share);
      keepPlace(this.contentEl, () => this.done(out));
    } catch (e) {
      this.busy = false;
      this.error = `Could not restore: ${historyFailure(e)}`;
      this.renderFoot();
    }
  }

  private done({ placed, failed }: { placed: { path: string; to: string }[]; failed: Failed[] }): void {
    const c = this.contentEl;
    c.empty();
    if (placed.length) {
      statusLine(c, `${plural(placed.length, 'file')} brought back`, failed.length ? 'warning' : 'ok');
      c.createDiv({ cls: 'coffer-sub', text: sentNote(placed.length, this.plugin.receivesOnly(this.share)) });
      const list = c.createDiv({ cls: 'coffer-files' });
      for (const p of placed) {
        const r = list.createDiv({ cls: 'coffer-file' });
        r.createSpan({ text: p.to === p.path ? p.path : `${p.path} came back as “${fileName(p.to)}”, as something has its name now` });
        openLink(r, this.app, 'Open', this.share ? `${this.share.folder}/${p.to}` : p.to, () => this.close());
      }
    }
    if (failed.length) message(c, `${placed.length ? 'These could not be brought back' : 'Nothing could be brought back'}:\n${failed.map((x) => `${x.path}: ${x.message}`).join('\n')}`);
    button(buttonRow(c), 'Close', () => this.close(), 'cta');
  }
}

const KIND: [Step['kind'], string][] = [['add', 'Brought back'], ['change', 'Changed'], ['remove', 'Removed']];

/** One part of a plan, folded: its name, how many lines, and the first of them. */
function planList(c: HTMLElement, label: string, lines: string[]): void {
  if (!lines.length) return;
  const d = c.createEl('details', { cls: 'coffer-plan' });
  d.createEl('summary', { text: `${label} (${lines.length.toLocaleString()})` });
  const list = d.createDiv({ cls: 'coffer-files' });
  for (const line of lines.slice(0, MAX_ROWS)) list.createDiv({ cls: 'coffer-file', text: line });
  if (lines.length > MAX_ROWS) list.createDiv({ cls: 'coffer-hint', text: `…and ${(lines.length - MAX_ROWS).toLocaleString()} more` });
}

/**
 * The whole vault or one folder back to how it was at an earlier time: pick the time and the scope, see exactly what
 * would change, confirm, then watch it happen.
 */
export class RestoreEarlierModal extends Modal {
  private plugin: CofferPlugin;
  /** The shared folder whose history this works on, or none for the vault's. */
  private share?: Share;
  /** Inside the vault or the shared folder; '' for all of it. */
  private folder: string;
  private step: 'choose' | 'review' | 'working' | 'done' = 'choose';
  /** The times of the vault's or the shared folder's history; reset when that changes. */
  private pages: MomentPages<Look>;
  private error = '';
  private note = '';
  /** Why the time tapped last could not be worked out, shown over the list loaded again after it. */
  private gone = '';
  /** The moment being worked out, so a slower answer for one tapped earlier is dropped. */
  private asked?: CommitSummary;
  private past?: PastVault;
  private steps: Step[] = [];
  private left = 0;
  private outcome?: RestoreOutcome;
  private closed = false;
  private progressEl?: HTMLElement;
  /** The list of times and what is around it, while they are shown. */
  private choosing?: { top: HTMLElement; list: DayList<CommitSummary>; foot: HTMLElement };

  /** `folder` is a vault path ('' for the whole vault); a folder in a shared folder is restored from that one's history. */
  constructor(app: App, plugin: CofferPlugin, folder: string) {
    super(app);
    this.plugin = plugin;
    const place = folder ? plugin.placeOf(folder) : { path: '' };
    this.share = place.share;
    this.folder = place.path;
    this.pages = new MomentPages(
      () => plugin.look(this.share),
      (l, beforeSeq) => listCommits(l.repo, l.lastSeq, l.cfg, l.now, { limit: PAGE, beforeSeq }),
      PAGE,
    );
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle('Restore to an earlier time');
    void this.loadMore();
  }

  /** “Notes”, the shared folder “Work”, or the whole vault: what is being restored, inside a sentence. */
  private scopeText(): string {
    const s = this.share;
    return s ? (this.folder ? `“${s.folder}/${this.folder}”` : `the shared folder “${s.folder}”`) : scopeName(this.folder);
  }

  /** Restores from the vault's history, or from a shared folder's, which has times of its own. */
  private target(share: Share | undefined, folder: string): void {
    const moved = share?.id !== this.share?.id;
    this.share = share;
    this.folder = folder;
    this.gone = '';
    if (!moved) return this.render();
    this.pages.reset();
    void this.loadMore();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async loadMore(): Promise<void> {
    if (this.pages.loading) return;
    const loading = this.pages.next();
    this.error = '';
    this.render();
    try {
      // Dropped: the place changed meanwhile, and its own load draws the list.
      if (!(await loading)) return;
    } catch (e) {
      this.error = `Could not load earlier times: ${historyFailure(e)}`;
    }
    if (this.step === 'choose') this.render();
  }

  private render(): void {
    if (!this.closed) keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    if (this.step === 'choose') return this.renderChoose(c);
    this.choosing = undefined;
    c.empty();
    if (this.step === 'review') this.renderReview(c);
    else if (this.step === 'working') this.renderWorking(c);
    else this.renderDone(c);
  }

  private renderChoose(el: HTMLElement): void {
    const me = this.plugin.settings.deviceName;
    if (!this.choosing) {
      el.empty();
      const top = el.createDiv();
      const list = new DayList<CommitSummary>(el.createDiv({ cls: 'coffer-list' }), (m) => m.time, (parent, m, time) => {
        row(parent, time, `${deviceLabel(m.device, me)} · ${changesLabel(m)}`, () => void this.review(m));
      });
      this.choosing = { top, list, foot: el.createDiv() };
    }
    const { top, list, foot } = this.choosing;
    this.renderScope(top);
    list.show(this.pages.moments);
    this.renderChooseFoot(foot);
  }

  private renderScope(c: HTMLElement): void {
    c.empty();
    c.createDiv({ cls: 'coffer-pick-label', text: 'What to restore' });
    const pick = c.createDiv({ cls: 'coffer-pick' });
    const option = (text: string, on: boolean, run: () => void) => {
      const b = button(pick, text, run);
      b.buttonEl.toggleClass('is-selected', on);
      b.buttonEl.setAttr('aria-pressed', String(on));
    };
    const whole = !this.share && !this.folder;
    option('The whole vault', whole, () => this.target(undefined, ''));
    option('One folder', !whole, () => this.chooseFolder());
    if (!whole) {
      const f = c.createDiv({ cls: 'coffer-file' });
      f.createSpan({ text: this.share && !this.folder ? `${this.share.folder} (shared folder)` : this.share ? `${this.share.folder}/${this.folder}` : this.folder });
      button(f, 'Change', () => this.chooseFolder());
    }
    if (whole && folderShares(this.plugin.settings.shares).length) {
      c.createDiv({ cls: 'coffer-hint', text: 'Shared folders are not part of it: each has a history of its own. To restore one, choose it under “One folder”.' });
    }

    c.createDiv({ cls: 'coffer-pick-label', text: 'Bring it back to how it was' });
    c.createDiv({ cls: 'coffer-hint', text: `Each time is when a device synced. The numbers say what that sync changed across ${this.share ? 'the shared folder' : 'the vault'}.` });
    message(c, this.gone);
  }

  private renderChooseFoot(c: HTMLElement): void {
    c.empty();
    const { moments, loading, more } = this.pages;
    message(c, this.error);
    if (loading) c.createDiv({ cls: 'coffer-hint', text: 'Loading…' });
    else if (!moments.length && !this.error) c.createEl('p', { cls: 'coffer-intro', text: 'Nothing has synced yet, so there is no earlier time to go back to.' });
    const r = buttonRow(c);
    button(r, 'Cancel', () => this.close());
    if (more && !loading && moments.length) button(r, 'Show earlier times', () => this.loadMore());
  }

  private chooseFolder(): void {
    const plugin = this.plugin;
    const vaultKept = plugin.keptOut();
    const skip = (path: string) => {
      const { share, path: inside } = plugin.placeOf(path.slice(0, -1));
      if (!share) return vaultKept(path);
      return !plugin.targets().includes(share) || (!!inside && plugin.keptOut(share)(`${inside}/`));
    };
    new FolderSuggest(this.app, 'Choose the folder to restore', skip, (f) => {
      const { share, path } = plugin.placeOf(f.path);
      this.target(share, path);
    }).open();
  }

  private async review(m: CommitSummary): Promise<void> {
    const asked = (this.asked = m);
    const { share, folder } = this;
    this.step = 'review';
    this.past = undefined;
    this.error = this.note = this.gone = '';
    this.render();
    try {
      const kept = await this.plugin.keptOutFiles(share);
      const look = await this.plugin.look(share);
      // By its number: device clocks disagree, and two moments can share a millisecond, so its time may name another.
      const past = await tableAt(look.repo, look.remote, look.lastSeq, look.cfg, look.now, { seq: m.seq });
      const { steps, left } = restoreSteps(planRestore(look.remote, past.files, folder), look.remote, kept);
      if (this.asked !== asked) return;
      this.past = past;
      this.steps = steps;
      this.left = left;
    } catch (e) {
      if (this.asked !== asked) return;
      // The time may no longer be kept since the list was made: say why over the list as it is now.
      this.asked = undefined;
      this.step = 'choose';
      this.gone =
        e instanceof TooOldError
          ? `That is too far back now: the earliest time that can be restored is ${momentLabel(e.earliest.time, Date.now())}.`
          : `Could not work out what would change: ${historyFailure(e)}`;
      this.pages.reset();
      void this.loadMore();
      return;
    }
    this.render();
  }

  private back(): void {
    this.asked = undefined;
    this.step = 'choose';
    this.error = this.note = '';
    this.render();
  }

  private renderReview(c: HTMLElement): void {
    const past = this.past;
    if (!past) {
      c.createEl('p', { cls: 'coffer-intro', text: 'Working out what would change…' });
      return;
    }
    const me = this.plugin.settings.deviceName;
    c.createDiv({ cls: 'coffer-preview-title', text: `${capital(this.scopeText())} as it was ${momentLabel(past.commit.time, Date.now())}` });
    c.createDiv({ cls: 'coffer-row-sub', text: `When ${deviceLabel(past.commit.device, me)} synced.` });
    message(c, this.note, 'coffer-note');
    message(c, this.error);
    const counts = countSteps(this.steps);
    c.createEl('p', { cls: 'coffer-summary', text: stepSummary(counts) });
    for (const [kind, label] of KIND) planList(c, label, this.steps.filter((s) => s.kind === kind).map((s) => s.path));
    if (this.left) c.createDiv({ cls: 'coffer-hint', text: leftNote(this.left) });
    if (!this.steps.length) {
      button(buttonRow(c), 'Back', () => this.back());
      return;
    }

    const what = c.createEl('ul', { cls: 'coffer-what' });
    what.createEl('li', { text: 'Changes on this device sync first, so nothing unsaved is lost.' });
    if (counts.remove) what.createEl('li', { text: 'Removed files go where your “Deleted files” setting sends them.' });
    what.createEl('li', { text: 'What each file holds now stays in its version history, so this can be undone.' });
    what.createEl('li', { text: 'Your other devices get the result when they next sync.' });
    const confirm = buttonRow(c);
    button(confirm, 'Back', () => this.back());
    button(confirm, `Restore ${plural(this.steps.length, 'file')}`, () => this.apply(), counts.remove ? 'warning' : 'cta');
  }

  private async apply(): Promise<void> {
    const past = this.past!;
    this.step = 'working';
    this.error = this.note = '';
    this.render();
    const unsubscribe = this.plugin.onChange(() => this.progressEl?.setText(this.plugin.progress || 'Restoring…'));
    try {
      const out = await this.plugin.restoreTo(past.files, this.folder, this.steps, this.share);
      if (out.changed) {
        this.steps = out.changed;
        this.step = 'review';
        this.note = 'Something changed since this list was made. Check it again, then restore.';
      } else if (out.problem) {
        this.step = 'review';
        this.error = `Nothing was restored. ${out.problem.title}. ${out.problem.detail}`;
      } else {
        this.outcome = out;
        this.step = 'done';
      }
    } catch (e) {
      this.step = 'review';
      this.error = `Nothing was restored: ${historyFailure(e)}`;
    } finally {
      unsubscribe();
    }
    if (!this.closed) this.render();
    else if (this.outcome) new Notice(`${capital(this.scopeText())} is restored. ${stepSummary(countSteps(this.outcome.done), true)}`, 10_000);
    else new Notice(this.error || this.note, 10_000);
  }

  private renderWorking(c: HTMLElement): void {
    this.progressEl = statusLine(c, this.plugin.progress || 'Restoring…', 'busy');
    c.createDiv({ cls: 'coffer-sub', text: 'Keep Obsidian open until this finishes. Closing this window does not stop it.' });
  }

  private renderDone(c: HTMLElement): void {
    const out = this.outcome!;
    statusLine(c, out.failed.length ? `Restored, except ${plural(out.failed.length, 'file')}` : 'Restored', out.failed.length ? 'warning' : 'ok');
    c.createEl('p', {
      cls: 'coffer-intro',
      text: `${capital(this.scopeText())} is back to how it was ${momentLabel(this.past!.commit.time, Date.now())}. ${stepSummary(countSteps(out.done), true)}`,
    });
    if (out.failed.length) message(c, `These files could not be restored:\n${out.failed.map((f) => `${f.path}: ${f.message}`).join('\n')}`);
    const p = out.sent?.problem;
    if (p) message(c, `It is not sent to your other devices yet. ${p.title}. ${p.detail}`);
    else c.createDiv({ cls: 'coffer-hint', text: 'Sent to storage. Your other devices get it when they next sync.' });
    if (out.olderPause) {
      message(
        c,
        'Your other devices remove these files too when they next sync. One with an older version of Coffer, or one that has been away for many syncs, may pause first, as it does whenever many files go at once: choose “Delete them everywhere” there to finish. “Keep all files” would bring the removed files back.',
        'coffer-note',
      );
    }
    button(buttonRow(c), 'Close', () => this.close(), 'cta');
  }
}

/** Files listed under one change at most; the rest are counted. */
const MAX_FILES = 20;
/** Changes drawn at once, each with up to that many files: more than fit on a screen when they have a few. */
const CHANGES_AT_ONCE = 8;
const KIND_LABEL = { added: 'added', changed: 'changed', deleted: 'deleted' } as const;

/**
 * Who changed what in the vault or a shared folder, newest first, a row for what was sent together, which Undo takes
 * back as one: by member name in a shared folder with members, elsewhere by device, with the files it added, changed and
 * deleted, and who joined or was removed. Tapping a file shows its versions, the one that change made picked. A line
 * stands below what is new since this device last showed the list.
 */
export class ActivityModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private pages: ActivityPages<Look>;
  private error = '';
  private closed = false;
  /** Only the changes made elsewhere are shown. */
  private leaveOut = false;
  /** The rows whose settings files are unfolded, by commit. */
  private unfolded = new Set<number>();
  private list!: DayList<OperationRow>;
  private footEl!: HTMLElement;

  constructor(app: App, plugin: CofferPlugin, share?: Share) {
    super(app);
    this.plugin = plugin;
    this.share = share;
    this.pages = new ActivityPages(
      () => plugin.look(share),
      (l, beforeSeq) => listActivity(l.repo, l.lastSeq, l.cfg, { limit: PAGE, beforeSeq }),
    );
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle(this.share ? `Activity in “${labelOf(this.share)}”` : 'Activity in this vault');
    const c = this.contentEl;
    const place = !this.share ? (folderShares(this.plugin.settings.shares).length ? 'this vault, without its shared folders' : 'this vault') : this.share.property ? `the notes shared in “${this.share.property}”` : 'this shared folder';
    c.createEl('p', { cls: 'coffer-intro', text: `Changes to ${place}, newest first. Tap a file to see its versions.` });
    checkRow(c, this.leaveOut, (on) => {
      this.leaveOut = on;
      this.render();
      if (this.few(0)) void this.loadMore(0);
    }).createDiv({ text: "Leave out this device's changes" });
    this.list = new DayList<OperationRow>(c.createDiv({ cls: 'coffer-list' }), (r) => r.time, (el, r, time) => this.row(el, r, time), {
      atOnce: CHANGES_AT_ONCE,
      id: (r) => `${r.seq} ${r.first} ${r.text}`,
    });
    this.footEl = c.createDiv();
    void this.loadMore();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
    const newest = this.pages.items[0];
    if (newest) void this.plugin.keepSeen(this.seenAs(), newest.seq);
  }

  /** What this place is called in `Settings.activitySeen`. */
  private seenAs(): string {
    return this.share?.id ?? this.pages.look?.repo.line?.id ?? '';
  }

  private rows(): OperationRow[] {
    const { items, look, more } = this.pages;
    if (!look) return [];
    // Nobody signs the vault's changes: each is named by the device that made it.
    const self = this.share ? this.plugin.selfIn(this.share, look.members) : { device: this.plugin.settings.deviceName, changes: [] };
    const { configDir } = this.app.vault;
    const rows = operationRows(items, self, { more, isSettings: (path) => isInside(configDir, vaultPath(this.share, path)) });
    return this.leaveOut ? rows.filter((r) => !r.here) : rows;
  }

  /** Leaving out this device's changes leaves only a few rows beyond the first `after`, so more are loaded by themselves. */
  private few(after: number): boolean {
    return this.leaveOut && this.pages.more && !this.pages.loading && this.rows().length < after + FEW_ROWS;
  }

  /** Loads the next page, and more by itself while `few` of what comes is shown. */
  private async loadMore(after = this.rows().length): Promise<void> {
    this.error = '';
    try {
      await this.pages.nextFew(() => this.closed || !this.few(after), () => this.render());
    } catch (e) {
      this.error = `Could not load the changes: ${historyFailure(e)}`;
    }
    this.render();
  }

  private render(): void {
    if (!this.closed) keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const { items, look, loading, more } = this.pages;
    const rows = this.rows();
    const at = look && newAbove(rows, this.plugin.settings.activitySeen[this.seenAs()], look.lastSeq);
    this.list.show(rows, at === undefined ? undefined : { at, text: NEW_ABOVE });
    const c = this.footEl;
    c.empty();
    message(c, this.error);
    if (loading) c.createDiv({ cls: 'coffer-hint', text: 'Loading…' });
    else if (!rows.length && !this.error && this.leaveOut && items.length) {
      c.createEl('p', { cls: 'coffer-intro', text: more ? 'The changes looked through so far were all made on this device.' : 'Every change here was made on this device.' });
    } else if (!rows.length && !this.error && !more) c.createEl('p', { cls: 'coffer-intro', text: `Nothing has changed in this ${this.share ? 'folder' : 'vault'} yet.` });
    const r = buttonRow(c);
    button(r, 'Close', () => this.close());
    if (more && !loading) button(r, items.length || !this.error ? 'Show earlier changes' : 'Try again', () => this.loadMore());
  }

  private row(parent: HTMLElement, r: OperationRow, time: string): void {
    if (!r.who) {
      row(parent, r.text, time).addClass('coffer-activity-event');
      return;
    }
    const box = parent.createDiv({ cls: 'coffer-activity' });
    const head = box.createDiv({ cls: 'coffer-activity-head' });
    row(head, r.who, `${spanLabel(r, time)} · ${r.text}`);
    // Notes shared by a property are never written into from here, and a device that only receives sends no undo.
    if ((r.files.length || r.settings.length) && !this.share?.property && !this.plugin.receivesOnly(this.share)) {
      button(head, 'Undo', () => new UndoModal(this.app, this.plugin, r.seq, this.share).open()).setTooltip('Take this change back out, keeping what was done since');
    }
    const files = box.createDiv({ cls: 'coffer-activity-files' });
    this.files(files, r.files);
    if (!r.settings.length) return;
    const details = files.createEl('details', { cls: 'coffer-plan' });
    details.createEl('summary', { text: settingsLine(r.settings.length, r.files.length > 0) });
    const inside = details.createDiv();
    const draw = () => {
      if (details.open && !inside.hasChildNodes()) this.files(inside, r.settings);
    };
    details.open = this.unfolded.has(r.seq);
    draw();
    details.addEventListener('toggle', () => {
      if (details.open) this.unfolded.add(r.seq);
      else this.unfolded.delete(r.seq);
      draw();
    });
  }

  private files(parent: HTMLElement, files: RowFile[]): void {
    for (const f of files.slice(0, MAX_FILES)) {
      // Notes shared by a property keep their versions in the vault's history, which counts its changes apart.
      const pick = this.share?.property ? undefined : { seq: f.seq, deleted: f.kind === 'deleted' };
      const el = row(parent, f.path, '', () => new VersionsModal(this.app, this.plugin, vaultPath(this.share, f.path), pick).open());
      el.querySelector('.coffer-row-title')!.createSpan({ cls: 'coffer-tag', text: KIND_LABEL[f.kind] });
      if (f.kind === 'deleted') el.addClass('is-deleted');
    }
    if (files.length > MAX_FILES) parent.createDiv({ cls: 'coffer-hint', text: `…and ${(files.length - MAX_FILES).toLocaleString()} more` });
  }
}

/**
 * One change taken back out of the vault or a shared folder, with everything done since kept: what would happen, file
 * by file, to confirm, then the undo itself. What one device sent together is undone as one.
 */
export class UndoModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private seq: number;
  private step: 'review' | 'working' | 'done' = 'review';
  private op?: Operation;
  private steps: Step[] = [];
  private skipped: Skipped[] = [];
  private left = 0;
  private error = '';
  private note = '';
  private outcome?: RestoreOutcome;
  private progressEl?: HTMLElement;
  private closed = false;

  constructor(app: App, plugin: CofferPlugin, seq: number, share?: Share) {
    super(app);
    this.plugin = plugin;
    this.seq = seq;
    this.share = share;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle('Undo a change');
    void this.plan();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async plan(): Promise<void> {
    this.render();
    try {
      const kept = await this.plugin.keptOutFiles(this.share);
      const p = await this.plugin.planUndo(await this.plugin.look(this.share), this.seq, kept, this.share);
      this.op = p.op;
      this.steps = p.steps;
      this.skipped = p.skipped;
      this.left = p.left;
    } catch (e) {
      this.error = `Could not work out what would change: ${historyFailure(e)}`;
    }
    this.render();
  }

  private render(): void {
    if (!this.closed) keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    if (this.step === 'working') {
      this.progressEl = statusLine(c, this.plugin.progress || 'Undoing…', 'busy');
      c.createDiv({ cls: 'coffer-sub', text: 'Keep Obsidian open until this finishes. Closing this window does not stop it.' });
    } else if (this.step === 'done') this.renderDone(c);
    else this.renderReview(c);
  }

  private skippedList(c: HTMLElement, skipped: Skipped[]): void {
    planList(c, 'Left as they are', skipped.map(skippedNote));
  }

  private renderReview(c: HTMLElement): void {
    const op = this.op;
    if (!op) {
      if (this.error) {
        message(c, this.error);
        button(buttonRow(c), 'Close', () => this.close());
      } else c.createEl('p', { cls: 'coffer-intro', text: 'Working out what would change…' });
      return;
    }
    placeLine(c, this.plugin, this.share);
    const who = deviceLabel(op.device, this.plugin.settings.deviceName);
    c.createDiv({ cls: 'coffer-preview-title', text: `What ${who} sent ${momentLabel(op.time, Date.now())}` });
    c.createDiv({ cls: 'coffer-row-sub', text: `${capital(operationLabel(op))}. Undoing takes this change back out and keeps everything done since.` });
    message(c, this.note, 'coffer-note');
    message(c, this.error);
    const counts = countSteps(this.steps);
    c.createEl('p', {
      cls: 'coffer-summary',
      text: this.steps.length ? stepSummary(counts) : this.skipped.length ? 'Nothing can be undone safely.' : 'Nothing to undo: no file is as that change left it.',
    });
    for (const [kind, label] of KIND) planList(c, label, this.steps.filter((s) => s.kind === kind).map((s) => s.path));
    this.skippedList(c, this.skipped);
    if (this.left) c.createDiv({ cls: 'coffer-hint', text: leftNote(this.left) });
    if (!this.steps.length) {
      button(buttonRow(c), 'Close', () => this.close());
      return;
    }
    const what = c.createEl('ul', { cls: 'coffer-what' });
    what.createEl('li', { text: 'Changes on this device sync first, so nothing unsaved is lost.' });
    what.createEl('li', { text: 'A note edited since keeps those edits; a file that was only moved goes back to its old name with what it holds now.' });
    if (counts.remove) what.createEl('li', { text: 'Removed files go where your “Deleted files” setting sends them.' });
    what.createEl('li', { text: 'What each file holds now stays in its version history, and the undo shows up here as a change of its own, so it can be undone too.' });
    const confirm = buttonRow(c);
    button(confirm, 'Cancel', () => this.close());
    button(confirm, `Undo in ${plural(this.steps.length, 'file')}`, () => this.apply(), counts.remove ? 'warning' : 'cta');
  }

  private async apply(): Promise<void> {
    this.step = 'working';
    this.error = this.note = '';
    this.render();
    const unsubscribe = this.plugin.onChange(() => this.progressEl?.setText(this.plugin.progress || 'Undoing…'));
    try {
      const out = await this.plugin.undoOperation(this.seq, this.steps, this.share);
      if (out.changed) {
        this.steps = out.changed;
        this.skipped = out.skipped ?? [];
        this.step = 'review';
        this.note = 'Something changed since this list was made. Check it again, then undo.';
      } else if (out.problem) {
        this.step = 'review';
        this.error = `Nothing was undone. ${out.problem.title}. ${out.problem.detail}`;
      } else {
        this.outcome = out;
        this.step = 'done';
      }
    } catch (e) {
      this.step = 'review';
      this.error = `Nothing was undone: ${historyFailure(e)}`;
    } finally {
      unsubscribe();
    }
    if (!this.closed) this.render();
    else if (this.outcome) new Notice(`The change is undone. ${stepSummary(countSteps(this.outcome.done), true)}`, 10_000);
    else new Notice(this.error || this.note, 10_000);
  }

  private renderDone(c: HTMLElement): void {
    const out = this.outcome!;
    const except = out.failed.length + (out.skipped?.length ?? 0);
    statusLine(c, except ? `Undone, except ${plural(except, 'file')}` : 'Undone', except ? 'warning' : 'ok');
    c.createEl('p', { cls: 'coffer-intro', text: stepSummary(countSteps(out.done), true) });
    if (out.failed.length) message(c, `These files could not be changed:\n${out.failed.map((f) => `${f.path}: ${f.message}`).join('\n')}`);
    this.skippedList(c, out.skipped ?? []);
    const p = out.sent?.problem;
    if (p) message(c, `It is not sent to your other devices yet. ${p.title}. ${p.detail}`);
    else c.createDiv({ cls: 'coffer-hint', text: 'Sent to storage. Your other devices get it when they next sync.' });
    button(buttonRow(c), 'Close', () => this.close(), 'cta');
  }
}

/** Checks what storage holds, quickly or by downloading everything, and says what it found in plain words. */
export class VerifyModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private deep = false;
  private running = false;
  private report?: VerifyReport;
  private error = '';
  /** What the current files take, for saying how much the thorough check downloads. */
  private stored?: number;
  private progressEl?: HTMLElement;
  private closed = false;

  constructor(app: App, plugin: CofferPlugin, share?: Share) {
    super(app);
    this.plugin = plugin;
    this.share = share;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle('Check synced data');
    void this.run(false);
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async run(deep: boolean): Promise<void> {
    if (this.running) return;
    this.deep = deep;
    this.running = true;
    this.report = undefined;
    this.error = '';
    this.render();
    try {
      this.report = await this.plugin.getEngine(this.share).verify({ deep, onProgress: paced((p) => this.progressEl?.setText(verifyProgress(p))) });
      if (!deep && this.stored === undefined) {
        const look = await this.plugin.look(this.share);
        this.stored = [...look.remote.values()].reduce((n, e) => n + e.size, 0);
      }
    } catch (e) {
      if (!this.report) this.error = `The check could not finish: ${historyFailure(e)}`;
    }
    this.running = false;
    if (!this.closed) this.render();
  }

  private render(): void {
    keepPlace(this.contentEl, () => this.draw());
  }

  private draw(): void {
    const c = this.contentEl;
    c.empty();
    placeLine(c, this.plugin, this.share);
    c.createEl('p', {
      cls: 'coffer-intro',
      text: this.deep
        ? 'Downloads everything stored for your files as they are now and checks that it decrypts to what was saved. Nothing is changed.'
        : 'Reads the sync history and checks that the stored data for every file, and for the earlier versions you can restore, is there. Nothing is changed.',
    });
    if (this.running) {
      this.progressEl = statusLine(c, 'Starting…', 'busy');
      return;
    }
    const r = this.report;
    if (!r) {
      message(c, this.error);
      const row = buttonRow(c);
      button(row, 'Close', () => this.close());
      button(row, 'Try again', () => this.run(this.deep), 'cta');
      return;
    }
    const d = describeVerify(r);
    statusLine(c, d.title, d.ok ? 'ok' : 'critical');
    c.createDiv({ cls: 'coffer-sub', text: d.detail });
    for (const f of d.findings) {
      const card = c.createDiv({ cls: `coffer-problem${f.tone === 'critical' ? ' is-critical' : ''}` });
      card.createDiv({ cls: 'coffer-problem-title', text: f.title });
      card.createDiv({ cls: 'coffer-problem-detail', text: f.detail });
      fileList(card, f.files);
      const more = card.createEl('details', { cls: 'coffer-plan' });
      more.createEl('summary', { text: 'Technical details' });
      more.createDiv({ cls: 'coffer-problem-detail', text: f.messages.join('\n') });
    }
    if (!r.deep) {
      c.createDiv({ cls: 'coffer-pick-label', text: 'Thorough check' });
      c.createDiv({
        cls: 'coffer-hint',
        text: `Also downloads everything stored for your files${this.stored === undefined ? '' : ` (about ${sizeLabel(this.stored)})`} and checks that it decrypts to what was saved. This can take a long time, and on a phone it may use mobile data.`,
      });
    }
    const repairable = canRepair(r) && !this.plugin.receivesOnly(this.share);
    if (repairable) {
      c.createDiv({ cls: 'coffer-pick-label', text: 'Repair' });
      c.createDiv({
        cls: 'coffer-hint',
        text: 'If this device has the files affected, their missing or damaged data can be stored again from them. Nothing on this device is changed.',
      });
    }
    const row = buttonRow(c);
    button(row, 'Close', () => this.close(), d.ok || repairable ? 'plain' : 'cta');
    if (!r.deep) button(row, 'Run the thorough check', () => this.run(true));
    if (repairable) {
      button(row, 'Repair from this device', () => {
        this.close();
        new RepairModal(this.app, this.plugin, this.share, r.deep).open();
      }, 'cta');
    }
  }
}

/** Stores again, from this device's files, the data storage lost, and says what that came to. It starts when it opens. */
export class RepairModal extends Modal {
  private plugin: CofferPlugin;
  private share?: Share;
  private deep: boolean;
  private report?: RepairReport;
  private error = '';
  private progressEl?: HTMLElement;
  private closed = false;

  constructor(app: App, plugin: CofferPlugin, share: Share | undefined, deep: boolean) {
    super(app);
    this.plugin = plugin;
    this.share = share;
    this.deep = deep;
  }

  onOpen(): void {
    this.modalEl.addClass('coffer-modal', 'coffer-past');
    this.setTitle('Repair synced data');
    void this.run();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async run(): Promise<void> {
    this.report = undefined;
    this.error = '';
    this.render(true);
    try {
      this.report = await this.plugin.repair(this.share, this.deep, paced((p) => this.progressEl?.setText(verifyProgress(p))));
    } catch (e) {
      this.error = `The repair could not finish: ${historyFailure(e)}`;
    }
    if (!this.closed) this.render(false);
  }

  private render(running: boolean): void {
    keepPlace(this.contentEl, () => this.draw(running));
  }

  private draw(running: boolean): void {
    const c = this.contentEl;
    c.empty();
    placeLine(c, this.plugin, this.share);
    c.createEl('p', {
      cls: 'coffer-intro',
      text: 'Looks for stored data that is missing or damaged, and stores it again from the files on this device. Nothing on this device is changed.',
    });
    if (running) {
      this.progressEl = statusLine(c, this.deep ? 'Checking the stored data…' : 'Looking for damage…', 'busy');
      return;
    }
    const r = this.report;
    if (!r) {
      message(c, this.error);
      const row = buttonRow(c);
      button(row, 'Close', () => this.close());
      button(row, 'Try again', () => this.run(), 'cta');
      return;
    }
    const d = describeRepair(r, this.deep);
    statusLine(c, d.title, d.ok ? 'ok' : 'critical');
    if (d.detail) c.createDiv({ cls: 'coffer-sub', text: d.detail });
    for (const g of d.groups) {
      const fixed = g.tone === 'ok';
      const card = fixed ? c.createDiv() : c.createDiv({ cls: `coffer-problem${g.tone === 'critical' ? ' is-critical' : ''}` });
      card.createDiv({ cls: fixed ? 'coffer-pick-label' : 'coffer-problem-title', text: g.title });
      card.createDiv({ cls: fixed ? 'coffer-hint' : 'coffer-problem-detail', text: g.detail });
      fileList(card, g.files);
    }
    button(buttonRow(c), 'Close', () => this.close(), 'cta');
  }
}
