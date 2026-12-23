import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedWords, merge3, mergeAdded, mergeAddedCanvas, mergeByLines, mergeCanvas, mergeJson, mergeNote, pairLines, words, type Piece } from '../src/core/merge.ts';
import { rng } from '../src/testing/netsim.ts';

test('merge3 by words: different sentences of one paragraph merge', () => {
  const base = 'The cat sat on the mat. It was warm outside. Nobody came by all day.\n';
  const ours = 'The cat sat on the mat. It was very warm outside. Nobody came by all day.\n';
  const theirs = 'The cat sat on the mat. It was warm outside. Nobody came by all week.\n';
  const both = 'The cat sat on the mat. It was very warm outside. Nobody came by all week.\n';
  assert.equal(merge3(base, ours, theirs), both);
  assert.equal(merge3(base, theirs, ours), both);
  // A paragraph among others: lines the other side did not touch keep merging by line.
  const doc = (p: string) => `# Title\n\n${p}\n\nlast\n`;
  assert.equal(merge3(doc(base.trim()), doc(ours.trim()), doc(theirs.trim())), doc(both.trim()));
});

test('merge3 by words: the same word edited differently, adjacent words and different insertions at one spot conflict', () => {
  assert.equal(merge3('one two three four five\n', 'one TWO three four five\n', 'one Two three four five\n'), null);
  assert.equal(merge3('one two three four five\n', 'one TWO three four five\n', 'one two THREE four five\n'), null);
  // Only whitespace between two edits is not an unchanged word.
  assert.equal(merge3('I like cats\n', 'I love cats\n', 'I like dogs\n'), null);
  assert.equal(merge3('alpha beta gamma\n', 'alpha X beta gamma\n', 'alpha Y beta gamma\n'), null);
  assert.equal(merge3('alpha beta gamma\n', 'alpha beta gamma X\n', 'alpha beta gamma Y\n'), null);
  // One side deleting a paragraph the other edited is a conflict, not a deletion.
  assert.equal(merge3('intro\n\nthe middle paragraph has words\n\nend\n', 'intro\n\nend\n', 'intro\n\nthe middle PARAGRAPH has words\n\nend\n'), null);
  assert.equal(merge3('a b c\n', '', 'a b c d\n'), null);
});

test('merge3 by words: the same edit on both sides, whitespace edits and edits far apart', () => {
  assert.equal(merge3('a b c d e\n', 'a B c d E\n', 'a B c d e\n'), 'a B c d E\n');
  assert.equal(merge3('a b c d e\n', 'a B c d e\n', 'a B c d E\n'), 'a B c d E\n');
  assert.equal(merge3('one two three four\n', 'one  two three four\n', 'one two three FOUR\n'), 'one  two three FOUR\n');
  assert.equal(merge3('one two three four\n', 'one two three FOUR\n', 'one  two three four\n'), 'one  two three FOUR\n');
  assert.equal(merge3('a b c d\n', 'a b c\n', 'a b c d e\n'), null);
});

test('merge3 by words: Windows line endings are kept', () => {
  const base = 'The quick brown fox jumps over the lazy dog.\r\nTail line.\r\n';
  const ours = 'The slow brown fox jumps over the lazy dog.\r\nTail line.\r\n';
  const theirs = 'The quick brown fox jumps over the lazy cat.\r\nTail line.\r\n';
  assert.equal(merge3(base, ours, theirs), 'The slow brown fox jumps over the lazy cat.\r\nTail line.\r\n');
  assert.equal(merge3(base, theirs, ours), 'The slow brown fox jumps over the lazy cat.\r\nTail line.\r\n');
  // An ending changed on the line the other side edited is a conflict; on another line it is not.
  assert.equal(merge3('a b c\nd e f\n', 'a b c\r\nd e f\r\n', 'a b c\nd e F\n'), null);
  assert.equal(merge3('a b c\nd e f\n', 'a b c\r\nd e f\n', 'a b c\nd e F\n'), 'a b c\r\nd e F\n');
});

test('merge3 by words: decomposed Vietnamese, CJK and emoji', () => {
  const nfd = (s: string) => s.normalize('NFD');
  const viet = nfd('Tiếng Việt rất hay và đẹp lắm nhé');
  assert.equal(merge3(viet, nfd('Tiếng Nam rất hay và đẹp lắm nhé'), nfd('Tiếng Việt rất hay và đẹp lắm nha')), nfd('Tiếng Nam rất hay và đẹp lắm nha'));
  // The marks stay with their letters: two edits inside one word conflict, and a base letter is never split from its mark.
  assert.equal(merge3(viet, nfd('Tiếng Việt rất hay và đẹp lắm nhé'.replace('Việt', 'Viêt')), nfd('Tiếng Việt rất hay và đẹp lắm nhé'.replace('Việt', 'Vịet'))), null);

  const cjk = '今天天气很好我们去公园玩';
  assert.equal(merge3(cjk, cjk.replace('好', '棒'), cjk.replace('玩', '耍')), '今天天气很棒我们去公园耍');
  assert.equal(merge3(cjk, cjk.replace('很', '真'), cjk.replace('好', '棒')), null);
  assert.equal(merge3('今日は天気がいいです\n', '今日は天気がいいです。\n', '今夜は天気がいいです\n'), '今夜は天気がいいです。\n');

  const emoji = 'Great job 🎉 team 👍 well done 👨‍👩‍👧 today';
  assert.equal(merge3(emoji, emoji.replace('🎉', '🚀'), emoji.replace('👍', '🙌')), 'Great job 🚀 team 🙌 well done 👨‍👩‍👧 today');
  assert.equal(merge3(emoji, emoji.replace('🎉', '🚀'), emoji.replace('🎉', '🙌')), null);
  // A lone surrogate does not break the split.
  assert.equal(merge3('a \ud83d b c d\n', 'A \ud83d b c d\n', 'a \ud83d b c D\n'), 'A \ud83d b c D\n');
});

test('merge3 by words: fuzz against an independent oracle', () => {
  const r = rng(11);
  const pick = (n: number) => (r() * n) | 0;
  const fresh = ['Việt'.normalize('NFD'), '今', '日本語', '🎉', '👨‍👩‍👧', 'été', '(x)', '3.14', 'ß', "don't", '_u_', '—', 'x'.repeat(30)];
  for (let iter = 0; iter < 2000; iter++) {
    const base = Array.from({ length: 7 + pick(30) }, (_, i) => `w${i}`);
    const half = base.length >> 1;
    // Each side edits its own half, with an unchanged word between, so the correct merge is known by construction.
    const edit = (words: string[], tag: string) => {
      const out = [...words];
      for (let n = pick(4); n > 0 && out.length; n--) {
        const at = pick(out.length);
        const kind = pick(3);
        const word = `${fresh[pick(fresh.length)]}${tag}${n}`;
        if (kind === 0) out.splice(at, 0, word);
        else if (kind === 1) out.splice(at, 1);
        else out[at] = word;
      }
      return out;
    };
    const keep = base[half];
    const left = edit(base.slice(0, half), 'A');
    const right = edit(base.slice(half + 1), 'B');
    const text = (ws: string[]) => `${ws.join(' ')}\n`;
    const b = text(base);
    const ours = text([...left, keep, ...base.slice(half + 1)]);
    const theirs = text([...base.slice(0, half), keep, ...right]);
    const want = text([...left, keep, ...right]);
    assert.equal(merge3(b, ours, theirs), want, `iter ${iter}`);
    assert.equal(merge3(b, theirs, ours), want, `iter ${iter} swapped`);
    assert.equal(merge3(b, ours, b), ours);
    assert.equal(merge3(b, ours, ours), ours);
  }
});

