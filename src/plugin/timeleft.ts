// How much longer a sync will send or receive files, from how many it has done, in words. No Obsidian import, so it runs
// under plain Node tests.
import { plural } from '../core/text.ts';

/** Nothing is said before this long: the first files tell little about the rest. */
const WARM_MS = 10_000;
/** The estimate must have kept within a quarter of itself for this long before it is first said. */
const STEADY_MS = 5000;
/** The pace is that of about the last this long. */
const RECENT_MS = 20_000;
const SAMPLE_MS = 1000;
/** With no file for this long the device slept, or one file is far larger than the others: the pace before says nothing now. */
const GAP_MS = 60_000;

/** The minutes a person would say: every one up to ten, then fives, an hour, an hour and a half, and whole hours. */
const STEPS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 90, ...Array.from({ length: 23 }, (_, i) => (i + 2) * 60)];

/** The step for `minutes`; the one `said` last stays until another is clearly nearer, so that the line does not go back and forth. */
function stepFor(minutes: number, said?: number): number {
  const nearest = STEPS.reduce((best, s) => (Math.abs(s - minutes) < Math.abs(best - minutes) ? s : best));
  if (said === undefined || nearest === said) return nearest;
  const beside = STEPS[STEPS.indexOf(said) + (minutes > said ? 1 : -1)];
  return Math.abs(minutes - said) > 0.7 * Math.abs(beside - said) ? nearest : said;
}

function words(step: number): string {
  if (step === 0) return 'less than a minute left';
  if (step === 90) return 'about an hour and a half left';
  if (step === 60) return 'about an hour left';
  return step === STEPS.at(-1) ? 'a day or more left' : `about ${step < 60 ? plural(step, 'minute') : plural(step / 60, 'hour')} left`;
}

/** Follows the counts of one place's sync, one phase of it at a time. */
export class TimeLeft {
  private of = { phase: '', total: 0, since: 0 };
  private last = { time: 0, done: 0 };
  /** Files a millisecond. */
  private pace = 0;
  /** The estimate, in minutes, that later ones are held against, and since when they have agreed with it. */
  private held = { minutes: 0, since: 0 };
  private said?: number;

  /** After `done` of `total` files at `now`: how long the rest takes, or '' while that can not be said, or is not worth saying. */
  after(p: { phase: string; done: number; total: number }, now: number): string {
    const since = now - this.last.time;
    if (p.phase !== this.of.phase || p.total !== this.of.total || p.done < this.last.done || since < 0 || since > GAP_MS) {
      this.of = { phase: p.phase, total: p.total, since: now };
      this.last = { time: now, done: p.done };
      this.pace = 0;
      this.held = { minutes: 0, since: now };
      this.said = undefined;
      return '';
    }
    const running = now - this.of.since;
    if (since >= SAMPLE_MS) {
      const pace = (p.done - this.last.done) / since;
      // The plain average at first, then more of what is recent.
      this.pace += (pace - this.pace) * Math.max(1 - Math.exp(-since / RECENT_MS), since / running);
      this.last = { time: now, done: p.done };
    }
    if (!this.pace) return '';
    const minutes = (p.total - p.done) / this.pace / 60_000;
    if (this.said === undefined) {
      if (Math.abs(minutes - this.held.minutes) > this.held.minutes / 4) this.held = { minutes, since: now };
      if (running < WARM_MS || now - this.held.since < STEADY_MS || minutes < 1) return '';
    }
    this.said = stepFor(minutes, this.said);
    return words(this.said);
  }
}
