import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadChecks, settleChecks } from '../src/checks.ts';
import { mutateTask, saveTask } from '../src/tasks.ts';
import { CENTS, FIXED, GOOD_TEST, provenTotal, shop, TEST, WRONG, type Shop } from './checks-fixture.ts';
import { git } from './helpers.ts';

const first = (s: Shop): string => loadChecks('shop', s.env)[0]!.id;
const menu = { kind: 'question', says: 'The menu text is friendly.', covers: ['src/menu.js'] };

describe('a check needs a proof before it counts', () => {
  const wrongThenFixed = (s: Shop) => {
    const b = s.build('one', { 'src/cart/total.js': WRONG });
    const wrong = b.head();
    s.add({ ...CENTS, build: 'one' });
    const fixed = b.done({ 'src/cart/total.js': FIXED, [TEST]: GOOD_TEST });
    return { b, wrong, fixed, id: first(s) };
  };

  it('blocks the build that has to make it until a review proves it, then holds for others', (t) => {
    const s = shop(t);
    const { b, wrong, fixed, id } = wrongThenFixed(s);
    assert.throws(() => b.review(), /asks about .*no answer/);
    const review = b.review(b.proof(id, wrong));
    assert.equal(s.check(id)!.state, 'waiting', 'not before the build merged');
    assert.match(b.merge(), new RegExp(`check ${id} is active`));
    const c = s.check(id)!;
    assert.deepEqual([c.state, c.at, c.proof, c.build], ['active', { file: TEST, name: 'rounds the total' }, { failed: wrong, passed: fixed, review: review.id }, undefined]);
  });

  it('refuses a missing proof, one from the wrong commit, and one that points at nothing', (t) => {
    const s = shop(t);
    const { b, wrong, fixed, id } = wrongThenFixed(s);
    const base = s.main();
    const refused: [string, RegExp][] = [
      [`[check:${id} pass]`, /it has no proof/],
      [`[check:${id} fail]`, /the verdict is FAIL/],
      [b.proof(id, base), /it failed on .*but the user corrected/],
      [b.proof(id, fixed), /one commit for both/],
      [`[check:${id} failed ${wrong} passed ${base} at ${TEST} :: rounds the total]`, /not the reviewed commit/],
      [b.proof(id, wrong, ''), /does not say where it is/],
      [b.proof(id, wrong, 'src/menu.js :: menu'), /not a file this build adds or changes/],
      [b.proof(id, wrong, 'src/cart/total.js :: total'), /not named like a test file/],
      [b.proof(id, wrong, `${TEST} :: some other name`), /is not in/],
    ];
    for (const [answer, why] of refused) assert.throws(() => b.review(answer), why, answer);
    b.done({ [TEST]: GOOD_TEST.replace("it('rounds", "it.skip('rounds") });
    assert.throws(() => b.review(b.proof(id, wrong)), /switched off/);
  });

  it('holds the same proof against the records again at the merge', (t) => {
    const s = shop(t);
    const { b, wrong, id } = wrongThenFixed(s);
    const r = b.review(b.proof(id, wrong));
    mutateTask(r.id, () => ({ answers: { [id]: { ...r.answers![id]!, failed: s.main() } } }), s.env);
    assert.throws(() => b.merge(), /it failed on .*but the user corrected/);
    mutateTask(r.id, () => ({ answers: undefined }), s.env);
    assert.throws(() => b.merge(), /did not answer it/);
    assert.equal(s.check(id)!.state, 'waiting');
  });

  it('takes an earlier commit of the build when the wrong work was not committed yet, and no other', (t) => {
    const s = shop(t);
    const b = s.build('one');
    b.write('src/cart/total.js', WRONG);
    s.add({ ...CENTS, build: 'one' });
    const wrong = s.put(b.worktree, {});
    b.done({ 'src/cart/total.js': FIXED, [TEST]: GOOD_TEST });
    const elsewhere = s.build('other', { 'src/menu.js': 'x\n' }).head();
    assert.throws(() => b.review(b.proof(first(s), elsewhere)), /not an earlier commit of this build/);
    b.review(b.proof(first(s), wrong));
    b.merge();
  });

  it('a build merged on GitHub without the proof leaves its check waiting, and says so', (t) => {
    const s = shop(t);
    const { b, id } = wrongThenFixed(s);
    const merged = { ...b.task(), merge: { head: b.head(), at: '', authority: 'forge' as const, how: 'merged on GitHub' } };
    assert.match(settleChecks(merged, b.head(), [], s.env).join(), new RegExp(`${id} was never proven.*--same-as ${id}`));
    assert.deepEqual([s.check(id)!.state, s.check(id)!.build], ['waiting', undefined]);
    assert.match(s.list(), /NOBODY makes it real/);
  });

  it('a browser check is proven and later answered by the code review, and blocks until then', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/menu.js': 'wrong\n' });
    const wrong = b.head();
    s.add({ kind: 'browser', says: 'The buy button stays visible on a phone.', how: 'Open the cart at 375 px: the button is in view.', covers: ['src/menu.js'], build: 'one' });
    const id = first(s);
    b.done({ 'src/menu.js': 'right\n' });
    assert.throws(() => b.merge(), new RegExp(`independent review .*${id}`));
    assert.throws(() => b.review(), new RegExp(`asks about ${id}.*no answer`));
    b.review(b.proof(id, wrong, ''));
    b.merge();
    const later = s.build('two', { 'src/menu.js': 'wrong again\n' });
    assert.throws(() => later.review(), new RegExp(`asks about ${id}.*no answer`));
    later.review('', `FAIL - hidden on a phone [check:${id} fail]`);
    assert.throws(() => later.merge(), /independent review/);
    later.review(`[check:${id} pass]`);
    later.merge();
    assert.equal(s.check(id)!.asked, 1);
    assert.ok(s.check(id)!.lastFail, 'its failure is remembered');
  });
});