test('merge3: lines two devices add at one place are both kept, storage\'s first', () => {
  // `merge3(base, mine, storage's)`: appended to the end of a daily note on two devices.
  assert.equal(mergeNote('# Day\n\n- a\n', '# Day\n\n- a\n- from mac\n', '# Day\n\n- a\n- from phone\n'), '# Day\n\n- a\n- from phone\n- from mac\n');
  assert.equal(merge3('# Day\n\n- a\n', '# Day\n\n- a\n- one\n- two\n', '# Day\n\n- a\n- three\n'), '# Day\n\n- a\n- three\n- one\n- two\n');
  // An item added at the same spot in the middle of a list, alone and beside edits elsewhere.
  const list = (items: string[], end = 'end') => `# List\n\n${items.map((x) => `- ${x}\n`).join('')}\n${end}\n`;
  assert.equal(merge3(list(['a', 'b', 'c']), list(['a', 'mac', 'b', 'c']), list(['a', 'phone', 'b', 'c'])), list(['a', 'phone', 'mac', 'b', 'c']));
  assert.equal(merge3(list(['a', 'b', 'c']), list(['a', 'mac', 'b', 'c'], 'END'), list(['a', 'phone', 'b', 'C'])), list(['a', 'phone', 'mac', 'b', 'C'], 'END'));
  // An item edited where the other side added one is not an addition on both sides.
  assert.equal(merge3(list(['a', 'b']), list(['A', 'mac', 'b']), list(['a', 'phone', 'b'])), null);
  // Into an empty text, and with Windows line endings.
  assert.equal(merge3('', 'mine\n', 'theirs\n'), 'theirs\nmine\n');
  assert.equal(merge3('# Day\r\n- a\r\n', '# Day\r\n- a\r\n- mac\r\n', '# Day\r\n- a\r\n- phone\r\n'), '# Day\r\n- a\r\n- phone\r\n- mac\r\n');
});

test('merge3: appending to a text whose last line has no line break', () => {
  assert.equal(mergeNote('# Day\n\n- a', '# Day\n\n- a\n- from mac', '# Day\n\n- a\n- from phone'), '# Day\n\n- a\n- from phone\n- from mac');
  assert.equal(merge3('a\r\nb', 'a\r\nb\r\nmac', 'a\r\nb\r\nphone'), 'a\r\nb\r\nphone\r\nmac');
  assert.equal(merge3('one line', 'one line\nmac', 'one line\nphone'), 'one line\nphone\nmac');
  assert.equal(merge3('# Day\n- a\n', '# Day\n- a', '# Day\n- a\n- b'), '# Day\n- a\n- b');
  // One side appends after the last line and the other edits further up.
  assert.equal(merge3('top\nlast', 'TOP\nlast', 'top\nlast\nmore'), 'TOP\nlast\nmore');
  assert.equal(merge3('top\nlast', 'top\nlast\nmore', 'TOP\nlast'), 'TOP\nlast\nmore');
  // Whether the text ends with a line break merges like any other change.
  assert.equal(merge3('top\nlast', 'top\nlast\n', 'TOP\nlast'), 'TOP\nlast\n');
  assert.equal(merge3('top\nlast\n', 'top\nlast', 'TOP\nlast\n'), 'TOP\nlast');
  assert.equal(merge3('top\nlast\n', 'top\nlast\nmac', 'top\nlast\nphone\n'), 'top\nlast\nphone\nmac');
  // The last line edited differently on both sides is still a conflict.
  assert.equal(merge3('top\nlast', 'top\nLAST', 'top\nLast'), null);
});

test('merge3: of two additions at one place where one begins or ends with the other, the longer is kept; the same one, once', () => {
  const base = '- a\n- z\n';
  const add = (...items: string[]) => `- a\n${items.map((x) => `- ${x}\n`).join('')}- z\n`;
  assert.equal(merge3(base, add('x'), add('x', 'y')), add('x', 'y'));
  assert.equal(merge3(base, add('x', 'y'), add('x')), add('x', 'y'));
  assert.equal(merge3(base, add('y'), add('x', 'y')), add('x', 'y'));
  assert.equal(merge3(base, add('x', 'y'), add('y')), add('x', 'y'));
  assert.equal(merge3(`${base}tail\n`, `${add('x', 'y')}tail\n`, `${add('x', 'y')}TAIL\n`), `${add('x', 'y')}TAIL\n`);
  // Whole lines only: "- x" does not end "- the x".
  assert.equal(merge3(base, add('x'), add('the x')), add('the x', 'x'));
  // Overlapping, but neither inside the other.
  assert.equal(merge3(base, add('x', 'y'), add('y', 'w')), add('y', 'w', 'x', 'y'));
});

test('merge3: fuzz, lines only added on both sides, with or without final line breaks, always merge and keep each side\'s lines in order', () => {
  const r = rng(13);
  const pick = (n: number) => (r() * n) | 0;
  // Few distinct lines, so additions often repeat a line already there.
  const common = ['', '- a', '- b', '# H', 'text'];
  const lineList = (s: string) => (s ? s.replace(/\n$/, '').split('\n') : []);
  const inOrder = (part: string[], whole: string[]) => {
    let k = 0;
    for (const line of whole) if (k < part.length && line === part[k]) k++;
    return k === part.length;
  };
  for (let iter = 0; iter < 3000; iter++) {
    const base = Array.from({ length: pick(8) }, () => common[pick(common.length)]);
    const add = (tag: string) => {
      const out = [...base];
      for (let n = 1 + pick(3); n > 0; n--) out.splice(pick(out.length + 1), 0, r() < 0.5 ? common[pick(common.length)] : `${tag} ${n}`);
      return out;
    };
    // A blank last line can only be written with its line break.
    const text = (ls: string[]) => ls.join('\n') + (ls.length && (ls.at(-1) === '' || r() < 0.5) ? '\n' : '');
    const [b, ours, theirs] = [text(base), text(add('mine')), text(add('theirs'))];
    const m = merge3(b, ours, theirs);
    const what = JSON.stringify({ b, ours, theirs, m });
    assert.notEqual(m, null, what);
    assert.ok(inOrder(lineList(ours), lineList(m!)) && inOrder(lineList(theirs), lineList(m!)), what);
  }
});

test('merge3: additions inside one line, and lines one side replaced, still conflict', () => {
  assert.equal(merge3('I like cats\n', 'I love cats\n', 'I like dogs\n'), null);
  assert.equal(merge3('alpha beta gamma\n', 'alpha beta gamma X\n', 'alpha beta gamma Y\n'), null);
  assert.equal(merge3('- a\n- b\n- c\n', '- a\n- x\n- c\n', '- a\n- b\n- y\n- c\n'), null);
});

