// Setting up sync, as far as it can be decided without a screen: which box of a form is wrong, why a vault can not be
// joined, and what there is to say when the first sync ends after its window was closed.
// No Obsidian import, so it runs under plain Node tests.
import { WrongPassphraseError } from '../core/crypto.ts';
import { NoVaultError, type SyncResult } from '../core/engine.ts';
import { errorText } from '../core/text.ts';
import { codeKind, linkProblem, passphraseProblem, storageSettings, type Provider, type StorageForm } from './settings.ts';
import type { Keys } from './setup.ts';
import { connectError, describeFailure, summarize, type Problem } from './status.ts';

/** The boxes of the setup forms, by what is typed into them. */
export type SetupBox = Exclude<keyof StorageForm, 'pathStyle'> | keyof Keys | 'link' | 'passphrase' | 'repeat';

/** What is wrong, in words for the user, and the box it is in; no box when it is not about what one of them holds. */
export interface Wrong {
  text: string;
  box?: SetupBox;
}

/** The box a storage form was refused for before anything was tried (`formStorage`): the first that is empty or no use, in the order that looks at them. */
export function unfinishedBox(provider: Provider, f: StorageForm, k: Keys): SetupBox {
  if (provider === 'webdav') return !f.location.trim() ? 'location' : !f.user.trim() ? 'user' : 'password';
  if (!f.bucket.trim()) return 'bucket';
  try {
    storageSettings(provider, f);
  } catch {
    return 'location';
  }
  return k.access.trim() ? 'secret' : 'access';
}

/** Why storage could not be used with what the form holds. Refused keys and unreachable addresses may be down to more than one box. */
export function connectFailure(e: unknown): Wrong {
  return { text: errorText(e), ...(describeFailure(e).id === 'bucket' && { box: 'bucket' as const }) };
}

/** Which of the two boxes for a new passphrase `error` is about; undefined when it is about neither. */
export function newPassphraseBox(passphrase: string, repeat: string, error: string): 'passphrase' | 'repeat' | undefined {
  if (!error || passphraseProblem(passphrase, repeat) !== error) return undefined;
  return passphraseProblem(passphrase, passphrase) ? 'passphrase' : 'repeat';
}

/** What keeps a setup link from being tried, or undefined when nothing does. `code` is what `setupCodeFrom` found in it. */
export function linkFormProblem(code: string, passphrase: string): Wrong | undefined {
  if (!code) return { text: 'Paste the setup link.', box: 'link' };
  if (codeKind(code) === 'share') {
    return { text: 'This is an invite link to a shared folder, not a setup link. Set up sync here first, then add it in Settings → Coffer → Shared folders.', box: 'link' };
  }
  return passphrase ? undefined : { text: 'Enter the passphrase.', box: 'passphrase' };
}

/** Why a setup link did not open. */
export const linkFailure = (e: unknown): Wrong => ({ text: linkProblem(e, 'setup'), box: e instanceof WrongPassphraseError ? 'passphrase' : 'link' });

/**
 * Why the synced vault could not be looked at before joining it, by a link that opened or by keys typed in. A link is
 * sealed with the passphrase of its time, so one that opens and then does not open the vault is older than the passphrase.
 */
export function lookFailure(e: unknown, byLink: boolean, storageType: 's3' | 'webdav', receivesOnly: boolean): Wrong {
  if (e instanceof WrongPassphraseError) {
    return byLink
      ? { text: 'The passphrase was changed after this setup link was made. Copy a new link on the other device, and enter the new passphrase.', box: 'link' }
      : { text: 'That passphrase does not open this vault. Enter the one your other devices use now.', box: 'passphrase' };
  }
  if (e instanceof NoVaultError) {
    return { text: `${byLink ? 'The storage this link leads to' : 'This storage'} holds no synced vault. Sync the other device first, then try again.` };
  }
  return { text: connectError(errorText(e), storageType, !receivesOnly) };
}

export const inSyncText = (result?: SyncResult) => (result ? `This vault is in sync: ${summarize(result)}.` : 'This vault is in sync.');

/**
 * What a notice says once a first sync has ended with its window closed; undefined when the sync announces its problem
 * itself, as it does one that is new since `before`, the problems listed when it began, unless storage only could not be
 * reached. `first`: this is the vault's first device, whose next step is the setup link for the others.
 */
export function endNotice(out: { result?: SyncResult; problem?: Problem }, before: Problem[], first: boolean): { title: string; detail: string } | undefined {
  const p = out.problem;
  if (!p) return { title: inSyncText(out.result), detail: first ? 'Tap for the setup link for your next device.' : '' };
  return p.id === 'offline' || before.some((x) => x.id === p.id) ? { title: p.title, detail: p.detail } : undefined;
}

/** What a notice says when no first sync began, as what was typed into setup could not be kept, with its window closed. */
export const notSetUp = (e: unknown) => ({ title: 'Setup did not finish', detail: `${errorText(e)}\nTap to go back to setup.` });
