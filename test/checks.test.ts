import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadChecks } from '../src/checks.ts';
import { pendingMessages } from '../src/steer.ts';
import { requireTask, saveTask, type Task } from '../src/tasks.ts';
import { CENTS, FIXED, GOOD_TEST, provenTotal, shop, TEST, WRONG } from './checks-fixture.ts';
import { cli, git } from './helpers.ts';

describe('recording a correction', () => {
  it('says in one plain line what was added, tells the build what to make, and keeps the version the user corrected', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/cart/total.js': WRONG });
    const r = cli(s.env, ['checks', 'shop', 'add', '--kind', 'test', '--says', CENTS.says, '--covers', './src/cart/', '--build', 'one']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^Tell the user: I added a check: "Cart totals are rounded to whole cents" \(an automated test\), for changes in src\/cart\/\. Say "just this once" to drop it\.$/m);
    const [c] = loadChecks('shop', s.env);
    assert.deepEqual([c!.state, c!.covers, c!.build, c!.corrected, c!.from], ['waiting', ['src/cart/'], 'one', b.head(), ['one']]);
    const [message] = pendingMessages('one', s.env);
    assert.match(message!.body, new RegExp(`becomes the check "${c!.id}"[\\s\\S]*commit ${b.head()}[\\s\\S]*must fail`));
    assert.equal(requireTask('one', s.env).timings?.corrections?.count, 1);
  });

  it('asks for a commit first when the wrong work is not committed', (t) => {
    const s = shop(t);
    const b = s.build('one');
    b.write('src/cart/total.js', WRONG);
    s.add({ ...CENTS, build: 'one' });
    assert.equal(loadChecks('shop', s.env)[0]!.corrected, undefined);
    assert.match(pendingMessages('one', s.env)[0]!.body, /Before you fix anything, commit your work as it is now/);
  });

  it('refuses what nobody would make real, and records nothing then', (t) => {
    const s = shop(t);
    provenTotal(s);
    const before = JSON.stringify(loadChecks('shop', s.env));
    const says = 'The menu closes after a choice.';
    for (const kind of ['test', 'lint', 'browser']) assert.throws(() => s.add({ kind, says, how: 'open it', covers: ['src/menu.js'] }), /needs --build/, kind);
    assert.throws(() => s.add({ kind: 'test', says, covers: ['src/menu.js'], build: 'first' }), /first is merged, so it cannot make the check\. Start the build that fixes this first/);
    s.build('fix');
    const refused: [object, RegExp][] = [
      [{ covers: ['src/nope'] }, /has no "src\/nope"/],
      [{ covers: ['.'] }, /whole project/],
      [{ covers: ['../x'] }, /inside the project/],
      [{ covers: [] }, /--covers/],
      [{ says: 'Mail someone@example.org about it.' }, /personal data/],
      [{ says: `Key ${'AKIA'}${'ABCDEFGHIJKLMNOP'} leaks.` }, /secret/],
      [{ says: 'x'.repeat(161) }, /at most 160/],
      [{ kind: 'vibes' }, /--kind is one of/],
      [{ kind: 'browser' }, /needs --how/],
      [{ says: 'Cart totals are rounded to whole cents always.' }, /reads like cart-totals-are-rounded/],
    ];
    for (const [more, why] of refused) assert.throws(() => s.add({ kind: 'test', says, covers: ['src/menu.js'], build: 'fix', ...more }), why);
    assert.equal(JSON.stringify(loadChecks('shop', s.env)), before);
  });

  it('takes a correction of merged work with the build that fixes it, which starts from the wrong version', (t) => {
    const s = shop(t);
    s.build('old', { 'src/cart/total.js': WRONG }).review();
    s.build('old2');
    const old = requireTask('old', s.env);
    saveTask({ ...old, merge: { head: old.localDoneHead!, at: old.createdAt, authority: 'user', how: 'local fast-forward' } }, s.env);
    git(s.clone, 'merge', '-q', '--ff-only', 'fix/old');
    // The fix has begun already: its own commit is not the version the user saw.
    s.build('fix', { 'src/menu.js': 'export const menu = 2;\n' });
    s.add({ ...CENTS, build: 'fix', from: ['old'] });
    const [c] = loadChecks('shop', s.env);
    assert.deepEqual([c!.corrected, c!.escaped, c!.from], [s.main(), true, ['old']]);
    assert.match(cli(s.env, ['health', 'shop']).out, /Escaped regressions 1[\s\S]*0 active, 1 waiting/);
  });

  it('adds a lint rule only where the project already lints', (t) => {
    const s = shop(t);
    s.build('one');
    const lint = { kind: 'lint', says: 'Components never call the API.', covers: ['src/menu.js'], build: 'one' };
    s.add(lint);
    s.put(s.clone, { 'eslint.config.js': null });
    assert.throws(() => s.add({ ...lint, says: 'No default exports anywhere.' }), /has no linter, and mate never adds one/);
    s.put(s.clone, { 'package.json': '{ "eslintConfig": {} }' });
    s.add({ ...lint, says: 'No default exports anywhere.' });
  });

  it('folds a repeat into the check that did not catch it, which must be proven again', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    const b = s.build('two', { 'src/menu.js': 'export const menu = 2;\n' });
    s.add({ sameAs: id, covers: ['src/menu.js'], build: 'two' });
    const all = loadChecks('shop', s.env);
    assert.equal(all.length, 1);
    assert.deepEqual([all[0]!.state, all[0]!.covers, all[0]!.from, all[0]!.build], ['active', ['src/cart/', 'src/menu.js'], ['first', 'two'], 'two']);
    assert.throws(() => (b.review(`[check:${id} pass]`), b.merge()), /not proven/);
  });
});