test('mergeNote: properties do not keep both sides\' additions at one place; the text below does', () => {
  const note = (props: string, body: string) => `---\n${props}---\n${body}`;
  // One key added with two values, or lines added to one value on both sides.
  assert.equal(mergeNote(note('a: 1\n', 'x\n'), note('a: 1\nb: 2\n', 'x\n'), note('a: 1\nb: 3\n', 'x\n')), null);
  assert.equal(mergeNote(note('d: |\n  one\n', 'x\n'), note('d: |\n  one\n  mac\n', 'x\n'), note('d: |\n  one\n  phone\n', 'x\n')), null);
  assert.equal(mergeNote(note('a: 1\n', 'x\n'), note('a: 1\n', 'x\nmac\n'), note('a: 2\n', 'x\nphone\n')), note('a: 2\n', 'x\nphone\nmac\n'));
  // A properties block one side added stays at the top, or the note conflicts.
  assert.equal(mergeNote('text\n', note('a: 1\n', 'text\n'), 'new top\ntext\n'), null);
  assert.equal(mergeNote('text\n', note('a: 1\n', 'text\n'), 'text\nmore\n'), note('a: 1\n', 'text\nmore\n'));
});

test('mergeNote: properties merge key by key and the text below merges as before', () => {
  const note = (props: string, body = 'Body text\n') => `---\n${props}---\n${body}`;
  const base = note('title: A\nauthor: B\nstatus: draft\n');
  // Edits to neighbouring keys are not a conflict.
  assert.equal(mergeNote(base, note('title: A2\nauthor: B\nstatus: draft\n'), note('title: A\nauthor: B2\nstatus: draft\n')), note('title: A2\nauthor: B2\nstatus: draft\n'));
  // Properties on one side, text on the other.
  assert.equal(mergeNote(base, note('title: A\nauthor: B\nstatus: draft\n', 'Body changed\n'), note('title: A\nauthor: B\nstatus: done\n')), note('title: A\nauthor: B\nstatus: done\n', 'Body changed\n'));
  // Each side adds keys: theirs' order, then what only ours added.
  assert.equal(
    mergeNote(base, note('title: A\nauthor: B\nstatus: draft\nrating: 5\n'), note('title: A\nauthor: B\nstatus: draft\nyear: 2024\n')),
    note('title: A\nauthor: B\nstatus: draft\nyear: 2024\nrating: 5\n'),
  );
  // Both added a block to a note that had none.
  assert.equal(mergeNote('text\n', note('a: 1\n', 'text\n'), note('b: 2\n', 'text\n')), note('b: 2\na: 1\n', 'text\n'));
  // Windows line endings stay.
  const crlf = (props: string) => `---\r\n${props}---\r\nBody\r\n`;
  assert.equal(mergeNote(crlf('title: A\r\nstatus: x\r\n'), crlf('title: A2\r\nstatus: x\r\n'), crlf('title: A\r\nstatus: y\r\n')), crlf('title: A2\r\nstatus: y\r\n'));
  // Quoted keys and block values travel with their key.
  const rich = (title: string, extra: string) => note(`"my key": 1\ntitle: ${title}\ndesc: |\n  long\n  text\n# a comment\n${extra}`);
  assert.equal(mergeNote(rich('A', ''), rich('A', 'x: 1\n'), rich('B', '')), rich('B', 'x: 1\n'));
});

test('mergeNote: lists of tags merge as sets, in the style of theirs', () => {
  const note = (props: string) => `---\n${props}---\nBody\n`;
  assert.equal(mergeNote(note('tags: [a]\n'), note('tags: [a, b]\n'), note('tags: [a, c]\n')), note('tags: [a, c, b]\n'));
  assert.equal(mergeNote(note('tags:\n  - a\n'), note('tags:\n  - a\n  - b\n'), note('tags:\n    - a\n    - c\n')), note('tags:\n    - a\n    - c\n    - b\n'));
  assert.equal(mergeNote(note('tags: [a, b]\n'), note('tags: [b]\n'), note('tags: [a, b, c]\n')), note('tags: [b, c]\n'));
  // Inline on one side, a block on the other; both started with no tags at all.
  assert.equal(mergeNote(note('tags: [a]\n'), note('tags:\n  - a\n  - b\n'), note('tags: [a, c]\n')), note('tags: [a, c, b]\n'));
  assert.equal(mergeNote(note('x: 1\n'), note('x: 1\ntags: [a]\n'), note('x: 1\ntags:\n  - b\n')), note('x: 1\ntags:\n  - b\n  - a\n'));
  assert.equal(mergeNote(note('tags:\n'), note('tags:\n  - a\n'), note('tags:\n  - b\n')), note('tags:\n  - b\n  - a\n'));
  // Neighbouring keys changed on each side as well.
  assert.equal(mergeNote(note('title: A\ntags: [a]\n'), note('title: B\ntags: [a, b]\n'), note('title: A\ntags: [a, c]\n')), note('title: B\ntags: [a, c, b]\n'));
  // Not plain lists: the text of the entry is merged instead.
  assert.equal(mergeNote(note('tags:\n  - a: 1\n'), note('tags:\n  - a: 2\n'), note('tags:\n  - a: 3\n')), null);
});

test('mergeNote: a value both sides changed merges by words, or conflicts', () => {
  const note = (props: string) => `---\n${props}---\nBody\n`;
  const desc = 'description: alpha beta gamma delta epsilon\n';
  assert.equal(
    mergeNote(note(desc), note('description: ALPHA beta gamma delta epsilon\n'), note('description: alpha beta gamma delta EPSILON\n')),
    note('description: ALPHA beta gamma delta EPSILON\n'),
  );
  assert.equal(mergeNote(note(desc), note('description: ALPHA beta gamma delta epsilon\n'), note('description: Alpha beta gamma delta epsilon\n')), null);
  assert.equal(mergeNote(note(desc), note('description: alpha BETA gamma delta epsilon\n'), note('description: alpha beta GAMMA delta epsilon\n')), null);
  // The same key added with different values.
  assert.equal(mergeNote(note('a: 1\n'), note('a: 1\nstatus: x\n'), note('a: 1\nstatus: y\n')), null);
  // A conflict in the properties is a conflict of the note, even when the text below merges.
  assert.equal(mergeNote(`---\n${desc}---\nBody\n`, `---\ndescription: X beta gamma delta epsilon\n---\nBody\n`, `---\ndescription: Y beta gamma delta epsilon\n---\nBody 2\n`), null);
});

test('mergeNote: a key one side deleted and the other left alone is gone; one it edited stays', () => {
  const note = (props: string) => `---\n${props}---\nBody\n`;
  const base = note('title: A\nstatus: draft\nrating: 3\n');
  assert.equal(mergeNote(base, note('title: A\nrating: 3\n'), note('title: B\nstatus: draft\nrating: 3\n')), note('title: B\nrating: 3\n'));
  assert.equal(mergeNote(base, note('title: B\nstatus: draft\nrating: 3\n'), note('title: A\nrating: 3\n')), note('title: B\nrating: 3\n'));
  assert.equal(mergeNote(base, note('title: A\nrating: 3\n'), note('title: A\nstatus: published\nrating: 3\n')), note('title: A\nstatus: published\nrating: 3\n'));
  assert.equal(mergeNote(base, note('title: A\nstatus: published\nrating: 3\n'), note('title: A\nrating: 3\n')), note('title: A\nrating: 3\nstatus: published\n'));
  // Both deleted it.
  assert.equal(mergeNote(base, note('title: A\nrating: 3\n'), note('title: A\nrating: 3\n')), note('title: A\nrating: 3\n'));
});

