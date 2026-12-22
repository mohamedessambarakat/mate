import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { correctionKey, withoutInstruction } from './corrections.ts';
import { VALIDATE_MESSAGE } from './delivery.ts';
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
export const sharedWords = (a: string, b: string): string[] => shared(words(a), words(b));

function shared(x: Set<string>, y: Set<string>): string[] {
  const both = [...x].filter((w) => y.has(w)).sort();
  return both.length >= 4 && both.length / Math.min(x.size, y.size) >= 0.5 ? both : [];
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

interface Correction {
  build: string;
  words: Set<string>;
  tag?: string;
}

/** Every pair is compared, so only the latest corrections of a project count. */
const MAX_CORRECTIONS = 300;

/** The corrections of these tasks, oldest first, each read once. What mate itself wrote into a message says nothing about the problem. */
function readCorrections(tasks: Task[], env: NodeJS.ProcessEnv): Correction[] {
  return tasks
    .flatMap((t) => corrections(t, env).map((text) => ({ build: buildOf(t), text: withoutInstruction(text).trim() })))
    .filter((c) => c.text !== VALIDATE_MESSAGE)
    .slice(-MAX_CORRECTIONS)
    .map((c) => {
      const tag = correctionKey(c.text);
      return { build: c.build, words: words(c.text), ...(tag ? { tag } : {}) };
    });
}

export interface Repeat {
  builds: [string, string];
  shared: string[];
  /** The tag one of the two corrections already carries. */
  tag?: string;
}

function repeat(a: Correction, b: Correction): Repeat | null {
  if (a.build === b.build || (a.tag && b.tag)) return null;
  const both = shared(a.words, b.words);
  const tag = a.tag ?? b.tag;
  return both.length ? { builds: [a.build, b.build].sort() as [string, string], shared: both, ...(tag ? { tag } : {}) } : null;
}

/** An earlier correction on another build of the project that reads like `text`, the latest first. */
export function repeatOf(build: string, text: string, tasks: Task[], env: NodeJS.ProcessEnv): Repeat | null {
  if (text.trim() === VALIDATE_MESSAGE) return null;
  const now = { build, words: words(text) };
  for (const before of readCorrections(tasks, env).reverse()) {
    const hit = repeat(before, now);
    if (hit) return hit;
  }
  return null;
}

/** Pairs of builds corrected for what reads like the same problem, leaving out pairs a shared tag already links. */
export function possibleRepeats(tasks: Task[], env: NodeJS.ProcessEnv): Repeat[] {
  const tags = (build: string): string[] => tasks.filter((t) => buildOf(t) === build).flatMap((t) => t.corrections ?? []);
  const found = new Map<string, Repeat>();
  const all = readCorrections(tasks, env);
  all.forEach((later, i) => {
    for (const earlier of all.slice(0, i)) {
      const hit = repeat(earlier, later);
      if (hit && !found.has(hit.builds.join(' '))) found.set(hit.builds.join(' '), hit);
    }
  });
  return [...found.values()].filter((r) => !tags(r.builds[0]).some((tag) => tags(r.builds[1]).includes(tag)));
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

type Git = (...args: string[]) => string | null;

/** All the time one health report gives git. Past it a read counts as unreadable, so a huge history costs seconds, not minutes. */
const HISTORY_MS = 15_000;

/** Reads of one clone's history, with the real objects and none of the clone's own programs. */
function history(repo: string, env: NodeJS.ProcessEnv, budgetMs = HISTORY_MS): Git {
  assertConfigSafe(['-C', repo], repo, repo, env);
  const end = Date.now() + budgetMs;
  return (...args) => {
    const left = end - Date.now();
    if (left <= 0) throw new Error('it is too long to read in time');
    const r = run('git', ['-C', repo, '--no-replace-objects', '-c', 'core.quotePath=false', ...args], { env, timeoutMs: left });
    if (r.error) throw new Error(Date.now() >= end ? 'it is too long to read in time' : r.error.message);
    return r.status !== 0 ? null : r.stdout;
  };
}

/**
 * Which merged build brought a commit in: its recorded merge or, where the merge recorded the default branch's tip from before it,
 * a commit it added on top of that. A build's own start (baseSha) would not do: after a rebase its branch holds other people's commits too.
 */
function builders(landed: Task[], git: Git): (sha: string) => string | undefined {
  const ids = new Map<string, string>();
  for (const t of landed) for (const sha of [t.merge!.commit, t.merge!.head]) if (sha) ids.set(sha, t.id);
  let read = false;
  return (sha) => {
    if (!ids.has(sha) && !read) {
      read = true;
      for (const t of landed) {
        const { base, head } = t.merge!;
        if (!SHA.test(base ?? '') || !SHA.test(head)) continue;
        for (const own of (git('rev-list', '--max-count=500', head, `^${base}`) ?? '').split('\n')) if (own && !ids.has(own)) ids.set(own, t.id);
      }
    }
    return ids.get(sha);
  };
}

/** Merged builds the default branch later reverted, as git and GitHub word it ("This reverts commit <sha>", "Reverts owner/repo#7"). */
function revertedBuilds(def: string, landed: Task[], localOnly: boolean, git: Git, builder: (sha: string) => string | undefined): string[] {
  // A local-only project lands on the clone's own branch; the others land on origin.
  const origin = `refs/remotes/origin/${def}`;
  const ref = localOnly || git('rev-parse', '--verify', '--quiet', origin) === null ? `refs/heads/${def}` : origin;
  const log = git('log', '-n', '500', '-i', '-E', '--grep=^This reverts commit [0-9a-f]{40}', '--grep=^Reverts [^ ]*#[0-9]+', '--format=%B', ref);
  if (log === null) throw new Error(`git could not read ${ref}`);
  const ids = new Set<string>();
  for (const [, sha] of log.matchAll(/^This reverts commit ([0-9a-f]{40,64})/gim)) {
    const id = builder(sha as string);
    if (id) ids.add(id);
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
 * For each merged fix, the earlier build that wrote most of the lines it changed or removed: where the bug most likely came in. Named
 * only when it wrote more than half of them, counting lines no build here wrote; a fix that only adds lines names none.
 */
function fixOrigins(landed: Task[], git: Git, builder: (sha: string) => string | undefined): { fix: string; from: string }[] {
  const fixes = landed.filter((t) => t.branch?.startsWith('fix/') && SHA.test(t.merge!.base ?? '') && SHA.test(t.merge!.head)).slice(-MAX_FIXES);
  return fixes.flatMap((fix) => {
    const base = git('merge-base', fix.merge!.base as string, fix.merge!.head)?.trim();
    const diff = base && git('diff', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, fix.merge!.head, '--');
    if (!base || !diff) return [];
    const byBuild = new Map<string, number>();
    let total = 0;
    let file: string | null = null;
    let places = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('diff --git ')) file = null;
      else if (file === null && line.startsWith('--- a/')) file = line.slice(6).replace(/\t$/, '');
      const at = file !== null && /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
      const count = at ? Number(at[2] ?? 1) : 0;
      if (!at || !count || ++places > MAX_PLACES) continue;
      const blame = git('blame', '--porcelain', '--no-textconv', '-L', `${at[1]},+${count}`, base, '--', file as string) ?? '';
      for (const [, sha] of blame.matchAll(/^([0-9a-f]{40,64}) \d+ \d+/gm)) {
        total++;
        const id = builder(sha as string);
        if (id && id !== fix.id) byBuild.set(id, (byBuild.get(id) ?? 0) + 1);
      }
    }
    const top = [...byBuild].sort((a, b) => b[1] - a[1])[0];
    return top && top[1] * 2 > total ? [{ fix: fix.id, from: top[0] }] : [];
  });
}

/**
 * What the clone's history says about its merged builds. Throws when the reverts cannot be read, or not in time; origins take a git call
 * per changed place, so when only they fail the reverts still count and `missing` says why.
 */
export function readHistory(repo: string, tasks: Task[], localOnly: boolean, env: NodeJS.ProcessEnv, budgetMs?: number): { reverts: string[]; origins: { fix: string; from: string }[]; missing?: string } {
  const landed = tasks.filter((t) => t.merge);
  const def = defaultBranch(repo);
  if (!landed.length || !def) return { reverts: [], origins: [] };
  const git = history(repo, env, budgetMs);
  const builder = builders(landed, git);
  const reverts = revertedBuilds(def, landed, localOnly, git, builder);
  try {
    return { reverts, origins: fixOrigins(landed, git, builder) };
  } catch (err) {
    return { reverts, origins: [], missing: (err as Error).message };
  }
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

/** Hours from a task's start to its last done report: builds, and what checked them (reviews and enduser surveys). Waiting is in it; tokens and money are not. */
export function timeSpent(tasks: Task[], env: NodeJS.ProcessEnv): { building: number; checking: number } {
  const spent = { building: 0, checking: 0 };
  for (const t of tasks) {
    const done = readStatus(t.id, env).filter((e) => e.state === 'done' && e.at !== null).at(-1)?.at;
    const from = Date.parse(t.createdAt) / 1000;
    const checking = t.reviewOf || (t.kind === 'survey' && t.role === 'enduser');
    if (!done || !(done > from) || (!checking && !t.mode)) continue;
    spent[checking ? 'checking' : 'building'] += (done - from) / 3600;
  }
  return spent;
}