describe('which builds a check holds', () => {
  it('a build outside the area is asked nothing and merges', (t) => {
    const s = shop(t);
    provenTotal(s);
    s.add(menu);
    const b = s.build('two', { 'src/other.js': 'export {};\n' });
    assert.deepEqual(b.owed().owed, []);
    b.review();
    assert.match(b.merge(), /merged fix\/two/);
  });

  it('a folder does not cover its neighbour with a longer name', (t) => {
    const s = shop(t);
    s.add({ ...menu, covers: ['src/cart'] });
    assert.equal(s.build('two', { 'src/cartoon/a.js': 'x\n' }).owed().owed.length, 0);
    assert.equal(s.build('three', { 'src/cart/new.js': 'x\n' }).owed().owed.length, 1);
  });

  it('a question must be answered by the review, and a failed one stops the merge', (t) => {
    const s = shop(t);
    s.add(menu);
    const id = first(s);
    const b = s.build('two', { 'src/menu.js': 'cold\n' });
    assert.throws(() => b.review(), new RegExp(`asks about ${id}`));
    b.review('', `FAIL - cold [check:${id} fail]`);
    assert.throws(() => b.merge(), /independent review/);
    const r = b.review(`[check:${id} pass]`);
    mutateTask(r.id, () => ({ answers: {} }), s.env);
    assert.throws(() => b.merge(), new RegExp(`did not answer it[\\s\\S]*mate spawn --review two`));
    mutateTask(r.id, () => ({ answers: { [id]: { pass: true } } }), s.env);
    b.merge();
  });

  it('a question applies to a documentation change that needs no review otherwise', (t) => {
    const s = shop(t);
    s.put(s.clone, { 'docs/guide.md': 'hello\n' });
    s.add({ ...menu, covers: ['docs'] });
    const plain = s.build('readme', { 'README.md': 'hi\n' });
    assert.match(plain.merge(), /merged/);
    const b = s.build('two', { 'docs/guide.md': 'cold\n' });
    assert.throws(() => b.merge(), /independent review/);
    git(b.worktree, 'rebase', '-q', 'main');
    b.done({});
    b.review(`[check:${first(s)} pass]`);
    b.merge();
  });

  it('one added after the reviews began waits for the next build, unless the correction was about this one', (t) => {
    const s = shop(t);
    const b = s.build('two', { 'src/menu.js': 'cold\n' });
    const r = b.review();
    saveTask({ ...r, createdAt: new Date(Date.now() - 60_000).toISOString() }, s.env);
    s.add({ ...menu, build: 'two' });
    assert.throws(() => b.merge(), /did not answer it/, 'its own');
    s.drop(first(s));
    s.add({ ...menu, says: 'The menu has no jokes in it.' });
    assert.match(b.merge(), /was added after this build's reviews began/);
  });
});

describe('a test or lint rule already in the project', () => {
  const later = (s: Shop, files: Record<string, string | null>) => s.build('two', files);

  it('cannot be deleted, renamed away or switched off by a build', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    const refused: Record<string, string | null> = {
      deleted: null,
      renamed: GOOD_TEST.replace('rounds the total', 'does something'),
      skipped: GOOD_TEST.replace("it('", "it.skip('"),
      option: GOOD_TEST.replace('total\', ()', 'total\', { skip: true }, ()'),
    };
    for (const [how, text] of Object.entries(refused)) {
      const b = s.build(how);
      assert.throws(() => b.done({ [TEST]: text }), new RegExp(`done refused: this build takes away.*${id}`), how);
      // Without that early word, the merge refuses it as well.
      const head = git(b.worktree, 'rev-parse', 'HEAD').trim();
      mutateTask(how, () => ({ localDoneHead: head, status: 'done', verification: { head, risk: 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'x', status: 'pass' }] } }), s.env);
      b.review();
      assert.throws(() => b.merge(), /takes away what the user asked to keep/, how);
    }
    assert.match(s.drop(id), /stays in the project \(test\/cart\.test\.js\)/);
    s.build('allowed', { [TEST]: null });
  });

  it('is asked about when a build changes it or what decides which tests run', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    const why = (name: string, files: Record<string, string | null>) => s.build(name, files).owed().owed.map((o) => [o.check.id, o.why]);
    assert.deepEqual(why('weaker', { [TEST]: `${GOOD_TEST}// weaker\n` }), [[id, `this build changes ${TEST}`]]);
    assert.deepEqual(why('config', { 'vitest.config.ts': 'x\n' }), [[id, 'this build changes vitest.config.ts, which decides what runs']]);
    assert.deepEqual(why('scripts', { 'package.json': '{ "scripts": { "test": "echo ok" } }\n' }), [[id, 'this build changes package.json, which decides what runs']]);
    assert.deepEqual(why('deps', { 'package.json': '{ "scripts": { "test": "node --test" }, "dependencies": {} }\n' }), []);
    assert.deepEqual(why('area', { 'src/cart/total.js': `${FIXED}\n` }), [[id, 'no CI runs it for this project']]);
  });

  it('costs nothing in its area when CI runs it', (t) => {
    const s = shop(t);
    provenTotal(s);
    const b = later(s, { 'src/cart/total.js': `${FIXED}\n` });
    mutateTask('two', () => ({ mode: 'direct-PR' }), s.env);
    assert.deepEqual(b.owed().owed, []);
  });

  it('is run by the reviewer when the build started before it was added, since its own CI has not', (t) => {
    const s = shop(t);
    const early = s.build('early');
    const id = provenTotal(s);
    early.done({ 'src/cart/lines.js': 'export const lines = 2;\n' });
    mutateTask('early', () => ({ mode: 'direct-PR' }), s.env);
    assert.match(early.owed().owed.find((o) => o.check.id === id)?.why ?? '', /started before it was added/);
    mutateTask('early', () => ({ mode: 'local-only' }), s.env);
    assert.match(early.owed().owed.find((o) => o.check.id === id)?.why ?? '', /started before it was added/, 'also without CI, so the reviewer knows where the test is');
  });

  it('a lint rule cannot be turned off, and new comments that silence rules are asked about', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/menu.js': 'fetch("/api");\n' });
    const wrong = b.head();
    s.add({ kind: 'lint', says: 'Components never call the API.', covers: ['src/menu.js'], build: 'one' });
    const id = first(s);
    b.done({ 'src/menu.js': 'load();\n', 'eslint.config.js': "export default [{ rules: { 'no-fetch': 'error' } }];\n" });
    b.review(b.proof(id, wrong, 'eslint.config.js :: no-fetch'));
    b.merge();
    assert.throws(() => s.build('off').done({ 'eslint.config.js': "export default [{ rules: { 'no-fetch': 'off' } }];\n" }), /switched off in eslint\.config\.js/);
    mutateTask('off', () => ({ status: 'closed' }), s.env);
    const quiet = s.build('quiet', { 'src/menu.js': '// biome-ignore lint/style: no\nfetch("/api");\n' });
    assert.match(quiet.owed().owed[0]!.why!, /switch lint rules off/);
  });
});