test('mergeNote: a side without properties, or properties it cannot read, merges as plain text', () => {
  const note = (props: string, body = 'body\n') => `---\n${props}---\n${body}`;
  // One side has no properties block: the whole text merges line by line.
  assert.equal(mergeNote(note('a: 1\n'), `new top\n${note('a: 1\n')}`, note('a: 2\n')), `new top\n${note('a: 2\n')}`);
  assert.equal(mergeNote(note('a: 1\n'), note('a: 2\n'), 'no properties\n'), null);
  // An opening line with no closing one is not a block, and neither is `---` with something after it.
  assert.equal(mergeNote('---\na: 1\nbody\n', '---\na: 2\nbody\n', '---\na: 1\nbody\nmore\n'), '---\na: 2\nbody\nmore\n');
  assert.equal(mergeNote('--- x\na: 1\n---\nb\n', '--- x\na: 2\n---\nb\n', '--- x\na: 1\n---\nb\nc\n'), '--- x\na: 2\n---\nb\nc\n');

  // A line that is not a key, a key repeated, or a flow mapping.
  const odd = (a: string, b: string) => note(`title: ${a}\nnot yaml at all\nmore: ${b}\n`);
  assert.equal(mergeNote(odd('A', 'x'), odd('A2', 'x'), odd('A', 'y')), odd('A2', 'y'));
  assert.equal(mergeNote(note('not yaml\n'), note('not YAML\n'), note('not Yaml\n')), null);
  assert.equal(mergeNote(note('a: 1\na: 2\nz: 1\n'), note('a: 1\na: 2\nz: 2\n'), note('a: 0\na: 2\nz: 1\n')), note('a: 0\na: 2\nz: 2\n'));
  assert.equal(mergeNote(note('a: 1\na: 2\n'), note('a: 1\na: 3\n'), note('a: 1\na: 4\n')), null);
});

test('mergeNote: a closing line with no line break after it gets one when the text below is not empty', () => {
  // Theirs ends right after the closing `---`, and ours has text below it.
  assert.equal(mergeNote('---\na: 1\n---', '---\na: 1\n---\nHello\n', '---\na: 2\n---'), '---\na: 2\n---\nHello\n');
  assert.equal(mergeNote('---\r\na: 1\r\n---', '---\r\na: 1\r\n---\r\nHello\r\n', '---\r\na: 2\r\n---'), '---\r\na: 2\r\n---\r\nHello\r\n');
  assert.equal(mergeNote('---\na: 1\n---', '---\na: 1\nb: 1\n---\nHello\n', '---\na: 2\n---\nHello\n'), '---\na: 2\nb: 1\n---\nHello\n');
  // With nothing below, nothing is added.
  assert.equal(mergeNote('---\na: 1\n---', '---\na: 1\nb: 1\n---', '---\na: 2\n---'), '---\na: 2\nb: 1\n---');
});

test('mergeNote: fuzz over property and text edits, with and without a final line break, always leaves a properties block that reads', () => {
  const r = rng(7);
  const pick = (n: number) => (r() * n) | 0;
  type Val = { scalar: string } | { items: string[]; inline: boolean };
  interface Doc {
    props: Map<string, Val>;
    body: string[];
    closeBreak: boolean;
  }
  const render = (d: Doc) => {
    let s = '---\n';
    for (const [k, v] of d.props) {
      if ('scalar' in v) s += `${k}: ${v.scalar}\n`;
      else s += v.inline ? `${k}: [${v.items.join(', ')}]\n` : `${k}:\n${v.items.map((x) => `  - ${x}\n`).join('')}`;
    }
    return `${s}---${d.body.length || d.closeBreak ? '\n' : ''}${d.body.join('')}`;
  };
  // A block that reads: it opens and closes on lines of exactly `---`, and holds each key once.
  const reads = (text: string) => {
    const lines = text.split('\n');
    const end = lines.findIndex((l, i) => i > 0 && l === '---');
    if (lines[0] !== '---' || end < 0) return false;
    const keys = lines.slice(1, end).filter((l) => /^[a-z0-9]+:/.test(l)).map((l) => l.slice(0, l.indexOf(':')));
    return new Set(keys).size === keys.length;
  };
  let fresh = 0;
  let merged = 0;
  const bad: string[] = [];
  for (let iter = 0; iter < 4000; iter++) {
    const props = new Map<string, Val>();
    for (let i = 0, n = 1 + pick(4); i < n; i++) {
      props.set(`k${i}`, r() < 0.5 ? { scalar: `v${i}` } : { inline: r() < 0.5, items: Array.from({ length: pick(3) }, (_, j) => `i${i}${j}`) });
    }
    const base: Doc = { props, body: r() < 0.4 ? [] : Array.from({ length: 1 + pick(3) }, (_, i) => `line ${i}\n`), closeBreak: r() < 0.7 };
    const edit = (side: string): Doc => {
      const p = new Map<string, Val>();
      for (const [k, v] of base.props) {
        const x = r();
        if (x < 0.1) continue;
        if (x >= 0.3) p.set(k, v);
        else if ('scalar' in v) p.set(k, { scalar: `${side}${fresh++}` });
        else p.set(k, { ...v, items: [...v.items.filter(() => r() < 0.7), ...(r() < 0.6 ? [`${side}${fresh++}`] : [])] });
      }
      if (r() < 0.2) p.set(`n${side}${fresh++}`, { scalar: 'new' });
      const body = [...base.body];
      if (r() < 0.3) body.push(`${side} added ${fresh++}\n`);
      if (r() < 0.2 && body.length) body[0] = `${side} edit ${fresh++}\n`;
      return { props: p, body, closeBreak: r() < 0.5 ? base.closeBreak : !base.closeBreak };
    };
    const [o, a, b] = [render(base), render(edit('x')), render(edit('y'))];
    const m = mergeNote(o, a, b);
    if (m === null) continue;
    merged++;
    if (!reads(m) && bad.length < 3) bad.push(JSON.stringify({ o, a, b, m }));
  }
  assert.deepEqual(bad, []);
  assert.ok(merged > 2000, `${merged} of 4000 merged`);
});

test('mergeNote: a list item that would not read back inline is written as a block, and one that does stays inline', () => {
  const note = (props: string) => `---\n${props}---\nBody\n`;
  // A comma would split a name into two values, and ` #` would start a comment that swallows the bracket.
  assert.equal(mergeNote(note('authors: [Smith]\n'), note('authors:\n  - Smith\n  - Doe, John\n'), note('authors: [Smith, Lee]\n')), note('authors:\n  - Smith\n  - Lee\n  - Doe, John\n'));
  assert.equal(mergeNote(note('tags: [a]\n'), note('tags:\n  - a\n  - b #c\n'), note('tags: [a, d]\n')), note('tags:\n  - a\n  - d\n  - b #c\n'));
  assert.equal(mergeNote(note('tags: [a]\n'), note('tags:\n  - a\n  - "x"\n'), note('tags: [a, d]\n')), note('tags:\n  - a\n  - d\n  - "x"\n'));
  for (const item of ['x[1]', 'x{y}', 'x,y', 'x #y', "'x'"]) {
    assert.equal(mergeNote(note('t: [a]\n'), note(`t:\n  - a\n  - ${item}\n`), note('t: [a, d]\n')), note(`t:\n  - a\n  - d\n  - ${item}\n`), item);
  }
  // CRLF and a longer indent are kept in the block it becomes.
  assert.equal(mergeNote('---\r\nt: [a]\r\n---\r\n', '---\r\nt:\r\n  - a\r\n  - x, y\r\n---\r\n', '---\r\nt: [a, d]\r\n---\r\n'), '---\r\nt:\r\n  - a\r\n  - d\r\n  - x, y\r\n---\r\n');
  // Items that read back stay inline, whichever side they came from.
  assert.equal(mergeNote(note('t: [a]\n'), note('t:\n  - a\n  - b c\n  - d-e\n'), note('t: [a, f]\n')), note('t: [a, f, b c, d-e]\n'));

  // The other way: theirs is a block, ours inline.
  assert.equal(mergeNote(note('authors:\n  - Smith\n'), note('authors: [Smith, Lee]\n'), note('authors:\n  - Smith\n  - Doe, John\n')), note('authors:\n  - Smith\n  - Doe, John\n  - Lee\n'));
  assert.equal(mergeNote(note('t:\n  - a\n'), note('t: [a, b]\n'), note('t:\n    - a\n    - c, d\n')), note('t:\n    - a\n    - c, d\n    - b\n'));
  // An item neither style can hold is not forced into either: the entry merges as text, here to a conflict.
  assert.equal(mergeNote(note('t:\n  - a\n'), note('t: [a, !x]\n'), note('t:\n  - a\n  - b\n')), null);
});

