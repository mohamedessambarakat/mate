import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkFeatureEvidence, affectedTests, runAffectedTests, selectTests } from '../src/features.ts';
import { memberPrompt } from '../src/squad.ts';
import { claimTaskDir, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { cli, cleanup, git, makeHome, makeRepo } from './helpers.ts';

it('selects existing focused tests for Mate workflow changes', () => {
  const map = readFileSync(new URL('../docs/FEATURE-MAP.md', import.meta.url), 'utf8');
  const cases = [
    ['src/delivery.ts', 'test/features.test.ts'],
    ['src/evidence.ts', 'test/evidence.test.ts'],
    ['src/turnaround.ts', 'test/timing.test.ts'],
  ] as const;
  for (const [changed, expected] of cases) {
    assert.deepEqual(selectTests(map, [changed]), [expected]);
    assert.ok(existsSync(new URL('../' + expected, import.meta.url)));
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
    saveTask({ id: 'build', mode: 'direct-PR', cwd, worktree: cwd, baseSha: base } as Task, env);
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
