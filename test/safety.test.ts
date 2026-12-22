import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadProjects } from '../src/config.ts';
import { prWatch } from '../src/merge.ts';
import { renderBrief } from '../src/delivery.ts';
import { parseNmRunState, parseNmStatus } from '../src/nmdaemon.ts';
import { verifyMergeable } from '../src/pr.ts';
import { syncProject } from '../src/sync.ts';
import { getTask, type Task } from '../src/tasks.ts';
import { addOrigin, cleanup, cli, deadPid, ghCalls, git, idFrom, makeHome, makeRepo, releaseHeld, waitFor } from './helpers.ts';
import { seed, prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

describe('crew members cannot reach managing commands by blanking their environment', () => {
  const blanked = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, MATE_TASK: '', CLAUDE_PID: '', CLAUDE_CODE_SESSION_ID: '' });

  it('an empty MATE_TASK still counts as a crew member', () => {
    const { dir, env } = makeHome();
    try {
      const r = cli(blanked(env), ['merge', '7', '--approved', '--allow-red', 'ci']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /running inside a crew member's session: only mate can merge/);
    } finally {
      cleanup(dir);
    }
  });

  it('a process running in a crew member scratch folder, task worktree or the worktree pool is refused with no variables at all', () => {
    const { dir, env } = makeHome();
    try {
      const scratchId = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const scratch = join(env.MATE_HOME as string, 'state', 'scratch', scratchId);
      mkdirSync(scratch, { recursive: true });
      const worktree = join(dir, 'elsewhere', 'wt');
      mkdirSync(worktree, { recursive: true });
      seed(env, '9-leased', { worktree, repo: join(dir, 'repo'), branch: 'fix/x' });
      const slot = join(env.MATE_HOME as string, 'state', 'worktrees', 'slot-1', 'deep');
      mkdirSync(slot, { recursive: true });
      for (const cwd of [scratch, worktree, slot]) {
        const r = cli(env, ['merge', '7', '--approved', '--allow-red', 'ci'], undefined, cwd);
        assert.notEqual(r.code, 0, cwd);
        assert.match(r.err, /running inside (crew member \S+|a crew member's session): only mate can merge/, cwd);
      }
      // The user at a plain terminal elsewhere is never locked out.
      assert.doesNotMatch(cli(env, ['merge', '7', '--approved'], undefined, dir).err, /crew member's session/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('the planning commands (answer, hold, backlog, complete) refuse a blanked environment and a crew member folder too', () => {
    const { dir, env } = makeHome();
    try {
      const scratchId = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Held\nMODE:hold').out);
      const scratch = join(env.MATE_HOME as string, 'state', 'scratch', scratchId);
      mkdirSync(scratch, { recursive: true });
      const asks: [string[], RegExp][] = [
        [['answer', 'item', '--release'], /only mate can record the user's answer/],
        [['hold', 'item', '--reason', 'x'], /only mate can hold work for the user/],
        [['backlog', 'add', 'x'], /only mate can change or read the backlog/],
        [['complete', scratchId, 'other-item'], /you may only run "complete|only mate can complete/],
      ];
      for (const [args, why] of asks) {
        const blank = cli(blanked(env), args);
        assert.notEqual(blank.code, 0, args.join(' '));
        assert.match(blank.err, /running inside (crew member \S+|a crew member's session)/, args.join(' '));
        assert.match(blank.err, why, args.join(' '));
        const folder = cli(env, args, undefined, scratch);
        assert.match(folder.err, /running inside (crew member \S+|a crew member's session)/, `${args.join(' ')} from a crew folder`);
      }
      // A crew member named by its variable keeps the one thing it may do: attest its own empty inventory.
      assert.doesNotMatch(cli({ ...env, MATE_TASK: scratchId }, ['complete', scratchId, '--none']).err, /you may only run/);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });

  it('rotate is a managing command', () => {
    const { dir, env } = makeHome();
    try {
      assert.match(cli({ ...env, MATE_TASK: 'x' }, ['rotate']).err, /only mate can rotate/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('a PR with no check reported is not green', () => {
  it('verifyMergeable refuses an empty rollup unless the project has no CI', () => {
    const view = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: 'a'.repeat(40), headRefName: BRANCH, baseRefName: 'main', baseRefOid: 'b'.repeat(40), statusCheckRollup: [] };
    const none = { names: [], errors: [] };
    assert.match(verifyMergeable(view, none).refusals.join('\n'), /no checks have reported at head a{40}.*--no-ci/);
    assert.deepEqual(verifyMergeable(view, none, { noCi: true }).refusals, []);
  });

  it('merge refuses it, the watcher calls it pending, and a project registered --no-ci merges and wakes as ready', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { statusCheckRollup: [] }));
      const refused = cli(p.env, ['merge', id]);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /no checks have reported at head/);
      assert.match(prWatch(id, p.env).sig, /^pending:/, 'the watcher waits for a check to report');
      assert.equal(getTask(id, p.env)?.merge, undefined);

      assert.equal(cli(p.env, ['add', p.source, '--name', 'repo', '--no-ci']).code, 0);
      assert.equal(loadProjects(p.env)[0]?.noCi, true);
      assert.match(prWatch(id, p.env).sig, /^green:/);
      reviewed(p.env, id);
      const merged = cli(p.env, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
      assert.equal(cli(p.env, ['add', p.source, '--name', 'repo', '--ci', '--no-ci']).code, 1, 'the two flags contradict each other');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('close survives a killed process and a failing tail', () => {
  it('a task left closing by a dead closer is taken over; a live closer, or a reused pid, is told apart', () => {
    const { dir, env } = makeHome();
    try {
      const closing = (id: string, closer?: object) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), ...(closer ? { closer } : {}) } as Partial<Task>);
      closing('1-dead', { pid: deadPid(), started: null, previous: 'done' });
      closing('2-live', { pid: process.pid, started: null, previous: 'done' });
      closing('3-reused', { pid: process.pid, started: 'a start time this process never had', previous: 'blocked' });
      closing('4-old');
      for (const id of ['1-dead', '3-reused', '4-old']) {
        const r = cli(env, ['close', id]);
        assert.equal(r.code, 0, `${id}: ${r.err}`);
        assert.equal(getTask(id, env)?.status, 'closed', id);
      }
      const r = cli(env, ['close', '2-live']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /already closing .*pid \d+/);
      assert.equal(getTask('2-live', env)?.status, 'closing');
    } finally {
      cleanup(dir);
    }
  });

  it('a failing branch delete after the worktree went back to the pool is a warning, and the task no longer points at the slot', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      git(p.clone, 'push', '-q', 'origin', `${BRANCH}:main`); // landed: it is on main as well
      // git cannot lock the branch ref, so deleting it fails once the worktree is back.
      writeFileSync(join(p.clone, '.git', 'refs', 'heads', 'feat', 'write-the-file.lock'), '');
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: could not remove the local branch feat\/write-the-file/);
      const t = getTask(id, p.env)!;
      assert.equal(t.status, 'closed');
      assert.equal(t.worktree, null, 'the returned slot is not recorded as this task\'s worktree');
      assert.equal(t.returnedWorktree, done.worktree, 'the old path is kept for the record');
    } finally {
      cleanup(p.dir);
    }
  });

  it('close keeps a branch whose tip is not landed although the worktree HEAD it tested is', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const pushed = git(p.clone, 'rev-parse', BRANCH).trim();
      // The worktree sits detached at the pushed commit while the branch moved on to a commit nobody has pushed.
      git(done.worktree as string, 'checkout', '-q', '--detach');
      const extra = git(p.clone, 'commit-tree', `${pushed}^{tree}`, '-p', pushed, '-m', 'unpushed work').trim();
      git(p.clone, 'update-ref', `refs/heads/${BRANCH}`, extra);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`Kept the local branch ${BRANCH}: its tip ${extra.slice(0, 12)} has not landed`));
      assert.equal(git(p.clone, 'rev-parse', BRANCH).trim(), extra, 'the unpushed commit is still on its branch');
      assert.equal(getTask(id, p.env)?.committed, undefined, 'only landed work is a commit a later task builds on');
    } finally {
      cleanup(p.dir);
    }
  });

  it('a branch deleted on GitHub no longer counts as a remote branch: close refuses, the work is not landed', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      assert.ok(git(p.clone, 'branch', '-r', '--list', `origin/${BRANCH}`).trim(), 'the clone has the remote-tracking ref');
      git(p.bare, 'branch', '-D', BRANCH); // deleted on the forge, never merged
      const r = cli(p.env, ['close', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /has not landed/);
      assert.equal(getTask(id, p.env)?.status, 'done');
      assert.ok(getTask(id, p.env)?.worktree, 'the worktree stays');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('sync prunes only branches whose work is safe elsewhere', () => {
  it('keeps a gone-upstream branch with unpushed commits, or one an open task owns, and still prunes merged ones', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'repo'));
      const bare = addOrigin(dir, repo);
      const clone = join(dir, 'clone');
      git(dir, 'clone', '-q', bare, clone);
      const commit = (cwd: string, file: string) => {
        writeFileSync(join(cwd, file), `${file}\n`);
        git(cwd, 'add', '.');
        git(cwd, 'commit', '-q', '-m', `add ${file}`);
      };
      /** A branch from main, pushed with its upstream set; back on main afterwards. */
      const pushed = (name: string, file: string) => {
        git(clone, 'checkout', '-q', '-b', name, 'main');
        commit(clone, file);
        git(clone, 'push', '-q', '-u', 'origin', name);
        git(clone, 'checkout', '-q', 'main');
      };
      pushed('feat/unpushed', 'u1.txt');
      git(clone, 'checkout', '-q', 'feat/unpushed');
      commit(clone, 'u2.txt'); // a commit that exists nowhere else
      git(clone, 'checkout', '-q', 'main');
      pushed('feat/ff-merged', 'f.txt');
      pushed('feat/open-task', 'o.txt');
      git(bare, 'update-ref', 'refs/heads/main', git(clone, 'rev-parse', 'feat/ff-merged').trim()); // fast-forward merge on the forge
      pushed('feat/squashed', 's.txt');
      // Someone squash-merges feat/squashed on the forge: main gets its content in a new commit.
      const other = join(dir, 'other');
      git(dir, 'clone', '-q', bare, other);
      git(other, 'merge', '-q', '--squash', 'origin/feat/squashed');
      git(other, 'commit', '-q', '-m', 'feat: squashed');
      git(other, 'push', '-q', 'origin', 'main');
      for (const b of ['feat/unpushed', 'feat/ff-merged', 'feat/open-task', 'feat/squashed']) git(bare, 'branch', '-D', b); // every PR branch is deleted on the forge
      seed(env, '5-open', { status: 'done', repo: clone, branch: 'feat/open-task', worktree: null });

      const out = syncProject({ name: 'p', path: clone, mode: 'direct-PR' }, { env });
      const branches = git(clone, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
      assert.deepEqual(branches, ['feat/open-task', 'feat/unpushed', 'main'], out);
      assert.match(out, /p: pruned feat\/ff-merged/);
      assert.match(out, /p: pruned feat\/squashed/);
      assert.match(out, /p: kept feat\/unpushed: it has commits that are on no remote branch/);
      assert.match(out, /p: kept feat\/open-task: crew member 5-open is still done/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('pr-check records a merge only for the task branch', () => {
  it('refuses a merged PR whose head branch is not the task branch, for a recorded and for a new URL', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      assert.equal((await waitFor(id, p.env, ['done', 'blocked', 'failed'])).status, 'done');
      const head = git(p.clone, 'rev-parse', BRANCH).trim();
      writeFileSync(p.prFile, openPr(head, { state: 'MERGED', headRefName: 'evil/branch' }));
      const r = cli(p.env, ['pr-check', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /head branch is evil\/branch, not this task's branch/);
      assert.equal(getTask(id, p.env)?.merge, undefined, 'no merge was recorded');

      const bare = idFrom(cli(p.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      assert.equal((await waitFor(bare, p.env, ['done', 'blocked', 'failed'])).status, 'blocked');
      const n = cli(p.env, ['pr-check', bare, 'https://github.com/example/repo/pull/7']);
      assert.match(n.err, /head branch is evil\/branch/);
      assert.equal(getTask(bare, p.env)?.pr, undefined, 'the URL was not recorded');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a close taken over never tears out a slot that is no longer the task\'s', () => {
  it('leaves a worktree alone when its checked-out branch is not the task branch, and records it as returned', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      // The first close returned the slot and was killed before it recorded that; the pool leased the slot to another task, now on its own branch.
      git(done.worktree as string, 'checkout', '-q', '-b', 'fix/another-task');
      const dead = deadPid();
      const file = join(p.env.MATE_HOME as string, 'state', 'tasks', id, 'task.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: dead, started: null, previous: 'done' } }));
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: .* is no longer on feat\/write-the-file .*left alone/);
      assert.ok(existsSync(done.worktree as string), 'the other task\'s folder is untouched');
      assert.equal(git(done.worktree as string, 'branch', '--show-current').trim(), 'fix/another-task');
      assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
      const t = getTask(id, p.env)!;
      assert.deepEqual([t.status, t.worktree, t.returnedWorktree], ['closed', null, done.worktree]);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a closer recorded without a start time is taken over once the record is old, not before', () => {
    const { dir, env } = makeHome();
    try {
      const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
      const closing = (id: string, updatedAt: string) => seed(env, id, { status: 'closing', scratch: true, cwd: join(dir, 'scratch', id), updatedAt, closer: { pid: process.pid, started: null, previous: 'done' } } as Partial<Task>);
      closing('1-fresh', hours(0));
      closing('2-old', hours(3));
      assert.match(cli(env, ['close', '1-fresh']).err, /already closing/);
      const r = cli(env, ['close', '2-old']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Took over the close of 2-old/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('parseNmStatus reads only the run\'s own fields', () => {
  it('ignores nested blocks, which carry their own id, branch and head_sha', () => {
    const text = [
      'current_branch: feat/x',
      'run:',
      '  id: "01REAL"',
      '  branch: feat/x',
      '  status: completed',
      '  head_sha: ' + 'a'.repeat(40),
      '  pr: "https://github.com/o/r/pull/1"',
      '  branch_sync:',
      '    id: "01NESTED"',
      '    branch: other',
      '    head_sha: ' + 'b'.repeat(40),
      '    pr: "https://github.com/o/r/pull/2"',
      'outcome: passed',
    ].join('\n');
    assert.deepEqual(parseNmStatus(text), [{ id: '01REAL', branch: 'feat/x', pr: 'https://github.com/o/r/pull/1', headSha: 'a'.repeat(40) }]);
  });
});

describe('the no-mistakes brief tells the crew what to do after a pipeline rebase', () => {
  it('names git checkout --detach, not axi sync', () => {
    const text = renderBrief({ id: '3-x', project: 'web', mode: 'no-mistakes', branch: 'fix/x', clone: '/home/projects/web', intent: 'the ask', spec: 'the spec', dataDir: '/d/3-x', statusFile: '/s/3-x/status', inboxDir: '/s/3-x/inbox' });
    assert.match(text, /rebase[\s\S]*git checkout --detach <pushed sha>/);
    assert.doesNotMatch(text, /axi sync/);
  });
});

describe('a crew member found by its folder reports only its own task', () => {
  it('report --task naming another task is refused when the process runs in a crew folder', () => {
    const { dir, env } = makeHome();
    try {
      const own = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Mine\nMODE:hold').out);
      const other = idFrom(cli(env, ['spawn', '--scratch'], 'Title: Other\nMODE:hold').out);
      const folder = join(env.MATE_HOME as string, 'state', 'scratch', own);
      mkdirSync(folder, { recursive: true });
      const r = cli(env, ['report', 'done', 'x', '--task', other], undefined, folder);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`running inside crew member ${own}: it may report only its own task, not ${other}`));
      assert.notEqual(getTask(other, env)?.status, 'done');
      // Its own task, and the lead outside any crew folder naming a task, still work.
      assert.equal(cli(env, ['report', 'working', 'x', '--task', own], undefined, folder).code, 0);
      assert.equal(cli(env, ['report', 'working', 'x', '--task', other]).code, 0);
    } finally {
      releaseHeld(env);
      cleanup(dir);
    }
  });
});

describe('a taken-over close and a detached worktree', () => {
  it('a branch rebased onto a newer main does not make that main commit this task\'s: a slot detached there is left alone', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const wt = done.worktree as string;
      // main moves on (another task's merge), and the pipeline rebases the branch onto it.
      const main = git(p.clone, 'rev-parse', 'origin/main').trim();
      const newer = git(p.clone, 'commit-tree', `${main}^{tree}`, '-p', main, '-m', 'another task merged').trim();
      git(p.clone, 'push', '-q', 'origin', `${newer}:refs/heads/main`);
      const rebased = git(p.clone, 'commit-tree', `${git(p.clone, 'rev-parse', BRANCH).trim()}^{tree}`, '-p', newer, '-m', 'rebased').trim();
      git(p.clone, 'push', '-q', '-f', 'origin', `${rebased}:refs/heads/${BRANCH}`);
      git(p.clone, 'fetch', '-q', 'origin');
      // The slot went on to another task, which detached at that newer main commit.
      git(wt, 'checkout', '-q', '--detach', newer);
      const file = join(p.env.MATE_HOME as string, 'state', 'tasks', id, 'task.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Warning: .*detached at [0-9a-f]{12}.*not this task's.*The user should check/);
      assert.doesNotMatch(r.out, /--force/);
      assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), newer);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a worktree detached at another branch\'s pushed commit (or on origin/main) is left alone: landed is not the same as this task\'s', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      const wt = done.worktree as string;
      // The slot went to a task whose live PR head is on its own pushed branch, and it detached there.
      const other = git(p.clone, 'commit-tree', `${git(p.clone, 'rev-parse', 'origin/main').trim()}^{tree}`, '-p', git(p.clone, 'rev-parse', 'origin/main').trim(), '-m', 'other task').trim();
      git(p.clone, 'push', '-q', 'origin', `${other}:refs/heads/fix/other-task`);
      for (const at of [other, git(p.clone, 'rev-parse', 'origin/main').trim()]) {
        git(wt, 'checkout', '-q', '--detach', at);
        const file = join(p.env.MATE_HOME as string, 'state', 'tasks', id, 'task.json');
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
        const r = cli(p.env, ['close', id]);
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /Warning: .*detached at [0-9a-f]{12}.*not this task's.*left alone/);
        assert.doesNotMatch(r.out, /treehouse return --force/);
        assert.equal(ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length, 0, 'treehouse return never ran');
        assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), at);
        // reopen the record for the next position
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'done', worktree: wt, closer: undefined, returnedWorktree: undefined }));
      }
    } finally {
      cleanup(p.dir);
    }
  });

  const closingByDeadCloser = (p: { env: NodeJS.ProcessEnv }, id: string) => {
    const file = join(p.env.MATE_HOME as string, 'state', 'tasks', id, 'task.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'closing', closer: { pid: deadPid(), started: null, previous: 'done' } }));
  };
  const returns = (p: { dir: string }) => ghCalls(join(p.dir, 'treehouse.log')).filter((c) => c.args[0] === 'return').length;

  it('a worktree detached at the accepted PR head is still the task\'s and goes back to the pool', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(done.status, 'done', done.summary);
      git(done.worktree as string, 'checkout', '-q', '--detach');
      assert.equal(git(done.worktree as string, 'rev-parse', 'HEAD').trim(), done.prHead);
      closingByDeadCloser(p, id);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.equal(returns(p), 1, 'the slot was returned');
      assert.equal(getTask(id, p.env)?.status, 'closed');
    } finally {
      cleanup(p.dir);
    }
  });

  it('a worktree detached at commits that have not landed is left alone, and the warning does not suggest returning it', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const done = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      const wt = done.worktree as string;
      const head = git(wt, 'rev-parse', 'HEAD').trim();
      git(wt, 'checkout', '-q', '--detach');
      const extra = git(wt, 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'unpushed').trim();
      git(wt, 'checkout', '-q', '--detach', extra);
      closingByDeadCloser(p, id);
      const r = cli(p.env, ['close', id]);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`Warning: .*detached at ${extra.slice(0, 12)}.*not this task's.*The user should check`));
      assert.doesNotMatch(r.out, /treehouse return --force/);
      assert.equal(returns(p), 0);
      assert.equal(git(wt, 'rev-parse', 'HEAD').trim(), extra, 'the commit is untouched');
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('parseNmRunState reads the state of the block with the run\'s own id', () => {
  const steps = (n: number, ...rows: string[]) => [`  steps[${n}]{step,status,findings,duration_ms}:`, ...rows.map((r) => `    ${r},0,1`)];

  it('ignores a nested block\'s fields and reads the steps table', () => {
    const text = [
      'current_branch: feat/x',
      'run:',
      '  id: "01REAL"',
      '  branch: feat/x',
      '  status: running',
      '  head_sha: ' + 'a'.repeat(40),
      ...steps(3, 'intent,completed', 'review,completed', 'ci,running'),
      '  branch_sync:',
      '    id: "01NESTED"',
      '    status: failed',
      '    steps[1]{step,status,findings,duration_ms}:',
      '      review,failed,0,1',
    ].join('\n');
    assert.deepEqual(parseNmRunState(text, '01REAL'), { id: '01REAL', status: 'running', steps: { intent: 'completed', review: 'completed', ci: 'running' } });
    assert.deepEqual(parseNmRunState('run:\n  id: "01R"\n  status: completed\noutcome: passed', '01R'), { id: '01R', status: 'completed', outcome: 'passed', steps: {} });
  });

  it('takes the block whose id is the chosen run, not the first one, with its own outcome; no such block gives null', () => {
    const text = [
      'current_branch: other',
      'other_branch_run:',
      '  id: "01DECOY"',
      '  status: failed',
      ...steps(1, 'review,failed'),
      'outcome: failed',
      'other_branch_run:',
      '  id: "01REAL"',
      '  status: completed',
      ...steps(1, 'review,completed'),
      'outcome: passed',
    ].join('\n');
    assert.deepEqual(parseNmRunState(text, '01REAL'), { id: '01REAL', status: 'completed', outcome: 'passed', steps: { review: 'completed' } });
    assert.deepEqual(parseNmRunState(text, '01DECOY'), { id: '01DECOY', status: 'failed', outcome: 'failed', steps: { review: 'failed' } });
    assert.equal(parseNmRunState(text, '01MISSING'), null);
    assert.equal(parseNmRunState('nothing here', '01REAL'), null);
  });
});
