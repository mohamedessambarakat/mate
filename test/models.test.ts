import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { sessionDigest } from '../src/digest.ts';
import { parseUse, setupConfig } from '../src/setup.ts';
import { validateConfig } from '../src/config.ts';
import { cleanup, cli, makeHome } from './helpers.ts';

type Entry = { agent: string; model?: string; effort?: string; bestFor?: string; locked?: boolean };
const DAY = 24 * 60 * 60_000;
const levels = (...efforts: string[]) => efforts.map((effort) => ({ effort, description: '' }));
const ALL = levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent');

/** Codex's list as it looks on disk, cut to the fields that matter. */
const MODELS = [
  { slug: 'gpt-6.9-sol', visibility: 'list', supported_reasoning_levels: ALL, upgrade: null },
  { slug: 'gpt-6.10-sol', visibility: 'list', supported_reasoning_levels: levels('low', 'medium', 'high'), upgrade: null },
  { slug: 'gpt-7-sol', visibility: 'hide', supported_reasoning_levels: ALL, upgrade: null },
  { slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: ALL, upgrade: null },
  { slug: 'gpt-7-astra', visibility: 'list', supported_reasoning_levels: ALL, upgrade: null },
  { slug: 'gpt-5.6-terra', visibility: 'hide', supported_reasoning_levels: ALL, upgrade: { model: 'gpt-6.1-terra', retirement_at: '2026-12-23T20:00:00Z' } },
  { slug: 'gpt-6.1-terra', visibility: 'hide', supported_reasoning_levels: ALL, upgrade: null },
  { slug: 'gpt-5.5-nova', visibility: 'hide', supported_reasoning_levels: ALL, upgrade: { model: 'gpt-7-astra', retirement_at: '2026-12-23T20:00:00Z' } },
];

/** A home whose claude and codex are the fake CLI, found on PATH, with this lead and these models in "hard". */
function setup(lead: Entry | undefined, hard: Entry[], fake: Record<string, object> = {}) {
  const { dir, env: base } = makeHome();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const win = process.platform === 'win32';
  const script = join(import.meta.dirname, 'fake-model-cli.mjs');
  for (const kind of ['claude', 'codex']) writeFileSync(join(bin, win ? `${kind}.cmd` : kind), win ? `@echo off\r\n"${process.execPath}" "${script}" ${kind} %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" ${kind} "$@"\n`, { mode: 0o755 });
  const path = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const log = join(dir, 'model-calls.log');
  const plain = Object.fromEntries(Object.entries(base).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
  const env: NodeJS.ProcessEnv = { ...plain, [path]: `${bin}${delimiter}${base[path]}`, CLAUDE_CONFIG_DIR: join(dir, 'claude-config'), FAKE_MODELS: JSON.stringify(fake), FAKE_MODEL_LOG: log };
  const file = join(env.MATE_HOME!, 'config', 'config.json');
  const agent = (name: string) => ({ lead: [name, '{prompt}'], member: [name, '{prompt}'] });
  const config = {
    ntfyTopic: 'my-topic',
    ...(lead ? { lead } : {}),
    categories: { ...Object.fromEntries((['simple', 'normal', 'premium'] as const).map((c) => [c, { when: c, use: [{ agent: 'claude', model: 'haiku' }] }])), hard: { when: 'hard', use: hard } },
    agents: { claude: agent('claude'), codex: agent('codex'), aider: { member: ['aider', '{prompt}'] } },
    memberMb: 0,
    reserveMb: 0,
  };
  const write = (c: unknown) => writeFileSync(file, JSON.stringify(c));
  write(config);
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as typeof config;
  const cache = (over: object = {}) => {
    mkdirSync(env.MATE_CODEX_HOME!, { recursive: true });
    writeFileSync(join(env.MATE_CODEX_HOME!, 'models_cache.json'), JSON.stringify({ fetched_at: new Date().toISOString(), models: MODELS, ...over }));
  };
  cache();
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; model: string; argv: string[]; cwd: string; files: string[]; session: string | null }) : []);
  return { dir, env, file, write, read, cache, calls, hard: () => read().categories.hard.use as Entry[] };
}

