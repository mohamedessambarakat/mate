import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { taskDataDir } from '../src/paths.ts';
import { saveTask } from '../src/tasks.ts';
import { startBacklog, cleanup, cli, makeHome, makeRepo } from './helpers.ts';

it('tracks recurring failures, reopens failed protections and previews release checks safely', () => {
  const {dir, env} = makeHome();
  try {
    const repo = makeRepo(join(dir, 'shop'));
    const add = cli(env, ['add', repo]);
    assert.equal(add.code, 0, add.err);
    const crew = cli({...env, MATE_TASK: 'crew'}, ['health', 'shop', 'correction', 'cart']);
    assert.notEqual(crew.code, 0);
    assert.match(crew.err, /only mate can health/);
    const run = (...args: string[]) => cli(env, ['health', 'shop', ...args]);
    assert.match(run('correction', 'cart').out, /cart x1 pending/);
    assert.match(run('protect', 'cart', 'cart-test').out, /cart x1 cart-test/);
    assert.match(run('escaped', 'cart').out, /cart x2 pending/);
    assert.match(run().out, /Escaped regressions 1/);
    assert.notEqual(run('repair', 'bogus', 'cart').code, 0);
    assert.notEqual(run('revert', 'bogus').code, 0);
    assert.notEqual(run('correction', '../bad').code, 0);
    startBacklog(env);
    const id = 'survey-abc';
    saveTask({ id, cwd: repo, title: 'Release verification', project: 'shop', role: 'enduser', agent: 'fake',
      kind: 'survey', status: 'done', repo, worktree: null, branch: null, baseSha: 'abc',
      createdAt: '2026-01-01', updatedAt: '2026-01-01', seen: true, runs: 1, followUps: [] }, env);
    const folder = taskDataDir(id, env);
    mkdirSync(folder, {recursive:true});
    writeFileSync(join(folder,'report.md'), 'COVERAGE 1/2\nLATENCY cart 100 125\nCONFIRMED cart\nReproduced with a fake order');
    assert.match(run().out, /COVERAGE 1\/2\ncart latency change 25.0%/);
    assert.notEqual(run('repair', id, 'fake').code, 0);
    assert.match(run('repair', id, 'cart').out, /Queued/);
    assert.match(run('repair', id, 'cart').out, /Already recorded/);
    const preview = run('release', '--dry-run');
    assert.equal(preview.code, 0, preview.err);
    assert.match(preview.out, /FEATURE-MAP/);
  } finally { cleanup(dir); }
});
