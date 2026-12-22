import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUBJECT_FORMAT } from '../src/commit.ts';
import { riskyChanges, riskyRefusal } from '../src/risky.ts';

const classifier = fileURLToPath(new URL('./classify-ci.mjs', import.meta.url));

it('classifies real tree diffs using the full matrix for ambiguous or OS-sensitive changes', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'mate-ci-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (path, text = 'fixture') => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const commit = (title) => {
    git('add', '-A');
    git('commit', '-qm', title);
    return git('rev-parse', 'HEAD');
  };
  function classify(base, head, event = 'pull_request') {
    const result = spawnSync(process.execPath, [classifier], { cwd, env: { ...process.env, BASE: base, HEAD: head, EVENT: event }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  try {
    git('init', '-q', '-b', 'main');
    for (const path of ['src/plain.ts', 'README.md', 'LICENSE', 'docs/FEATURE-MAP.md']) write(path);
    const policySources = new Map(['src/risky.ts', 'src/commit.ts'].map((path) => [path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')]));
    for (const [path, source] of policySources) write(path, source);
    write('src/shell.ts', 'export const shell = process.platform;\nexport const total = 1;');
    write('src/terminal.ts');
    const base = commit('base');
    const route = (expected, edit, onMain = expected) => {
      git('checkout', '--detach', '-q', base);
      edit();
      const head = commit(expected);
      assert.equal(classify(base, head), expected);
      assert.equal(classify(base, head, 'push'), onMain);
    };
    route('skip', () => write('docs/plans/work.md'));
    for (const path of ['README.md', 'LICENSE', 'docs/FEATURE-MAP.md', 'roles/example.md']) {
      route('linux', () => write(path, 'updated'));
    }
    for (const [path, source] of policySources) route('linux', () => write(path, `${source}\n// Edited policy.\n`));
    for (const source of ["import fs from 'node:fs';", "export const order = 'a'.localeCompare('b');"]) {
      route('nomac', () => write('src/risky.ts', source), 'full');
    }
    route('full', () => write('src/risky.ts', 'export const platform = process.platform;'));
    for (const path of ['src/plain.ts', 'src/new.ts', 'test/unit.test.ts']) {
      route('nomac', () => { write('README.md', 'updated'); write(path, 'export const total = 1;'); write('docs/note.md'); }, 'full');
    }
    for (const source of ['if (process.platform === "win32") run();', "import { spawn } from 'node:child_process';", 'fchmodSync(file, 0o755);',
      "if (platform() !== 'linux') run();", 'import cp from "child_process";', 'spawn(file, args, { detached: true });', '\0 process.platform']) {
      route('full', () => write('src/new.ts', source));
      route('nomac', () => write('test/new.test.ts', source), 'full');
    }
    route('full', () => write('src/proc.ts', 'export const total = 1;'));
    // Removing the OS-specific part still changes it.
    route('full', () => write('src/shell.ts', 'export const total = 1;'));
    route('nomac', () => write('src/shell.ts', 'export const shell = process.platform;\nexport const total = 2;'), 'full');
    for (const path of ['package.json', '.github/classify-ci.mjs', 'prompts/entry.js', 'docs/unknown.js']) {
      route('full', () => { write('src/risky.ts', 'updated'); write(path, 'updated'); });
    }
    route('full', () => git('mv', 'src/terminal.ts', 'docs/terminal.md'));
    route('full', () => git('rm', 'src/risky.ts'));
    route('full', () => git('rm', 'docs/FEATURE-MAP.md'));
    route('full', () => {
      if (process.platform === 'win32') git('update-index', '--chmod=+x', 'src/risky.ts');
      else chmodSync(join(cwd, 'src/risky.ts'), 0o755);
    });
    if (process.platform !== 'win32') route('full', () => write('docs/newline\npath.md'));
    assert.equal(classify('0'.repeat(40), base), 'full');
    assert.equal(classify('a'.repeat(40), base), 'full');
    assert.equal(classify(base, base), 'full');
    // An earlier commit outside the new ancestry can contain an OS-sensitive
    // path absent from the replacement tree. Comparing both trees sees it.
    git('checkout', '--detach', '-q', base);
    write('src/removed-by-force-push.ts');
    const beforeForcePush = commit('previous history');
    git('checkout', '--detach', '-q', base);
    write('docs/note.md');
    assert.equal(classify(beforeForcePush, commit('replacement history')), 'full');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it('covers the portable policy modules with path strings and prompt text', () => {
  assert.deepEqual(
    riskyChanges(['apps\\web\\package.json', 'apps/web/package.json', 'src\\server\\run.ts']),
    [{ file: 'apps\\web\\package.json', why: 'dependencies' }, { file: 'apps/web/package.json', why: 'dependencies' }],
  );
  assert.match(riskyRefusal('build', 'sample', ['.github/workflows/test.yml']), /needs|wait for the user's yes/);
  assert.equal(riskyRefusal('build', 'sample', ['src/index.ts']), null);
  assert.match(SUBJECT_FORMAT, /type\(scope\): imperative summary/);
});
