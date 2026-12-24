import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadChecks } from '../src/checks.ts';
import { roleNotesLine } from '../src/roles.ts';
import { getTask, mutateTask, saveTask, type Task } from '../src/tasks.ts';
import { shop, type Shop } from './checks-fixture.ts';
import { cli } from './helpers.ts';

const STYLE = { 'src/cart/cart.css': '.total { margin: 8px }\n' };
const NEEDS = /Missing or unsuccessful independent review/;

describe('landing a user-facing build', () => {
  for (const risk of [undefined, 'low', 'normal', 'high', 'irreversible'] as const) {
    it(`takes one passing code review at risk ${risk ?? 'missing'}`, (t) => {
      const b = shop(t).build('one', STYLE, risk ? { risk } : {});
      assert.throws(() => b.merge(), NEEDS, 'none yet');
      b.review();
      b.merge();
      assert.ok(b.task().merge);
    });
  }

  it('is refused after a failed review, one without a usable verdict, and one of an earlier commit', (t) => {
    const b = shop(t).build('one', STYLE);
    b.review('', 'FAIL - the total is cut off');
    assert.throws(() => b.merge(), NEEDS, 'failed');
    b.review('', 'PASS');
    assert.throws(() => b.merge(), NEEDS, 'no evidence');
    b.review();
    b.done({ 'src/cart/cart.css': '.total { margin: 4px }\n' });
    assert.throws(() => b.merge(), NEEDS, 'outdated');
    b.review();
    b.merge();
  });

  it('waits for the review to answer a browser check of the user', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/cart/cart.css': 'wrong\n' });
    const wrong = b.head();
    s.add({ kind: 'browser', says: 'The total stays visible on a phone.', how: 'Open the cart at 375 px.', covers: ['src/cart'], build: 'one' });
    const id = loadChecks('shop', s.env)[0]!.id;
    b.done(STYLE);
    const review = b.review(b.proof(id, wrong, ''));
    mutateTask(review.id, () => ({ answers: undefined }), s.env);
    assert.throws(() => b.merge(), new RegExp(`${id}[^\\n]*did not answer it[\\s\\S]*mate spawn --review one$`, 'm'));
    mutateTask(review.id, () => ({ answers: review.answers }), s.env);
    b.merge();
  });
});

describe('a home from before the enduser role was removed', () => {
  const old = (s: Shop, id: string, more: Partial<Task>): void => {
    const at = '2026-12-01T00:00:00.000Z';
    saveTask({ id, title: `old ${id}`, project: 'shop', agent: 'fake', role: 'enduser', roleText: '## Your role: enduser', cwd: s.dir, repo: null, worktree: null, branch: null, baseSha: null, status: 'done', createdAt: at, updatedAt: at, runs: 1, followUps: [], seen: true, ...more }, s.env);
  };

  it('loads, lists and closes its enduser tasks, and its role notes break nothing', (t) => {
    const s = shop(t);
    const b = s.build('one', STYLE);
    old(s, 'tried', { reviewOf: 'one', reviewHead: b.head(), reviewVerdict: 'pass', summary: 'PASS - used it' });
    old(s, 'stuck', { reviewOf: 'one', reviewHead: b.head(), reviewVerdict: 'fail', summary: 'FAIL - stuck', findings: 'FAIL - stuck' });
    old(s, 'gone', { reviewOf: 'one', reviewHead: b.head(), reviewVerdict: 'pass', summary: 'PASS - used it', status: 'closed' });
    old(s, 'surveyed', { kind: 'survey', title: 'Release verification', baseSha: 'abc', status: 'closed' });
    const notes = join(s.env.MATE_HOME as string, 'data', 'roles', 'enduser');
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, '_general.md'), 'Sign in as the demo user.\n');

    const listed = cli(s.env, ['status']);
    assert.equal(listed.code, 0, listed.err);
    assert.match(listed.out, /tried[\s\S]*stuck|stuck[\s\S]*tried/);
    for (const id of ['one', 'tried', 'stuck', 'gone', 'surveyed']) {
      const shown = cli(s.env, ['status', id]);
      assert.equal(shown.code, 0, shown.err);
    }
    assert.match(roleNotesLine(s.env), /1 file/);
    for (const args of [['dispatch'], ['health', 'shop']]) {
      const said = cli(s.env, args);
      assert.equal(said.code, 0, said.err);
    }
    assert.doesNotMatch(cli(s.env, ['dispatch']).out, /enduser/);
    for (const id of ['tried', 'stuck']) {
      const closed = cli(s.env, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.equal(getTask(id, s.env)?.status, 'closed');
    }
  });

  it('lets no old enduser verdict satisfy or block a landing, nor use up its review rounds', (t) => {
    const s = shop(t);
    const b = s.build('one', STYLE);
    old(s, 'tried', { reviewOf: 'one', reviewHead: b.head(), reviewVerdict: 'pass', summary: 'PASS - used it' });
    assert.throws(() => b.merge(), NEEDS, 'an enduser pass is no code review');
    for (const [id, head] of [['stuck', b.head()], ['stuck-before', 'a'.repeat(40)]] as const) old(s, id, { reviewOf: 'one', reviewHead: head, reviewVerdict: 'fail', summary: 'FAIL - stuck', findings: 'FAIL - stuck' });
    const again = cli(s.env, ['spawn', '--review', 'one', '--dry-run'], '');
    assert.equal(again.code, 0, again.err);
    b.review();
    b.merge();
    assert.ok(b.task().merge);
  });

  for (const [reviewVerdict, note] of [['ui', 'PASS - UI - adds a button'], ['look', 'PASS - LOOK - opened /cart, screenshot cart.png'], ['internal', 'PASS - INTERNAL - ran it']] as const) {
    it(`counts a code review recorded as "${note}"`, (t) => {
      const s = shop(t);
      const b = s.build('one', STYLE);
      mutateTask(b.review('', note).id, () => ({ reviewVerdict }), s.env);
      b.merge();
      assert.ok(b.task().merge);
    });
  }

  for (const own of [false, true]) {
    it(`refuses --role enduser like any unknown role and does not list it${own ? ', also when the home has its own role file of that name' : ''}`, (t) => {
      const s = shop(t);
      s.build('one', STYLE);
      if (own) {
        const roles = join(s.env.MATE_HOME as string, 'roles');
        mkdirSync(roles, { recursive: true });
        writeFileSync(join(roles, 'enduser.md'), '---\ndescription: tries the app\n---\nUse the app.\n');
        old(s, 'tried', { reviewOf: 'one' });
        assert.match(cli(s.env, ['status']).out, /tried/);
        const closed = cli(s.env, ['close', 'tried']);
        assert.equal(closed.code, 0, closed.err);
      }
      const refused = cli(s.env, ['spawn', '--review', 'one', '--role', 'enduser', '--dry-run'], '');
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /Unknown role "enduser"\. Roles: backend, debugger, designer, devops, frontend, researcher, reviewer, security, tester \(/);
      for (const command of ['dispatch', 'help']) {
        const listed = cli(s.env, [command]);
        assert.equal(listed.code, 0, listed.err);
        assert.doesNotMatch(listed.out, /enduser/);
      }
    });
  }
});
