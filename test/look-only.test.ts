import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadChecks } from '../src/checks.ts';
import { memberPrompt } from '../src/squad.ts';
import { mutateTask, type Task } from '../src/tasks.ts';
import { shop } from './checks-fixture.ts';
import { cleanup, cli, makeHome } from './helpers.ts';

const LOOK = 'PASS - LOOK - opened /cart at 375 and 1280 px, screenshot cart.png';
const UI = 'PASS - UI - adds a button';
const STYLE = { 'src/cart/cart.css': '.total { margin: 8px }\n' };
const NEEDS = /enduser review is required/;

describe('a change of only the look or wording', () => {
  it('merges without an enduser review when the build is low risk', (t) => {
    const b = shop(t).build('one', STYLE, { risk: 'low' });
    assert.throws(() => b.merge(), /independent review/);
    b.review('', 'reviewer', LOOK);
    b.merge();
    assert.ok(b.task().merge);
  });

  for (const risk of [undefined, 'normal', 'high', 'irreversible'] as const) {
    it(`needs an enduser pass when the risk is ${risk ?? 'missing'}`, (t) => {
      const b = shop(t).build('one', STYLE, risk ? { risk } : {});
      b.review('', 'reviewer', LOOK);
      assert.throws(() => b.merge(), NEEDS);
      b.review('', 'enduser');
      b.merge();
    });

    it(`needs an enduser pass at risk ${risk ?? 'missing'} also when no interface file shows it`, (t) => {
      const b = shop(t).build('one', { 'src/menu.js': 'export const menu = "Menu";\n' }, risk ? { risk } : {});
      b.review('', 'reviewer', LOOK);
      assert.throws(() => b.merge(), NEEDS);
    });
  }

  for (const risk of ['normal', 'high', 'irreversible'] as const) {
    it(`needs an enduser pass when the verification of a low-risk build says ${risk}`, (t) => {
      const s = shop(t);
      const b = s.build('one', STYLE, { risk: 'low' });
      mutateTask('one', (cur) => ({ verification: { ...cur.verification!, risk } }), s.env);
      b.review('', 'reviewer', LOOK);
      assert.throws(() => b.merge(), NEEDS);
    });
  }

  it('needs an enduser pass when a risky path changed: one of the built-in ones, or one the project marked', (t) => {
    const s = shop(t);
    const builtIn = s.build('one', { ...STYLE, 'vercel.json': '{}\n' }, { risk: 'low' });
    builtIn.review('', 'reviewer', LOOK);
    assert.throws(() => builtIn.merge(), NEEDS);
    const marked = cli(s.env, ['add', `${s.dir}/shop`, '--risky-path', 'src/cart/']);
    assert.equal(marked.code, 0, marked.err);
    const own = s.build('two', STYLE, { risk: 'low' });
    own.review('', 'reviewer', LOOK);
    assert.throws(() => own.merge(), NEEDS);
  });

  for (const risk of [undefined, 'low', 'normal', 'high', 'irreversible'] as const) {
    it(`PASS - UI needs an enduser pass at risk ${risk ?? 'missing'}`, (t) => {
      const b = shop(t).build('one', STYLE, risk ? { risk } : {});
      b.review('', 'reviewer', UI);
      assert.throws(() => b.merge(), NEEDS);
      b.review('', 'enduser');
      b.merge();
    });
  }

  it('PASS - INTERNAL does not free a low-risk change of an interface file', (t) => {
    const b = shop(t).build('one', STYLE, { risk: 'low' });
    b.review();
    assert.throws(() => b.merge(), NEEDS);
  });

  it('an owed browser check needs an enduser pass', (t) => {
    const s = shop(t);
    const b = s.build('one', { 'src/cart/cart.css': 'wrong\n' }, { risk: 'low' });
    const wrong = b.head();
    s.add({ kind: 'browser', says: 'The total stays visible on a phone.', how: 'Open the cart at 375 px.', covers: ['src/cart'], build: 'one' });
    const id = loadChecks('shop', s.env)[0]!.id;
    b.done(STYLE);
    b.review('', 'reviewer', LOOK);
    assert.throws(() => b.merge(), new RegExp(`${NEEDS.source} .*${id}`));
    b.review(b.proof(id, wrong, ''), 'enduser');
    b.merge();
  });

  it('a failed enduser review blocks, at its own commit and after a fix, until one passes', (t) => {
    const b = shop(t).build('one', STYLE, { risk: 'low' });
    b.review('', 'reviewer', LOOK);
    b.review('', 'enduser', 'FAIL - the total is cut off');
    assert.throws(() => b.merge(), NEEDS);
    b.done({ 'src/cart/cart.css': '.total { margin: 4px }\n' });
    b.review('', 'reviewer', LOOK);
    assert.throws(() => b.merge(), NEEDS, 'the fix needs another look');
    b.review('', 'enduser');
    b.merge();
  });

  for (const risk of ['low', 'normal', 'high'] as const) {
    it(`a failed enduser review blocks a ${risk}-risk change without an interface file until one passes, and not after that`, (t) => {
      const b = shop(t).build('one', { 'src/menu.js': 'export const menu = "Menu";\n' }, { risk });
      b.review();
      b.review('', 'enduser', 'FAIL - the menu does not open');
      assert.throws(() => b.merge(), NEEDS);
      b.done({ 'src/menu.js': 'export const menu = "Open";\n' });
      b.review();
      assert.throws(() => b.merge(), NEEDS, 'the fix needs another look');
      b.review('', 'enduser');
      b.done({ 'src/menu.js': 'export const menu = "Opened";\n' });
      b.review();
      b.merge();
      assert.ok(b.task().merge);
    });
  }

  it('is refused as a verdict without the opened page and a screenshot', (t) => {
    const b = shop(t).build('one', STYLE, { risk: 'low' });
    for (const note of ['PASS - LOOK - spacing only', 'PASS - LOOK - opened /cart', 'PASS - LOOK - opened /cart, no screenshot', 'PASS - LOOK - screenshot cart.png']) {
      assert.throws(() => b.review('', 'reviewer', note), /names the page you opened and the screenshot/, note);
    }
  });
});

describe('the prompt of the code reviewer', () => {
  it('says when to use each verdict, and asks for the opened page and a screenshot for the look-only one', () => {
    const { dir, env } = makeHome();
    try {
      const prompt = (role: string) => memberPrompt({ id: 'r-1', project: 'p', cwd: '/w', followUps: [], reviewOf: 'b-1', reviewHead: 'a'.repeat(40), role } as unknown as Task, 'Title: review', undefined, undefined, env);
      const text = prompt('reviewer');
      assert.match(text, /"PASS - UI - <evidence>" when it adds or changes what a user can do/);
      assert.match(text, /"PASS - LOOK - opened <page>, screenshot <image file>" when only the look or the wording/);
      assert.match(text, /open each changed page yourself[^.]*take a screenshot/);
      assert.match(text, /In doubt, or when you cannot open the page, use UI/);
      assert.match(text, /"PASS - INTERNAL - <evidence>" when a user sees no difference/);
      assert.match(text, /STATUS: done - PASS - UI - <evidence>, PASS - LOOK - [^\n]* or PASS - INTERNAL/);
      assert.doesNotMatch(prompt('enduser'), /PASS - LOOK/);
    } finally {
      cleanup(dir);
    }
  });
});
