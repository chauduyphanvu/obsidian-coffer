// What a screen reader is told of a window's status, notes and errors: each once, and not again because a count went on
// or the window was drawn again; and in words what the others see by a colour. No Obsidian import, so it runs under plain
// Node tests.
import type { Piece } from '../core/merge.ts';

/** A number as `toLocaleString` writes it in any language. */
const NUMBER = String.raw`\p{Nd}+(?:[.,'’\u00a0\u202f\u066c]\p{Nd}+)*`;
const COUNTS = new RegExp(`^(.*?)[:…]? ?${NUMBER} of ${NUMBER}(?: · .*)?$`, 'su');
const NUMBERS = new RegExp(NUMBER, 'gu');

/** `text` to listen to: “Receiving 340 of 8,900 · about 6 minutes left” is “Receiving…”. */
export function spoken(text: string): string {
  const doing = COUNTS.exec(text)?.[1];
  return doing ? `${doing}…` : text;
}

/** The same for two texts that differ in no more than their numbers. */
const state = (text: string) => spoken(text).replace(NUMBERS, '0');

/** A line on a screen that is worth saying when it changes. What came with its window has not changed and is found there by reading on, a `note` also when it comes with a new title; an `error` is always said. */
export interface Line {
  text: string;
  kind: 'status' | 'note' | 'error';
}

/** What one window has said of what it shows. */
export class Aloud {
  private said = new Set<string>();
  /** The errors on show the last time. */
  private wrong = new Set<string>();
  private title?: string;
  /** What was on show the last time, changed only by what is worth saying. */
  shown = '';

  /** `text` was heard some other way. */
  heard(text: string): void {
    this.said.add(state(text));
  }

  /**
   * What to say of a window that shows `lines` under `title` now. Errors do not wait; the rest is only said once it has
   * `settled`, or a quick sync would say all of its steps.
   */
  news(title: string, lines: Line[], settled: boolean): string[] {
    if (title !== this.title) {
      const first = this.title === undefined;
      if (first) this.heard(title);
      for (const l of lines) if (l.kind === 'note' || (first && l.kind === 'status')) this.heard(l.text);
      this.title = title;
    }
    const all: Line[] = [{ text: title, kind: 'status' }, ...lines];
    const errors = new Set(lines.flatMap((l) => (l.kind === 'error' ? [state(l.text)] : [])));
    const shown = new Set(all.map((l) => state(l.text)));
    this.shown = [...shown].join('\n');
    // An error that went away and is back was met again. A state left for a moment only is still the same one.
    for (const s of this.said) if (!shown.has(s) && (settled || this.wrong.has(s))) this.said.delete(s);
    this.wrong = errors;
    const say: string[] = [];
    for (const l of all) {
      if (!l.text || this.said.has(state(l.text)) || (l.kind !== 'error' && !settled)) continue;
      this.heard(l.text);
      say.push(spoken(l.text));
    }
    return say;
  }
}

/** What follows a line of a comparison: the words marked in it, all at the end, as the line is read out without a break. `whole` is for one that is marked as a whole. */
export function marksAloud(pieces: Piece[], whole = false): string {
  if (whole) return ' (all of it changed)';
  const words = pieces.flatMap((p) => (p.changed && p.text.trim() ? [p.text.trim()] : []));
  return words.length ? ` (changed: ${words.join(', ')})` : '';
}
