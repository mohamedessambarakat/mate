import { join } from 'node:path';
import { git, landingTip, ownPaths } from './carry.ts';
import { loadProjects } from './config.ts';
import { CHECK_OPENING } from './delivery.ts';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { dataDir, lockPath, stateDir } from './paths.ts';
import { listTasks, type Task } from './tasks.ts';

/**
 * What the user corrected once, kept as a check that later builds of the project must pass:
 *
 *   test, lint   lives in the project, added by the build that fixes the mistake. The project's own suite or CI runs it from then on;
 *                here the gate only notices a build that deletes, skips or changes it.
 *   browser      steps the enduser review follows.
 *   question     something the code review must answer.
 *
 * waiting: `build` has to make it real. active: it holds for every build that changes a file it covers. removed: kept as a record.
 * A test, lint rule or browser check becomes active only with a proof: the independent reviewer saw it fail on the version the user
 * corrected and pass on the fix. The records live in the home (data/checks.json), never in the project.
 */
export const CHECK_KINDS = ['test', 'lint', 'browser', 'question'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export interface Check {
  id: string;
  kind: CheckKind;
  /** What must hold, in one plain sentence. */
  says: string;
  /** Browser: the steps. Else anything the builder or reviewer needs beyond `says`. */
  how?: string;
  /** Repository paths; a folder ends in "/". */
  covers: string[];
  /** The builds where it was wrong. */
  from: string[];
  /** It was wrong in work that had already merged. */
  escaped?: boolean;
  state: 'waiting' | 'active' | 'removed';
  /** The build that must prove it (or, for a question, that was corrected). An active check has one while it is being strengthened. */
  build?: string;
  /** The commit the user corrected; missing when their words were about work not committed yet. */
  corrected?: string;
  /** A test or lint rule: its file and its name in there. */
  at?: { file: string; name: string };
  proof?: { failed: string; passed: string; review: string };
  created: string;
  /** Since when it holds for other builds. */
  since?: string;
  removed?: { at: string; why: string };
  /** Merged builds that answered it, and when one last failed it. */
  asked?: number;
  lastFail?: string;
}

/** A reviewer's word on one check, read from its done line. */
export interface Answer {
  pass: boolean;
  failed?: string;
  passed?: string;
  at?: { file: string; name: string };
}

// ---------- the records ----------

type Store = Record<string, Check[]>;
const storePath = (env: NodeJS.ProcessEnv): string => join(dataDir(env), 'checks.json');

const readStore = (env: NodeJS.ProcessEnv): Store => readJson<Store>(storePath(env), {});

/** A project's checks, removed ones included. A crew member's process only reads: it never writes the records. */
export const loadChecks = (project: string, env: NodeJS.ProcessEnv): Check[] =>
  readStore(env)[project] ?? (env.MATE_TASK === undefined ? changeChecks(project, env, (checks) => checks) : migrate(project, env));

export const liveChecks = (project: string, env: NodeJS.ProcessEnv): Check[] => loadChecks(project, env).filter((c) => c.state !== 'removed');

/** Read-modify-write a project's checks under their lock. */
export function changeChecks<T>(project: string, env: NodeJS.ProcessEnv, fn: (checks: Check[]) => T): T {
  return withLock(lockPath('checks', env), () => {
    const store = readStore(env);
    const checks = store[project] ?? migrate(project, env);
    const out = fn(checks);
    writeJsonAtomic(storePath(env), { ...store, [project]: checks });
    return out;
  });
}

/**
 * The records of the older way (tags on builds and `mate health correction`), once per project. What was still open waits for a build
 * to make it real; what already had a test stays as a removed record, since nobody proved that test here.
 */
function migrate(project: string, env: NodeJS.ProcessEnv): Check[] {
  const old = readJson<{ corrections?: { slug: string; count: number; check?: string }[] }>(join(stateDir(env), 'health', `${project}.json`), {}).corrections ?? [];
  const tasks = listTasks(env).filter((t) => t.project === project);
  const builds = (slug: string): string[] => [...new Set(tasks.filter((t) => t.corrections?.includes(slug)).map((t) => t.reviewOf ?? t.id))];
  const tested = (slug: string): string | undefined => tasks.find((t) => t.merge && t.verification?.criteria.some((c) => c.criterion === `Regression: ${slug}` && c.status === 'pass'))?.id;
  const slugs = new Set([...old.map((c) => c.slug), ...tasks.flatMap((t) => t.corrections ?? []).filter((s) => builds(s).length > 1)]);
  return [...slugs].map((slug): Check => {
    const record = old.find((c) => c.slug === slug);
    const done = record?.check ?? (record ? undefined : tested(slug));
    const at = new Date().toISOString();
    return { id: slug, kind: 'test', says: slug.replaceAll('-', ' '), covers: [], from: builds(slug), created: at, state: done ? 'removed' : 'waiting', ...(done ? { removed: { at, why: `recorded before checks existed, as covered by ${done}` } } : {}) };
  });
}

/** A waiting check whose build is gone, or that never had one: someone must take it over, or it is dropped. */
export function orphans(checks: readonly Check[], env: NodeJS.ProcessEnv): Check[] {
  const waiting = checks.filter((c) => c.state === 'waiting');
  if (!waiting.length) return [];
  const open = new Set(listTasks(env).filter((t) => !t.merge && t.status !== 'closed').map((t) => t.id));
  return waiting.filter((c) => !c.build || !open.has(c.build));
}

// ---------- where a check applies ----------

export const within = (path: string, covers: readonly string[]): boolean => covers.some((c) => (c.endsWith('/') ? path.startsWith(c) : path === c));

const lines = (r: { stdout: string }): string[] => r.stdout.split('\0').filter(Boolean);
const text = (repo: string, commit: string, file: string): string | null => {
  const r = git(repo, ['show', `${commit}:${file}`]);
  return r.status === 0 ? r.stdout : null;
};

/** The paths among `paths` that `commit` does not have. */
export function missingAt(repo: string, commit: string, paths: readonly string[]): string[] {
  if (!paths.length) return [];
  const bare = (p: string): string => p.replace(/\/$/, '');
  const r = git(repo, ['--literal-pathspecs', 'ls-tree', '-z', '--name-only', commit, '--', ...paths.map(bare)]);
  if (r.status !== 0) return [];
  const there = new Set(lines(r));
  return paths.filter((p) => !there.has(bare(p)));
}

/** Where a file or folder that left the branch at `tip` went, by the renames of the commit that removed it. Empty when it was not moved. */
function movedTo(repo: string, tip: string, path: string, hops = 5): string[] {
  const last = git(repo, ['--literal-pathspecs', 'log', '-1', '--format=%H', tip, '--', path.replace(/\/$/, '')]).stdout.trim();
  if (!last || !hops) return [];
  const names = lines(git(repo, ['diff-tree', '-r', '-M', '-z', '--name-status', `${last}^`, last]));
  const moved = new Set<string>();
  for (let i = 0; i < names.length; ) {
    if (!/^[RC]\d*$/.test(names[i]!)) {
      i += 2;
      continue;
    }
    const [from, to] = [names[i + 1]!, names[i + 2]!];
    i += 3;
    if (from === path) moved.add(to);
    else if (path.endsWith('/') && from.startsWith(path)) {
      // The folder itself moved when the file kept its place in it; else only the file's new path is known.
      const rest = from.slice(path.length);
      moved.add(to.endsWith(`/${rest}`) ? to.slice(0, -rest.length) : to);
    }
  }
  const now = [...moved];
  const gone = missingAt(repo, tip, now);
  return [...now.filter((p) => !gone.includes(p)), ...gone.flatMap((p) => movedTo(repo, tip, p, hops - 1))];
}

/**
 * The active checks as the landing branch is at `tip`: a covered file or folder, or a test's own file, that moved is followed. `lost`
 * names what cannot be found any more, which is reported, never skipped in silence.
 */
export function followPaths(repo: string, tip: string, checks: readonly Check[]): { checks: Check[]; lost: { id: string; path: string }[] } {
  const active = checks.filter((c) => c.state === 'active');
  const gone = new Set(missingAt(repo, tip, [...new Set(active.flatMap((c) => [...c.covers, ...(c.at ? [c.at.file] : [])]))]));
  const lost: { id: string; path: string }[] = [];
  if (!gone.size) return { checks: [...checks], lost };
  const follow = (id: string, path: string): string[] => {
    if (!gone.has(path)) return [path];
    const now = movedTo(repo, tip, path);
    if (!now.length) lost.push({ id, path });
    return now.length ? now : [path];
  };
  return {
    checks: checks.map((c) => {
      if (c.state !== 'active') return c;
      return { ...c, covers: [...new Set(c.covers.flatMap((p) => follow(c.id, p)))], ...(c.at ? { at: { ...c.at, file: follow(c.id, c.at.file)[0]! } } : {}) };
    }),
    lost,
  };
}

const TEST_FILE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+(?:\.test|\.spec|\.e2e|\.cy|_test|_spec|Tests?)\.(?:[cm]?[jt]sx?|go|py|rb|java|kt|php|cs|swift|dart|rs|exs)|(?:tests?|__tests__|spec|e2e)\/(?:[^/]+\/)*[^/]+\.(?:[cm]?[jt]sx?|py|rb|rs|php|sh))$/;
/** Files that decide which tests and rules run at all. */
const SUITE_FILE = /(?:^|\/)(?:(?:vitest|vite|jest|playwright|karma|cypress|eslint|biome|stylelint|oxlint)[^/]*\.(?:[cm]?[jt]s|jsonc?|ya?ml)|\.(?:mocharc|eslintrc|eslintignore|stylelintrc|oxlintrc)[^/]*|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|conftest\.py|phpunit\.xml[^/]*|\.golangci\.ya?ml|\.?ruff\.toml|\.rubocop\.yml|\.gitlab-ci\.yml)$|^\.github\/workflows\//;
const SUITE_KEYS = ['scripts', 'jest', 'vitest', 'mocha', 'ava', 'eslintConfig', 'eslintIgnore'];

