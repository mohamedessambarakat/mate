import { it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { briefFile, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { pendingMessages } from '../src/steer.ts';
import { cleanup, cli, git, makeHome, makeRepo } from './helpers.ts';
import { assertReviewed } from '../src/reviews.ts';
import { reviewed } from './review-fixture.ts';

it('turns corrections on two builds into a required regression check', () => {
  const { dir, env } = makeHome();
  try {
    const repo = makeRepo(join(dir, 'shop'));
    assert.equal(cli(env, ['add', repo]).code, 0);
    const baseSha = git(repo, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(repo, 'cart.test.js'), 'require("node:assert").equal(100 - 20, 80)');
    mkdirSync(join(repo,'test'));
    writeFileSync(join(repo,'test/README.md'),'docs');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'test: cover cart');
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    for (const id of ['one','two']) {
      saveTask({ id, project:'shop', repo, cwd:repo, baseSha, localDoneHead:head, mode:'local-only', createdAt:id, status:'done' } as Task, env);
      const result = cli(env, ['send', id, '[correction:cart-total] Recheck total']);
      assert.equal(result.code, 0, result.err);
    }
    assert.match(JSON.stringify(pendingMessages('two',env)), /Regression: cart-total/);
    const file = briefFile('two',env);
    mkdirSync(dirname(file), {recursive:true});
    writeFileSync(file,'## mate spec\n- [ ] output');
    reviewed(env,'two');
    const task = requireTask('two',env);
    assert.throws(() => assertReviewed(task,head,env,[],true), /Regression: cart-total/);
    const report = task.verification!;
    report.criteria.push({ criterion:'Regression: cart-total', expected:'80', observed:'failed before and passed after', status:'pass', evidence:'unrelated.test.js' });
    saveTask(task,env);
    assert.throws(() => assertReviewed(task,head,env,[],true), /changed test/);
    report.criteria[1]!.evidence = 'test/README.md';
    saveTask(task,env);
    assert.throws(() => assertReviewed(task,head,env,[],true), /changed test/);
    report.criteria[1]!.evidence = 'cart.test.js';
    saveTask(task,env);
    assertReviewed(task,head,env,[],true);
    assert.match(cli(env,['health','shop']).out,/cart-total x2/);
  } finally { cleanup(dir); }
});