test('words: the tokens of any text join back to it, lone carriage returns, marks, zero-width characters and emoji included', () => {
  const r = rng(5);
  const pick = (n: number) => (r() * n) | 0;
  const parts = ['\r', '\n', '\r\n', '\t', ' ', '  ', '\u00a0', '\u200b', '\u200d', '\ufeff', '\u2028', '\v', '😀', '👨‍👩‍👧', 'e\u0301', 'a', 'word', '今', 'か', 'ア', 'ก', '\ud800', '-', '(x)'];
  for (let iter = 0; iter < 5000; iter++) {
    const s = Array.from({ length: pick(14) }, () => parts[pick(parts.length)]).join('');
    assert.equal(words(s).join(''), s, JSON.stringify(s));
  }
  assert.deepEqual(words('a\rb\r\nc'), ['a', '\r', 'b', '\r\n', 'c']);
});

test('merge3 by words: a carriage return that is not part of a line ending is kept', () => {
  assert.equal(merge3('one two\rthree four five\n', 'ONE two\rthree four five\n', 'one two\rthree four FIVE\n'), 'ONE two\rthree four FIVE\n');
  assert.equal(merge3('one two\r\rthree four five\n', 'one two\r\rthree four FIVE\n', 'ONE two\r\rthree four five\n'), 'ONE two\r\rthree four FIVE\n');
});

const node = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'text', text: `text of ${id}`, x: 0, y: 0, width: 250, height: 60, ...extra });
const edge = (id: string, from: string, to: string) => ({ id, fromNode: from, fromSide: 'right', toNode: to, toSide: 'left' });
const obsidian = (nodes: object[], edges: object[] = []) => {
  const list = (key: string, xs: object[]) => (xs.length ? `\t"${key}":[\n${xs.map((x) => `\t\t${JSON.stringify(x)}`).join(',\n')}\n\t]` : `\t"${key}":[]`);
  return `{\n${list('nodes', nodes)},\n${list('edges', edges)}\n}`;
};
const parse = (text: string | null) => JSON.parse(text!) as { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };

test('mergeCanvas: a node moved on one side and reworded on the other keeps both', () => {
  const base = obsidian([node('a'), node('b', { text: 'one two three four five' })], [edge('e', 'a', 'b')]);
  const ours = obsidian([node('a', { x: 100, y: -40 }), node('b', { text: 'ONE two three four five' })], [edge('e', 'a', 'b')]);
  const theirs = obsidian([node('a', { text: 'reworded' }), node('b', { text: 'one two three four FIVE', color: '4' })], [edge('e', 'a', 'b')]);
  const merged = parse(mergeCanvas(base, ours, theirs));
  assert.deepEqual(merged.nodes, [node('a', { x: 100, y: -40, text: 'reworded' }), node('b', { text: 'ONE two three four FIVE', color: '4' })]);
  assert.deepEqual(merged.edges, [edge('e', 'a', 'b')]);
});

test('mergeCanvas: where both changed a position or colour, theirs wins; a text both changed conflicts', () => {
  const base = obsidian([node('a', { text: 'x y z' })]);
  const moved = (x: number, text: string) => obsidian([node('a', { x, text, color: String(x) })]);
  assert.deepEqual(parse(mergeCanvas(base, moved(10, 'x y z'), moved(20, 'x y z'))).nodes, [node('a', { x: 20, color: '20', text: 'x y z' })]);
  assert.equal(mergeCanvas(base, moved(10, 'x A z'), moved(20, 'x B z')), null);
  assert.deepEqual(parse(mergeCanvas(base, moved(10, 'x y z'), moved(20, 'x y z!'))).nodes, [node('a', { x: 20, color: '20', text: 'x y z!' })]);
});

test('mergeCanvas: a label set differently on both sides conflicts, while a card keeps both sides\' added lines as a note does', () => {
  const nodes = [node('a'), node('b')];
  const labelled = (label?: string) => obsidian(nodes, [{ ...edge('e', 'a', 'b'), ...(label !== undefined && { label }) }]);
  assert.equal(mergeCanvas(labelled(), labelled('Yes'), labelled('No')), null);
  assert.equal(mergeCanvas(labelled(''), labelled('Yes'), labelled('No')), null);
  const texts = (a: string) => obsidian([node('a', { text: a })]);
  assert.deepEqual(parse(mergeCanvas(texts('one\n'), texts('one\nmac\n'), texts('one\nphone\n'))).nodes, [node('a', { text: 'one\nphone\nmac\n' })]);
});

test('mergeCanvas: nodes added on both sides are all kept, theirs first', () => {
  const base = obsidian([node('a')]);
  const ours = obsidian([node('a'), node('o1'), node('o2')], [edge('eo', 'a', 'o1')]);
  const theirs = obsidian([node('t1'), node('a')], [edge('et', 't1', 'a')]);
  const merged = parse(mergeCanvas(base, ours, theirs));
  assert.deepEqual(merged.nodes.map((n) => n.id), ['t1', 'a', 'o1', 'o2']);
  assert.deepEqual(merged.edges.map((e) => e.id), ['et', 'eo']);
});

test('mergeCanvas: a node deleted on one side and moved on the other is kept; one deleted and untouched is gone', () => {
  const base = obsidian([node('a'), node('b'), node('c')], [edge('e', 'a', 'b')]);
  const ours = obsidian([node('a'), node('c')]);
  const theirs = obsidian([node('a'), node('b', { x: 500 }), node('c', { y: 9 })], [edge('e', 'a', 'b')]);
  const merged = parse(mergeCanvas(base, ours, theirs));
  assert.deepEqual(merged.nodes, [node('a'), node('b', { x: 500 }), node('c', { y: 9 })]);
  // The edge was deleted by one side and not touched by the other, so it goes.
  assert.deepEqual(merged.edges, []);
  const gone = parse(mergeCanvas(base, obsidian([node('a'), node('c')]), obsidian([node('a', { x: 1 }), node('b'), node('c')], [edge('e', 'a', 'b')])));
  assert.deepEqual(gone.nodes.map((n) => n.id), ['a', 'c']);
  assert.deepEqual(gone.edges, []);
});

