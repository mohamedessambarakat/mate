import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertConfigSafe } from './git.ts';
import { taskDir } from './paths.ts';
import { run } from './proc.ts';
import { defaultBranch } from './projects.ts';
import { readStatus } from './status.ts';
import type { Task } from './tasks.ts';

/**
 * What `mate health` works out by itself from local task records and git history. Everything here is a reading, never a gate:
 * a match is a reason to look, so the lead confirms it before anything is recorded.
 */

/** Words that say how work moves, not what was wrong with it: two "rebase and report done again" messages are not a repeat. */
const COMMON = new Set(
  'about after again agent also back because been before branch brief build check checks clean code commit committed correction crew does done each evidence expected fail failed file files first from have head instead into internal just keep line main make mate merge missing more must need needs only other pass passed pipeline please pull push read ready rebase report review reviewer run same should some still task test tests than that their them then there these they this those unproven update user using what when where which while will with work worktree wrong your'.split(' '),
);

const stem = (w: string): string => w.replace(/(?:ing|ed|es|s)$/, '');

function words(text: string): Set<string> {
  const plain = text.toLowerCase().replace(/\[[a-z]+[:=][^\]]*\]/g, ' ');
  return new Set((plain.match(/[a-z][a-z-]{3,}/g) ?? []).filter((w) => !COMMON.has(w)).map(stem).filter((w) => w.length > 2));
}

/** The words two texts share, when they are enough to suspect the same problem; else none. */
export function sharedWords(a: string, b: string): string[] {
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((w) => y.has(w)).sort();
  return shared.length >= 4 && shared.length / Math.min(x.size, y.size) >= 0.5 ? shared : [];
}

/** The build a task's corrections belong to: a review speaks about the build it read. */
const buildOf = (t: Task): string => t.reviewOf ?? t.id;

/** What was sent back on a task: a failed review's findings, or the messages steering a build. Read where they already are, never copied. */
function corrections(t: Task, env: NodeJS.ProcessEnv): string[] {
  if (t.reviewOf) return t.reviewVerdict === 'fail' && t.summary ? [t.summary] : [];
  if (!t.mode) return [];
  const inbox = join(taskDir(t.id, env), 'inbox');
  return [inbox, join(inbox, 'handled')].flatMap((dir) => {
    try {
      return readdirSync(dir).filter((f) => /^\d+\.msg$/.test(f)).map((f) => readFileSync(join(dir, f), 'utf8').split('\n--\n').slice(1).join('\n--\n'));
    } catch {
      return [];
    }
  });
}

export interface Repeat {
  builds: [string, string];
  shared: string[];
  /** A tag one of the two builds already carries. */
  tag?: string;
}

/** An earlier correction on another build of the project that reads like `text`. */
export function repeatOf(build: string, text: string, tasks: Task[], env: NodeJS.ProcessEnv): Repeat | null {
  for (const t of [...tasks].reverse()) {
    if (buildOf(t) === build) continue;
    for (const said of corrections(t, env)) {
      const shared = sharedWords(text, said);
      if (shared.length) return { builds: [buildOf(t), build], shared, ...(t.corrections?.length ? { tag: t.corrections[0] } : {}) };
    }
  }
  return null;
}

