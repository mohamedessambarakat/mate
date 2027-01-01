/** Shared by the overlap tests and test/stage-order.ts: a no-mistakes build whose crew member, pipeline and reviewers a test plays by hand. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reportStatus } from '../src/report.ts';
import { pendingMessages, acknowledge } from '../src/steer.ts';
import { getTask, listTasks, mutateTask, type Task } from '../src/tasks.ts';
import { terminalBackend } from '../src/terminal.ts';
import { scan } from '../src/watch.ts';
import { cleanup, cli, git, idFrom, releaseHeld, waitFor } from './helpers.ts';
import { openPr, prProject, seed } from './safety-fixture.ts';
import { fakeNm } from './yolo-fixture.ts';

const PR = 'https://github.com/example/repo/pull/7';
const BRIEF = 'Title: Write the file\n## Intent\nwrite the member output file MODE:hold\n## mate spec\nKeep it to one file.\n- [ ] output\n';

/** Every session is an interactive one that stays open (MODE:hold, which a review's own brief carries over too), so the test reports for it. */
export async function handoffBuild(extra: NodeJS.ProcessEnv = {}, args: string[] = [], before?: (env: NodeJS.ProcessEnv) => void, requestReview = false) {
  const p = prProject({ MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up', MATE_SIGNAL_GRACE_SECS: '0', MATE_PR_POLL_SECS: '9999', ...extra }, 'no-mistakes');
  const { env } = p;
  const file = join(env.MATE_HOME as string, 'config', 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.agents.fake.interactive = true;
  writeFileSync(file, JSON.stringify(config));
  before?.(env);
  writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined, baseRefOid: git(p.clone, 'rev-parse', 'origin/main').trim() }));
  const id = idFrom(cli(env, ['spawn', '--project', 'repo', ...args], BRIEF).out);
  const task = await waitFor(id, env, ['running']);
  const worktree = task.worktree as string;
  const branch = task.branch as string;
  const heartbeat = join(env.MATE_HOME as string, 'state', 'tasks', id, 'heartbeat');
  for (const end = Date.now() + 30_000; !existsSync(heartbeat) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));

  /** From here on there is no memory for another crew member. */
  const noRoom = (): void => {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), memberMb: 100_000 }));
    seed(env, 'busy'); // one crew member may always run, whatever the memory
  };
  const commit = (files: Record<string, string>, message = 'feat: work'): string => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(worktree, name)), { recursive: true });
      writeFileSync(join(worktree, name), text);
    }
    git(worktree, 'add', '-A');
    git(worktree, 'commit', '-q', '-m', message);
    return git(worktree, 'rev-parse', 'HEAD').trim();
  };
  const reviews = (): Task[] => listTasks(env).filter((r) => r.reviewOf === id);
  return {
    ...p,
    id,
    worktree,
    branch,
    commit,
    noRoom,
    reviews,
    build: () => getTask(id, env)!,
    /** The crew member commits and reports its first done. */
    handoff(files: Record<string, string> = { 'src/a.ts': 'export const a = 1;\n' }): string {
      const head = commit(files);
      reportStatus(id, 'done', 'work is ready', {}, env);
      if (requestReview && !reviews().some((r) => r.role === 'reviewer')) {
        const requested = cli(env, ['spawn', '--review', id], '');
        assert.equal(requested.code, 0, requested.err);
      }
      return head;
    },
    /** One look of the watcher: its wake lines. */
    look: (now?: number) => scan(env, now).map((w) => w.reason),
    /** The newest review of a role. */
    review: (role = 'reviewer') => reviews().filter((r) => (r.role ?? 'reviewer') === role).at(-1),
    verdict: (r: Task | undefined, text: string) => {
      assert.ok(r, 'the review exists');
      reportStatus(r.id, 'done', text, {}, env);
    },
    /** The messages waiting for the crew member, which it reads and acknowledges here. */
    inbox: (): string[] =>
      pendingMessages(id, env).map((m) => {
        acknowledge(id, m.name, env);
        mutateTask(id, (cur) => (cur.status === 'done' ? { status: 'running' } : null), env);
        return m.body;
      }),
    /** The pipeline pushes `head` to the PR branch and the crew member reports the green PR. */
    deliver(head: string): void {
      git(p.clone, 'push', '-q', '-f', 'origin', `${head}:refs/heads/${branch}`);
      reportStatus(id, 'done', `PR ${PR} checks green`, {}, { ...env, FAKE_NM_RUN: `${branch}|${PR}` });
    },
    /** A commit the pipeline makes in its own clone: `tree` of the parent unless a file changes. */
    pipelineCommit(parent: string, files: Record<string, string> = {}): string {
      const at = join(p.dir, `nm-${Math.random().toString(36).slice(2, 8)}`);
      git(p.clone, 'worktree', 'add', '-q', '--detach', at, parent);
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(at, name)), { recursive: true });
        writeFileSync(join(at, name), text);
      }
      git(at, 'add', '-A');
      git(at, 'commit', '-q', '--allow-empty', '-m', 'fix: pipeline fix');
      return git(at, 'rev-parse', 'HEAD').trim();
    },
    /** What the pipeline's rebase does after someone else's work landed on main. */
    rebase(head: string, files: Record<string, string> = {}): string {
      const at = join(p.dir, `up-${Math.random().toString(36).slice(2, 8)}`);
      git(p.clone, 'fetch', '-q', 'origin');
      git(p.clone, 'worktree', 'add', '-q', '--detach', at, 'origin/main');
      writeFileSync(join(at, `landed-${Date.now()}.txt`), 'someone else\n');
      git(at, 'add', '-A');
      git(at, 'commit', '-q', '-m', 'landed meanwhile');
      git(at, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
      const main = git(at, 'rev-parse', 'HEAD').trim();
      git(at, 'cherry-pick', head);
      for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
      if (Object.keys(files).length) git(at, 'commit', '-q', '-a', '--amend', '--no-edit');
      writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(readFileSync(p.prFile, 'utf8')), baseRefOid: main }));
      return git(at, 'rev-parse', 'HEAD').trim();
    },
    verify: (head: string) => cli(env, ['verify', id], JSON.stringify({ head, risk: 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'npm test', status: 'pass' }] })),
    merge: (files: string[] = ['src/a.ts'], ...more: string[]) =>
      cli({ ...env, FAKE_NM_RUN: `${branch}|${PR}`, FAKE_GH_PR_FILES: files.map((filename) => JSON.stringify({ filename, status: 'modified' })).join('\n') }, ['merge', id, ...more]),
    end(): void {
      // Closed records first, so no tab that ends starts another one in a folder that is going away.
      const all = listTasks(env);
      for (const t of all) mutateTask(t.id, () => ({ status: 'closed' }), env);
      for (const t of all) if (t.endpoint) terminalBackend(env).close(t.endpoint);
      releaseHeld(env);
      cleanup(p.dir);
    },
  };
}
export type HandoffBuild = Awaited<ReturnType<typeof handoffBuild>>;

/** Same fixture, but a user explicitly requests the optional reviewer. */
export const requestedReviewBuild = (extra: NodeJS.ProcessEnv = {}, args: string[] = [], before?: (env: NodeJS.ProcessEnv) => void) => handoffBuild(extra, args, before, true);
