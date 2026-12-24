import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { taskDataDir } from '../src/paths.ts';
import { briefFile } from '../src/tasks.ts';
import { reviewed } from './review-fixture.ts';
import { BRANCH, BRIEF, openPr, prProject } from './safety-fixture.ts';
import { cleanup, cli, git, idFrom, makeHome, makeRepo, waitFor } from './helpers.ts';

const url = 'https://github.com/example/repo/pull/7';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X3xkAAAAASUVORK5CYII=', 'base64');
const screen = JSON.stringify({ filename: 'web/index.html', status: 'modified' });

async function build(t: TestContext, files = screen) {
  const p = prProject({ FAKE_GH_PR_FILES: files });
  t.after(() => cleanup(p.dir));
  const base = git(p.clone, 'rev-parse', 'origin/main').trim();
  writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('')), headRefOid: undefined, baseRefOid: base }));
  const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
  const task = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
  assert.equal(task.status, 'done', task.summary);
  const env = { ...p.env, FAKE_GH_COMMENTS: join(p.dir, 'comments.json') };
  const folder = join(taskDataDir(id, env), 'screenshots');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'before.png'), image);
  writeFileSync(join(folder, 'after.png'), image);
  const record = (args: string[] = [], overrides = {}) => cli({ ...env, ...overrides, MATE_TASK: id }, ['screenshots', ...args], undefined, task.worktree!);
  const status = () => cli(env, ['status', id]).out;
  const merge = () => {
    reviewed(env, id);
    const result = cli(env, ['merge', id]);
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /merged https:\/\/github\.com\/example\/repo\/pull\/7/);
    return result.out;
  };
  return { ...p, env, id, task, folder, record, status, merge };
}

it('the written build and review briefs explain capture and comparison', async (t) => {
  const b = await build(t);
  const brief = readFileSync(briefFile(b.id, b.env), 'utf8');
  assert.match(brief, /before the first edit/);
  assert.match(brief, /made-up data/);
  assert.ok(brief.includes(b.folder.replaceAll('\\', '/')));
  const r = cli(b.env, ['spawn', '--review', b.id]);
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(briefFile(idFrom(r.out), b.env), 'utf8'), /open the running page.*compare.*after screenshots/i);
});

it('updates the same screenshot comment after a later fix', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'before.png#Before desktop', '--attach', 'after.png#After desktop'];
  const first = b.record(args);
  assert.match(first.out, /Screenshots posted at/, first.err);
  const old = JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'));
  writeFileSync(join(b.task.worktree!, 'fix.txt'), 'later fix');
  git(b.task.worktree!, 'add', 'fix.txt');
  git(b.task.worktree!, 'commit', '-qm', 'later fix');
  const next = git(b.task.worktree!, 'rev-parse', 'HEAD').trim();
  writeFileSync(b.prFile, openPr(next));
  const updated = b.record([...args.slice(0, -1), 'after.png#Updated after desktop']);
  assert.match(updated.out, /Screenshots posted at/, updated.err);
  const comments = JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'));
  assert.equal(comments.length, 1);
  assert.equal(comments[0].url, old[0].url);
  assert.match(comments[0].body, /Updated after desktop/);
  assert.ok(comments[0].body.includes(next));
});

it('warns once in status and merge when visible screenshots are missing and still merges', async (t) => {
  const b = await build(t);
  for (const output of [b.status(), cli(b.env, ['status']).out, b.merge()]) {
    assert.equal(output.match(/Screenshots missing for this visible build/g)?.length, 1);
  }
});

it('warns once in status and merge when screenshots are outdated and still merges', async (t) => {
  const b = await build(t);
  const r = b.record(['--pr', url, '--attach', 'after.png#After']);
  assert.equal(r.code, 0, r.err);
  const worktree = b.task.worktree!;
  writeFileSync(join(worktree, 'fix.txt'), 'new appearance');
  git(worktree, 'add', 'fix.txt');
  git(worktree, 'commit', '-qm', 'later appearance');
  git(worktree, 'push', '-q', 'origin', BRANCH);
  const done = cli({ ...b.env, MATE_TASK: b.id }, ['report', 'done', 'PR', url], undefined, worktree);
  assert.equal(done.code, 0, done.err);
  for (const output of [b.status(), b.merge()]) assert.equal(output.match(/Screenshots are outdated/g)?.length, 1);
});

it('skips screenshot notices for builds with no visible change', async (t) => {
  const b = await build(t, JSON.stringify({ filename: 'backend/service.ts', status: 'modified' }));
  const r = b.record(['--no-screen']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(b.status(), /Screenshots/);
  assert.doesNotMatch(b.merge(), /Screenshots/);
});

it('retains local files and reports the cause of an upload failure', async (t) => {
  const b = await build(t);
  const r = b.record(['--pr', url, '--attach', 'after.png#After'], { FAKE_GH_ATTACHMENT_ERROR: 'unknown flag: --attach' });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /unknown flag: --attach/);
  assert.match(b.status(), /unknown flag: --attach/);
  assert.ok(existsSync(join(b.folder, 'after.png')));
});

it('keeps local-only pictures with the task and names their folder in status', async (t) => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const repo = makeRepo(join(dir, 'local'));
  assert.equal(cli(env, ['add', repo, '--mode', 'local-only']).code, 0);
  const id = idFrom(cli(env, ['spawn', '--project', 'local'], BRIEF).out);
  const task = await waitFor(id, env, ['done', 'blocked', 'failed']);
  assert.equal(task.status, 'done', task.summary);
  const folder = join(taskDataDir(id, env), 'screenshots');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'after.png'), image);
  const r = cli({ ...env, MATE_TASK: id }, ['screenshots', '--attach', 'after.png#After'], undefined, task.worktree!);
  assert.equal(r.code, 0, r.err);
  assert.ok(cli(env, ['status', id]).out.includes(`Screenshots are in ${folder}.`));
  assert.deepEqual(readFileSync(join(folder, 'after.png')), image);
});

it('keeps the existing screenshot comment and an unrelated later comment intact when an edit cannot target the screenshots', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'after.png#After'];
  assert.match(b.record(args).out, /Screenshots posted at/);
  const comments = JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'));
  comments.push({ url: url + '#issuecomment-2', body: 'Unrelated update' });
  writeFileSync(b.env.FAKE_GH_COMMENTS, JSON.stringify(comments));
  const result = b.record(args);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /screenshot comment is not the latest comment from this GitHub account/);
  assert.deepEqual(JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8')), comments);
});