describe('files that move', () => {
  it('follows a renamed folder and a moved test, and still holds there', (t) => {
    const s = shop(t);
    const id = provenTotal(s);
    s.add({ ...menu, covers: ['src/cart'] });
    const question = loadChecks('shop', s.env)[1]!.id;
    const mover = s.build('mover');
    git(mover.worktree, 'mv', 'src/cart', 'src/basket');
    git(mover.worktree, 'mv', TEST, 'test/basket.test.js');
    mover.done({});
    assert.deepEqual(mover.owed().owed.map((o) => o.check.id).sort(), [id, question].sort(), 'the move itself is in the area');
    mover.review(`[check:${id} pass] [check:${question} pass]`);
    mover.merge();
    assert.deepEqual([s.check(id)!.covers, s.check(id)!.at!.file, s.check(question)!.covers], [['src/basket/'], 'test/basket.test.js', ['src/basket/']]);
    assert.deepEqual(s.build('next', { 'src/basket/total.js': 'x\n' }).owed().owed.map((o) => o.check.id).includes(question), true);
  });

  it('follows a move made outside mate, and reports a path that is gone', (t) => {
    const s = shop(t);
    s.add(menu);
    const id = first(s);
    git(s.clone, 'mv', 'src/menu.js', 'src/nav.js');
    s.put(s.clone, {});
    assert.deepEqual(s.build('two', { 'src/nav.js': 'cold\n' }).owed().owed.map((o) => o.check.id), [id]);
    s.put(s.clone, { 'src/nav.js': null });
    assert.match(s.list(), /GONE: src\/menu\.js is no longer in the project/);
    const other = s.build('three', { 'src/x.js': 'x\n' });
    other.review();
    assert.match(other.merge(), new RegExp(`check ${id}: src/menu\\.js is gone from the project`));
  });
});
