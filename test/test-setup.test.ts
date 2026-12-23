import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveExecutable } from '../src/command.ts';
import { detectSetup } from '../src/detect.ts';
import { overrideKey, readGuidance, removeGuidance, saveGuidance } from '../src/nmconfig.ts';
import { codeRoot } from '../src/paths.ts';
import { addOrigin, cleanEnv, cleanup, cli, git, githubSource, idFrom, makeHome, makeRepo, tmpDir, waitFor } from './helpers.ts';

const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
const REMOTE = 'https://github.com/example/shop.git';
const RETRIES = 'agent_crash_retries: 1 # added by mate (set it to 0 to turn it off)';

/** A config as a user keeps it: no-mistakes' own comments, a setting of theirs and an override they wrote. */
const USER_CONFIG = `# no-mistakes global configuration

# Agent to use for code generation.
agent: claude   # mine

# Opt-in retries
# agent_crash_retries: 0
auto_fix:
    review: 0
    test: 3

# tickets at work
repository_overrides:
    # the ticket goes in every title
    git@git.example.com:team/api.git:
        commit:
            branch_pattern: '([A-Z]+-[0-9]+)'
            fix_message: '{{.Branch}}: {{.Summary}}'
        test:
            instructions: |
                Use the emulator only.

                Never a real device.

# providers:
#   github:
#     draft_pull_requests: true
`;

const SHOP: Record<string, string> = {
  'package.json': JSON.stringify({ scripts: { dev: 'next dev', test: 'vitest run', 'test:e2e': 'playwright test' } }),
  'package-lock.json': '{}',
  '.env.example': `DATABASE_URL=postgres://user:${['made', 'up'].join('-')}@db.example.com/live\nexport MAIL_KEY=abc\n# note\n`,
  'README.md': '# Shop\n\n## Getting started\n\nSign in with the test account from the team vault.\n',
};

function write(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** A home with the fake no-mistakes, a config file (left out: none) and a project repository on "github.com". */
function shop(config: string | null = USER_CONFIG, files: Record<string, string> = SHOP, extra: NodeJS.ProcessEnv = {}) {
  const { dir, env: base } = makeHome();
  const env: NodeJS.ProcessEnv = { ...base, MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: join(dir, 'nm-state'), FAKE_NM_LOG: join(dir, 'nm.log'), ...extra };
  writeFileSync(join(dir, 'nm-state'), 'up');
  const file = join(env.NM_HOME as string, 'config.yaml');
  mkdirSync(env.NM_HOME as string, { recursive: true });
  if (config !== null) writeFileSync(file, config);
  const repo = makeRepo(join(dir, 'repo'));
  write(repo, files);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'files');
  const bare = addOrigin(dir, repo);
  const source = githubSource(bare, 'example/shop');
  return {
    dir, env, file, repo, source,
    add: (...more: string[]) => cli(env, ['add', source, ...more]),
    read: () => readFileSync(file, 'utf8'),
    /** Change the project's files on origin. */
    push: (more: Record<string, string>) => {
      write(repo, more);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'change');
      git(repo, 'push', '-q', 'origin', 'main');
    },
    doctors: () => readFileSync(join(dir, 'nm.log'), 'utf8').split('\n').filter((l) => l.includes('"doctor"')).length,
  };
}

