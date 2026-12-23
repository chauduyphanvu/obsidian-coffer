// "Get something back…": what may have happened, and what helps then. No Obsidian import, so it runs under plain Node tests.
import { noteName } from './restore.ts';

export interface Happened {
  what: 'text' | 'deleted' | 'change' | 'earlier' | 'look';
  title: string;
  hint: string;
}

/** The answers to "What happened?", in order. `open` is the vault path of the open file, when that syncs. */
export function happenings(open?: string): Happened[] {
  return [
    open === undefined
      ? { what: 'text', title: 'I deleted text from a note', hint: 'Pick the note to see what it held before, then bring back all of it or only the lines you want.' }
      : { what: 'text', title: 'I deleted text from this note', hint: `See what “${noteName(open)}” held before, then bring back all of it or only the lines you want.` },
    { what: 'deleted', title: 'I deleted a file', hint: 'See the files deleted lately, and bring back one or several.' },
    { what: 'change', title: 'One change went wrong, and I want to keep what I did since', hint: 'Find it among the recent changes. Undo there takes back that change alone.' },
    { what: 'earlier', title: 'A folder, or everything, should be as it was', hint: 'Pick a time, and see what would change before anything does.' },
    { what: 'look', title: 'I just want to look at how things were', hint: 'Open the vault as it was at an earlier time. Nothing changes while you look.' },
  ];
}
