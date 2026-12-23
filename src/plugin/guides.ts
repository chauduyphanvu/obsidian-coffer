// The guides on Coffer's website that its screens link to. They are the notes in docs/, published by Coffer itself, so a
// page and a heading get their addresses by publishing's own rules. No Obsidian import, so it runs under plain Node tests.
import { headingId } from '../publish/markdown.ts';
import { INDEX, pageFile, relativeHref } from '../publish/site.ts';
import type { Provider } from './settings.ts';

const SITE = 'https://chauduyphanvu.github.io/obsidian-coffer/';
/** The note that is the front page, as docs/coffer.json says. */
const FRONT = 'Coffer';

/** Where each topic is explained: a note in docs/, and the heading in it when it is not about the whole note. */
const GUIDES = {
  all: { page: FRONT, heading: 'Guides' },
  storage: { page: 'Storage providers' },
  'amazon-s3': { page: 'Storage providers', heading: 'Amazon S3 key' },
  branches: { page: 'Branches' },
  'closed-branch': { page: 'Branches', heading: 'Use a branch' },
  'shared-folders': { page: 'Shared folders' },
  'what-syncs': { page: 'Sync and conflicts', heading: 'What syncs' },
  conflicts: { page: 'Sync and conflicts', heading: 'Changes from two devices' },
  'receives-only': { page: 'Sync and conflicts', heading: 'Read-only devices' },
  'safety-checks': { page: 'Sync and conflicts', heading: 'Safety checks' },
  'lost-data': { page: 'Security', heading: 'Known limits' },
} satisfies Record<string, { page: string; heading?: string }>;

export type GuideTopic = keyof typeof GUIDES;

export const GUIDE_TOPICS = Object.keys(GUIDES) as GuideTopic[];

export function guideAddress(topic: GuideTopic): string {
  const { page, heading }: { page: string; heading?: string } = GUIDES[topic];
  const file = page === FRONT ? INDEX : pageFile(`${page}.md`);
  return `${SITE}${relativeHref(INDEX, file)}${heading ? `#${headingId(heading)}` : ''}`;
}

/** The link beside a provider's fields in setup: to that provider's own heading, where the guide has one. */
export function storageGuide(provider: Provider): { text: string; topic: GuideTopic } {
  if (provider === 'webdav') return { text: 'What to enter for WebDAV', topic: 'storage' };
  return { text: 'How to make a bucket and a key', topic: provider === 'aws' ? 'amazon-s3' : 'storage' };
}
