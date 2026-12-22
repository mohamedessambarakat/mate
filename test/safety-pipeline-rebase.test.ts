import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codeRoot } from '../src/paths.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, git, idFrom, waitFor } from './helpers.ts';
import { prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

describe('a no-mistakes pipeline rebase moves the PR head off the worktree HEAD', () => {
  const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
  const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
  const URL = 'https://github.com/example/repo/pull/7';
  const DONE = `PR ${URL} checks green`;

  /** A no-mistakes project with an accepted done; the PR's head is whatever the pushed branch holds. */
  async function accepted() {
    const p = prProject({ MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, 'no-mistakes');
    writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
    const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM).out);
    const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
    assert.equal(t.status, 'done', t.summary);
    assert.equal(t.prHead, git(p.bare, 'rev-parse', BRANCH).trim());
    return { p, id, t };
  }

  /** What a pipeline rebase or its CI monitor pushes: a commit on main's tip, force-pushed over the PR branch. A clean rebase keeps the content; a conflict resolved by hand changes a file the crew member wrote. */
  function rebase(p: { dir: string; clone: string }, how: 'clean' | 'conflict' | 'drop'): string {
    git(p.clone, 'fetch', '-q', 'origin');
    const main = git(p.clone, 'rev-parse', 'origin/main').trim();
    const head = git(p.clone, 'rev-parse', `origin/${BRANCH}`).trim();
    let tree = git(p.clone, 'rev-parse', `${head}^{tree}`).trim();
    if (how === 'conflict') {
      const index = join(p.dir, 'rebase.index');
      const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: p.clone, encoding: 'utf8', input, env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
      g(['read-tree', head]);
      const blob = g(['hash-object', '-w', '--stdin'], 'resolved by hand\n');
      g(['update-index', '--add', '--cacheinfo', `100644,${blob},member-output.txt`]);
      tree = g(['write-tree']);
    }
    if (how === 'drop') tree = git(p.clone, 'rev-parse', `${main}^{tree}`).trim(); // a bad rebase that lost the crew member's file
    const sha = git(p.clone, 'commit-tree', tree, '-p', main, '-m', 'rebased').trim();
    git(p.clone, 'push', '-q', '-f', 'origin', `${sha}:refs/heads/${BRANCH}`);
    return sha;
  }

  it('a clean rebase (same content) is accepted by a fresh done and merges; merge named the new head before that', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'clean');
      const old = git(t.worktree as string, 'rev-parse', 'HEAD').trim();
      assert.notEqual(old, live);
      const refused = cli(p.env, ['merge', id]);
      assert.match(refused.err, new RegExp(`its head moved from ${t.prHead} to ${live}.*no-mistakes.*git checkout --detach ${live}`));
      assert.doesNotMatch(refused.err, /axi sync/);
      const again = cli(p.env, ['report', 'done', DONE, '--task', id]);
      assert.equal(again.code, 0, again.err);
      assert.equal(getTask(id, p.env)?.prHead, live);
      reviewed(p.env, id);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.head, live);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a rebase that resolved conflicts is accepted when no-mistakes reports the run that pushed the live head, in either status shape', async () => {
    for (const mode of ['detail', 'table']) {
      const { p, id } = await accepted();
      try {
        const live = rebase(p, 'conflict');
        const run = { FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: mode };
        // A run of another PR, or one whose head is not the live head, proves nothing.
        assert.match(cli({ ...p.env, ...run, FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/8` }, ['report', 'done', DONE, '--task', id]).err, /done refused/, mode);
        const r = cli({ ...p.env, ...run }, ['report', 'done', DONE, '--task', id]);
        assert.equal(r.code, 0, `${mode}: ${r.err}`);
        assert.equal(getTask(id, p.env)?.prHead, live, mode);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('refuses when neither the content nor a pipeline run vouches for the live head; checking out the live head then passes, and merges', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'conflict');
      for (const env of [p.env]) { // status unreadable here: the advice stays (a readable status with no vouching run is the next test)
        const r = cli(env, ['report', 'done', DONE, '--task', id]);
        assert.notEqual(r.code, 0);
        assert.match(r.err, new RegExp(`done refused: .*${live.slice(0, 12)}.*git checkout --detach ${live}`));
        assert.doesNotMatch(r.err, /axi sync/);
      }
      assert.equal(getTask(id, p.env)?.prHead, t.prHead, 'nothing was accepted');
      git(t.worktree as string, 'checkout', '-q', '--detach', live);
      assert.equal(cli(p.env, ['report', 'done', DONE, '--task', id]).code, 0);
      reviewed(p.env, id);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
    } finally {
      cleanup(p.dir);
    }
  });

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