describe('the user stays in control', () => {
  it('"just this once" removes a check at once, on every build, and keeps a record', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/cart/total.js': WRONG });
    s.add({ ...CENTS, build: 'one' });
    const id = loadChecks('shop', s.env)[0]!.id;
    b.review('', 'FAIL - no test yet');
    assert.throws(() => b.merge(), /independent review/);
    const r = cli(s.env, ['checks', 'shop', 'drop', id, '--once']);
    assert.match(r.out, /Dropped .*No build has to pass it any more/);
    assert.match(r.out, /one may be writing it/);
    b.review();
    assert.match(b.merge(), /merged fix\/one/);
    assert.match(s.list(), /0 active, 0 waiting for proof, 1 removed/);
    assert.match(cli(s.env, ['checks', 'shop', '--all']).out, /the user said just this once/);
    assert.throws(() => s.drop(id), /has no check/);
  });

  it('a check dropped while a review runs needs no answer', (t) => {
    const s = shop(t);
    s.add({ kind: 'question', says: 'The menu text is friendly.', covers: ['src/menu.js'] });
    const id = loadChecks('shop', s.env)[0]!.id;
    const b = s.build('one', { 'src/menu.js': 'export const menu = 2;\n' });
    assert.throws(() => b.review(), /has no answer/);
    s.drop(id);
    b.review();
    b.merge();
  });

  it('a crew member can neither see, add, change nor drop one', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    const before = readFileSync(join(s.env.MATE_HOME as string, 'data', 'checks.json'), 'utf8');
    for (const args of [['drop', id], ['drop', id, '--once'], ['add', '--kind', 'question', '--says', 'Anything goes here.', '--covers', 'src/menu.js'], []]) {
      const r = cli({ ...s.env, MATE_TASK: 'first' }, ['checks', 'shop', ...args]);
      assert.notEqual(r.code, 0, args.join(' '));
      assert.match(r.err, /only mate can checks/);
    }
    assert.equal(readFileSync(join(s.env.MATE_HOME as string, 'data', 'checks.json'), 'utf8'), before);
    assert.deepEqual(loadChecks('unseen', { ...s.env, MATE_TASK: 'first' }), []);
    assert.equal(readFileSync(join(s.env.MATE_HOME as string, 'data', 'checks.json'), 'utf8'), before, 'not even by reading');
  });
});

describe('the list', () => {
  it('shows what each covers, its proof, one nobody makes real, and one that never fails', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    s.add({ kind: 'question', says: 'The menu text is friendly.', covers: ['src/menu.js'] });
    s.build('gone');
    s.add({ kind: 'test', says: 'Lines keep their order when sorted.', covers: ['src/cart/lines.js'], build: 'gone' });
    const closed = cli(s.env, ['close', 'gone', '--force']);
    assert.match(closed.out, /Nobody makes the check lines-keep-their-order real now/);
    const text = s.list();
    assert.match(text, /2 active, 1 waiting for proof/);
    assert.match(text, new RegExp(`${id} {2}\\[test\\][^\\n]*\\n {6}for changes in src/cart/ \\(2 files now\\)\\n {6}${TEST} :: rounds the total\\n {6}proven by first-review-1: failed at \\w{12}, passed at \\w{12}`));
    assert.match(text, /NOBODY makes it real/);
    assert.doesNotMatch(text, /No failure in 60 days/);
    assert.match(s.list(Date.now() + 61 * 86_400_000), /No failure in 60 days: the-menu-text-is\./, 'a test costs no review time, so only the question is named');
    assert.match(cli(s.env, ['digest', '--again']).out, /CORRECTIONS NOBODY MAKES REAL[\s\S]*lines-keep-their-order/);
  });
});

it('takes over the records of the older way once, and drops the old commands', (t) => {
  const s = shop(t);
  const file = join(s.env.MATE_HOME as string, 'state', 'health', 'shop.json');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify({ corrections: [{ slug: 'cart-round', count: 2 }, { slug: 'menu-gap', count: 1, check: 'menu-test' }], escaped: 2, reverts: ['x'] }));
  const tagged = (id: string, corrections: string[]) => saveTask({ id, title: id, project: 'shop', mode: 'direct-PR', status: 'closed', agent: 'fake', cwd: s.dir, repo: null, worktree: null, branch: null, baseSha: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', runs: 1, followUps: [], seen: true, corrections } as Task, s.env);
  tagged('a', ['twice', 'only-once']);
  tagged('b', ['twice']);
  assert.deepEqual(loadChecks('shop', s.env).map((c) => [c.id, c.state, c.from]), [['cart-round', 'waiting', []], ['menu-gap', 'removed', []], ['twice', 'waiting', ['a', 'b']]]);
  tagged('c', ['only-once']);
  assert.equal(loadChecks('shop', s.env).length, 3, 'only once');
  const health = cli(s.env, ['health', 'shop']).out;
  assert.match(health, /Escaped regressions 2\b/);
  assert.match(health, /0 active, 2 waiting \(2 with no build making it\), 1 removed/);
  for (const old of ['correction', 'escaped', 'tag', 'protect']) assert.match(cli(s.env, ['health', 'shop', old, 'cart']).err, /A correction is a check now/);
  const b = s.build('fix', { 'src/cart/total.js': WRONG });
  s.add({ sameAs: 'cart-round', says: CENTS.says, covers: ['src/cart'], build: 'fix' });
  const wrong = b.head();
  b.done({ 'src/cart/total.js': FIXED, [TEST]: GOOD_TEST });
  b.review(b.proof('cart-round', wrong));
  b.merge();
  assert.equal(s.check('cart-round')!.state, 'active');
});
