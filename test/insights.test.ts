import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProjects, validateConfig } from '../src/config.ts';
import { resolveDispatch } from '../src/dispatch.ts';
import { dueReleaseCheck } from '../src/health.ts';
import { latencies, sharedWords } from '../src/insights.ts';
import { home, taskDataDir } from '../src/paths.ts';
import { appendStatus, formatStatusLine } from '../src/status.ts';
import { getTask, listTasks, saveTask, type Task } from '../src/tasks.ts';
import { cleanup, cli, cloneOf, git, makeHome, makeRepo } from './helpers.ts';

function shop() {
  const { dir, env } = makeHome();
  const source = makeRepo(join(dir, 'shop'));
  assert.equal(cli(env, ['add', source]).code, 0);
  return { dir, env, source, clone: cloneOf(env, 'shop'), health: (...args: string[]) => cli(env, ['health', 'shop', ...args]) };
}

const task = (id: string, more: Partial<Task>): Task =>
  ({ id, title: id, project: 'shop', agent: 'fake', cwd: '/none', repo: null, worktree: null, branch: null, baseSha: null, status: 'closed', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', runs: 1, followUps: [], seen: true, ...more }) as Task;

const commit = (repo: string, file: string, text: string, message: string): string => {
  writeFileSync(join(repo, file), text);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD').trim();
};

const merged = (head: string, more: object = {}) => ({ head, at: '2026-01-02T00:00:00.000Z', authority: 'yolo' as const, how: 'squash', ...more });

describe('a review runs on another model than the build', () => {
  const agents = { claude: { member: ['claude', '{prompt}'] }, codex: { member: ['codex', '{prompt}'] } };
  const use = [{ agent: 'claude', model: 'opus' }, { agent: 'claude', model: 'sonnet' }, { agent: 'codex', model: 'gpt' }];
  const on = (list: object[]) => validateConfig({ agents, categories: Object.fromEntries(['simple', 'normal', 'hard', 'premium'].map((c) => [c, { when: 'x', use: list }])) });
  const left = (codex: number) => ({ headroom: (a: string) => (a === 'codex' ? codex : 90), running: () => 0 });

  it('prefers another family, then another model of the same one, then whatever there is', () => {
    const builder = { agent: 'claude', model: 'opus' };
    assert.equal(resolveDispatch({ category: 'hard', builder }, on(use), left(50)).agent, 'codex');
    assert.equal(resolveDispatch({ category: 'hard', builder: { agent: 'codex', model: 'gpt' } }, on(use), left(99)).agent, 'claude');
    assert.equal(resolveDispatch({ category: 'hard', builder }, on(use), left(3)).model, 'sonnet', 'a family nearly out of usage does not take it');
    assert.equal(resolveDispatch({ category: 'hard', builder }, on(use.slice(0, 1)), left(50)).model, 'opus');
  });

  it("leaves the user's own choice and every other task alone", () => {
    const builder = { agent: 'claude', model: 'opus' };
    assert.equal(resolveDispatch({ category: 'hard', builder, agent: 'claude', model: 'opus' }, on(use), left(50)).model, 'opus');
    assert.equal(resolveDispatch({ category: 'hard' }, on(use), left(50)).model, 'opus');
  });

  it('spawn --review applies it and says how independent the reviewer is', () => {
    const { dir, env } = shop();
    try {
      const file = join(home(env), 'config', 'config.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      const other = { ...config.agents.fake };
      const list = [{ agent: 'fake', model: 'one' }, { agent: 'second', model: 'two' }];
      const set = (l: object[]) => writeFileSync(file, JSON.stringify({ ...config, agents: { ...config.agents, second: other }, categories: Object.fromEntries(['simple', 'normal', 'hard', 'premium'].map((c) => [c, { when: 'x', use: l }])) }));
      saveTask(task('built', { status: 'done', cwd: dir, model: 'one' }), env);
      set(list);
      const r = cli(env, ['spawn', '--review', 'built', '--dry-run'], 'Check it');
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /agent: {3}second .*model two/);
      assert.match(r.out, /builder: fake one, another model family/);
      set(list.slice(0, 1));
      assert.match(cli(env, ['spawn', '--review', 'built', '--dry-run'], 'Check it').out, /builder: fake one, the same model family: this review is only as independent/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('repeated corrections without a tag', () => {
  it('needs the problem in common, not the workflow words', () => {
    assert.deepEqual(sharedWords('The discount rounding drops a cent from the cart total', 'Cart total is a cent short: discount rounding'), ['cart', 'cent', 'discount', 'round', 'total']);
    assert.deepEqual(sharedWords('Please rebase the branch on main, run the tests and report done again', 'Rebase the branch on main, fix the failing tests and report done again'), []);
    assert.deepEqual(sharedWords('The discount rounding drops a cent from the cart total', 'The sidebar overlaps the discount banner on small screens'), []);
  });

  it('points at the earlier build when a message is sent and in health, and a tag settles it', () => {
    const { dir, env, health } = shop();
    try {
      for (const id of ['one', 'two', 'three']) saveTask(task(id, { mode: 'direct-PR', status: 'done', createdAt: `2026-01-0${id.length}T00:00:00.000Z` }), env);
      saveTask(task('one-review', { reviewOf: 'one', role: 'reviewer', reviewVerdict: 'fail', summary: 'FAIL - cart total is a cent short after discount rounding', createdAt: '2026-01-04T00:00:00.000Z' }), env);
      const sent = cli(env, ['send', 'two', 'The discount rounding drops a cent from the cart total']);
      assert.match(sent.out, /Reads like a correction on one \(shared: cart, cent, discount, round, total\)\. If it is the same problem: mate health shop tag <slug> one two/);
      assert.doesNotMatch(cli(env, ['send', 'three', 'Move the sidebar toggle to the header']).out, /Reads like/);
      assert.match(health().out, /Possible repeat in one and two|Possible repeat in two and one/);
      assert.match(health().out, /Repeated corrections 0/, 'a guess is never counted as a repeat');
      assert.match(health('tag', 'cart-rounding', 'one', 'nope').err, /Expected builds of this project: nope/);
      assert.equal(getTask('one', env)?.corrections, undefined, 'nothing is tagged when one id is wrong');
      const tagged = health('tag', 'cart-rounding', 'one', 'two').out;
      assert.match(tagged, /cart-rounding x2/);
      assert.doesNotMatch(tagged, /Possible repeat/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('what git history says about merged work', () => {
  it('finds reverts worded by git and by GitHub, and leaves other text alone', () => {
    const { dir, env, clone, health } = shop();
    try {
      const base = git(clone, 'rev-parse', 'HEAD').trim();
      const a = commit(clone, 'a.txt', 'a\n', 'feat: a');
      const b = commit(clone, 'b.txt', 'b\n', 'feat: b');
      const c = commit(clone, 'c.txt', 'c\n', 'feat: c');
      const url = 'https://github.com/example/shop/pull/7';
      saveTask(task('a', { mode: 'direct-PR', baseSha: base, branch: 'feat/a', merge: merged('f'.repeat(40), { commit: a }) }), env);
      saveTask(task('b', { mode: 'direct-PR', baseSha: a, branch: 'feat/b', merge: merged(b, { url }) }), env);
      saveTask(task('c', { mode: 'direct-PR', baseSha: b, branch: 'feat/c', merge: merged(c, { url: 'https://github.com/example/shop/pull/77' }) }), env);
      assert.match(health().out, /Reverts 0 \(0\.0%\)/);
      git(clone, 'revert', '--no-edit', a);
      commit(clone, 'note.txt', 'n\n', 'Revert "feat: b"\n\nReverts example/shop#7');
      commit(clone, 'note.txt', 'm\n', `docs: say how\n\nWe discussed whether this reverts commit ${c} or not`);
      git(clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      assert.match(health().out, /Reverts 2 \(66\.7%\): a, b$/m);
      assert.match(health('revert', 'a').out, /Reverts 2 /, 'a revert recorded by hand is not counted twice');
    } finally {
      cleanup(dir);
    }
  });

  it('traces a fix to the build that wrote the lines it changed, and says nothing when it only adds', () => {
    const { dir, env, clone, health } = shop();
    try {
      const base = git(clone, 'rev-parse', 'HEAD').trim();
      const first = commit(clone, 'total.js', 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'feat: total');
      const second = commit(clone, 'other.js', 'x\n', 'feat: other');
      const fixed = commit(clone, 'total.js', 'const a = 1;\nconst b = 20;\nconst c = 3;\n', 'fix: total');
      const added = commit(clone, 'other.js', 'x\ny\n', 'fix: add');
      const put = (id: string, branch: string, from: string, head: string) => saveTask(task(id, { mode: 'direct-PR', branch, baseSha: from, merge: merged(head) }), env);
      put('total', 'feat/total', base, first);
      put('other', 'feat/other', first, second);
      put('fix-total', 'fix/total', second, fixed);
      put('fix-add', 'fix/add', fixed, added);
      const out = health().out;
      assert.match(out, /^Fix fix-total mostly changed lines from total$/m);
      assert.doesNotMatch(out, /Fix fix-add/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('slowdowns in a release survey', () => {
  it('counts from the limit, and never for a few milliseconds', () => {
    const slow = (line: string, limit?: number) => latencies(line, limit)[0]?.slow;
    assert.equal(slow('LATENCY cart 1000 1200'), true);
    assert.equal(slow('LATENCY cart 1000 1199'), false);
    assert.equal(slow('LATENCY cart 10 30'), false, 'three times slower, but 20 ms');
    assert.equal(slow('LATENCY cart 1000 1100', 10), true);
    assert.equal(slow('LATENCY cart 1000 400'), false);
  });

  it("uses the project's own limit, says how to queue the repair, and refuses one below it", () => {
    const { dir, env, source, health } = shop();
    try {
      writeFileSync(join(home(env), 'data', 'backlog.md'), '');
      saveTask(task('survey', { title: 'Release verification', role: 'enduser', kind: 'survey', status: 'done', baseSha: 'abc' }), env);
      mkdirSync(taskDataDir('survey', env), { recursive: true });
      writeFileSync(join(taskDataDir('survey', env), 'report.md'), 'COVERAGE 1/1\nLATENCY cart 1000 1250\nLATENCY search 1000 1100');
      assert.match(health().out, /cart latency change 25\.0% - over the 20% limit: mate health shop repair survey cart/);
      assert.match(health().out, /search latency change 10\.0%$/m);
      assert.match(health('repair', 'survey', 'search').err, /No confirmed finding or slowdown over the limit/);
      assert.match(cli(env, ['add', source, '--slowdown-limit', '30']).out, /slowdown limit: 30%/);
      assert.match(health().out, /cart latency change 25\.0%$/m);
      assert.match(cli(env, ['add', source, '--slowdown-limit', 'x']).err, /takes a whole number/);
      assert.equal(cli(env, ['add', source, '--slowdown-limit', '0']).code, 0);
      assert.match(health().out, /over the 20% limit/, '0 clears it');
    } finally {
      cleanup(dir);
    }
  });
});

describe('release checks after merges', () => {
  it('starts one survey once enough merged, not while one is open, and counts again after it closes', () => {
    const { dir, env, source } = shop();
    try {
      const due = () => dueReleaseCheck(loadProjects(env)[0]!, env);
      const surveys = () => listTasks(env).filter((t) => t.kind === 'survey');
      const merge = (id: string, at: string) => saveTask(task(id, { mode: 'direct-PR', merge: { ...merged('a'.repeat(40)), at } }), env);
      merge('one', '2026-01-02T00:00:00.000Z');
      merge('two', '2026-01-03T00:00:00.000Z');
      assert.equal(due(), null, 'off unless the project asks for it');
      assert.match(cli(env, ['add', source, '--release-check', '3']).out, /after every 3 merges/);
      assert.equal(due(), null);
      merge('three', '2026-01-04T00:00:00.000Z');
      const landed = cli(env, ['land', 'three']);
      assert.equal(landed.code, 0, landed.err);
      assert.match(landed.out, /release check: 3 merges since the last one, so release-verification started/, 'the merge itself starts it');
      assert.equal(surveys().length, 1);
      assert.equal(surveys()[0]!.role, 'enduser');
      assert.equal(due(), null, 'one at a time');
      saveTask({ ...surveys()[0]!, status: 'closed' }, env);
      assert.equal(due(), null, 'the merges it covered do not count again');
    } finally {
      cleanup(dir);
    }
  });
});

it('health splits the hours between building and checking', () => {
  const { dir, env, health } = shop();
  try {
    const start = Date.parse('2026-01-01T00:00:00.000Z') / 1000;
    saveTask(task('build', { mode: 'direct-PR' }), env);
    saveTask(task('review', { reviewOf: 'build', role: 'reviewer' }), env);
    saveTask(task('open', { mode: 'direct-PR', status: 'running' }), env);
    appendStatus('build', formatStatusLine('done', 'first', { at: start + 3600 }), env);
    appendStatus('build', formatStatusLine('done', 'second', { at: start + 3 * 3600 }), env);
    appendStatus('review', formatStatusLine('done', 'PASS - INTERNAL - ok', { at: start + 3600 }), env);
    assert.match(health().out, /building 3\.0, checking 1\.0 \(25%\)/);
  } finally {
    cleanup(dir);
  }
});
