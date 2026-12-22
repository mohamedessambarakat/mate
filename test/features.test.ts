import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { checkFeatureEvidence, affectedTests, runAffectedTests } from '../src/features.ts';
import { claimTaskDir, saveTask, type Task } from '../src/tasks.ts';
import { cli, cleanup, git, makeHome, makeRepo } from './helpers.ts';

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
    const done = () => cli({ ...env, MATE_TASK:'build' }, ['report','done','PR https://github.com/example/shop/pull/1'], '', cwd);
    assert.match(done().err, /payment regression/);
    assert.match(run().stderr, /payment regression/);
    write('pay.test.js', '');
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pay.test.js/);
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
