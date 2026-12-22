import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli } from './helpers.ts';
import { BRANCH, openPr } from './safety-fixture.ts';

import { accepted, rebase, URL, DONE } from './pipeline-rebase-fixture.ts';

describe('a no-mistakes pipeline rebase moves the PR head off the worktree HEAD', () => {
  it('a rebase that dropped one of the crew member\'s files is refused, not taken for a clean rebase', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'drop');
      const r = cli(p.env, ['report', 'done', DONE, '--task', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`done refused: .*${live.slice(0, 12)}.*missing changes from your HEAD.*the user looks`));
      assert.doesNotMatch(r.err, /git checkout --detach/, 'detaching would make a head that lost the crew member\'s work the accepted one');
      const vouched = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: 'table' }, ['report', 'done', DONE, '--task', id]);
      assert.notEqual(vouched.code, 0, 'no-mistakes vouching for that head does not outweigh lost changes');
      assert.match(vouched.err, /missing changes from your HEAD/);
      assert.equal(getTask(id, p.env)?.prHead, t.prHead);
    } finally {
      cleanup(p.dir);
    }
  });

  it('when no-mistakes reports a run that pushed another head, or none, the refusal says something else moved the branch and gives no detach advice; unreadable status keeps the advice', async () => {
    const { p, id } = await accepted();
    try {
      const live = rebase(p, 'conflict');
      const nm = (more: NodeJS.ProcessEnv) => cli({ ...p.env, ...more }, ['report', 'done', DONE, '--task', id]);
      const other = nm({ FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_NESTED: '1' }); // the run's own head_sha is another head; the live one sits in a nested block
      assert.notEqual(other.code, 0);
      assert.match(other.err, /pushed another head.*[Ss]omething other than the pipeline moved the branch.*the user/);
      assert.doesNotMatch(other.err, /git checkout --detach/);
      const none = nm({ FAKE_NM_RUN: `other/branch|${URL}` });
      assert.match(none.err, /reports no run of feat\/write-the-file for this PR.*[Ss]omething other than the pipeline moved the branch/);
      assert.doesNotMatch(none.err, /git checkout --detach/);
      assert.match(nm({}).err, new RegExp(`git checkout --detach ${live}`));
      // merge says the same, from the same reading
      assert.doesNotMatch(cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_NESTED: '1' }, ['merge', id]).err, /git checkout --detach/);
      assert.match(cli(p.env, ['merge', id]).err, new RegExp(`git checkout --detach ${live}`));
    } finally {
      cleanup(p.dir);
    }
  });

  it('a run id that is not a plain token, or starts like an option, is never passed to --run', async () => {
    const { p, id, t } = await accepted();
    try {
      rebase(p, 'conflict');
      for (const [n, runId] of ['01X --abort', '--help', '-x'].entries()) {
        const log = join(p.dir, `nm-${n}.log`);
        const r = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: 'table', FAKE_NM_RUN_ID: runId, FAKE_NM_LOG: log }, ['report', 'done', DONE, '--task', id]);
        assert.notEqual(r.code, 0, runId);
        const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).args as string[]);
        assert.ok(calls.some((a) => a[1] === 'status'), `${runId}: status was read`);
        assert.ok(!calls.some((a) => a.includes('--run')), `${runId}: no --run call was made`);
        assert.equal(getTask(id, p.env)?.prHead, t.prHead);
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('a done whose live head is not what origin has for the branch is refused', async () => {
    const { p, id } = await accepted();
    try {
      // GitHub reports a head the clone's origin/<branch> does not have (a push GitHub has and the fetch did not bring, or the reverse).
      writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: 'e'.repeat(40) }));
      assert.match(cli(p.env, ['report', 'done', DONE, '--task', id]).err, /done refused: GitHub says the head of .* is e{12}, but origin\/feat\/write-the-file is [0-9a-f]{12} in this clone/);
    } finally {
      cleanup(p.dir);
    }
  });
});