/** Pairs of builds corrected for what reads like the same problem, leaving out pairs a shared tag already links. */
export function possibleRepeats(tasks: Task[], env: NodeJS.ProcessEnv): Repeat[] {
  const tags = (build: string): string[] => tasks.filter((t) => buildOf(t) === build).flatMap((t) => t.corrections ?? []);
  const found = new Map<string, Repeat>();
  tasks.forEach((t, i) => {
    for (const said of corrections(t, env)) {
      const hit = repeatOf(buildOf(t), said, tasks.slice(0, i), env);
      if (hit && !tags(hit.builds[0]).some((tag) => tags(hit.builds[1]).includes(tag))) found.set(hit.builds.join(' '), hit);
    }
  });
  return [...found.values()];
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Reads of one clone's history, with the real objects and none of the clone's own programs. */
function history(repo: string, env: NodeJS.ProcessEnv): (...args: string[]) => string | null {
  assertConfigSafe(['-C', repo], repo, repo, env);
  return (...args) => {
    const r = run('git', ['-C', repo, '--no-replace-objects', ...args], { env });
    return r.error || r.status !== 0 ? null : r.stdout;
  };
}

/** The merged build a commit came from: its recorded merge, or one of the commits it brought in. */
function builder(sha: string, landed: Task[], git: (...args: string[]) => string | null): Task | undefined {
  return (
    landed.find((t) => t.merge?.commit === sha || t.merge?.head === sha) ??
    landed.find((t) => t.baseSha && SHA.test(t.baseSha) && git('merge-base', '--is-ancestor', sha, t.merge!.head) !== null && git('merge-base', '--is-ancestor', sha, t.baseSha) === null)
  );
}

/** Merged builds the default branch later reverted, as git and GitHub word it ("This reverts commit <sha>", "Reverts owner/repo#7"). */
export function revertedBuilds(repo: string, tasks: Task[], env: NodeJS.ProcessEnv): string[] {
  const landed = tasks.filter((t) => t.merge);
  const def = defaultBranch(repo);
  if (!landed.length || !def) return [];
  const git = history(repo, env);
  const ref = git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${def}`) === null ? `refs/heads/${def}` : `refs/remotes/origin/${def}`;
  const log = git('log', '-n', '500', '-i', '-E', '--grep=^This reverts commit [0-9a-f]{40}', '--grep=^Reverts [^ ]*#[0-9]+', '--format=%B', ref) ?? '';
  const ids = new Set<string>();
  for (const [, sha] of log.matchAll(/^This reverts commit ([0-9a-f]{40,64})/gim)) {
    const t = builder(sha as string, landed, git);
    if (t) ids.add(t.id);
  }
  for (const [, slug, number] of log.matchAll(/^Reverts ([\w.-]+\/[\w.-]+)?#(\d+)/gim)) {
    const t = landed.find((x) => (x.merge?.url ?? x.pr ?? '').toLowerCase().endsWith(`${slug ? `/${slug.toLowerCase()}` : ''}/pull/${number}`));
    if (t) ids.add(t.id);
  }
  return [...ids];
}

/** How many of the latest fixes, and of the changed places in each, are traced: a blame per place adds up. */
const MAX_FIXES = 10;
const MAX_PLACES = 60;

/**
 * For each merged fix, the earlier build that wrote most of the lines it changed or removed: where the bug most likely came in. A
 * fix that only adds lines says nothing about that, and neither do lines no build here wrote.
 */
export function fixOrigins(repo: string, tasks: Task[], env: NodeJS.ProcessEnv): { fix: string; from: string }[] {
  const landed = tasks.filter((t) => t.merge);
  const fixes = landed.filter((t) => t.branch?.startsWith('fix/') && SHA.test(t.baseSha ?? '') && SHA.test(t.merge!.head)).slice(-MAX_FIXES);
  if (!fixes.length || landed.length < 2) return [];
  const git = history(repo, env);
  return fixes.flatMap((fix) => {
    const others = landed.filter((t) => t.id !== fix.id);
    const base = git('merge-base', fix.baseSha as string, fix.merge!.head)?.trim();
    const diff = base && git('diff', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, fix.merge!.head, '--');
    if (!base || !diff) return [];
    const lines = new Map<string, number>();
    let file: string | null = null;
    let places = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) file = null;
      else if (file === null && line.startsWith('--- a/')) file = line.slice(6).replace(/\t$/, '');
      const at = file !== null && /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
      const count = at ? Number(at[2] ?? 1) : 0;
      if (!at || !count || ++places > MAX_PLACES) continue;
      const blame = git('blame', '--porcelain', '-L', `${at[1]},+${count}`, base, '--', file as string) ?? '';
      for (const [, sha] of blame.matchAll(/^([0-9a-f]{40,64}) \d+ \d+/gm)) lines.set(sha as string, (lines.get(sha as string) ?? 0) + 1);
    }
    const byBuild = new Map<string, number>();
    for (const [sha, n] of lines) {
      const t = builder(sha, others, git);
      if (t) byBuild.set(t.id, (byBuild.get(t.id) ?? 0) + n);
    }
    const top = [...byBuild].sort((a, b) => b[1] - a[1])[0];
    return top ? [{ fix: fix.id, from: top[0] }] : [];
  });
}

/** A slowdown counts from this many percent, unless the project sets its own limit (mate add --slowdown-limit). */
export const SLOWDOWN_LIMIT = 20;
/** A change of fewer milliseconds than this is measuring noise, whatever its percentage. */
const NOISE_MS = 50;

export interface Latency {
  name: string;
  percent: number;
  slow: boolean;
}

/** The LATENCY lines of a survey report, each judged against the limit. */
export function latencies(report: string, limit = SLOWDOWN_LIMIT): Latency[] {
  return [...report.matchAll(/^LATENCY ([a-z][a-z0-9-]*) ([1-9]\d{0,8}) ([1-9]\d{0,8})$/gm)].map(([, name, before, after]) => {
    const [from, to] = [Number(before), Number(after)];
    const percent = (100 * (to - from)) / from;
    return { name: name as string, percent, slow: percent >= limit && to - from >= NOISE_MS };
  });
}

/** Hours from a task's start to its last done report, for building and for checking. Waiting is in it; tokens and money are not. */
export function timeSpent(tasks: Task[], env: NodeJS.ProcessEnv): { building: number; checking: number } {
  const spent = { building: 0, checking: 0 };
  for (const t of tasks) {
    const done = readStatus(t.id, env).filter((e) => e.state === 'done' && e.at !== null).at(-1)?.at;
    const from = Date.parse(t.createdAt) / 1000;
    if (!done || !(done > from)) continue;
    spent[t.reviewOf || t.role === 'enduser' ? 'checking' : 'building'] += (done - from) / 3600;
  }
  return spent;
}
