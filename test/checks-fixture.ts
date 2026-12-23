/** A local-only shop with one real test and a linter, whose builds and reviews a test plays by hand. No agent runs. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addCheck, checksText, dropCheck, type AddInput } from '../src/check-commands.ts';
import { loadChecks, owedChecks, type Check } from '../src/checks.ts';
import { acceptDone } from '../src/landing.ts';
import { mergeTask } from '../src/merge.ts';
import { briefFile, claimTaskDir, mutateTask, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { LOOK, saveScreenshot } from './review-fixture.ts';
import { cleanup, cli, cloneOf, git, makeHome, makeRepo } from './helpers.ts';

export const TEST = 'test/cart.test.js';
export const WRONG = 'export const total = (cents) => cents / 100;\n';
export const FIXED = 'export const total = (cents) => Math.round(cents) / 100;\n';
export const GOOD_TEST = "import { it } from 'node:test';\nit('rounds the total', () => {});\n";
const PASS = 'PASS - INTERNAL - ran it';

export function shop(t: { after(fn: () => void): void }, mode = 'local-only') {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const source = makeRepo(join(dir, 'shop'));
  const put = (root: string, files: Record<string, string | null>): string => {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) {
        rmSync(join(root, name));
        continue;
      }
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'work');
    return git(root, 'rev-parse', 'HEAD').trim();
  };
  put(source, { 'src/cart/total.js': 'export const total = (cents) => 0;\n', 'src/cart/lines.js': 'export const lines = 1;\n'.repeat(5), 'src/menu.js': 'export const menu = 1;\n', 'eslint.config.js': 'export default [{ rules: {} }];\n', 'package.json': '{ "scripts": { "test": "node --test" } }\n' });
  const added = cli(env, ['add', source, '--mode', mode]);
  assert.equal(added.code, 0, added.err);
  const clone = cloneOf(env, 'shop');
  const main = (): string => git(clone, 'rev-parse', 'main').trim();
  const check = (id: string): Check | undefined => loadChecks('shop', env).find((c) => c.id === id);

  /** An open build on its own branch and worktree, its first commit made and reported unless `files` is empty. */
  const build = (id: string, files: Record<string, string | null> = {}, more: Partial<Task> = {}) => {
    const worktree = join(dir, `wt-${id}`);
    git(clone, 'worktree', 'add', '-q', '-b', `fix/${id}`, worktree, 'main');
    const now = new Date().toISOString();
    assert.ok(claimTaskDir(id, env));
    saveTask({ id, title: id, project: 'shop', agent: 'fake', mode, kind: 'build', cwd: worktree, repo: clone, worktree, branch: `fix/${id}`, baseSha: main(), status: 'blocked', createdAt: now, updatedAt: now, runs: 1, followUps: [], seen: true, ...more } as Task, env);
    mkdirSync(dirname(briefFile(id, env)), { recursive: true });
    writeFileSync(briefFile(id, env), '## mate spec\n- [ ] output\n');
    let reviews = 0;
    const self = {
      id,
      worktree,
      task: () => requireTask(id, env),
      write: (name: string, text: string) => writeFileSync(join(worktree, name), text),
      /** Commit and report done, through the real gate. */
      done(work: Record<string, string | null>): string {
        const head = put(worktree, work);
        const patch = acceptDone(requireTask(id, env), `ready in branch fix/${id}`, undefined, env);
        assert.equal(patch.localDoneHead, head);
        mutateTask(id, () => ({ ...patch, status: 'done', verification: { head, risk: more.risk ?? 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'npm test', status: 'pass' }] } }), env);
        return head;
      },
      head: () => requireTask(id, env).localDoneHead as string,
      owed: () => owedChecks(requireTask(id, env), self.head(), env),
      /** A review of the current commit that reports `answers` after a pass, or the whole `note`. */
      review(answers = '', role: 'reviewer' | 'enduser' = 'reviewer', note = `${role === 'enduser' ? 'PASS - used it' : PASS} ${answers}`): Task {
        const reviewId = `${id}-review-${++reviews}`;
        const asks = self.owed().owed.filter((o) => o.role === role).map((o) => o.check.id);
        const at = new Date(Date.now() + reviews).toISOString();
        const record = { id: reviewId, title: 'r', project: 'shop', agent: 'fake', role, cwd: worktree, repo: null, worktree: null, branch: null, baseSha: null, status: 'running', createdAt: at, updatedAt: at, runs: 1, followUps: [], seen: true, reviewOf: id, reviewHead: self.head(), ...(asks.length ? { asks } : {}) } as Task;
        if (note === LOOK) saveScreenshot(env, reviewId);
        const patch = acceptDone(record, note, undefined, env);
        saveTask({ ...record, ...patch, status: 'closed', summary: note }, env);
        return requireTask(reviewId, env);
      },
      merge: (): string => mergeTask(id, { approved: true, expectedHead: self.head() }, env).join('\n'),
      proof: (checkId: string, failed: string, at = `${TEST} :: rounds the total`): string => `[check:${checkId} failed ${failed} passed ${self.head()}${at ? ` at ${at}` : ''}]`,
    };
    if (Object.keys(files).length) self.done(files);
    return self;
  };
  const add = (input: AddInput): string => addCheck('shop', input, env).join('\n');
  return { dir, env, clone, main, put, check, build, add, drop: (id: string, once = false) => dropCheck('shop', id, once, env).join('\n'), list: (now?: number) => checksText('shop', false, env, now) };
}

export type Shop = ReturnType<typeof shop>;
export const CENTS = { kind: 'test', says: 'Cart totals are rounded to whole cents.', covers: ['src/cart'] };

/** The first correction: a wrong total, fixed and proven by the same build, then merged. Returns the check's id. */
export function provenTotal(s: Shop): string {
  const b = s.build('first', { 'src/cart/total.js': WRONG });
  const wrong = b.head();
  s.add({ ...CENTS, build: 'first' });
  const id = loadChecks('shop', s.env)[0]!.id;
  b.done({ 'src/cart/total.js': FIXED, [TEST]: GOOD_TEST });
  b.review(b.proof(id, wrong));
  b.merge();
  return id;
}