test('mergeCanvas: an edge to a node that was deleted is dropped', () => {
  const base = obsidian([node('a'), node('b')], [edge('e1', 'a', 'b')]);
  const ours = obsidian([node('a')]);
  const theirs = obsidian([node('a'), node('b')], [edge('e1', 'a', 'b'), edge('e2', 'b', 'a')]);
  const merged = parse(mergeCanvas(base, ours, theirs));
  assert.deepEqual(merged.nodes.map((n) => n.id), ['a']);
  assert.deepEqual(merged.edges, []);
});

test('mergeCanvas: something that is not a canvas, or two ids alike, is not merged', () => {
  const base = obsidian([node('a')]);
  const one = obsidian([node('a', { x: 1 })]);
  const two = obsidian([node('a'), node('b')]);
  assert.equal(mergeCanvas(base, 'not json', two), null);
  assert.equal(mergeCanvas(base, one, '{"nodes":'), null);
  assert.equal(mergeCanvas(base, '[]', two), null);
  assert.equal(mergeCanvas(base, '{"nodes":{}}', two), null);
  assert.equal(mergeCanvas(base, one, obsidian([node('a'), node('b'), node('b')])), null);
  assert.equal(mergeCanvas(base, one, JSON.stringify({ nodes: [{ text: 'no id' }] })), null);
  assert.equal(mergeCanvas(base, one, JSON.stringify({ nodes: [{ id: 5 }] })), null);
  // A base that cannot be read is an empty canvas: everything either side has is an addition.
  assert.deepEqual(parse(mergeCanvas('garbage', obsidian([node('a')]), obsidian([node('b')]))).nodes.map((n) => n.id), ['b', 'a']);
  // Missing lists are empty ones.
  assert.deepEqual(parse(mergeCanvas('{}', '{"nodes":[{"id":"a"}]}', '{"edges":[]}')).nodes, [{ id: 'a' }]);
});

test('mergeCanvas: a result equal to one side is that side\'s bytes, any other is written the way Obsidian does', () => {
  const base = obsidian([node('a')]);
  const added = [node('a'), node('b')];
  const ours = JSON.stringify({ nodes: [node('a', { x: 7 }), node('b')], edges: [] }, null, 2);
  const theirs = JSON.stringify({ nodes: added, edges: [] });
  assert.equal(mergeCanvas(base, ours, theirs), ours);
  assert.equal(mergeCanvas(base, theirs, ours), ours);

  const out = mergeCanvas(base, obsidian([node('a', { x: 1 })]), obsidian([node('a', { y: 2 }), node('b')], [edge('e', 'a', 'b')]));
  assert.equal(out, obsidian([node('a', { x: 1, y: 2 }), node('b')], [edge('e', 'a', 'b')]));
  // Other top-level keys merge like settings.
  const keyed = JSON.parse(mergeCanvas('{"nodes":[],"edges":[],"v":1,"k":{"a":1}}', '{"nodes":[],"edges":[],"v":2,"k":{"a":1}}', '{"nodes":[{"id":"n"}],"edges":[],"v":1,"k":{"a":1,"b":2}}')!);
  assert.deepEqual(keyed, { nodes: [{ id: 'n' }], edges: [], v: 2, k: { a: 1, b: 2 } });
});

test('mergeAdded keeps the version that holds all of the other, and nothing when neither does', () => {
  const template = '## Tasks\n- [ ] \n\n## Notes\n';
  const filled = '## Tasks\n- [ ] Call the plumber\n- [ ] Buy milk\n\n## Notes\nSlept well.\n';
  assert.equal(mergeAdded(template, filled), filled);
  assert.equal(mergeAdded(filled, template), filled);
  // A task ticked on one side only, a line changed, lines in another order: neither holds the other.
  assert.equal(mergeAdded('- [ ] buy milk\n', '- [x] buy milk\n'), null);
  assert.equal(mergeAdded('Created 09:01\n', 'Created 09:03\n'), null);
  assert.equal(mergeAdded('a\nb\n', 'b\na\n'), null);
  // Trailing spaces and a missing last newline do not matter.
  assert.equal(mergeAdded('one  \ntwo', 'one\ntwo\nthree\n'), 'one\ntwo\nthree\n');
});

test('merge3 and mergeByLines merge independent edits to adjacent lines, while boundary insertions still conflict', () => {
  assert.equal(merge3('alpha beta\ngamma delta\n', 'alpha BETA\ngamma delta\n', 'alpha beta\nGAMMA delta\n'), 'alpha BETA\nGAMMA delta\n');
  assert.equal(merge3('milk\neggs\nbread\n', 'oat\neggs\nbread\n', 'milk\ncheese\nbread\n'), 'oat\ncheese\nbread\n');
  assert.equal(merge3('first\nsecond\nthird\n', 'second\nthird\n', 'first\nSECOND\nthird\n'), 'SECOND\nthird\n');
  assert.equal(mergeByLines('views:\n  - type: table\n    name: Table\n    limit: 50\n', 'views:\n  - type: table\n    name: Board\n    limit: 50\n', 'views:\n  - type: table\n    name: Table\n    limit: 100\n'), 'views:\n  - type: table\n    name: Board\n    limit: 100\n');
  // An insertion immediately adjacent to a replaced line still conflicts.
  assert.equal(merge3('- a\n- b\n- c\n', '- a\n- x\n- c\n', '- a\n- b\n- y\n- c\n'), null);
});

test('merge3 merges large diffs past MAX_D via unique Patience anchors', () => {
  const middle = Array.from({ length: 80 }, (_, i) => `Unique middle line ${i}.\n`).join('');
  const base = `Top v1.\n${middle}`;
  const ours = `Top v2.\n${middle}${Array.from({ length: 2500 }, (_, i) => `Pasted ${i}.\n`).join('')}`;
  const theirs = base.replace('Unique middle line 40.\n', 'Unique middle line 40 EDITED.\n');
  const merged = merge3(base, ours, theirs);
  assert.notEqual(merged, null);
  assert.ok(merged!.startsWith('Top v2.\n'));
  assert.ok(merged!.includes('Unique middle line 40 EDITED.\n'));
  assert.ok(merged!.includes('Pasted 2499.\n'));
});

test('mergeNote handles frontmatter blank lines, quoted colons, scalar-to-list promotion, BOM, and body appends when properties are added or removed', () => {
  // Blank line inside frontmatter after a list.
  assert.equal(
    mergeNote('---\ntags:\n  - work\n\ntitle: Note\n---\nBody\n', '---\ntags:\n  - work\n  - urgent\n\ntitle: Note\n---\nBody\n', '---\ntags:\n  - work\n  - home\n\ntitle: Note\n---\nBody\n'),
    '---\ntags:\n  - work\n  - home\n  - urgent\n\ntitle: Note\n---\nBody\n',
  );
  // Quoted list items containing colons (aliases / wikilinks).
  assert.equal(
    mergeNote('---\naliases:\n  - "Guide: Intro"\n---\nBody\n', '---\naliases:\n  - "Guide: Intro"\n  - "Guide: Part 1"\n---\nBody\n', '---\naliases:\n  - "Guide: Intro"\n  - "Guide: Part 2"\n---\nBody\n'),
    '---\naliases:\n  - "Guide: Intro"\n  - "Guide: Part 2"\n  - "Guide: Part 1"\n---\nBody\n',
  );
  // Null or single scalar base promoted to a list on both sides.
  assert.equal(mergeNote('---\ntags: null\n---\nBody\n', '---\ntags:\n  - a\n---\nBody\n', '---\ntags:\n  - b\n---\nBody\n'), '---\ntags:\n  - b\n  - a\n---\nBody\n');
  assert.equal(mergeNote('---\ntags: work\n---\nBody\n', '---\ntags:\n  - work\n  - a\n---\nBody\n', '---\ntags:\n  - work\n  - b\n---\nBody\n'), '---\ntags:\n  - work\n  - b\n  - a\n---\nBody\n');
  // UTF-8 BOM before opening fence.
  assert.equal(mergeNote('\uFEFF---\ntags: [a]\n---\nBody\n', '\uFEFF---\ntags: [a, b]\n---\nBody\n', '\uFEFF---\ntags: [a, c]\n---\nBody\n'), '\uFEFF---\ntags: [a, c, b]\n---\nBody\n');
  // One side adds or removes unchanged frontmatter while both append to the body.
  assert.equal(mergeNote('# Day\n\n- a\n', '---\ntags: [daily]\n---\n# Day\n\n- a\n- mac\n', '# Day\n\n- a\n- phone\n'), '---\ntags: [daily]\n---\n# Day\n\n- a\n- phone\n- mac\n');
  assert.equal(mergeNote('---\ntags: [draft]\n---\n# Day\n\n- a\n', '# Day\n\n- a\n- mac\n', '---\ntags: [draft]\n---\n# Day\n\n- a\n- phone\n'), '# Day\n\n- a\n- phone\n- mac\n');
});

