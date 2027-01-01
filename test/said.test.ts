import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { reportStatus } from '../src/report.ts';
import { applyHook } from '../src/squad.ts';
import { doorbell, pendingMessages } from '../src/steer.ts';
import { statusFile } from '../src/status.ts';
import { mutateTask, requireTask } from '../src/tasks.ts';
import { scan } from '../src/watch.ts';
import { shop } from './checks-fixture.ts';
import { cli } from './helpers.ts';
import { handoffBuild } from './overlap-fixture.ts';

/** A finished build of `agent`, whose turns run through the hook command that agent's own settings call. */
function tab(t: { after(fn: () => void): void }, agent: 'claude' | 'codex', command = false) {
  const s = shop(t);
  const file = join(s.env.MATE_HOME as string, 'config', 'config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.agents[agent] = { member: [agent, '{prompt}'] };
  writeFileSync(file, JSON.stringify(config));
  const b = s.build('one', { 'src/menu.js': 'export const menu = 2;\n' }, { agent, ...(agent === 'claude' ? { mateAddress: 'uds:/tmp/lead.sock' } : {}) });
  const transcript = join(s.dir, 't.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'go' } }));
  const crew = { ...s.env, MATE_TASK: 'one' };
  mutateTask('one', (cur) => ({ transcriptPath: transcript, updatedAt: cur.updatedAt }), s.env);
  /** What the agent reads back. `command` runs the hook as the agent's own settings do, not in this process. */
  const hook = async (name: string, payload: object): Promise<string> => {
    if (!command) return (await applyHook(name, { transcript_path: transcript, ...payload }, 'one', crew)) || (name === 'stop' ? '{}' : '');
    const r = cli(crew, ['_hook', name], JSON.stringify({ transcript_path: transcript, ...payload }));
    assert.equal(r.code, 0, r.err);
    return r.out.trim();
  };
  const stop = (message = 'Sure.', again = false): Promise<string> => hook('stop', { last_assistant_message: message, stop_hook_active: again });
  const report = (key: string, words: string): string => reportStatus('one', 'note', words, { key }, crew);
  return {
    ...s,
    b,
    hook,
    stop,
    report,
    type: (prompt: string): Promise<string> => hook('prompt', { prompt }),
    /** The crew member told mate it was done, as a Claude one must by message. */
    messaged: () => writeFileSync(transcript, `${JSON.stringify({ type: 'user', message: { content: 'go' } })}\n${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to: 'uds:/tmp/lead.sock' } }] } })}`),
    task: () => requireTask('one', s.env),
    wakes: () => scan(s.env).map((w) => w.reason),
    drain: () => cli(s.env, ['wake', 'drain']).out,
    ack: (drained: string) => cli(s.env, /WAKE_ACK_REQUIRED: mate (.*)$/m.exec(drained)![1]!.split(' ')),
  };
}

for (const agent of ['claude', 'codex'] as const) {
  describe(`the user types into the tab of a ${agent} crew member`, () => {
    it('a chat costs no extra turn and no wake, and the task stays what it was', async (t) => {
      const c = tab(t, agent, true);
      const before = c.task();
      for (let i = 0; i < 4; i++) {
        assert.match(await c.type(`how does part ${i} work?`), /--key user-correction[\s\S]*--key user-note/, 'the reminder comes with their own prompt');
        if (i % 2) c.report('user-note', `Asked how part ${i} works.`);
        assert.equal(await c.stop(i === 3 ? 'It adds them.\nSTATUS: done - nothing changed' : 'It adds them.'), '{}', 'the turn just ends');
        assert.deepEqual(c.wakes(), []);
      }
      const { status, summary, seen, updatedAt, userTyped } = c.task();
      assert.deepEqual([status, summary, seen, updatedAt, userTyped], [before.status, before.summary, before.seen, before.updatedAt, undefined]);
      assert.match(cli(c.env, ['status']).out, /the user typed into its tab \(mate status shows it\)/);
      const seenByUser = cli({ ...c.env, MATE_LEAD_SESSION: '' }, ['status', 'one']).out;
      assert.match(seenByUser, /4 you had not read[\s\S]*said: Asked how part 1 works\.[\s\S]*said: Asked how part 3 works/);
      assert.equal(seenByUser.match(/did not say what/g)?.length, 1, 'unreported ones are one line, with where to read them');
      assert.match(cli(c.env, ['status', 'one']).out, /4 you had not read/, "a look from the user's own terminal is not the lead's");
      assert.doesNotMatch(cli(c.env, ['status', 'one']).out, /had not read/);
      assert.doesNotMatch(readFileSync(statusFile('one', c.env), 'utf8'), /how does part/, 'never their raw words');
    });

    it('keeps an open question open through a chat, and a failed turn is not a chat', async (t) => {
      const c = tab(t, agent);
      mutateTask('one', () => ({ status: 'question', summary: 'which colour?' }), c.env);
      await c.type('what were the options again?');
      assert.equal(await c.stop('Red or blue.'), '{}');
      assert.deepEqual([c.task().status, c.task().summary], ['question', 'which colour?']);
      await c.type('hm');
      await c.hook('stop-failure', { error: 'rate_limit' });
      assert.match(c.task().summary!, /ended with an error/);
      await c.type('continue');
      assert.match(await c.stop('Finished it.'), /STATUS/, 'what follows an error has to report');
    });

    it('a correction wakes the lead at once, several before it was read only once, and one after that again', async (t) => {
      const c = tab(t, agent);
      const say = async (words: string) => {
        await c.type('raw words');
        c.report('user-correction', words);
        assert.equal(await c.stop(), '{}', 'reported, so nothing holds the turn');
      };
      await say('The total is wrong.');
      assert.match(c.wakes().join(), /^check: one: the user corrected the work in its tab/);
      await say('The button is hidden.');
      await say('The title is cold.');
      assert.deepEqual(c.wakes(), []);
      const drained = c.drain();
      assert.match(drained, /something is wrong: The total is wrong\.\n.*The button is hidden\.\n.*The title is cold\./);
      c.ack(drained);
      assert.deepEqual(c.wakes(), []);
      await say('The menu overlaps.');
      assert.match(c.wakes().join(), /corrected the work/);
      const next = c.drain();
      assert.match(next, /The menu overlaps/);
      assert.doesNotMatch(next, /The total is wrong/);
    });

    it('sends the turn back once only when it changed the work without a word about the message', async (t) => {
      const c = tab(t, agent);
      c.messaged();
      const done = 'STATUS: done - fixed';
      mutateTask('one', () => ({ status: 'running' }), c.env);
      await c.type('nice work so far');
      assert.equal(await c.stop(done), '{}', 'talk during its work holds nothing up either');
      await c.type('the total is wrong');
      c.b.write('src/menu.js', 'export const menu = 3;\n');
      assert.match(JSON.parse(await c.stop(done)).reason, /The user typed into this tab[\s\S]*user-correction/);
      assert.equal(await c.stop(done, true), '{}', 'at most once');
      assert.match(c.wakes().join(), /corrected the work/, 'unsure counts as a correction');
      c.ack(c.drain());
      await c.type('and make it blue');
      c.report('user-note', 'Asked for blue.');
      c.b.write('src/menu.js', 'export const menu = 44;\n');
      assert.equal(await c.stop(done), '{}', 'a note is enough, changed or not');
      assert.doesNotMatch(c.wakes().join(), /corrected/);
    });

    it("mate's own prompts and bare commands are not the user's words", async (t) => {
      const c = tab(t, agent);
      writeFileSync(join(c.env.MATE_HOME as string, 'state', 'tasks', 'one', 'prompt.md'), '# Current worker role contract\nThe brief\n');
      for (const prompt of ['# Current worker role contract\nThe brief', doorbell('one', c.env), 'Follow-up from mate:\n\nmore', '<task-notification>\nx', '/compact', 'Read the file C:/x y/prompt.md and follow the instructions in it exactly.']) {
        assert.equal(await c.type(prompt), '', prompt);
        assert.equal(c.task().userTyped, undefined, prompt);
      }
      assert.match(await c.stop('did it'), /STATUS/, 'such a turn still has to report');
    });

    it('nothing lands before the lead has read it: the merge stops once and shows it', async (t) => {
      const c = tab(t, agent);
      c.b.review();
      await c.type('also add a dark mode');
      c.report('user-note', 'Asked for a dark mode as well.');
      await c.stop();
      assert.throws(() => c.b.merge(), /had not read this yet[\s\S]*said: Asked for a dark mode as well\.[\s\S]*Nothing was merged/);
      assert.match(c.b.merge(), /merged fix\/one/);
    });
  });
}

it('a no-mistakes handoff waits for the lead to read what the user typed, and its done brings it', async () => {
  const b = await handoffBuild();
  try {
    const crew = { ...b.env, MATE_TASK: b.id };
    assert.equal(cli(crew, ['report', 'note', '--key', 'user-note', 'Asked for a dark mode as well.']).code, 0);
    b.handoff();
    assert.match(b.look().join(), new RegExp(`signal: ${b.id} done`));
    assert.deepEqual([b.reviews().length, pendingMessages(b.id, b.env).length], [0, 0]);
    assert.match(cli(b.env, ['send', b.id, '--validate']).err, /Not started: you had not read this yet[\s\S]*dark mode/);
    b.look();
    assert.equal(b.reviews().length, 0, "reading the user note resumes validation, not a second reviewer");
    assert.match(b.inbox().join(), /Run \/no-mistakes now/);
  } finally {
    b.end();
  }
});

it('the result list and the drain show it with the done', async () => {
  const b = await handoffBuild();
  try {
    const crew = { ...b.env, MATE_TASK: b.id };
    cli(crew, ['report', 'note', '--key', 'user-note', 'Asked for a dark mode as well.']);
    b.handoff();
    b.look();
    assert.match(cli(b.env, ['wake', 'drain']).out, /signal: [\s\S]*said: Asked for a dark mode/);
    cli(crew, ['report', 'note', '--key', 'user-note', 'Asked for a print view.']);
    mutateTask(b.id, () => ({ seen: false }), b.env);
    assert.match(cli(b.env, ['inbox']).out, /said: Asked for a print view/);
  } finally {
    b.end();
  }
});
