import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { assertReviewed } from '../src/reviews.ts';
import { mutateTask, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { reviewedLocal } from './review-fixture.ts';
import { cleanup, git, makeHome, makeRepo } from './helpers.ts';

/**
 * A build that was reviewed and verified on its own branch, while main moved on. `check` moves the build to another commit and asks
 * the merge gate about it: null when the review still counts there, else the refusal.
 */
function reviewedBuild(t: { after(fn: () => void): void }, more: Partial<Task> = {}) {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const repo = makeRepo(join(dir, 'repo'));
  const write = (file: string, text: string | Buffer) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), text);
  };
  const commit = (message: string) => {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--allow-empty', '-m', message);
    return git(repo, 'rev-parse', 'HEAD').trim();
  };
  git(repo, 'config', 'core.autocrlf', 'false');
  write('old-name.txt', 'moved\n'.repeat(20));
  const base = commit('base');
  git(repo, 'checkout', '-q', '-b', 'fix/x');
  write('src/a.ts', 'export const a = 1;\n');
  write('logo.bin', Buffer.from([0, 1, 2, 3]));
  const reviewedAt = commit('the change');
  git(repo, 'checkout', '-q', 'main');
  write('other.txt', 'someone else\n');
  const main = commit('landed meanwhile');
  const build = { id: 'build', title: 'x', project: 'repo', mode: 'local-only', repo, branch: 'fix/x', baseSha: base, localDoneHead: reviewedAt, status: 'done', ...more } as Task;
  reviewedLocal(build, env);
  const check = (head: string): string | null => {
    const now = mutateTask('build', () => ({ localDoneHead: head }), env);
    try {
      assertReviewed(now, head, env, ['src/a.ts', 'logo.bin'], true);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  /** The build's change on top of the new main, then `edit`, as one commit. */
  const rebased = (edit?: () => void): string => {
    git(repo, 'checkout', '-q', '--detach', main);
    git(repo, 'cherry-pick', '--no-commit', reviewedAt);
    edit?.();
    return commit('rebased');
  };
  return { env, repo, base, main, reviewedAt, write, commit, check, rebased };
}

describe('a passed review and its evidence follow the build only while its own change is identical', () => {
  it('carries over a clean rebase and over merging main in', (t) => {
    const b = reviewedBuild(t);
    assert.equal(b.check(b.rebased()), null);
    git(b.repo, 'checkout', '-q', '--detach', b.reviewedAt);
    git(b.repo, 'merge', '-q', '--no-ff', '-m', 'merge main', 'main');
    assert.equal(b.check(git(b.repo, 'rev-parse', 'HEAD').trim()), null);
  });

  it('does not carry when a rebase changed code, whitespace, a file mode, a binary file or a name', (t) => {
    const b = reviewedBuild(t);
    const edits: Record<string, () => void> = {
      code: () => b.write('src/a.ts', 'export const a = 2;\n'),
      whitespace: () => b.write('src/a.ts', 'export const a = 1; \n'),
      'line ending': () => b.write('src/a.ts', 'export const a = 1;\r\n'),
      'file mode': () => {
        chmodSync(join(b.repo, 'src/a.ts'), 0o755);
        git(b.repo, 'update-index', '--chmod=+x', 'src/a.ts');
      },
      binary: () => b.write('logo.bin', Buffer.from([0, 1, 2, 4])),
      'extra file': () => b.write('src/b.ts', ''),
      rename: () => git(b.repo, 'mv', 'old-name.txt', 'new-name.txt'),
      'dropped file': () => rmSync(join(b.repo, 'logo.bin')),
    };
    for (const [what, edit] of Object.entries(edits)) assert.match(b.check(b.rebased(edit)) ?? 'carried', /independent review/, what);
  });

  it('does not carry over a conflict resolution, in a rebase or in a merge commit', (t) => {
    const b = reviewedBuild(t);
    git(b.repo, 'checkout', '-q', 'main');
    b.write('src/a.ts', 'export const a = 0;\n');
    b.commit('main adds the same file');
    git(b.repo, 'checkout', '-q', '--detach', b.reviewedAt);
    assert.throws(() => git(b.repo, 'merge', '-q', '-m', 'merge main', 'main'), 'the merge conflicts');
    b.write('src/a.ts', 'export const a = 1;\n'); // resolved to exactly the reviewed content
    assert.match(b.check(b.commit('resolved')) ?? 'carried', /independent review/, 'merge');
    git(b.repo, 'checkout', '-q', '--detach', 'main');
    b.write('src/a.ts', 'export const a = 1;\n');
    b.write('logo.bin', Buffer.from([0, 1, 2, 3]));
    assert.match(b.check(b.commit('rebased, resolved')) ?? 'carried', /independent review/, 'rebase');
  });

  it('does not carry over a merge commit that hides an edit of its own', (t) => {
    const b = reviewedBuild(t);
    git(b.repo, 'checkout', '-q', '--detach', b.reviewedAt);
    git(b.repo, 'merge', '-q', '--no-ff', '--no-commit', 'main');
    b.write('other.txt', 'someone else, edited in the merge\n');
    assert.match(b.check(b.commit('merge main')) ?? 'carried', /independent review/);
  });

  it('does not carry over content that was added and removed again, which would land in the history unseen', (t) => {
    const b = reviewedBuild(t);
    b.rebased();
    b.write('src/hidden.ts', 'never reviewed\n');
    b.commit('add');
    rmSync(join(b.repo, 'src/hidden.ts'));
    assert.match(b.check(b.commit('remove')) ?? 'carried', /independent review/);
  });

  it('does not carry work stacked on commits that have not landed, or when git cannot answer', (t) => {
    const b = reviewedBuild(t);
    git(b.repo, 'checkout', '-q', '--detach', b.main);
    b.write('unlanded.txt', 'not on main\n');
    b.commit('someone else, not landed');
    git(b.repo, 'cherry-pick', b.reviewedAt);
    assert.match(b.check(git(b.repo, 'rev-parse', 'HEAD').trim()) ?? 'carried', /independent review/, 'stacked');
    assert.match(b.check('c'.repeat(40)) ?? 'carried', /independent review/, 'no such commit');
    const clean = b.rebased();
    git(b.repo, 'replace', b.rebased(() => b.write('src/a.ts', 'evil\n')), clean);
    assert.match(b.check(git(b.repo, 'rev-parse', 'HEAD').trim()) ?? 'carried', /independent review/, 'a replace ref fools nobody');
    writeFileSync(join(b.repo, '.git', 'info', 'grafts'), '');
    assert.match(b.check(clean) ?? 'carried', /independent review/, 'a grafts file rewrites history');
  });

  it('a later failed review of the same change blocks it at every commit that holds it', (t) => {
    const b = reviewedBuild(t);
    const head = b.rebased();
    const passed = requireTask('build-review', b.env);
    saveTask({ ...passed, id: 'later', createdAt: new Date(Date.now() + 1000).toISOString(), reviewHead: b.reviewedAt, summary: 'FAIL - wrong total', reviewVerdict: 'fail' }, b.env);
    assert.match(b.check(head) ?? 'carried', /independent review/);
  });
});

describe('a review of only a difference', () => {
  const recheck = (b: ReturnType<typeof reviewedBuild>, more: Partial<Task> = {}) => {
    const head = b.rebased(() => b.write('src/a.ts', 'export const a = 3;\n'));
    const passed = requireTask('build-review', b.env);
    saveTask({ ...passed, id: 'recheck', createdAt: new Date(Date.now() + 1000).toISOString(), reviewHead: head, reviewSince: b.reviewedAt, ...more } as Task, b.env);
    mutateTask('build', (cur) => ({ verification: { ...cur.verification!, head } }), b.env);
    return head;
  };

  it('counts together with the completed review it builds on', (t) => {
    const b = reviewedBuild(t);
    assert.equal(b.check(recheck(b)), null);
  });

  it('does not count without one, or for high-impact work', (t) => {
    const b = reviewedBuild(t);
    assert.match(b.check(recheck(b, { reviewSince: b.main })) ?? 'passed', /which has no completed review/);
    const crashed = reviewedBuild(t);
    const head = recheck(crashed);
    mutateTask('build-review', () => ({ status: 'failed', reviewVerdict: undefined }), crashed.env);
    assert.match(crashed.check(head) ?? 'passed', /which has no completed review/);
    const high = reviewedBuild(t, { risk: 'high' });
    assert.match(high.check(recheck(high)) ?? 'passed', /high-impact work needs a full review/);
  });

  it('keeps a user-facing verdict: the enduser review stays required although the difference is internal', (t) => {
    const b = reviewedBuild(t);
    const head = recheck(b);
    mutateTask('build-review', () => ({ reviewVerdict: 'ui', summary: 'PASS - UI - seen' }), b.env);
    assert.match(b.check(head) ?? 'passed', /enduser review is required/);
  });
});