test('mergeAdded combines disjoint template-section insertions and unrelated tail appends, while conflicting tasks still conflict', () => {
  const tmpl = '# 2026-12-11\n\n## Morning\n\n## Tasks\n';
  assert.equal(
    mergeAdded(tmpl.replace('## Morning\n', '## Morning\nSlept well.\n'), tmpl.replace('## Tasks\n', '## Tasks\n- [ ] Buy milk\n')),
    '# 2026-12-11\n\n## Morning\nSlept well.\n\n## Tasks\n- [ ] Buy milk\n',
  );
  const head = '---\ntags:\n  - daily\n---\n# 2026-12-11\n\n## Notes\n';
  assert.equal(
    mergeAdded(`${head}- morning thought from mac\n`, `${head}- quick capture from phone\n`),
    `${head}- quick capture from phone\n- morning thought from mac\n`,
  );
  // Conflicting task state still conflicts.
  assert.equal(mergeAdded('# Day\n\n## Tasks\n- [x] buy milk\n', '# Day\n\n## Tasks\n- [ ] buy milk\n- [ ] call Sam\n'), null);
  // Moved+ticked task across sections, empty frontmatter fences, non-standard checkboxes, CJK task edits, and numeric values all conflict safely.
  assert.equal(mergeAdded('# Day\n## Morning\n- [ ] Buy milk\n## Evening\n', '# Day\n## Morning\n## Evening\n- [x] Buy milk\n'), null);
  assert.equal(mergeAdded('---\n---\nMeeting with Alice\n', '---\n---\nSourdough recipe\n'), null);
  assert.equal(mergeAdded('# Day\n\n## Tasks\n- [/] x\n', '# Day\n\n## Tasks\n- [ ] x\n'), null);
  assert.equal(mergeAdded('# Day\n\n## Tasks\n- [x] 買牛奶今天\n', '# Day\n\n## Tasks\n- [ ] 買牛奶明天\n'), null);
  assert.equal(mergeAdded('# Day\n\n## Weight\n72.5\n', '# Day\n\n## Weight\n73.0\n'), null);
  // Conflicting Dataview inline fields and non-spliceable structured (.base) YAML conflict safely.
  assert.equal(mergeAdded('# Note\n## Meta\nStatus:: Waiting on client review\n', '# Note\n## Meta\nStatus:: Ready for final deployment\n'), null);
  assert.equal(mergeAdded('views:\n  - type: table\n    name: Table\n    limit: 50\n', 'views:\n  - type: table\n    name: Table\nformulas:\n  age: "now()"\n', false), null);
  // Reordered lines still conflict.
  assert.equal(mergeAdded('# Day\n\n## Notes\nalpha\nbeta\n', '# Day\n\n## Notes\nbeta\nalpha\n'), null);
  // Empty vs populated new canvas merges; two populated canvases conflict.
  assert.equal(mergeAddedCanvas('{"nodes":[],"edges":[]}', obsidian([node('a')])), obsidian([node('a')]));
  assert.equal(mergeAddedCanvas(obsidian([node('a')]), obsidian([node('b')])), null);
});

test('merge3 tries exact Myers before Patience on >1000-line repeated files with a moved unique line', () => {
  const repeated = Array.from({ length: 500 }, (_, i) => `block line ${i % 10}\n`);
  const base = ['Header v1\n', ...repeated.slice(0, 10), 'ID: 123\n', ...repeated.slice(10), ...repeated, 'Footer v1\n'];
  const ours = [...base];
  ours[0] = 'Header v2\n';
  ours[ours.length - 1] = 'Footer v2\n';
  ours.splice(11, 1);
  ours.splice(ours.length - 10, 0, 'ID: 123\n');
  const theirs = [...base];
  theirs[500] = 'EDITED MID\n';
  const merged = merge3(base.join(''), ours.join(''), theirs.join(''));
  assert.notEqual(merged, null);
  assert.ok(merged!.startsWith('Header v2\n') && merged!.includes('EDITED MID\n') && merged!.endsWith('Footer v2\n'));
});

test('mergeJson merges keyed bookmark arrays recursively without colon key collisions, and mergeCanvas merges nested styleAttributes', () => {
  const bBase = JSON.stringify({ items: [{ type: 'file', ctime: 1, path: 'Home.md' }, { type: 'group', ctime: 2, title: 'Work', items: [{ type: 'file', ctime: 3, path: 'A.md' }] }] });
  const bOurs = JSON.stringify({ items: [{ type: 'file', ctime: 1, path: 'Home.md' }, { type: 'group', ctime: 2, title: 'Work', items: [{ type: 'file', ctime: 3, path: 'A.md' }, { type: 'file', ctime: 4, path: 'B.md' }] }, { type: 'file', ctime: 5, path: 'a:b' }] });
  const bTheirs = JSON.stringify({ items: [{ type: 'file', ctime: 1, path: 'Home.md' }, { type: 'group', ctime: 2, title: 'Work', items: [{ type: 'file', ctime: 3, path: 'A.md' }, { type: 'file', ctime: 6, path: 'C.md' }] }, { type: 'file', ctime: 7, path: 'a', subpath: 'b' }] });
  const bm = JSON.parse(mergeJson(bBase, bOurs, bTheirs)!) as { items: { path?: string; subpath?: string; title?: string; items?: { path: string }[] }[] };
  assert.equal(bm.items.length, 4);
  assert.ok(bm.items.some((x) => x.path === 'a:b') && bm.items.some((x) => x.path === 'a' && x.subpath === 'b'));
  assert.deepEqual(bm.items[1].items!.map((x) => x.path), ['A.md', 'C.md', 'B.md']);

  const cBase = obsidian([node('a', { styleAttributes: { border: 'solid' } })]);
  const cOurs = obsidian([node('a', { styleAttributes: { border: 'dashed' } })]);
  const cTheirs = obsidian([node('a', { styleAttributes: { border: 'solid', textAlign: 'center' } })]);
  const cm = parse(mergeCanvas(cBase, cOurs, cTheirs));
  assert.deepEqual(cm.nodes[0].styleAttributes, { border: 'dashed', textAlign: 'center' });
});

