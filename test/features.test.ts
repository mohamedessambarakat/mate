import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkFeatureEvidence, affectedTests, reviewRevision, runAffectedTests, selectTests } from '../src/features.ts';
import { memberPrompt } from '../src/squad.ts';
import { claimTaskDir, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { cli, cleanup, git, makeHome, makeRepo } from './helpers.ts';

it('selects existing focused tests for Mate workflow changes', () => {
  const map = readFileSync(new URL('../docs/FEATURE-MAP.md', import.meta.url), 'utf8');
  const cases = [
    ['src/delivery.ts', ['test/features.test.ts', 'test/screenshots.test.ts']],
    ['src/screenshots.ts', ['test/screenshots.test.ts']],
    ['src/evidence.ts', ['test/evidence.test.ts']],
    ['src/turnaround.ts', ['test/timing.test.ts']],
  ] as const;
  for (const [changed, expected] of cases) {
    assert.deepEqual(selectTests(map, [changed]), expected);
    for (const test of expected) assert.ok(existsSync(new URL('../' + test, import.meta.url)));
  }
  for (const changed of ['src/squad.ts', 'src/landing.ts']) {
    const selected = selectTests(map, [changed]);
    for (const expected of ['test/flow.test.ts', 'test/home.test.ts', 'test/safety-pr.test.ts']) assert.ok(selected.includes(expected), changed + ' selects ' + expected);
  }
  assert.deepEqual(selectTests(map, ['docs/design/2026-12-17-mate-ui-mockup.html']), []);
});

it('selects affected and adjacent tests across commits and untracked files and executes only as crew', () => {
  const { dir, env } = makeHome();
  try {
    const cwd = makeRepo(join(dir, 'repo'));
    const write = (path: string, body: string) => writeFileSync(join(cwd, path), body);
    const featureMap = 'docs/FEATURE-MAP.md';
    mkdirSync(join(cwd, 'docs'));
    assert.deepEqual(affectedTests(cwd), []);
    write(featureMap, '| Feature | Route |\n| --- | --- |\n| Cart | /cart |');
    assert.deepEqual(affectedTests(cwd), []);
    const table = '| Feature | Files | Tests | Related |\n| --- | --- | --- | --- |\n' +
      '| Cart | a.txt | cart.test.js | |\n| Payment | pay/ | pay.test.js | Cart |\n| Help | faq.txt | faq.test.js | |';
    write(featureMap, table);
    write('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
    write('cart.test.js', 'if (!process.env.MATE_TASK) throw Error("missing crew");');
    write('pay.test.js', 'throw Error("payment regression")');
    write('faq.test.js', '');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'baseline');
    const base = git(cwd, 'rev-parse', 'HEAD').trim();
    write('a.txt', 'new');
    git(cwd, 'commit', '-am', 'cart');
    const head = git(cwd, 'rev-parse', 'HEAD').trim();
    const build = { repo: cwd, baseSha: base, verification: { head, risk: 'normal', criteria: [] } } as unknown as Task;
    const record = (test: string) => build.verification!.criteria.push({criterion:'Affected: '+test, status:'pass', evidence:test, expected:'green', observed:'green'});
    record('cart.test.js');
    assert.throws(() => checkFeatureEvidence(build, head, [], env), /Affected: pay.test.js/);
    record('pay.test.js');
    checkFeatureEvidence(build, head, [], env);
    assert.deepEqual(affectedTests(cwd, base), ['cart.test.js', 'pay.test.js']);
    assert.deepEqual(affectedTests(cwd), []);
    write('faq.txt', 'questions');
    assert.deepEqual(affectedTests(cwd), ['faq.test.js']);
    assert.throws(() => runAffectedTests(cwd, base, env), /crew/);
    claimTaskDir('build', env);
    saveTask({ id: 'build', mode: 'direct-PR', cwd, worktree: cwd, baseSha: base, status: 'running', title: 'Build', project: 'repo', agent: 'fake', repo: null, branch: null, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), runs: 1, followUps: [], seen: true } as Task, env);
    const source = 'import {runAffectedTests} from ' + JSON.stringify(new URL('../src/features.ts', import.meta.url).href) +
      '; console.log(runAffectedTests(process.cwd(), ' + JSON.stringify(base) + '))';
    const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd, env: { ...env, MATE_TASK: 'build' }, encoding: 'utf8' });
    const preflight = () => cli({ ...env, MATE_TASK: 'build' }, ['preflight'], '', cwd);
    assert.match(cli(env, ['preflight'], '', cwd).err, /inside your build worktree/);
    assert.match(cli({ ...env, MATE_TASK: 'build' }, ['preflight'], '', dir).err, /inside your build worktree/);
    assert.match(preflight().err, /payment regression/);
    const done = () => cli({ ...env, MATE_TASK:'build' }, ['report','done','PR https://github.com/example/shop/pull/1'], '', cwd);
    assert.match(done().err, /payment regression/);
    assert.match(run().stderr, /payment regression/);
    write('pay.test.js', '');
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pay.test.js/);
    const dirty = preflight();
    assert.equal(dirty.code, 0, dirty.err);
    assert.match(dirty.out, /Passed affected tests: cart.test.js, faq.test.js, pay.test.js/);
    assert.equal(requireTask('build', env).affectedReceipt, undefined, 'a working-copy pass is only feedback');
    git(cwd, 'add', 'faq.txt', 'pay.test.js');
    git(cwd, 'commit', '-qm', 'pass both features');
    const clean = git(cwd, 'rev-parse', 'HEAD').trim();
    const checked = preflight();
    assert.equal(checked.code, 0, checked.err);
    assert.ok(checked.out.includes('Recorded affected test evidence at ' + clean));
    const parent = requireTask('build', env);
    assert.deepEqual(parent.affectedReceipt, { base, head: clean, tests: ['cart.test.js', 'faq.test.js', 'pay.test.js'] });
    const accepted = { ...parent, followUps: [], status: 'done' as const, prHead: clean, summary: 'BUILDER CONCLUSION', verification: { head: clean, risk: 'normal' as const, criteria: [{ criterion: 'cart', expected: 'save', observed: 'RAW OUTPUT', evidence: 'report', status: 'pass' as const }] } };
    saveTask(accepted, env);
    const status = cli(env, ['status', 'build']);
    assert.equal(status.code, 0, status.err);
    assert.ok(status.out.includes('affected tests at ' + clean + ': cart.test.js, faq.test.js, pay.test.js'));
    const reviewCwd = join(dir, 'review');
    git(cwd, 'worktree', 'add', '--detach', reviewCwd, clean);
    const reviewer = { id: 'review', project: 'repo', cwd: reviewCwd, reviewOf: 'build', followUps: [] };
    const prompt = memberPrompt({ ...reviewer, reviewHead: clean } as unknown as Task, 'The original intent and criteria', undefined, undefined, env);
    const comparison = /Pinned comparison in this checkout: `git ([^`]+)`/.exec(prompt)?.[1];
    assert.equal(comparison, '--no-replace-objects diff --no-ext-diff --no-textconv ' + base + ' ' + clean + ' --');
    assert.match(git(reviewCwd, ...comparison!.split(' ')), /\+questions/);
    assert.match(prompt, /mapped Node runner passed these paths.*cart.test.js, faq.test.js, pay.test.js/);
    assert.match(prompt, /independently.*evidence gaps/i);
    assert.doesNotMatch(prompt, /BUILDER CONCLUSION|RAW OUTPUT/);
    const oldPrompt = memberPrompt({ ...reviewer, reviewHead: head } as unknown as Task, 'The original intent and criteria', undefined, undefined, env);
    assert.doesNotMatch(oldPrompt, /mapped Node runner passed these paths/);
    write('pay.test.js', 'throw Error("new failure")');
    assert.match(preflight().err, /new failure/);
    assert.equal(requireTask('build', env).affectedReceipt, undefined);
    write('pay.test.js', '');
    git(cwd, 'rm', '--cached', '-f', 'pay.test.js');
    assert.match(run().stderr, /tracked regular/);
    git(cwd, 'add', 'pay.test.js');
    git(cwd, 'update-index', '--add', '--cacheinfo', '120000,' + git(cwd, 'rev-parse', 'HEAD:pay.test.js').trim() + ',pay.test.js');
    assert.match(run().stderr, /tracked regular/);
    for (const invalid of ['--flag.test.js', '*.test.js', 'spec/[a].test.js']) {
      write(featureMap, table.replace('cart.test.js', invalid));
      assert.throws(() => affectedTests(cwd, base), /test path/);
    }
    write(featureMap, table.replace('cart.test.js', '../outside.test.js'));
    assert.throws(() => affectedTests(cwd, base), /test path/);
    write(featureMap, table.replace('cart.test.js', 'node --test'));
    assert.throws(() => affectedTests(cwd, base), /test path/);
  } finally {
    cleanup(dir);
  }
});

it('compares only the build\'s own changes after a rebase, a merge or no move at all', () => {
  const { dir, env } = makeHome();
  try {
    const cwd = makeRepo(join(dir, 'repo'));
    const commit = (file: string) => {
      writeFileSync(join(cwd, file), file);
      git(cwd, 'add', '.');
      git(cwd, 'commit', '-qm', file);
      return git(cwd, 'rev-parse', 'HEAD').trim();
    };
    const main = git(cwd, 'symbolic-ref', '--short', 'HEAD').trim();
    const start = git(cwd, 'rev-parse', 'HEAD').trim();
    const compared = (head: string) => {
      const { base } = reviewRevision({ repo: cwd, baseSha: start } as Task, head, env);
      return git(cwd, 'diff', '--name-only', base!, head).trim().split(/\r?\n/);
    };
    git(cwd, 'checkout', '-qb', 'build');
    const original = commit('mine.txt');
    git(cwd, 'checkout', '-q', main);
    commit('theirs.txt');
    assert.deepEqual(compared(original), ['mine.txt']);
    git(cwd, 'checkout', '-q', 'build');
    git(cwd, 'merge', '-q', '--no-edit', main);
    assert.deepEqual(compared(git(cwd, 'rev-parse', 'HEAD').trim()), ['mine.txt']);
    git(cwd, 'reset', '-q', '--hard', original);
    git(cwd, 'rebase', '-q', main);
    const rebased = git(cwd, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(compared(rebased), ['mine.txt']);
    git(cwd, 'checkout', '-q', main);
    git(cwd, 'merge', '-q', '--ff-only', 'build');
    // Local-only work lands on the clone's own branch, even when origin's is behind it.
    git(cwd, 'checkout', '-q', main);
    git(cwd, 'reset', '-q', '--hard', `${rebased}~1`);
    git(cwd, 'update-ref', `refs/remotes/origin/${main}`, start);
    const local = reviewRevision({ repo: cwd, baseSha: start, mode: 'local-only' } as Task, rebased, env).base!;
    assert.equal(git(cwd, 'diff', '--name-only', local, rebased).trim(), 'mine.txt');
    git(cwd, 'update-ref', '-d', `refs/remotes/origin/${main}`);
    git(cwd, 'merge', '-q', '--ff-only', 'build');
    assert.equal(reviewRevision({ repo: cwd, baseSha: start } as Task, rebased, env).base, start, 'landed work still has something to compare');
  } finally {
    cleanup(dir);
  }
});

it('reuses a preflight pass for done only at the same clean commit', () => {
  const { dir, env } = makeHome();
  try {
    const cwd = makeRepo(join(dir, 'repo'));
    const log = join(dir, 'runs.log');
    const runs = () => (existsSync(log) ? readFileSync(log, 'utf8').length : 0);
    const start = git(cwd, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs/FEATURE-MAP.md'), '| Feature | Files | Tests | Related |\n| --- | --- | --- | --- |\n| Cart | cart.txt | cart.test.js | |');
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(cwd, 'cart.test.js'), `process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(log)}, 'x');`);
    writeFileSync(join(cwd, 'cart.txt'), 'one');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-qm', 'cart');
    claimTaskDir('build', env);
    saveTask({ id: 'build', mode: 'direct-PR', cwd, worktree: cwd, baseSha: start, status: 'running', title: 'Build', project: 'repo', agent: 'fake', repo: null, branch: null, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), runs: 1, followUps: [], seen: true } as Task, env);
    const crew = { ...env, MATE_TASK: 'build' };
    const done = () => cli(crew, ['report', 'done', 'PR https://github.com/example/shop/pull/1'], '', cwd).out;
    assert.equal(cli(crew, ['preflight'], '', cwd).code, 0);
    assert.equal(runs(), 1);
    assert.match(done(), /Passed affected tests: cart.test.js/);
    assert.equal(runs(), 1, 'the recorded pass stands');
    appendFileSync(join(cwd, 'cart.txt'), 'two');
    done();
    assert.equal(runs(), 2, 'a changed worktree runs again');
    git(cwd, 'commit', '-qam', 'more');
    done();
    assert.equal(runs(), 3, 'a new commit runs again');
    cli(crew, ['preflight'], '', cwd);
    assert.equal(runs(), 4, 'an explicit preflight always runs');
  } finally {
    cleanup(dir);
  }
});
