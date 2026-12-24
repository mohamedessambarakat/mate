import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { screenshotLine } from '../src/screenshots.ts';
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

it('leaves one updated screenshot comment after a later fix', async (t) => {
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
  assert.notEqual(comments[0].url, old[0].url);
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

it('replaces only this account’s marked comments even after another comment intervenes', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'after.png#After'];
  assert.match(b.record(args).out, /Screenshots posted at/);
  const comments = JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'));
  const unrelated = [
    { id: 2, url: url + '#issuecomment-2', body: 'Unrelated update', user: { id: 10, login: 'mate-test' } },
    { id: 3, url: url + '#issuecomment-3', body: comments[0].body, user: { id: 20, login: 'other-account' } },
  ];
  writeFileSync(b.env.FAKE_GH_COMMENTS, JSON.stringify([...comments, ...unrelated]));
  assert.match(b.record(args).out, /Screenshots posted at/);
  const after = JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'));
  assert.deepEqual(after.slice(0, -1), unrelated);
  assert.notEqual(after.at(-1).url, comments[0].url);
});

it('preserves the old comment when posting fails and reports only the short upload error', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'after.png#After'];
  assert.match(b.record(args).out, /Screenshots posted at/);
  const before = readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8');
  const failure = "Error: image upload timed out\n    at upload (fake.js:1)\nconst internal = 1;";
  assert.notEqual(b.record(args, { FAKE_GH_ATTACHMENT_ERROR: failure }).code, 0);
  assert.equal(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'), before);
  assert.match(b.status(), /Screenshots missing from the pull request: image upload timed out\./);
  assert.doesNotMatch(b.status(), /internal|fake\.js/);
});

it('keeps the new comment and reports a cleanup failure in one line', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'after.png#After'];
  assert.match(b.record(args).out, /Screenshots posted at/);
  const r = b.record(args, { FAKE_GH_DELETE_ERROR: 'gh: cleanup denied (HTTP 403)' });
  assert.match(r.out, /Screenshots posted at/);
  assert.match(r.out, /^Could not remove the older screenshot comment: cleanup denied \(HTTP 403\)\.$/m);
  assert.match(b.status(), /Could not remove the older screenshot comment: cleanup denied/);
  assert.equal(JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8')).length, 2);
  assert.match(b.record(args).out, /Screenshots posted at/);
  assert.equal(JSON.parse(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8')).length, 1);
  assert.doesNotMatch(b.status(), /Could not remove the older screenshot comment/);
});

it('warns for pages under generic project folders when the builder recorded no decision', async (t) => {
  for (const file of ['backend/templates/home.html', 'server/views/index.html', 'src/server/pages/Home.tsx', 'docs/index.html', 'scripts/view.html', 'cli/view.html']) {
    const b = await build(t, JSON.stringify({ filename: file, status: 'modified' }));
    const worktree = b.task.worktree!;
    mkdirSync(join(worktree, file, '..'), { recursive: true });
    writeFileSync(join(worktree, file), 'example page');
    git(worktree, 'add', file);
    git(worktree, 'commit', '-qm', 'add example page');
    git(worktree, 'push', '-q', 'origin', BRANCH);
    assert.equal(cli({ ...b.env, MATE_TASK: b.id }, ['report', 'done', 'PR', url], undefined, worktree).code, 0);
    assert.match(b.status(), /Screenshots missing for this visible build/, file);
    assert.match(b.merge(), /Screenshots missing for this visible build/, file);
  }
});

it('honors a current no-screen declaration for a type-only TSX edit', async (t) => {
  const b = await build(t, JSON.stringify({ filename: 'web/Types.tsx', status: 'modified' }));
  const r = b.record(['--no-screen']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(b.merge(), /Screenshots/);
});

it('gives a Codex builder write access to exactly its own task and data folders', (t) => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const codex = join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  writeFileSync(codex, '', { mode: 0o755 });
  const config = join(env.MATE_HOME!, 'config', 'config.json');
  const saved = JSON.parse(readFileSync(config, 'utf8'));
  saved.agents.fake.member = [codex, '{prompt}'];
  writeFileSync(config, JSON.stringify(saved));
  const repo = makeRepo(join(dir, 'local'));
  assert.equal(cli(env, ['add', repo, '--mode', 'local-only']).code, 0);
  const r = cli(env, ['spawn', '--project', 'local', '--dry-run'], BRIEF);
  assert.equal(r.code, 0, r.err);
  const id = idFrom(r.out);
  const command = r.out.split('\n').find((line) => line.startsWith('command:'))!;
  assert.equal(command.match(/--add-dir/g)?.length, 2);
  assert.ok(command.includes(taskDataDir(id, env)));
  assert.ok(command.includes(join(env.MATE_HOME!, 'state', 'tasks', id)));
});

it('reports the first line of real GitHub CLI upload errors', async (t) => {
  const b = await build(t);
  for (const error of [
    'attaching files requires write access to the repository\nno comment was posted',
    '/x/after.png: image must be at most 10.00 MiB',
    'Get "https://api.github.com/user": dial tcp: connection refused',
    'To get started with GitHub CLI, please run:  gh auth login',
  ]) {
    await t.test(error.split('\n')[0]!, () => {
      const reason = error.split('\n')[0]!;
      const result = b.record(['--pr', url, '--attach', 'after.png#After'], { FAKE_GH_ATTACHMENT_ERROR: error });
      assert.notEqual(result.code, 0);
      assert.ok(result.err.includes(reason), result.err);
      assert.ok(b.status().includes(`Screenshots missing from the pull request: ${reason}.`));
      assert.doesNotMatch(b.status(), /no comment was posted/);
    });
  }
});

it('recognizes template pages in any folder and excludes tests', async (t) => {
  const b = await build(t);
  const lineFor = (path: string) => screenshotLine(b.task, b.task.prHead!, b.env, { paths: [path] });
  for (const path of [
    'server/views/index.ejs', 'backend/app/views/home.html.erb', 'backend/templates/home.jinja',
    'backend/templates/home.jinja2', 'backend/templates/home.j2', 'backend/resources/views/home.blade.php',
    'docs/src/pages/index.astro', 'server/home.hbs', 'server/home.handlebars', 'server/home.mustache',
    'server/home.pug', 'server/home.njk', 'server/home.liquid', 'server/home.twig', 'server/home.cshtml',
    'server/home.razor', 'server/home.jsp',
  ]) {
    await t.test(path, () => assert.match(lineFor(path) ?? '', /Screenshots missing for this visible build/));
  }
  assert.equal(lineFor('src/__tests__/pages/index.astro'), undefined);
  assert.equal(lineFor('web/Component.test.tsx'), undefined);
  assert.equal(lineFor('web/index.spec.blade.php'), undefined);
});

it('removes only the partial new screenshot comment and preserves the complete one', async (t) => {
  const b = await build(t);
  const args = ['--pr', url, '--attach', 'before.png#Before', '--attach', 'after.png#After'];
  assert.match(b.record(args).out, /Screenshots posted at/);
  const before = readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8');
  const error = 'failed to upload after.png: HTTP 502';
  const result = b.record(args, { FAKE_GH_PARTIAL_ATTACHMENT_ERROR: error });
  assert.notEqual(result.code, 0);
  assert.ok(result.err.includes(error), result.err);
  assert.ok(b.status().includes(error));
  assert.equal(readFileSync(b.env.FAKE_GH_COMMENTS, 'utf8'), before);
});
