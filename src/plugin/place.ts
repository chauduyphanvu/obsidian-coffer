// Where the keyboard goes when a screen is drawn anew: the control that had the focus is gone then, and one of the new
// ones takes its place. No Obsidian import, so it runs under plain Node tests.

/** A control of a screen, as far as it takes to know it again. */
export interface Control {
  /** `main` is a button the screen is for (or a large choice), `warning` one that removes something. */
  kind: 'button' | 'main' | 'warning' | 'link' | 'text' | 'check' | 'summary';
  label: string;
  /** Knows it by more than its label, which changes ("Save", "Saving…"). */
  key?: string;
  /** What its row is about, where a list has the same buttons in every row. */
  row?: string;
  /** What it stands in: controls with the same one are side by side. */
  group: unknown;
  off: boolean;
}

/** The controls of a screen in their order, under its title; '' for a part of a window, and in the settings. */
export interface Screen {
  title: string;
  controls: Control[];
}

/** A screen and which of its controls has the focus. */
export interface Place extends Screen {
  at: number;
}

export interface Next {
  /** The control that had the focus, drawn again. It can not take it while it is off. */
  same?: number;
  /** Whether `same` is that very control, and not the one in the next row, where its own row is gone. */
  exact: boolean;
  /** Others that may have the focus instead, the best first; when none can, it goes to the screen's title. */
  others: number[];
}

/** How far around a control others are looked for, so that a list of thousands takes no longer than a short one. */
const AROUND = 40;

/** What closes a window or leaves a step: Return on it would throw away where one is. */
const LEAVES = new Set(['Close', 'Cancel', 'Done', 'Back', 'Later', 'Skip for now']);

const alike = (a: Control, b: Control) => (a.key !== undefined || b.key !== undefined ? a.key === b.key : a.kind === b.kind && a.label === b.label);

/** `before.controls[at]` in `after`: the same control about the same thing, else the one at the same place among its like. */
function again(before: Control[], at: number, after: Control[]): { i: number; exact: boolean } | undefined {
  const was = before[at];
  const all = after.flatMap((c, i) => (alike(c, was) ? [i] : []));
  if (!all.length) return undefined;
  const own = all.filter((i) => after[i].row === was.row);
  const pool = own.length ? own : all;
  const nth = before.slice(0, at).filter((c) => alike(c, was) && (!own.length || c.row === was.row)).length;
  return { i: pool[Math.min(nth, pool.length - 1)], exact: own.length > 0 };
}

/** What gets the focus once `before` was drawn again as `after`. */
export function nextPlace(before: Place, after: Screen): Next {
  const was = before.controls[before.at];
  const like = again(before.controls, before.at, after.controls);
  // The next row's is about something else: a second press must not save, share or remove that too.
  const found = like?.exact || !like || harmless(after.controls[like.i]) ? like : undefined;
  const now = found && after.controls[found.i];
  if (after.title !== before.title) {
    // The title says what has come. The button that led here may stand there again, about something else.
    const kept = now && !now.off && (was.key !== undefined || harmless(now));
    return kept ? { same: found!.i, exact: found!.exact, others: [] } : { exact: false, others: [] };
  }
  const same = found?.i;
  const exact = !!found?.exact;
  if (now && !now.off) return { same, exact, others: [] };
  // Turned off with others, or to say what it is doing: it is at work, and comes back.
  const off = (controls: Control[]) => controls.filter((c) => c.off).length;
  if (now && (now.label !== was.label || off(after.controls) > off(before.controls) + 1)) return { same, exact, others: [] };
  const others = beside(before, after.controls);
  // A part of a window has no title of its own to go to.
  if (!after.title) others.push(...after.controls.flatMap((c, i) => (safe(c) ? [i] : [])).slice(0, AROUND));
  return { same, exact, others };
}

/** The controls around the one that is lost and that are still there: those next to it first, then what follows it, then what comes before. */
function beside(before: Place, after: Control[]): number[] {
  const { controls, at } = before;
  const near = Array.from({ length: AROUND }, (_, i) => at + 1 + i).concat(Array.from({ length: AROUND }, (_, i) => at - 1 - i));
  const there = near.filter((i) => controls[i]);
  const order = [...there.filter((i) => controls[i].group === controls[at].group), ...there.filter((i) => controls[i].group !== controls[at].group)];
  const found = order.map((i) => again(controls, i, after)).filter((f) => f?.exact && safe(after[f.i]));
  return [...new Set(found.map((f) => f!.i))];
}

/** Whether Return pressed once too often, or a phone, may meet it: not what saves, removes or leaves, and not a text box, which opens the keyboard. */
const safe = (c: Control) => !c.off && c.kind !== 'text' && harmless(c) && !LEAVES.has(c.label);
const harmless = (c: Control) => c.kind !== 'main' && c.kind !== 'warning';