/** Pieces as text, the changed ones in ⟨⟩. */
const shown = (pieces: Piece[]) => pieces.map((p) => (p.changed ? `⟨${p.text}⟩` : p.text)).join('');
const marked = (removed: string, added: string) => {
  const w = changedWords(removed, added);
  return w && [shown(w.removed), shown(w.added)];
};

test('changedWords marks the words only one line has, and changed words with a space between as one run', () => {
  assert.deepEqual(marked('We meet on Friday at noon.', 'We meet on Monday at noon.'), ['We meet on ⟨Friday⟩ at noon.', 'We meet on ⟨Monday⟩ at noon.']);
  assert.deepEqual(marked('The small red car is parked outside the house', 'The big blue car is parked outside the house'), [
    'The ⟨small red⟩ car is parked outside the house',
    'The ⟨big blue⟩ car is parked outside the house',
  ]);
  assert.deepEqual(marked('- [ ] Call Bob', '- [x] Call Bob'), ['- ⟨[ ]⟩ Call Bob', '- ⟨[x]⟩ Call Bob']);
  // One line carried on: nothing is marked in the other.
  assert.deepEqual(marked('Buy milk', 'Buy milk and eggs'), ['Buy milk', 'Buy milk⟨ and eggs⟩']);
  assert.deepEqual(marked('one two three', 'one  two three'), ['one⟨ ⟩two three', 'one⟨  ⟩two three']);
  assert.deepEqual(marked('same words here', 'same words here'), ['same words here', 'same words here']);
  assert.deepEqual(marked('今天天气很好我们去公园玩', '今天天气很棒我们去公园玩'), ['今天天气很⟨好⟩我们去公园玩', '今天天气很⟨棒⟩我们去公园玩']);
  assert.deepEqual(marked('Party 🎉 on Friday\r\n', 'Party 🎂 on Friday\r\n'), ['Party ⟨🎉⟩ on Friday\r\n', 'Party ⟨🎂⟩ on Friday\r\n']);
});

test('changedWords leaves lines whole that share too little, or nothing', () => {
  assert.equal(changedWords('I like cats', 'We sold the house in spring'), undefined);
  assert.equal(changedWords('The meeting is on the 5th of May', 'A summary of the book on the table'), undefined);
  assert.equal(changedWords('', 'new text'), undefined);
  assert.equal(changedWords('   ', '  \t'), undefined);
  // The same words in another order are not the same text.
  assert.equal(changedWords('alpha beta gamma delta epsilon', 'epsilon delta gamma beta alpha'), undefined);
});

test('changedWords answers quickly for any line: a very long one stays whole', () => {
  const r = rng(5);
  const line = (n: number) => Array.from({ length: n }, () => `w${(r() * 300) | 0}`).join(' ');
  const timed = (removed: string, added: string) => {
    const t = performance.now();
    const w = changedWords(removed, added);
    const ms = performance.now() - t;
    assert.ok(ms < 3000, `took ${ms} ms`);
    return w;
  };
  const book = line(500_000);
  assert.equal(timed(book, `${book} more`), undefined);
  assert.equal(timed('字'.repeat(9000), '字'.repeat(9001)), undefined);
  // Just short enough to compare, with nothing but common words in another order.
  timed(line(1400), line(1400));
  const long = line(1000);
  assert.ok(timed(long, long.replace(' ', ' new ')));
});

test('property: the pieces of a line joined give it back, and what is not marked is the same on both sides', () => {
  const r = rng(29);
  const pick = (n: number) => (r() * n) | 0;
  const vocab = ['alpha', 'beta', 'Đẹp', 'e\u0301', '🎉', '👩‍👩‍👧', '今', '日', 'は', 'カ', 'ไทย', '[ ]', '**b**', ' ', '  ', '\t', '\u00a0', '\ud83d', ',', '.'];
  let compared = 0;
  for (let iter = 0; iter < 4000; iter++) {
    const tokens = Array.from({ length: pick(16) }, () => vocab[pick(vocab.length)] + (pick(3) ? ' ' : ''));
    const other = [...tokens];
    for (let n = pick(4); n > 0; n--) other.splice(pick(other.length + 1), pick(2), vocab[pick(vocab.length)] + (pick(3) ? ' ' : ''));
    const ending = () => ['', '\n', '\r\n', '\r'][pick(4)];
    const [a, b] = [tokens.join('') + ending(), other.join('') + ending()];
    const w = changedWords(a, b);
    if (!w) continue;
    compared++;
    const join = (ps: Piece[]) => ps.map((p) => p.text).join('');
    assert.equal(join(w.removed), a, `iter ${iter}`);
    assert.equal(join(w.added), b, `iter ${iter}`);
    const kept = (ps: Piece[]) => ps.filter((p) => !p.changed).map((p) => p.text).join('').replace(/\s+/g, '');
    assert.equal(kept(w.removed), kept(w.added), `iter ${iter}`);
    for (const ps of [w.removed, w.added]) ps.forEach((p, i) => assert.ok(p.text && (!i || p.changed !== ps[i - 1].changed), `iter ${iter}: pieces alternate`));
  }
  assert.ok(compared > 1000, `${compared} compared`);
});

test('pairLines: as many removed as added pair in order, and lines too unlike have no partner', () => {
  assert.deepEqual(pairLines(['buy milk\n', 'call Ann\n'], ['buy oat milk\n', 'call Ann today\n']), [0, 1]);
  assert.deepEqual(pairLines(['buy milk\n', 'call Ann\n'], ['something else\n', 'call Ann today\n']), [-1, 1]);
  // In order, even where the lines were swapped.
  assert.deepEqual(pairLines(['first line here', 'second row there'], ['second row there', 'first line here']), [-1, -1]);
  assert.deepEqual(pairLines(['\n'], ['\n']), [-1]);
});

test('pairLines: a different count pairs by likeness, never crossing', () => {
  const [milk, ann, tax] = ['- [ ] buy milk at the shop', '- [ ] call Ann about Friday', '- [ ] send the tax letter'];
  assert.deepEqual(pairLines([milk, tax], ['a new first line', `${milk} today`, 'another one', tax.replace('[ ]', '[x]')]), [1, 3]);
  assert.deepEqual(pairLines([milk, ann, tax], [ann.replace('Friday', 'Monday')]), [-1, 0, -1]);
  // Both are alike, the second more so.
  assert.deepEqual(pairLines(['we leave on Friday by train'], ['we leave on Monday by car', 'we leave on Friday by train at noon']), [1]);
  // Swapped lines: only one of the two can keep its partner.
  assert.equal(pairLines([milk, ann], [ann, milk, 'more']).filter((j) => j >= 0).length, 1);
  assert.deepEqual(pairLines([], ['x']), []);
  assert.deepEqual(pairLines(['x'], []), [-1]);
});

test('pairLines stays quick on a very large change, leaving its lines whole', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} of a list that goes on`);
  const t = performance.now();
  assert.ok(pairLines(lines(5000), lines(5001)).every((j) => j === -1));
  assert.equal(pairLines(lines(2000), lines(2000)).filter((j) => j >= 0).length, 2000);
  assert.ok(pairLines(['x '.repeat(400_000), 'y'], ['x '.repeat(400_000)]).every((j) => j === -1));
  const ms = performance.now() - t;
  assert.ok(ms < 3000, `took ${ms} ms`);
});
