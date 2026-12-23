import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { assertConfigSafe } from './git.ts';
import { run, runOrThrow } from './proc.ts';
import { defaultBranch } from './projects.ts';
import { mutateTask, requireTask, type Task } from './tasks.ts';

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim());
const values = (cell: string) => cell.split(',').map(s => s.trim().replace(/^`(.*)`$/, '$1')).filter(s => s && s !== '-');
const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const safePath = /^(?:[\w@][\w@.-]*\/)*[\w@][\w@.-]*\/?$/;

export function selectTests(map: string, changed: string[]): string[] {
  const lines = map.split(/\r?\n/);
  const features = new Map<string, { files: string[]; tests: string[]; related: string[] }>();
  for (let i = 0; i < lines.length - 1; i++) {
    const header = cells(lines[i]!).map(s => s.toLowerCase());
    if (!['feature', 'files', 'tests', 'related'].every(name => header.includes(name))) continue;
    if (!cells(lines[i + 1]!).every(cell => /^:?-+:?$/.test(cell))) continue;
    i++;
    while (lines[i + 1]?.includes('|')) {
      const row = cells(lines[++i]!);
      const get = (key: string) => row[header.indexOf(key)] ?? '';
      const name = get('feature').toLowerCase();
      if (!name || features.has(name)) throw new Error('Missing or duplicate feature name in docs/FEATURE-MAP.md');
      const files = values(get('files'));
      const tests = values(get('tests'));
      if (!files.length || files.some(f => !safePath.test(f))) throw new Error('Invalid feature file path in docs/FEATURE-MAP.md');
      if (!tests.length || tests.some(t => !safePath.test(t) || !/\.(?:spec|test)\.[cm]?[jt]s$/.test(t))) {
        throw new Error('Invalid feature test path in docs/FEATURE-MAP.md');
      }
      features.set(name, { files, tests, related: values(get('related').toLowerCase()) });
    }
  }
  const direct = new Set<string>();
  for (const [name, feature] of features) {
    if (feature.related.some(other => !features.has(other))) throw new Error('Unknown related feature in docs/FEATURE-MAP.md');
    if (changed.some(path => feature.tests.includes(path) || feature.files.some(f => f.endsWith('/') ? path.startsWith(f) : path === f))) direct.add(name);
  }
  const selected = new Set(direct);
  for (const [name, feature] of features) {
    for (const other of feature.related) {
      if (direct.has(name)) selected.add(other);
      if (direct.has(other)) selected.add(name);
    }
  }
  return [...new Set([...selected].flatMap(name => features.get(name)!.tests))].sort();
}

function localFile(cwd: string, file: string): string {
  const path = realpathSync(join(cwd, file));
  if (path !== join(realpathSync(cwd), file) || !statSync(path).isFile()) throw new Error('Expected a regular file inside the worktree: ' + file);
  return path;
}

export function affectedTests(cwd: string, baseSha?: string | null): string[] {
  const file = 'docs/FEATURE-MAP.md';
  if (!existsSync(join(cwd, file))) return [];
  const map = readFileSync(localFile(cwd, file), 'utf8');
  if (baseSha && !commitId.test(baseSha)) throw new Error('Expected a full base commit id.');
  assertConfigSafe(['-C', cwd], cwd);
  const git = (...args: string[]) => runOrThrow('git', args, { cwd }).split('\0').filter(Boolean);
  const tracked = git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseSha ?? 'HEAD', '--');
  return selectTests(map, [...tracked, ...git('ls-files', '--others', '--exclude-standard', '-z')]);
}

export interface AffectedReceipt {
  base: string;
  head: string;
  tests: string[];
}

function cleanHead(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const git = (...args: string[]) => runOrThrow('git', ['--no-replace-objects', ...args], { cwd, env });
  if (git('status', '--porcelain', '--untracked-files=all').trim()) return;
  const head = git('rev-parse', '--verify', 'HEAD').trim();
  if (commitId.test(head)) return head;
}

/** The ref a build lands on: the clone's own default branch for a local-only build, else origin's when the clone has it. */
export function landingRef(repo: string, mode: Task['mode'], env: NodeJS.ProcessEnv = process.env): string | null {
  const def = defaultBranch(repo);
  if (!def) return null;
  const remote = `refs/remotes/origin/${def}`;
  return mode !== 'local-only' && run('git', ['--no-replace-objects', '-C', repo, 'show-ref', '--verify', '--quiet', remote], { env }).status === 0 ? remote : `refs/heads/${def}`;
}

/**
 * Where the build's own changes start: its merge base with the default branch once a rebase or merge moved it past the starting
 * commit, so other people's landed work is not reviewed as the build's. A local-only build lands on the clone's own default branch, any other on
 * origin's. The starting commit when that cannot be told.
 */