/** The first file of the change that may decide what runs; package.json only when the parts that do so differ. */
function suiteChange(repo: string, base: string, head: string, paths: readonly string[]): string | undefined {
  const parts = (commit: string, file: string): string => {
    try {
      const pkg = JSON.parse(text(repo, commit, file) ?? '{}') as Record<string, unknown>;
      return JSON.stringify(SUITE_KEYS.map((k) => pkg[k]));
    } catch {
      return commit;
    }
  };
  return paths.find((p) => SUITE_FILE.test(p) || (/(?:^|\/)package\.json$/.test(p) && parts(base, p) !== parts(head, p)));
}

const SKIP = /\.(?:skip|todo|fixme)\b|\bx(?:it|test|describe)\s*\(|\bt\.Skip|\bskip\s*:\s*(?:true|['"`])|\bmark\.(?:skip|xfail)/;
const SKIP_ABOVE = /^\s*(?:@(?:Disabled|Ignore|unittest\.skip|pytest\.mark\.(?:skip|xfail))|#\[ignore)/;

/** Whether every place that names the test or rule is switched off. */
function switchedOff(c: Check, body: string): boolean {
  const all = body.split(/\r?\n/);
  const named = all.flatMap((line, i) => (line.includes(c.at!.name) ? [i] : []));
  const off = (i: number): boolean =>
    c.kind === 'lint' ? /:\s*\[?\s*(?:['"]off['"]|0\b)/.test(all[i]!.slice(all[i]!.indexOf(c.at!.name))) : SKIP.test(all[i]!) || SKIP_ABOVE.test(all[i - 1] ?? '') || SKIP_ABOVE.test(all[i - 2] ?? '');
  return named.length > 0 && named.every(off);
}

/** The file that holds the test or rule at `commit`: its own, or the only other one that names it. */
function locate(repo: string, commit: string, c: Check): string | undefined {
  if (text(repo, commit, c.at!.file)?.includes(c.at!.name)) return c.at!.file;
  const r = git(repo, ['grep', '-l', '-z', '-F', '-e', c.at!.name, commit, '--']);
  const found = lines(r).map((l) => l.slice(commit.length + 1)).filter((f) => (c.kind === 'test' ? TEST_FILE.test(f) : SUITE_FILE.test(f)));
  return found.length === 1 ? found[0] : undefined;
}

const SUPPRESSION = /(?:eslint|biome|stylelint|oxlint|rubocop|pylint|golangci|swiftlint|ktlint)[-:]?(?:disable|ignore|lint)|\bnoqa\b|\bnolint\b|\ballow\(/;
/** Whether the change adds comments that switch lint rules off in files the check covers. */
function moreSuppressed(repo: string, base: string, head: string, files: readonly string[]): boolean {
  const count = (commit: string): number => files.reduce((n, f) => n + (text(repo, commit, f) ?? '').split('\n').filter((l) => SUPPRESSION.test(l)).length, 0);
  return files.length > 0 && count(head) > count(base);
}

export type CheckRole = 'reviewer' | 'enduser';

/** A check one review of a build must answer. */
export interface Owed {
  check: Check;
  role: CheckRole;
  /** The build's own check: the review proves it, by seeing it fail and pass. */
  prove?: boolean;
  /** The build this correction was about, so no earlier review can have covered it. */
  mine?: boolean;
  /** Why a check the suite runs is asked about at all. */
  why?: string;
}

const NONE = { owed: [] as Owed[], broken: [] as string[], lost: [] as { id: string; path: string }[] };

/**
 * What the reviews of `t` at `head` must answer, and the checks the build itself removed or switched off (`broken`). A project with
 * no live check costs one file read. When git cannot say what the build changes, every check applies.
 */
export function owedChecks(t: Task, head: string, env: NodeJS.ProcessEnv, tip: string | null = null): typeof NONE {
  const live = t.mode ? liveChecks(t.project, env) : [];
  if (!live.length) return NONE;
  const repo = t.repo as string;
  const at = tip ?? landingTip(t);
  const own = ownPaths(t, head, at);
  const { checks: now, lost } = own && at ? followPaths(repo, at, live) : { checks: live, lost: [] };
  const noCi = t.mode === 'local-only' || (t.mode === 'direct-PR' && loadProjects(env).find((p) => p.name === t.project)?.noCi === true);
  const owed: Owed[] = [];
  const broken: string[] = [];
  let suite: string | undefined | null = null;
  now.forEach((check, i) => {
    const role: CheckRole = check.kind === 'browser' ? 'enduser' : 'reviewer';
    const mine = check.build === t.id;
    if (mine && check.kind !== 'question') {
      owed.push({ check, role, prove: true, mine });
      return;
    }
    if (check.state !== 'active') return;
    // The old place counts too: the build may be the one that moves it, or have started before the move.
    const hits = own ? own.paths.filter((p) => within(p, [...check.covers, ...live[i]!.covers])) : null;
    const applies = mine || !hits || hits.length > 0;
    if (check.kind === 'question' || check.kind === 'browser') {
      if (applies) owed.push({ check, role, ...(mine ? { mine } : {}) });
      return;
    }
    const files = [check.at!.file, live[i]!.at!.file];
    let why: string | undefined;
    if (!own) why = 'git could not say what this build changes';
    else if (own.paths.some((p) => files.includes(p))) {
      const before = files.map((f) => text(repo, own.base, f)).find((b) => b?.includes(check.at!.name));
      const file = before && locate(repo, head, check);
      if (before && !file) broken.push(`${check.id} ("${check.says}"): "${check.at!.name}" is no longer in ${check.at!.file}, nor in one other file`);
      else if (before && file && switchedOff(check, text(repo, head, file)!) && !switchedOff(check, before)) broken.push(`${check.id} ("${check.says}"): "${check.at!.name}" is switched off in ${file}`);
      else if (before) why = `this build changes ${files.find((f) => own.paths.includes(f))}${file !== check.at!.file ? ` and moves it to ${file}` : ''}`;
    }
    if (!why && own) {
      suite = suite === null ? suiteChange(repo, own.base, head, own.paths) : suite;
      if (suite) why = `this build changes ${suite}, which decides what runs`;
      else if (check.kind === 'lint' && moreSuppressed(repo, own.base, head, hits!)) why = 'this build adds comments that switch lint rules off in files it covers';
      else if (applies && !text(repo, head, check.at!.file)?.includes(check.at!.name)) why = 'this build started before it was added, so nothing has run it here (take it from the default branch)';
      else if (noCi && applies) why = 'no CI runs it for this project';
    }
    if (why) owed.push({ check, role, why });
  });
  return { owed, broken, lost };
}

/** A check added once a build's reviews had begun holds for the next build: asking again would restart them each time one is added. */
export const tooLate = (o: Owed, review: Task | undefined): boolean => !o.mine && Boolean(review && o.check.since && o.check.since > review.createdAt);

// ---------- what a review is asked, and what it answers ----------

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function askText({ check: c, prove, why }: Owed, head: string): string {
  const how = c.how ? ` ${c.how}` : '';
  const plain = `Answer [check:${c.id} pass] or [check:${c.id} fail].`;
  if (!prove) {
    if (c.kind === 'question') return `- ${c.id} (question): ${c.says}${how} ${plain}`;
    if (c.kind === 'browser') return `- ${c.id} (in the browser): ${c.says} Steps: ${c.how} ${plain}`;
    return `- ${c.id} (${c.kind === 'test' ? 'test' : 'lint rule'} "${c.at!.name}" in ${c.at!.file}): ${c.says}${how} You are asked because ${why}. Run it at ${head}, and confirm that it still runs with the project's normal command and is as strict as before. ${plain}`;
  }
  const wrong = c.corrected ? `commit ${c.corrected}, the version the user corrected` : `the commit of this build that still has the mistake (an ancestor of ${head}; name it)`;
  const copies = 'Work in copies outside this checkout (for example from `git archive <commit>`), and trust neither the builder\'s word nor its output.';
  if (c.kind === 'browser') return `- ${c.id} (new, in the browser): ${c.says} Steps: ${c.how} Follow them yourself on ${wrong}, where they must fail for this reason, and on ${head}, where they must pass. ${copies} Answer [check:${c.id} failed <that commit> passed ${head}]. If they do not fail there, or do not pass here, the verdict is FAIL.`;
  return `- ${c.id} (new ${c.kind === 'test' ? 'test' : 'lint rule'}): ${c.says}${how} This build must add it. Run it yourself on ${wrong}, with only the ${c.kind === 'test' ? 'test file' : 'rule'} from ${head} added: it must fail, for this reason. Then on ${head}: it must pass. ${copies} Confirm that the project's normal ${c.kind === 'test' ? 'test' : 'lint'} command runs it. Answer [check:${c.id} failed <that commit> passed ${head} at <file> :: <${c.kind === 'test' ? 'test name as written in the file' : 'rule name'}>]. If it is missing, does not fail there, or fails for another reason, the verdict is FAIL.`;
}

/** The part of a review's brief that names its checks. */
export function askSection(owed: readonly Owed[], head: string): string {
  if (!owed.length) return '';
  return `## Checks from the user's earlier corrections\n\nPut one answer for each in your done line, after the evidence, exactly in the form shown. A PASS that leaves one out is refused, and a failed one makes the verdict FAIL.\n\n${owed.map((o) => askText(o, head)).join('\n')}`;
}

/** What the build is told that must make a check real. */
export function makeText(c: Check): string {
  const fix = c.corrected
    ? `The version the user corrected is commit ${c.corrected}. Keep that commit as it is: add your fix as a new commit on top.`
    : 'Before you fix anything, commit your work as it is now: that commit is the version the user corrected, and the check has to fail on it.';
  const kind = {
    test: `Add an automated test to the project's normal suite that catches it. Run it on the corrected version (it must fail, for this reason) and on your fix (it must pass).`,
    lint: `Add a rule to the linter the project already has. Run it on the corrected version (it must fail there) and on your fix (it must pass). Never add a linter: if the one here cannot express this, report needs-decision.`,
    browser: `Nothing to write for it: a reviewer follows these steps on both versions. ${c.how ?? ''}`,
    question: '',
  }[c.kind];
  return `${CHECK_OPENING}"${c.id}": ${c.says}${c.kind !== 'browser' && c.how ? ` ${c.how}` : ''}\n${fix}\n${kind}${c.kind === 'browser' ? '' : ' Name its file, its name and both results when you report done.'}\nAn independent reviewer repeats both runs, and the build cannot merge without it. You cannot change or drop a check: if it is wrong, report needs-decision.`;
}

/** The checks a build has to make real, for its prompt. */
export const ownChecks = (t: Task, env: NodeJS.ProcessEnv): Check[] => (t.mode ? liveChecks(t.project, env).filter((c) => c.build === t.id && c.kind !== 'question') : []);

const ANSWER = /\[check:([a-z0-9][a-z0-9-]{0,63}) (?:(pass|fail)|failed ([0-9a-f]{7,64}) passed ([0-9a-f]{7,64})(?: at ([^\]]+?) :: ([^\]]+?))?)\s*\]/g;

export function parseAnswers(note: string): Record<string, Answer> {
  const out: Record<string, Answer> = {};
  for (const [, id, word, failed, passed, file, name] of note.matchAll(ANSWER)) {
    const pass = word !== 'fail' && out[id!]?.pass !== false;
    out[id!] = { pass, ...(failed && passed ? { failed, passed } : {}), ...(file && name ? { at: { file: file.trim(), name: name.trim() } } : {}) };
  }
  return out;
}

/** Why an answer does not prove a new check of build `t` at the reviewed commit, or null. Nothing but git is trusted here. */
export function proofProblem(t: Task, c: Check, a: Answer | undefined, reviewed: string): string | null {
  if (!a?.failed || !a.passed) return 'it has no proof: name the commit it failed on and the commit it passed on';
  if (!SHA.test(reviewed) || !reviewed.startsWith(a.passed)) return `it passed on ${a.passed.slice(0, 12)}, which is not the reviewed commit ${reviewed.slice(0, 12)}`;
  if (a.failed.startsWith(a.passed) || a.passed.startsWith(a.failed)) return 'it names one commit for both';
  if (c.corrected) {
    if (!c.corrected.startsWith(a.failed)) return `it failed on ${a.failed.slice(0, 12)}, but the user corrected ${c.corrected.slice(0, 12)}`;
  } else {
    const failed = git(t.repo as string, ['rev-parse', '--verify', '--quiet', `${a.failed}^{commit}`]).stdout.trim();
    const before = failed && failed !== reviewed && git(t.repo as string, ['merge-base', '--is-ancestor', failed, reviewed]).status === 0;
    if (!before || (t.baseSha && git(t.repo as string, ['merge-base', '--is-ancestor', t.baseSha, failed]).status !== 0)) return `it failed on ${a.failed.slice(0, 12)}, which is not an earlier commit of this build`;
  }
  if (c.kind !== 'test' && c.kind !== 'lint') return null;
  if (!a.at) return 'its answer does not say where it is: at <file> :: <name>';
  const own = ownPaths(t, reviewed);
  if (!own?.paths.includes(a.at.file)) return `${a.at.file} is not a file this build adds or changes`;
  if (c.kind === 'test' && !TEST_FILE.test(a.at.file)) return `${a.at.file} is not named like a test file`;
  const body = text(t.repo as string, reviewed, a.at.file);
  if (!body?.includes(a.at.name)) return `"${a.at.name}" is not in ${a.at.file} at ${reviewed.slice(0, 12)}`;
  return switchedOff({ ...c, at: a.at }, body) ? `"${a.at.name}" is switched off in ${a.at.file}` : null;
}

/**
 * A review's done line, held against what it was asked. Returns its answers, or throws what the reviewer has to correct. A check the
 * user dropped meanwhile needs no answer.
 */
export function takeAnswers(review: Task, build: Task, note: string, env: NodeJS.ProcessEnv): Record<string, Answer> {
  const answers = parseAnswers(note);
  if (!review.asks?.length || !/^PASS\b/.test(note)) return answers;
  const live = liveChecks(build.project, env).filter((c) => review.asks!.includes(c.id));
  const missing = live.filter((c) => !answers[c.id]).map((c) => c.id);
  if (missing.length) throw new Error(`done refused: your brief asks about ${missing.join(', ')}, and your verdict has no answer. Add [check:${missing[0]} ...] in the form the brief shows, then report done again.`);
  const failed = live.filter((c) => !answers[c.id]!.pass).map((c) => c.id);
  if (failed.length) throw new Error(`done refused: ${failed.join(', ')} failed, so the verdict is FAIL - <findings>.`);
  for (const c of live) {
    const why = c.build === build.id && c.kind !== 'question' ? proofProblem(build, c, answers[c.id], review.reviewHead as string) : null;
    if (why) throw new Error(`done refused: ${c.id} is not proven: ${why}. Report done again with the proof, or FAIL when there is none.`);
  }
  return answers;
}

// ---------- the merge ----------

/** What the reviews that count for `head` still owe. `why` refuses the landing; `notes` are worth a line in its output. */
export function openChecks(t: Task, owes: typeof NONE, reviews: Partial<Record<CheckRole, Task>>): { why: string | null; notes: string[] } {
  const notes = owes.lost.map((l) => `check ${l.id}: ${l.path} is gone from the project, so the check no longer watches it. Tell the user, and point it at the right place or drop it.`);
  if (owes.broken.length) return { notes, why: `this build takes away what the user asked to keep:\n${owes.broken.map((b) => `  - ${b}`).join('\n')}\nHave it put back. Only the user can drop a check (mate checks ${t.project} drop <id>).` };
  const open: string[] = [];
  const roles = new Set<CheckRole>();
  for (const o of owes.owed) {
    const review = reviews[o.role];
    if (tooLate(o, review ?? reviews.reviewer ?? reviews.enduser)) {
      notes.push(`check ${o.check.id} was added after this build's reviews began, so they did not answer it; it holds from the next build on.`);
      continue;
    }
    const answer = review?.answers?.[o.check.id];
    const why = !review ? `no ${o.role} review yet` : !answer ? `${review.id} did not answer it` : !answer.pass ? `${review.id} says it fails` : o.prove ? proofProblem(t, o.check, answer, review.reviewHead as string) : null;
    if (!why) continue;
    open.push(`  - ${o.check.id} ("${o.check.says}"): ${why}`);
    roles.add(o.role);
  }
  const again = [...roles].map((r) => `mate spawn --review ${t.id}${r === 'enduser' ? ' --role enduser' : ''}`).join(' and ');
  return { notes, why: open.length ? `checks from the user's earlier corrections are open:\n${open.join('\n')}\nA new review of the accepted commit is asked for them: ${again}` : null };
}

/**
 * After a build merged: its own checks become active with the proof its reviews gave, the others remember that they were asked, and
 * paths that moved are followed. `relied` holds the reviews the merge counted on. Returns lines to show.
 */
export function settleChecks(t: Task, head: string, relied: readonly Task[], env: NodeJS.ProcessEnv): string[] {
  if (!liveChecks(t.project, env).length) return [];
  const out: string[] = [];
  const at = new Date().toISOString();
  const reviews = listTasks(env).filter((r) => r.reviewOf === t.id && r.answers);
  changeChecks(t.project, env, (checks) => {
    const tip = landingTip(t);
    if (t.repo && tip) followPaths(t.repo, tip, checks).checks.forEach((c, i) => Object.assign(checks[i]!, c));
    for (const c of checks.filter((x) => x.state !== 'removed')) {
      const answers = reviews.flatMap((r) => (r.answers![c.id] ? [r.answers![c.id]!] : []));
      if (answers.length && c.state === 'active') c.asked = (c.asked ?? 0) + 1;
      if (answers.some((a) => !a.pass)) c.lastFail = at;
      if (c.build === t.id) {
        delete c.build;
        if (c.kind === 'question') continue;
        const by = relied.find((r) => r.answers?.[c.id]?.pass && r.answers[c.id]!.failed);
        const answer = by?.answers![c.id];
        if (by && answer) {
          Object.assign(c, { state: 'active', since: at, proof: { failed: c.corrected ?? answer.failed, passed: by.reviewHead, review: by.id }, ...(answer.at ? { at: answer.at } : {}) });
          out.push(`check ${c.id} is active: "${c.says}"`);
        } else out.push(`check ${c.id} was never proven, and ${t.id} merged without it: give it to a build that makes it (mate checks ${t.project} add --same-as ${c.id} --build <id>), or drop it.`);
        delete c.corrected;
      } else if (answers.length && c.at && t.repo && SHA.test(head)) {
        // This build changed the test's file: it may have moved the test to another one.
        c.at.file = locate(t.repo, head, c) ?? c.at.file;
      }
    }
  });
  return out;
}
