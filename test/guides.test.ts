// The guides Coffer's screens link to exist: the website is built from docs/ as its workflow does, and every address is
// looked up in it, so renaming a page or a heading can not leave a dead link.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { GUIDE_TOPICS, guideAddress, storageGuide } from '../src/plugin/guides.ts';
import { PROVIDERS } from '../src/plugin/settings.ts';
import { buildSite } from '../src/publish/site.ts';

const DOCS = join(import.meta.dirname, '..', 'docs');

test('every guide address leads to a page of the website, and to a heading on it', async () => {
  const { site: options } = JSON.parse(await readFile(join(DOCS, 'coffer.json'), 'utf8')) as { site: { title: string; home: string; whole: boolean } };
  const site = await buildSite(
    { list: async () => (await readdir(DOCS, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(DOCS.length + 1).replaceAll('\\', '/')), read: (path) => readFile(join(DOCS, path)) },
    { ...options, excluded: () => false },
  );
  const base = /https:\/\/[^)\s]*\.github\.io\/[^)\s/]*\//.exec(await readFile(join(DOCS, '..', 'README.md'), 'utf8'))![0];
  for (const topic of GUIDE_TOPICS) {
    const address = guideAddress(topic);
    assert.ok(address.startsWith(base), `${address} is on the website`);
    const [file, heading] = address.slice(base.length).split('#');
    const page = site.files.get(decodeURIComponent(file));
    assert.ok(page, `${topic}: there is a page ${file}`);
    if (heading !== undefined) assert.ok(new TextDecoder().decode(page.data).includes(` id="${heading}"`), `${topic}: ${file} has a heading ${heading}`);
  }
});

test('addresses follow the rules of the website for page names and headings', () => {
  assert.equal(guideAddress('all'), 'https://chauduyphanvu.github.io/obsidian-coffer/index.html#Guides');
  assert.equal(guideAddress('amazon-s3'), 'https://chauduyphanvu.github.io/obsidian-coffer/Storage%20providers.html#Amazon-S3-key');
  assert.equal(guideAddress('branches'), 'https://chauduyphanvu.github.io/obsidian-coffer/Branches.html');
});

test('setup links every provider to the page on storage: to its own heading where there is one, and never promises a bucket for WebDAV', () => {
  const links = Object.fromEntries(PROVIDERS.map((p) => [p.id, storageGuide(p.id)]));
  assert.deepEqual(links.aws, { text: 'How to make a bucket and a key', topic: 'amazon-s3' });
  for (const id of ['r2', 'b2', 's3']) assert.deepEqual(links[id], { text: 'How to make a bucket and a key', topic: 'storage' });
  assert.deepEqual(links.webdav, { text: 'What to enter for WebDAV', topic: 'storage' });
});