function comparisonBase({ repo, mode }: Task, start: string, head: string, env: NodeJS.ProcessEnv): string {
  const ref = repo && landingRef(repo, mode, env);
  if (!ref) return start;
  const git = (...args: string[]) => run('git', ['--no-replace-objects', '-C', repo, ...args], { env });
  const found = git('merge-base', ref, head);
  const base = found.stdout.trim();
  // A head already on the default branch is its own merge base, which would leave nothing to compare.
  if (found.status !== 0 || !commitId.test(base) || base === head) return start;
  return git('merge-base', '--is-ancestor', start, base).status === 0 ? base : start;
}

/** Give the reviewer immutable endpoints and matching test paths, without copying test output or a builder's verdict. */
export function reviewRevision(parent: Task | null, head: string, env: NodeJS.ProcessEnv = process.env): { base?: string; tests?: string[] } {
  if (!commitId.test(head)) return {};
  const start = parent?.baseSha;
  if (!start || !commitId.test(start)) return {};
  const receipt = parent.affectedReceipt;
  return {
    base: comparisonBase(parent, start, head, env),
    ...(receipt?.head === head && receipt.base === start && Array.isArray(receipt.tests) ? { tests: receipt.tests.filter(path => safePath.test(path)) } : {}),
  };
}

/** With `reuse`, a recorded pass of the same tests at this same clean commit stands, so they are not run twice. */
export function runAffectedTests(cwd: string, baseSha?: string | null, env: NodeJS.ProcessEnv = process.env, reuse = false): string[] {
  const tests = affectedTests(cwd, baseSha);
  if (!tests.length) return [];
  const task = env.MATE_TASK && requireTask(env.MATE_TASK, env);
  if (!task || !task.mode || !task.worktree || realpathSync(task.worktree) !== realpathSync(cwd) || realpathSync(process.cwd()) !== realpathSync(cwd)) {
    throw new Error('Run mapped tests inside the build crew worktree.');
  }
  const head = baseSha && baseSha === task.baseSha ? cleanHead(cwd, env) : undefined;
  const passed = task.affectedReceipt;
  if (reuse && head && passed?.head === head && passed.base === baseSha && JSON.stringify(passed.tests) === JSON.stringify(tests)) return tests;
  // Invalidate older proof before running again. A failed or interrupted check cannot leave a previous pass available.
  if (passed) mutateTask(task.id, () => ({ affectedReceipt: undefined }), env);
  const pkg = JSON.parse(readFileSync(localFile(cwd, 'package.json'), 'utf8'));
  if (!/^node\s+--test(?:\s|$)/.test(pkg.scripts?.test ?? '')) throw new Error('Mapped tests require a node --test project.');
  const index = runOrThrow('git', ['ls-files', '--stage', '-z', '--', ...tests], { cwd });
  const tracked = new Set(index.split('\0').flatMap(entry => {
    const match = /^100(?:644|755) [a-f0-9]+ 0\t(.+)$/.exec(entry);
    return match ? [match[1]] : [];
  }));
  for (const path of tests) {
    if (!tracked.has(path)) throw new Error('Expected a tracked regular test file: ' + path);
    localFile(cwd, path);
  }
  runOrThrow(process.execPath, ['--test', '--', ...tests], { cwd, env, unset: ['NODE_TEST_CONTEXT'], timeoutMs: 300_000 });
  if (head && baseSha && cleanHead(cwd, env) === head) {
    mutateTask(task.id, current => current.baseSha === baseSha ? { affectedReceipt: { base: baseSha, head, tests } } : null, env);
  }
  return tests;
}

/** Landing reads committed data only. It never invokes a test runner in the lead. */
export function checkFeatureEvidence(build: Task, head: string, paths: string[], env: NodeJS.ProcessEnv) {
  const { repo, baseSha } = build;
  if (!repo) throw new Error('Missing clone for feature verification.');
  assertConfigSafe(['-C', repo], repo, repo, env);
  const git = (...args: string[]) => runOrThrow('git', ['--no-replace-objects', ...args], { cwd: repo, env });
  const file = 'docs/FEATURE-MAP.md';
  if (!git('ls-tree', head, '--', file)) return;
  const map = git('show', head + ':' + file);
  const diff = baseSha ? git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseSha, head, '--').split('\0') : [];
  for (const path of selectTests(map, [...paths, ...diff])) {
    if (!/^100(?:644|755) blob /.test(git('ls-tree', head, '--', path))) throw new Error('Missing tracked feature test: ' + path);
    if (!build.verification?.criteria.some(row => row.criterion === 'Affected: ' + path && row.status === 'pass')) {
      throw new Error('Verify this test on the accepted revision and add a passing criterion: Affected: ' + path);
    }
  }
}
