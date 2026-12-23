import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { landingRef } from './features.ts';
import { cloneConfigProblem } from './git.ts';
import { run } from './proc.ts';
import type { Task } from './tasks.ts';

/**
 * Whether two commits of a build hold the same change of its own, so a review of one also covers the other (a clean rebase). The
 * change is read as git objects, never as patch text: every changed path with its file mode and its exact content before and after,
 * from the point where the build left the branch it lands on. Whitespace, modes, binary files, renames, submodules and what a merge
 * or a conflict resolution left behind all show up in those ids. A file the landing branch changed as well has other content before
 * and after, so it counts as a different change and is checked again.
 */

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Real objects only: a replace ref must not stand in for a commit. */
export const git = (repo: string, args: string[]) => run('git', ['--no-replace-objects', '-C', repo, ...args]);

/** Where the build's own change starts: its one merge base with `tip`, or null when git cannot tell. */
function ownBase(repo: string, head: string, tip: string): string | null {
  const grafts = git(repo, ['rev-parse', '--git-path', 'info/grafts']).stdout.trim();
  if (!grafts || existsSync(isAbsolute(grafts) ? grafts : join(repo, grafts))) return null;
  const found = git(repo, ['merge-base', '--all', tip, head]);
  const base = found.stdout.trim();
  // Several merge bases, or a head that already landed: there is no one change to compare.
  return found.status === 0 && COMMIT.test(base) && base !== head ? base : null;
}

interface OwnChange {
  /** `git diff-tree` raw records: modes, blob ids, status and path of every changed file. */
  files: string;
  /** Every file content its commits hold that the base's history does not: content added and removed again lands in the history too. */
  contents: Set<string>;
}

function ownChange(repo: string, head: string, tip: string): OwnChange | null {
  const base = ownBase(repo, head, tip);
  if (!base) return null;
  const files = git(repo, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', base, head]);
  const contents = git(repo, ['rev-list', '--objects', '--no-object-names', '--filter=object:type=blob', '--filter-provided-objects', head, `^${base}`]);
  if (files.status !== 0 || files.error || !files.stdout || contents.status !== 0 || contents.error) return null;
  return { files: files.stdout, contents: new Set(contents.stdout.split('\n').filter(Boolean)) };
}

/** The commit the build's landing branch is at, as this clone knows it. */
export function landingTip(t: Pick<Task, 'repo' | 'mode'>): string | null {
  const ref = t.repo && landingRef(t.repo, t.mode);
  const sha = ref ? git(t.repo as string, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).stdout.trim() : '';
  return COMMIT.test(sha) ? sha : null;
}

/** `same(reviewed, head)` for one build. `tip` is the landing branch's commit when the caller knows it (a PR's base on GitHub). Any doubt is a no. */
export function changeComparer(t: Task, tip?: string): (reviewed: string, head: string) => boolean {
  const known = new Map<string, OwnChange | null>();
  let base: string | null | undefined;
  const change = (sha: string): OwnChange | null => {
    if (!known.has(sha)) {
      base ??= tip ?? landingTip(t);
      known.set(sha, t.repo && base && COMMIT.test(sha) && !cloneConfigProblem(t.repo) ? ownChange(t.repo, sha, base) : null);
    }
    return known.get(sha) ?? null;
  };
  return (reviewed, head) => {
    if (reviewed === head) return true;
    const a = change(reviewed);
    const b = a && change(head);
    return Boolean(a && b && a.files === b.files && [...b.contents].every((c) => a.contents.has(c)));
  };
}

/** The files a build changes at `head`, those its commits touch and the commit its change starts from, or null when git cannot tell. */
export function ownPaths(t: Task, head: string, tip: string | null = landingTip(t)): { paths: string[]; history: string[]; base: string } | null {
  const base = tip && t.repo && ownBase(t.repo, head, tip);
  if (!base) return null;
  const names = (args: string[]): string[] | null => {
    const r = git(t.repo as string, [...args, '--no-renames', '--ignore-submodules=none', '--name-only', '-z']);
    return r.status === 0 && !r.error ? r.stdout.split(/[\0\r\n]+/).filter(Boolean) : null;
  };
  const paths = names(['diff-tree', '-r', base, head]);
  const history = names(['log', '--diff-merges=separate', '--format=', `${base}..${head}`]);
  return paths && history && { paths, history, base };
}

/** How to look at what changed from `since` to `head`, as a command for a reviewer; a rebase in between compares the two changes instead. */
export function differenceCommand(t: Task, since: string, head: string): string {
  const tip = landingTip(t);
  const from = tip && ownBase(t.repo as string, since, tip);
  const to = tip && ownBase(t.repo as string, head, tip);
  if (from && to && from !== to) return `git --no-replace-objects range-diff ${from}..${since} ${to}..${head}`;
  return `git --no-replace-objects diff --no-ext-diff --no-textconv ${since} ${head} --`;
}