const claude = (model: string, more: Partial<Entry> = {}): Entry => ({ agent: 'claude', model, effort: 'medium', ...more });
const codex = (model: string, more: Partial<Entry> = {}): Entry => ({ agent: 'codex', model, effort: 'medium', ...more });

/** The output line that names `model`, with its spaces collapsed. */
const line = (out: string, model: string): string => (out.split('\n').find((l) => l.includes(` ${model} `)) ?? '').replace(/\s+/g, ' ').trim();

describe('mate models', () => {
  it('shows the lead and every category from local files, without a model call or a write', () => {
    const t = setup(claude('claude-opus-5-5'), [codex('gpt-6.9-sol'), { agent: 'aider', model: 'x-1' }]);
    try {
      const before = readFileSync(t.file, 'utf8');
      const r = cli(t.env, ['models']);
      assert.equal(r.code, 0, r.err);
      assert.equal(line(r.out, 'claude-opus-5-5'), 'lead claude-opus-5-5 -> opus effort: medium, kept');
      assert.equal(line(r.out, 'gpt-6.9-sol'), 'hard gpt-6.9-sol -> gpt-6.10-sol effort: medium, kept', '6.10 is newer than 6.9, and a hidden model is not offered');
      assert.equal(line(r.out, 'haiku'), 'simple haiku up to date');
      assert.equal(line(r.out, 'x-1'), 'hard x-1 not checked: aider is neither Claude Code nor Codex');
      assert.doesNotMatch(r.out, /now \d/, 'the version behind an alias is not known without a call');
      assert.deepEqual(t.calls(), []);
      assert.equal(readFileSync(t.file, 'utf8'), before);
    } finally {
      cleanup(t.dir);
    }
  });

  it('turns every full Claude name into its alias with the suffix kept, and leaves aliases and unknown names', () => {
    const names: [string, string][] = [
      ['claude-opus-5-5', '-> opus effort: medium, kept'],
      ['claude-opus-5-5[1m]', '-> opus[1m] effort: medium, kept'],
      ['claude-sonnet-5', '-> sonnet effort: medium, kept'],
      ['claude-fable-5-1', '-> fable effort: medium, kept'],
      ['claude-haiku-4-5-20251001', '-> haiku effort: medium, kept'],
      ['sonnet[1m]', 'up to date'],
      ['us.anthropic.claude-opus-4-8', "not checked: not one of Anthropic's own model names"],
    ];
    const t = setup(undefined, names.map(([n]) => claude(n)));
    try {
      const out = cli(t.env, ['models']).out;
      for (const [name, want] of names) assert.equal(line(out, name), `hard ${name} ${want}`);
    } finally {
      cleanup(t.dir);
    }
  });

  it('names the variable that decides what an alias means', () => {
    const t = setup(claude('opus'), [claude('sonnet')]);
    try {
      mkdirSync(t.env.CLAUDE_CONFIG_DIR!);
      writeFileSync(join(t.env.CLAUDE_CONFIG_DIR!, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5' } }));
      const out = cli({ ...t.env, ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8' }, ['models']).out;
      assert.equal(line(out, 'opus'), 'lead opus ANTHROPIC_DEFAULT_OPUS_MODEL makes it claude-opus-4-8');
      assert.equal(line(out, 'sonnet'), 'hard sonnet ANTHROPIC_DEFAULT_SONNET_MODEL makes it claude-sonnet-5');
    } finally {
      cleanup(t.dir);
    }
  });

  it('follows a retiring Codex model to its replacement in the same family, and only mentions one in another family', () => {
    const t = setup(undefined, [codex('gpt-5.6-terra'), codex('gpt-5.5-nova'), codex('gpt-6-luna'), codex('gpt-9-mars')]);
    try {
      const out = cli(t.env, ['models']).out;
      assert.equal(line(out, 'gpt-5.6-terra'), 'hard gpt-5.6-terra -> gpt-6.1-terra effort: medium, kept; retires 2026-12-23');
      assert.equal(line(out, 'gpt-5.5-nova'), 'hard gpt-5.5-nova retires 2026-12-23; Codex suggests gpt-7-astra, another family, so that choice is yours');
      assert.equal(line(out, 'gpt-6-luna'), 'hard gpt-6-luna up to date', 'a newer astra is no reason to leave luna');
      assert.equal(line(out, 'gpt-9-mars'), "hard gpt-9-mars not in Codex's model list, and nothing newer in its family");
    } finally {
      cleanup(t.dir);
    }
  });

  it('changes no Codex model when the list is missing, unreadable or old, and says which; Claude models still update', () => {
    const t = setup(claude('claude-opus-5-5'), [codex('gpt-6.9-sol')]);
    try {
      const cacheFile = join(t.env.MATE_CODEX_HOME!, 'models_cache.json');
      t.cache({ fetched_at: new Date(Date.now() - 3 * DAY).toISOString() });
      assert.match(cli(t.env, ['models']).out, /-> +gpt-6\.10-sol[\s\S]*Codex's model list is 3 days old\./, 'a few days old still counts, with its age');
      t.cache({ fetched_at: new Date(Date.now() - 9 * DAY).toISOString() });
      assert.match(cli(t.env, ['models']).out, /not checked, see below[\s\S]*Codex's model list is 9 days old .*Open Codex once/);
      t.cache({ models: 'other' });
      assert.match(cli(t.env, ['models']).out, /a form mate does not know/);
      writeFileSync(cacheFile, '{"half');
      assert.match(cli(t.env, ['models']).out, /cannot be read/);
      cleanup(cacheFile);
      const r = cli(t.env, ['models', 'update']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /model list is missing .*Codex models stay as they are\./);
      assert.equal(t.read().lead!.model, 'opus');
      assert.equal(t.hard()[0]!.model, 'gpt-6.9-sol');
    } finally {
      cleanup(t.dir);
    }
  });
});

describe('mate models update', () => {
  it('proves each new model with one call that has no tools, hooks or project folder, then changes only the models', () => {
    const t = setup(claude('claude-opus-5-5'), [claude('claude-opus-5-5', { bestFor: 'design', effort: 'high' }), codex('gpt-6.9-sol', { bestFor: 'debugging' })]);
    try {
      const before = t.read();
      const r = cli({ ...t.env, CLAUDE_CODE_SESSION_ID: 's1' }, ['models', 'update']);
      assert.equal(r.code, 0, r.err);
      assert.equal(line(r.out, 'claude-opus-5-5'), 'lead claude-opus-5-5 -> opus (now 5.6) effort: medium, kept');
      assert.match(r.out, /next mate session/);
      const want = structuredClone(before);
      want.lead!.model = 'opus';
      (want.categories.hard.use as Entry[])[0]!.model = 'opus';
      (want.categories.hard.use as Entry[])[1]!.model = 'gpt-6.10-sol';
      assert.deepEqual(t.read(), want);
      const calls = t.calls().sort((a, b) => a.kind.localeCompare(b.kind));
      assert.deepEqual(calls.map((c) => c.model), ['opus', 'gpt-6.10-sol'], 'one call per new model, none for haiku');
      for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(calls[0]!.argv.includes(flag), flag);
      assert.equal(calls[0]!.argv[calls[0]!.argv.indexOf('--tools') + 1], '');
      assert.match(calls[1]!.argv.join(' '), /--ephemeral .*-s read-only --ignore-user-config .*--disable hooks --disable shell_tool/);
      for (const c of calls) assert.deepEqual([c.files, c.session], [[], null]);
      assert.match(cli(t.env, ['models', 'update']).out, /Nothing to update\./);
      assert.equal(t.calls().length, 2, 'a second update has nothing to try');
    } finally {
      cleanup(t.dir);
    }
  });

  it('keeps a model whose replacement fails or hangs, shows why, and still updates the others', () => {
    const t = setup(claude('claude-opus-5-5'), [codex('gpt-6.9-sol'), codex('gpt-5.6-terra')], { 'gpt-6.10-sol': { fail: 'not supported with this account' }, 'gpt-6.1-terra': { hang: true } });
    try {
      const r = cli({ ...t.env, MATE_MODEL_TIMEOUT_MS: '4000' }, ['models', 'update']);
      assert.equal(r.code, 1);
      assert.equal(line(r.out, 'gpt-6.9-sol'), 'hard gpt-6.9-sol kept: gpt-6.10-sol did not work here: not supported with this account');
      assert.equal(line(r.out, 'gpt-5.6-terra'), 'hard gpt-5.6-terra kept: gpt-6.1-terra did not work here: no answer within 4s');
      assert.equal(t.read().lead!.model, 'opus');
      assert.deepEqual(t.hard().map((e) => e.model), ['gpt-6.9-sol', 'gpt-5.6-terra']);
    } finally {
      cleanup(t.dir);
    }
  });

  it('keeps a Claude model when the alias means an older version here or another family answered', () => {
    const t = setup(claude('claude-opus-5-5'), [claude('claude-fable-5-1')], { opus: { used: 'claude-opus-4-8' }, fable: { used: 'claude-opus-5-6' } });
    try {
      const before = t.read();
      const r = cli(t.env, ['models', 'update']);
      assert.equal(r.code, 1);
      assert.match(line(r.out, 'claude-opus-5-5'), /kept: opus is still 4\.8 here, older than this one/);
      assert.match(line(r.out, 'claude-fable-5-1'), /kept: fable was answered by claude-opus-5-6, another family/);
      assert.deepEqual(t.read(), before);
    } finally {
      cleanup(t.dir);
    }
  });

  it('leaves a locked model alone, and never makes two entries of a category the same', () => {
    const t = setup(claude('claude-opus-5-5', { locked: true }), [claude('claude-opus-5-5'), claude('opus'), codex('gpt-6.9-sol', { locked: true })]);
    try {
      const before = t.read();
      const r = cli(t.env, ['models', 'update']);
      assert.equal(line(r.out, 'claude-opus-5-5'), 'lead claude-opus-5-5 locked');
      assert.match(r.out, /hard +claude-opus-5-5 +kept: hard already has opus/);
      assert.equal(line(r.out, 'gpt-6.9-sol'), 'hard gpt-6.9-sol locked');
      assert.deepEqual([t.read(), t.calls()], [before, []]);
    } finally {
      cleanup(t.dir);
    }
  });

  it('picks the nearest lower effort when the new Codex model does not take the old one, and undo restores both', () => {
    const t = setup(undefined, [codex('gpt-6.9-sol', { effort: 'max' })]);
    try {
      const r = cli(t.env, ['models', 'update']);
      assert.equal(line(r.out, 'gpt-6.9-sol'), 'hard gpt-6.9-sol -> gpt-6.10-sol effort: high, was max (gpt-6.10-sol does not take that)');
      assert.deepEqual(t.hard()[0], { agent: 'codex', model: 'gpt-6.10-sol', effort: 'high' });
      cli(t.env, ['models', 'undo']);
      assert.deepEqual(t.hard()[0], { agent: 'codex', model: 'gpt-6.9-sol', effort: 'max' });
    } finally {
      cleanup(t.dir);
    }
  });

  it('refuses a config it cannot validate before any call, and a crew member may look but not update', () => {
    const t = setup(claude('claude-opus-5-5'), [claude('opus')]);
    try {
      assert.match(cli({ ...t.env, MATE_TASK: '1-x' }, ['models', 'update']).err, /only mate can models/);
      assert.equal(cli({ ...t.env, MATE_TASK: '1-x' }, ['models']).code, 0);
      assert.match(cli(t.env, ['models', 'upgrade']).err, /models takes nothing, update or undo/);
      t.write({ ...t.read(), lead: { ...claude('claude-opus-5-5'), locked: 'yes' } });
      assert.match(cli(t.env, ['models', 'update']).err, /lead\.locked must be true or false/);
      assert.deepEqual(t.calls(), []);
    } finally {
      cleanup(t.dir);
    }
  });
});

describe('mate models undo', () => {
  it('puts the old models back without undoing other edits, and leaves a model edited since alone', () => {
    const t = setup(claude('claude-opus-5-5'), [codex('gpt-6.9-sol'), claude('claude-sonnet-5')], { sonnet: { used: 'claude-sonnet-5-6' } });
    try {
      assert.equal(cli(t.env, ['models', 'update']).code, 0);
      const c = t.read();
      c.ntfyTopic = 'other-topic';
      const use = c.categories.hard.use as Entry[];
      // The user moves the Codex entry down, raises its effort, and picks another model for the Claude one.
      c.categories.hard.use = [{ ...use[1]!, model: 'fable' }, { ...use[0]!, effort: 'high' }];
      t.write(c);
      const r = cli(t.env, ['models', 'undo']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /hard +sonnet was edited since the update: left alone/);
      const now = t.read();
      assert.equal(now.ntfyTopic, 'other-topic');
      assert.equal(now.lead!.model, 'claude-opus-5-5');
      assert.deepEqual(t.hard(), [claude('fable'), codex('gpt-6.9-sol', { effort: 'high' })]);
      assert.match(cli(t.env, ['models', 'undo']).out, /Nothing to undo/);
    } finally {
      cleanup(t.dir);
    }
  });
});

describe('newer models at session start', () => {
  it('tells the lead once per new version, with no model call, and not again after an undo', () => {
    const t = setup(claude('claude-opus-5-5'), [codex('gpt-6.9-sol')]);
    // This process plays the lead session; the tools the digest looks for are absent.
    const env = { ...t.env, CLAUDE_PID: String(process.pid), CLAUDE_CODE_SESSION_ID: 's1', MATE_TASKS_AXI: 'missing-axi', MATE_GH: 'missing-gh' };
    const told = () => /^MODELS .*$/m.exec(sessionDigest(env))?.[0];
    try {
      assert.match(told() ?? '', /claude-opus-5-5 stays on that version, opus follows the newest; gpt-6\.9-sol -> gpt-6\.10-sol\. Tell the user in one line/);
      assert.equal(told(), undefined);
      t.cache({ models: [...MODELS, { slug: 'gpt-6.11-sol', visibility: 'list', supported_reasoning_levels: ALL }] });
      assert.match(told() ?? '', /newer models: gpt-6\.9-sol -> gpt-6\.11-sol\./, 'the next version is news again');
      t.cache({ models: [...MODELS, { slug: 'gpt-6.12-sol', visibility: 'list', supported_reasoning_levels: ALL }] });
      assert.deepEqual(t.calls(), []);
      cli(t.env, ['models', 'update']);
      cli(t.env, ['models', 'undo']);
      assert.equal(told(), undefined, 'the user turned it down');
      writeFileSync(t.file, '{"broken');
      assert.equal(told(), undefined, 'a broken config is reported elsewhere, and the digest still prints');
    } finally {
      cleanup(t.dir);
    }
  });
});

describe('a locked model in the config', () => {
  it('survives running mate setup again', async () => {
    const agents = { claude: { lead: ['claude', '{prompt}'], member: ['claude', '{prompt}'] } };
    const old = [{ agent: 'claude', model: 'claude-opus-5-5', bestFor: 'x', locked: true }];
    assert.deepEqual(parseUse('claude:claude-opus-5-5, claude:haiku', { agents }, old), [old[0], { agent: 'claude', model: 'haiku' }]);
    const current = validateConfig({ agents, lead: { agent: 'claude', model: 'claude-opus-5-5', locked: true } });
    const next = await setupConfig(current, async () => '', () => {}, { memoryDir: '' });
    assert.deepEqual(next.lead, current.lead);
  });
});