/** The text without mate's marked blocks and own lines. */
const withoutMate = (text: string): string => text.replace(/^ *# >>> mate[\s\S]*?^ *# <<< mate.*(\r?\n|$)/gm, '').replace(`${RETRIES}\n`, '');

const setupFor = (files: Record<string, string>, installed: (t: string) => boolean = () => true) => detectSetup({ list: Object.keys(files), read: (p) => files[p]! }, installed);

describe('test setup: saving it', () => {
  it('mate add saves it under the repository, keeps every other byte, sets the crash retries and leaves the project alone', () => {
    const s = shop();
    try {
      const r = s.add();
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /test setup: saved for the no-mistakes pipeline/);
      assert.match(r.out, /crash retries: added agent_crash_retries: 1/);
      const text = s.read();
      assert.equal(withoutMate(text), USER_CONFIG);
      assert.ok(text.endsWith(`${RETRIES}\n`));
      // Beside the user's entry, at the user's own indent.
      assert.match(text, /^repository_overrides:\n {4}# >>> mate test setup: shop [0-9a-f]{12} .*\n {4}"https:\/\/github\.com\/example\/shop\.git":\n {6}test:\n {8}instructions: \|\n {10}How to install/m);
      assert.match(text, /Install: `npm ci`\./);
      assert.match(text, /Start: `npm run dev`\./);
      assert.equal(readFileSync(`${s.file}.before-mate`, 'utf8'), USER_CONFIG);
      const clone = join(s.env.MATE_HOME as string, 'projects', 'shop');
      assert.equal(git(clone, 'status', '--porcelain'), '');
      assert.deepEqual(readdirSync(s.env.NM_HOME as string).sort(), ['config.yaml', 'config.yaml.before-mate']);
    } finally {
      cleanup(s.dir);
    }
  });

  it('is idempotent: adding again changes nothing and does not ask no-mistakes again', () => {
    const s = shop();
    try {
      s.add();
      const text = s.read();
      const asked = s.doctors();
      assert.equal(asked, 1);
      assert.match(s.add().out, /test setup: up to date/);
      assert.equal(s.read(), text);
      assert.equal(s.doctors(), asked);
    } finally {
      cleanup(s.dir);
    }
  });

  it('a project registered earlier gets it at its next build, and it follows the project files after that', async () => {
    const s = shop();
    try {
      s.add();
      writeFileSync(s.file, USER_CONFIG); // as if this mate had never written it
      const build = async (title: string) => {
        const r = cli(s.env, ['spawn', '--project', 'shop', '--title', title], 'write the output file');
        assert.equal(r.code, 0, r.err);
        await waitFor(idFrom(r.out), s.env, ['done', 'blocked', 'failed']);
        return r.out;
      };
      assert.match(await build('one'), /test setup: saved/);
      assert.match(s.read(), /Start: `npm run dev`\./);
      assert.doesNotMatch(await build('two'), /test setup/);
      s.push({ 'package.json': JSON.stringify({ scripts: { develop: 'vite', test: 'jest' } }) });
      assert.match(await build('three'), /test setup: saved/);
      assert.match(s.read(), /Start: `npm run develop`\./);
      assert.doesNotMatch(s.read(), /npm run dev`/);
      assert.equal(withoutMate(s.read()), USER_CONFIG);
      assert.equal(readFileSync(`${s.file}.before-mate`, 'utf8'), USER_CONFIG, 'the one copy is of the file before mate');
    } finally {
      cleanup(s.dir);
    }
  });

  it('a direct-PR project gets none, and changing to it takes the setup out', () => {
    const s = shop();
    try {
      assert.doesNotMatch(s.add('--mode', 'direct-PR').out, /test setup/);
      assert.equal(s.read(), USER_CONFIG);
      s.add('--mode', 'no-mistakes');
      assert.notEqual(s.read(), USER_CONFIG);
      assert.match(s.add('--mode', 'direct-PR').out, /test setup: taken out/);
      assert.equal(s.read(), USER_CONFIG);
    } finally {
      cleanup(s.dir);
    }
  });

  it('writes nothing when no-mistakes cannot load the result, or cannot say; the project is still added', () => {
    for (const [config, extra, why] of [
      ['unloadable: 1\n', {}, /not saved: .* was not changed: no-mistakes cannot load it: .*field unloadable not found/],
      [USER_CONFIG, { FAKE_NM_DOCTOR: 'old' }, /was not changed: no-mistakes doctor did not say whether it can read it/],
      ['repository_overrides: {}\n', {}, /written on one line/],
      ['agent: claude\n---\nagent: codex\n', {}, /more than one YAML document/],
    ] as const) {
      const s = shop(config, SHOP, extra);
      try {
        const r = s.add();
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, why);
        assert.equal(s.read(), config);
        assert.equal(existsSync(`${s.file}.before-mate`), false);
      } finally {
        cleanup(s.dir);
      }
    }
  });

  it('saves it when the folder it checked the file in cannot be deleted yet, and deletes that folder later', async () => {
    const release = join(tmpDir(), 'release');
    const s = shop(USER_CONFIG, SHOP, { FAKE_NM_DOCTOR: 'holds', FAKE_NM_RELEASE: release });
    const state = join(s.env.MATE_HOME as string, 'state');
    const checked = () => readdirSync(state).filter((n) => n.startsWith('nm-config-'));
    const free = async () => {
      writeFileSync(release, '');
      for (const n of checked()) if (existsSync(join(state, n, 'held'))) chmodSync(join(state, n, 'held'), 0o700);
      if (process.platform === 'win32') await new Promise((r) => setTimeout(r, 1000));
    };
    try {
      const r = s.add();
      assert.match(r.out, /test setup: saved/);
      assert.match(s.read(), /Install: `npm ci`/);
      const [left, ...more] = checked();
      assert.ok(left && !more.length, `the folder is still held: ${readdirSync(state)}`);
      await free();
      const calm = { ...s.env, FAKE_NM_DOCTOR: '' };
      const note = (text: string) => assert.match(cli(calm, ['test-setup', 'shop', '--note', text]).out, /test setup: saved/);
      note('one');
      assert.deepEqual(checked(), [left], 'a young folder may be in use by another mate command');
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(join(state, left), old, old);
      mkdirSync(join(state, 'nm-other'));
      utimesSync(join(state, 'nm-other'), old, old);
      note('two');
      assert.deepEqual(checked(), []);
      assert.ok(existsSync(join(state, 'nm-other')), 'only its own folders');
    } finally {
      await free();
      cleanup(s.dir);
      cleanup(dirname(release));
    }
  });

  it('never writes credentials from the project URL', () => {
    assert.equal(overrideKey('https://someone:pass@github.com/a/b.git'), 'https://github.com/a/b.git');
    assert.equal(overrideKey('ssh://git:pass@git.example.com:2222/a/b.git'), 'ssh://git@git.example.com:2222/a/b.git');
    assert.equal(overrideKey('git@github.com:a/b.git'), 'git@github.com:a/b.git');
    for (const folder of ['C:\\work\\b', 'C:/work/b', '/work/b', '../b', 'file:///work/b']) assert.equal(overrideKey(folder), null, folder);
  });
});

describe('test setup: the file stays the user\'s', () => {
  /** An environment for the config functions alone. */
  const place = (config: string) => {
    const dir = tmpDir();
    const env: NodeJS.ProcessEnv = { ...cleanEnv(), MATE_HOME: join(dir, 'home'), NM_HOME: join(dir, 'nm'), MATE_NO_MISTAKES: fakeNm };
    const file = join(dir, 'nm', 'config.yaml');
    mkdirSync(join(dir, 'nm'));
    writeFileSync(file, config);
    return { dir, env, read: () => readFileSync(file, 'utf8'), set: (t: string) => writeFileSync(file, t) };
  };
  const guidance = (project: string, remote = REMOTE) => ({ project, remote, text: `Install: x\n\n- a: b # c ${project}` });

  it('gives the exact bytes back for any line ends, with several projects, in any order', () => {
    const configs = [USER_CONFIG, USER_CONFIG.replaceAll('\n', '\r\n'), 'agent: auto', 'agent: auto\r\nlog_level: info', 'agent: auto\n\n\n', '# only a comment\n', 'repository_overrides:\nagent: auto\n'];
    for (const config of configs) {
      const p = place(config);
      try {
        saveGuidance('one', guidance('one'), p.env);
        const once = p.read();
        saveGuidance('two', guidance('two', 'git@github.com:example/two.git'), p.env);
        const both = p.read();
        saveGuidance('one', guidance('one'), p.env);
        assert.equal(p.read(), both, 'saving the first again does not reorder them');
        assert.equal(readGuidance('one', p.env).block?.text, 'Install: x\n\n- a: b # c one');
        assert.equal((both.match(/^repository_overrides:/gm) ?? []).length, 1);
        if (config.includes('\r\n')) assert.doesNotMatch(both, /[^\r]\n/, 'mate uses the line ends of the file');
        removeGuidance('two', {}, p.env);
        assert.equal(p.read(), once);
        removeGuidance('one', { last: true }, p.env);
        assert.equal(p.read(), config, JSON.stringify(config.slice(0, 40)));
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('joins an entry the user wrote for the same repository, however its URL is spelled, and leaves one with test instructions alone', () => {
    const entry = '# mine\nrepository_overrides:\n  git@GitHub.com:Example/Shop:\n    commit:\n      fix_message: "x: {{.Summary}}"\n';
    const p = place(entry);
    try {
      assert.equal(saveGuidance('shop', guidance('shop'), p.env).placed?.kind, 'mate');
      assert.match(p.read(), /Example\/Shop:\n {4}# >>> mate .*\n {4}test:\n {6}instructions: \|\n {8}Install: x/);
      assert.equal(withoutMate(p.read()), entry);
      const own = `${entry}    test:\n      instructions: mine\nagent_crash_retries: 2\n`;
      p.set(own);
      assert.equal(saveGuidance('shop', guidance('shop'), p.env).placed?.kind, 'taken');
      assert.equal(p.read(), own);
    } finally {
      cleanup(p.dir);
    }
  });

  it('keeps any value but 0 the user gave agent_crash_retries', () => {
    for (const line of ['agent_crash_retries: 3 # mine', '"agent_crash_retries": 2', 'agent_crash_retries: 1']) {
      const p = place(`${line}\n`);
      try {
        assert.equal(saveGuidance('shop', guidance('shop'), p.env).retries, null);
        assert.equal((p.read().match(/agent_crash_retries/g) ?? []).length, 1);
        removeGuidance('shop', { last: true }, p.env);
        assert.equal(p.read(), `${line}\n`);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('switches the 0 no-mistakes writes into a new file to 1 once, says so, and gives it back with the last project', () => {
    for (const line of ['agent_crash_retries: 0', '"agent_crash_retries":   0  # the default\r']) {
      const config = `# Additional attempts (0-3, opt-in).\n${line}\nauto_fix:\n  review: 0\n`;
      const s = shop(config);
      try {
        const added = s.add();
        assert.match(added.out, /crash retries: switched agent_crash_retries from 0 to 1 in .*config\.yaml/);
        assert.match(s.read(), /^"?agent_crash_retries"?: +1\b.*was 0/m);
        assert.equal(readFileSync(`${s.file}.before-mate`, 'utf8'), config);
        assert.doesNotMatch(s.add().out, /crash retries/, 'said once');
        assert.match(cli(s.env, ['test-setup', 'shop']).out, /agent_crash_retries: 1 \(switched on by mate, was 0\)/);
        // Another project still uses the pipeline: it stays on.
        cli(s.env, ['add', s.source, '--name', 'second']);
        assert.doesNotMatch(cli(s.env, ['remove', 'shop']).out, /crash retries/);
        assert.match(s.read(), /was 0/);
        assert.match(cli(s.env, ['remove', 'second']).out, /set agent_crash_retries back to 0/);
        assert.equal(s.read(), config);
        assert.match(s.add('--name', 'third').out, /switched agent_crash_retries/, 'mate gave it back, not the user, so a later project may turn it on again');
      } finally {
        cleanup(s.dir);
      }
    }
  });

  it('leaves a 0 the user set back for good, however they wrote it', () => {
    const start = 'agent_crash_retries: 0\nagent: auto\n';
    const back: Record<string, (text: string) => string> = {
      'only the number': (t) => t.replace(/^agent_crash_retries: 1/m, 'agent_crash_retries: 0'),
      'the whole line': (t) => t.replace(/^agent_crash_retries: 1.*$/m, 'agent_crash_retries: 0'),
    };
    for (const config of [start, 'agent: auto\n']) {
      for (const [how, change] of Object.entries(back)) {
        const s = shop(config);
        try {
          assert.match(s.add().out, /crash retries: (switched|added)/);
          const off = change(s.read());
          assert.notEqual(off, s.read());
          writeFileSync(s.file, off);
          s.push({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) });
          cli(s.env, ['sync', 'shop']);
          assert.match(s.add().out, /test setup: saved/);
          const line = /^agent_crash_retries: 0.*$/m;
          assert.equal(line.exec(s.read())?.[0], line.exec(off)?.[0], how);
          cli(s.env, ['remove', 'shop']);
          assert.equal(line.exec(s.read())?.[0], line.exec(off)?.[0], how);
          const again = s.add('--name', 'again');
          assert.match(again.out, /test setup: saved/);
          assert.doesNotMatch(again.out, /crash retries/, how);
          assert.match(s.read(), line);
        } finally {
          cleanup(s.dir);
        }
      }
    }
  });

  it('never overwrites an edited block: not on add, not on remove, and --off prints what it takes out', () => {
    const s = shop();
    try {
      s.add();
      const edited = s.read().replace('Start: `npm run dev`.', 'Start: `npm run dev -- --port 4000`.');
      writeFileSync(s.file, edited);
      s.push({ 'package.json': JSON.stringify({ scripts: { dev: 'vite', test: 'jest' } }) });
      assert.match(s.add().out, /your own version in .* is kept/);
      assert.equal(s.read(), edited);
      assert.match(cli(s.env, ['test-setup', 'shop']).out, /shop: your own version[\s\S]*--port 4000/);
      const off = cli(s.env, ['test-setup', 'shop', '--off']);
      assert.match(off.out, /Your own version was taken out\. It said:[\s\S]*--port 4000[\s\S]*shop: off/);
      assert.equal(withoutMate(s.read()), USER_CONFIG);
      assert.doesNotMatch(s.read(), /example\/shop/);
      writeFileSync(s.file, edited);
      assert.match(cli(s.env, ['remove', 'shop']).out, /was changed by you, so it is still there/);
      assert.equal(s.read(), edited.replace(`${RETRIES}\n`, ''));
    } finally {
      cleanup(s.dir);
    }
  });

  it('settings the user adds under mate\'s entry count as an edit, so they are never orphaned', () => {
    const p = place('agent: auto\n');
    try {
      saveGuidance('shop', guidance('shop'), p.env);
      const extended = `${p.read()}    commit:\n      fix_message: "x"\n`;
      p.set(extended);
      assert.equal(removeGuidance('shop', {}, p.env).kept, true);
      assert.equal(p.read(), extended);
    } finally {
      cleanup(p.dir);
    }
  });

  it('mate remove gives the file back byte for byte, or no file when there was none', () => {
    for (const config of [USER_CONFIG, null]) {
      const s = shop(config);
      try {
        s.add();
        assert.ok(existsSync(s.file));
        assert.equal(existsSync(`${s.file}.before-mate`), config !== null, 'a file mate made itself is no copy of the user\'s');
        assert.match(cli(s.env, ['remove', 'shop']).out, /Took its test setup out/);
        assert.equal(existsSync(s.file) ? s.read() : null, config);
      } finally {
        cleanup(s.dir);
      }
    }
  });
});

describe('mate test-setup', () => {
  it('shows it, keeps a note through updates, and stays off until it is turned on', () => {
    const s = shop();
    try {
      s.add();
      const command = (...args: string[]) => cli(s.env, ['test-setup', 'shop', ...args]);
      assert.match(command().out, /shop: kept up to date by mate[\s\S]*agent_crash_retries: 1 \(added by mate\)[\s\S]*Install: `npm ci`/);
      assert.match(command('--note', 'Sign in as the account in docs/TESTING.md.').out, /never over staying on this machine\):\nSign in as the account/);
      s.push({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) });
      cli(s.env, ['sync', 'shop']);
      assert.doesNotMatch(s.add().out, /did not find/, 'a note answers what the files do not say');
      assert.match(s.read(), /Sign in as the account in docs\/TESTING\.md\./);
      assert.match(command('--off').out, /shop: off/);
      s.add();
      assert.doesNotMatch(s.read(), /example\/shop/);
      assert.match(command('--on').out, /shop: kept up to date by mate[\s\S]*Sign in as the account/);
      const cleared = command('--note', '').out;
      assert.doesNotMatch(cleared, /Sign in as the account/);
      assert.match(cleared, /mate did not find a test command\. Add what you know/);
      const key = ['gh', 'p_', 'a1'.repeat(20)].join('');
      const refused = command('--note', `log in with ${key}`);
      assert.equal(refused.code, 1);
      assert.match(refused.err, /looks like a secret/);
      assert.ok(!refused.err.includes(key));
    } finally {
      cleanup(s.dir);
    }
  });
});

describe('test setup: what it reads from a project', () => {
  it('names variables but never a value, and says what the files do not', () => {
    const { text, gaps } = setupFor(SHOP);
    assert.match(text, /\(names only, from \.env\.example; .*\): DATABASE_URL, MAIL_KEY\./);
    assert.doesNotMatch(text, /made-up|db\.example\.com|abc/);
    assert.match(text, /README\.md \(Getting started\)/);
    assert.match(text, /test account, .* described in README\.md line 5/);
    assert.match(text, /Tests: `npm run test`\. One file: `npx vitest run <file>`\./);
    assert.match(text, /Never open the deployed site/);
    assert.deepEqual(gaps, []);
    const bare = setupFor({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) });
    assert.deepEqual(bare.gaps, ['a test command', 'how to sign in with a local test account (nothing to do when it has no sign-in)']);
    assert.match(bare.text, /The files name no local test account|the files name no local test account/);
    assert.deepEqual(setupFor({ 'a.txt': '' }).gaps, ['how to install, start or test it']);
  });

  it('never offers a script that reaches out of this machine, also through another script', () => {
    const scripts = { migrate: 'supabase db push --linked', dev: 'npm run migrate && next dev', start: 'node server.js --prod', test: 'curl https://shop.example.com/health' };
    const { text } = setupFor({ 'package.json': JSON.stringify({ scripts }), Makefile: 'dev: build\n\t./deploy.sh\ntest:\n\tpytest\n' });
    assert.doesNotMatch(text, /npm run (dev|start|test)|make dev|shop\.example\.com/);
    assert.match(text, /Tests: `make test`/);
    assert.match(setupFor({ 'package.json': JSON.stringify({ scripts: { start: 'NODE_ENV=production node server.js' } }) }).text, /Start: `npm run start`/);
  });

  it('takes the package manager from the nearest lockfile and gives each command its folder', () => {
    const { text } = setupFor({
      'package.json': '{"workspaces":["web"]}',
      'pnpm-lock.yaml': '',
      'web/package.json': JSON.stringify({ scripts: { dev: 'next dev', test: 'vitest' } }),
      'worker/package.json': JSON.stringify({ scripts: { start: 'node worker.js' } }),
      'tools/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      'tools/yarn.lock': '',
      'test/app/package.json': JSON.stringify({ scripts: { dev: 'nope' } }),
    });
    assert.match(text, /Install: `pnpm install --frozen-lockfile`, then `yarn install --frozen-lockfile` in tools\/\./);
    // A worker's "start" is not the way to start the app when something has a development script.
    assert.match(text, /Start: `pnpm run dev` in web\/\.\n/);
    // A bare vitest would watch forever.
    assert.match(text, /`yarn run test` in tools\/, `pnpm exec vitest run` in web\//);
  });

  it('reads the test commands CI runs, in the folder CI runs them, and nothing that is not a plain command', () => {
    const ci = `jobs:\n  t:\n    steps:\n      - uses: actions/checkout@v4\n      - run: node --test "src/**/*.test.ts"\n      - name: Rust\n        run: cargo test\n        working-directory: src-tauri\n      - run: pytest && ./deploy.sh\n      - run: |\n          go test ./...\n      - run: npm run lint\n`;
    const { text } = setupFor({ '.github/workflows/ci.yml': ci });
    assert.match(text, /Tests: `node --test "src\/\*\*\/\*\.test\.ts"`, `cargo test` in src-tauri\/\./);
    assert.doesNotMatch(text, /deploy\.sh|`go test|npm run lint/);
    assert.doesNotMatch(setupFor({ '.github/workflows/ci.yml': `defaults:\n  run:\n    working-directory: api\n${ci}` }).text, /cargo test/);
  });

  it('reads other stacks and local services, and names a program this machine does not have', () => {
    const { text } = setupFor(
      { 'uv.lock': '', 'pyproject.toml': '[dependency-groups]\ndev = ["pytest"]\n', 'compose.yaml': 'services:\n  db:\n    image: postgres\n    ports:\n      - "5432:5432"\n  cache:\n    image: redis\nvolumes:\n  data:\n' },
      (tool) => tool !== 'uv',
    );
    assert.match(text, /Install: `uv sync`\./);
    assert.match(text, /Tests: `uv run pytest`\./);
    assert.match(text, /`docker compose -f compose\.yaml up -d --wait` starts db, cache\./);
    assert.match(text, /Not found on this machine's PATH: uv\./);
    assert.doesNotMatch(setupFor({ 'uv.lock': '', 'pyproject.toml': '' }).text, /pytest/);
  });
});

// Only where the real tool is installed (not in CI): its doctor reads a temporary NM_HOME, asks no model and starts no daemon.
const realNm = resolveExecutable('no-mistakes');
describe('test setup with the real no-mistakes', { skip: realNm ? false : 'no-mistakes is not installed' }, () => {
  it('loads what mate writes beside the user\'s override, and refuses a file it cannot load', () => {
    const s = shop(USER_CONFIG, SHOP, { MATE_NO_MISTAKES: realNm! });
    try {
      assert.match(s.add().out, /test setup: saved/);
      const doctor = spawnSync(realNm!, ['doctor'], { env: { ...s.env, NO_MISTAKES_NO_UPDATE_CHECK: '1' }, cwd: s.dir, encoding: 'utf8' });
      assert.doesNotMatch(doctor.stdout, /load config/);
      const broken = `${USER_CONFIG}no_such_setting: 1\n`;
      writeFileSync(s.file, broken);
      assert.match(s.add().out, /was not changed: no-mistakes cannot load it: .*no_such_setting/);
      assert.equal(s.read(), broken);
    } finally {
      cleanup(s.dir);
    }
  });
});
