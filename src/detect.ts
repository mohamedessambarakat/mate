import { posix } from 'node:path';
import { resolveExecutable } from './command.ts';
import { secretContents } from './git.ts';
import { run } from './proc.ts';
import { defaultBranch } from './projects.ts';

/**
 * How to install, start and test a project, read from the files on its default branch: no command is run and no model is asked, so it
 * takes well under a second and gives the same answer every time. Only what a file states is reported. Names (scripts, services,
 * variables, headings) are copied from the project only when they are plain, and never a value, a whole script or free text.
 */
export interface Setup {
  /** The guidance for the pipeline's Test step: flat lines, because no-mistakes drops indentation. */
  text: string;
  /** What the files did not say, for the user. */
  gaps: string[];
}

/** The project's files at one commit. */
export interface Files {
  list: readonly string[];
  read(path: string): string;
}

const MAX_PACKAGES = 6;
const MAX_NAMES = 40;
/** Folders whose manifests are not the app. */
const NOT_APP = /(^|\/)(node_modules|vendor|tests?|__tests__|e2e|fixtures?|examples?|templates?|docs?|dist|build)\//i;
/** A script that may reach something outside this machine is never offered. */
const OUTWARD = /\b(deploy|publish|release|push)\b|--remote\b|\bprod(uction)?\b|https?:\/\/(?!localhost\b|127\.0\.0\.1\b|0\.0\.0\.0\b)/i;
const staysLocal = (body: string): boolean => !OUTWARD.test(body.replace(/\bNODE_ENV=("|')?production\b/g, ''));
/** One plain command line: no shell operators, substitutions or line breaks. */
const PLAIN_COMMAND = /^[\w@%+=:,./"'* -]{1,200}$/;

const list = (names: readonly string[]): string => (names.length > MAX_NAMES ? `${names.slice(0, MAX_NAMES).join(', ')} and ${names.length - MAX_NAMES} more` : names.join(', '));
const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

/** One command, with the folder it runs in ("" is the root). */
interface Command {
  run: string;
  dir: string;
}
const show = (c: Command): string => `\`${c.run}\`${c.dir ? ` in ${c.dir}/` : ''}`;

interface Manager {
  lock: string;
  tool: string;
  install: string;
  exec: string;
}
const MANAGERS: readonly Manager[] = [
  { lock: 'pnpm-lock.yaml', tool: 'pnpm', install: 'pnpm install --frozen-lockfile', exec: 'pnpm exec' },
  { lock: 'yarn.lock', tool: 'yarn', install: 'yarn install --frozen-lockfile', exec: 'yarn' },
  { lock: 'bun.lock', tool: 'bun', install: 'bun install --frozen-lockfile', exec: 'bunx' },
  { lock: 'bun.lockb', tool: 'bun', install: 'bun install --frozen-lockfile', exec: 'bunx' },
  { lock: 'package-lock.json', tool: 'npm', install: 'npm ci', exec: 'npx' },
];
const NO_LOCK: Manager = { lock: '', tool: 'npm', install: 'npm install', exec: 'npx' };

/** Other stacks: a file that settles the commands, and the word a file must hold before its test command is certain. */
const STACKS: readonly { file: RegExp; install: string; test: string; needs?: { files: RegExp; word: RegExp } }[] = [
  { file: /^uv\.lock$/, install: 'uv sync', test: 'uv run pytest', needs: { files: /^pyproject\.toml$/, word: /\bpytest\b/ } },
  { file: /^poetry\.lock$/, install: 'poetry install', test: 'poetry run pytest', needs: { files: /^pyproject\.toml$/, word: /\bpytest\b/ } },
  { file: /^requirements\.txt$/, install: 'python -m pip install -r requirements.txt (in a virtual environment)', test: 'python -m pytest', needs: { files: /^(requirements.*\.txt|pyproject\.toml|pytest\.ini)$/, word: /\bpytest\b/ } },
  { file: /^go\.mod$/, install: 'go mod download', test: 'go test ./...' },
  { file: /^Cargo\.toml$/, install: 'cargo fetch', test: 'cargo test' },
  { file: /^gradlew$/, install: '', test: './gradlew test' },
  { file: /^mvnw$/, install: '', test: './mvnw test' },
  { file: /^[^/]+\.slnx?$/, install: 'dotnet restore', test: 'dotnet test' },
  { file: /^Gemfile\.lock$/, install: 'bundle install', test: 'bundle exec rspec', needs: { files: /^Gemfile\.lock$/, word: /\brspec\b/ } },
  { file: /^composer\.lock$/, install: 'composer install', test: 'vendor/bin/phpunit', needs: { files: /^composer\.json$/, word: /phpunit\/phpunit/ } },
  { file: /^pubspec\.lock$/, install: 'flutter pub get', test: 'flutter test', needs: { files: /^pubspec\.yaml$/, word: /\bflutter_test\b/ } },
];

const DOCS = /^(docs\/)?(readme|agents|claude|contributing|development|testing)\.md$/i;
const DOC_HEADING = /\b(commands?|install(ation|ing)?|set ?up|getting started|quick ?start|run(ning)?|develop(ment|ing)?|local(ly)?|tests?|testing|sign[- ]?in|log[- ]?in|environment)\b/i;
const TEST_ACCOUNT = /\b(test|demo|seed(ed)?|local) (account|user|login|credential)s?\b/i;
const TEST_ACCOUNT_ENV = /\b(?:E2E|TEST|DEMO|PLAYWRIGHT|CYPRESS)_[A-Z0-9_]*(?:EMAIL|USER|USERNAME|PASSWORD|LOGIN)\b/g;
const ENV_EXAMPLE = /(^|\/)\.env(\.[\w-]+)*\.(example|sample|template)$/;

interface Package {
  dir: string;
  manager: Manager;
  scripts: Record<string, string>;
}

/** Reads the setup from a project's files. `installed` says whether a program is on this machine's PATH. */
export function detectSetup(files: Files, installed: (tool: string) => boolean): Setup {
  const has = new Set(files.list);
  const used = new Set<string>();
  const read = (path: string): string => {
    used.add(path);
    return files.read(path);
  };
  const install: Command[] = [];
  const start: Command[] = [];
  const tests: Command[] = [];
  const oneFile: Command[] = [];
  const e2e: Command[] = [];
  let node = '';

  // JavaScript: the package manager comes from the nearest lockfile, the commands from the scripts.
  const packages: Package[] = files.list
    .filter((f) => /(^|\/)package\.json$/.test(f) && !NOT_APP.test(f) && f.split('/').length <= 3)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
    .flatMap((f): Package[] => {
      let json: { scripts?: unknown; engines?: { node?: unknown } } | null;
      try {
        json = JSON.parse(read(f));
      } catch {
        return []; // not a manifest any tool could use
      }
      const dir = posix.dirname(f) === '.' ? '' : posix.dirname(f);
      const up = (d: string): [string, Manager] | null => {
        const found = MANAGERS.find((m) => has.has(posix.join(d, m.lock)));
        return found ? [d, found] : d ? up(posix.dirname(d) === '.' ? '' : posix.dirname(d)) : null;
      };
      const [at, manager] = up(dir) ?? [dir, NO_LOCK];
      if (manager.lock) used.add(posix.join(at, manager.lock));
      const berry = manager.tool === 'yarn' && has.has(posix.join(at, '.yarnrc.yml'));
      const command = berry ? 'yarn install --immutable' : manager.install;
      if (!install.some((c) => c.run === command && c.dir === at)) install.push({ run: command, dir: at });
      if (!dir && typeof json?.engines?.node === 'string' && /^[\w.<>=^~|* -]{1,40}$/.test(json.engines.node)) node = json.engines.node;
      const scripts = Object.entries((json?.scripts ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && /^[\w:.-]{1,60}$/.test(e[0]));
      return [{ dir, manager, scripts: Object.fromEntries(scripts) }];
    });
  /** A script with everything it starts: its pre and post scripts, and the scripts it names. */
  const whole = (p: Package, name: string, seen = new Set<string>()): string => {
    const body = p.scripts[name];
    if (body === undefined || seen.has(name)) return '';
    seen.add(name);
    const words = /\b(run|npm|pnpm|yarn|bun|run-[sp]|concurrently)\b/.test(body) ? body.split(/[^\w:.-]+/).map((w) => w.replace(/^npm:/, '')) : [];
    return [body, ...[`pre${name}`, `post${name}`, ...words].map((n) => (Object.hasOwn(p.scripts, n) ? whole(p, n, seen) : ''))].join(' ; ');
  };
  const usable = (p: Package, name: string): boolean => Object.hasOwn(p.scripts, name) && staysLocal(whole(p, name));
  // In a Tauri app the dev script is only the web half: the app itself starts through the tauri script.
  const tauri = (p: Package): boolean => p.scripts.tauri === 'tauri' && has.has(posix.join(p.dir, 'src-tauri/tauri.conf.json'));
  const starters = (names: readonly string[]): Command[] =>
    packages.flatMap((p) => names.filter((n) => usable(p, n)).slice(0, 1).map((n) => ({ run: tauri(p) ? `${p.manager.exec} tauri dev` : `${p.manager.tool} run ${n}`, dir: p.dir })));
  // "start" is often the production server or a background worker, so it counts only where nothing has a development script.
  const dev = starters(['dev', 'start:dev', 'develop']);
  start.push(...(dev.length ? dev : starters(['start', 'serve'])).slice(0, MAX_PACKAGES));
  for (const p of packages) {
    const body = p.scripts.test?.trim() ?? '';
    if (usable(p, 'test') && !/no test specified/i.test(body) && !/--watch\b/.test(body)) {
      // A bare "vitest" watches for changes and never ends in a terminal.
      tests.push({ run: body === 'vitest' ? `${p.manager.exec} vitest run` : `${p.manager.tool} run test`, dir: p.dir });
      const single = /^vitest( run)?$/.test(body) ? 'vitest run' : body === 'jest' ? 'jest' : body === 'playwright test' ? 'playwright test' : '';
      if (single) oneFile.push({ run: `${p.manager.exec} ${single} <file>`, dir: p.dir });
      else if (/^node --test( ["']?[^\s"'-][^\s"']*["']?)*$/.test(body)) oneFile.push({ run: 'node --test <file>', dir: p.dir });
    }
    for (const name of Object.keys(p.scripts)) if (/^(test:)?e2e$/.test(name) && usable(p, name)) e2e.push({ run: `${p.manager.tool} run ${name}`, dir: p.dir });
  }

  for (const s of STACKS) {
    const file = files.list.find((f) => s.file.test(f));
    if (!file) continue;
    used.add(file);
    if (s.install) install.push({ run: s.install, dir: '' });
    if (!s.needs || files.list.some((f) => s.needs!.files.test(f) && s.needs!.word.test(read(f)))) tests.push({ run: s.test, dir: '' });
  }

  // make and just: a target counts by its name, unless its own recipe reaches out.
  for (const [file, tool] of [['Makefile', 'make'], ['justfile', 'just']] as const) {
    if (!has.has(file)) continue;
    const targets = new Map<string, string>();
    let target = '';
    for (const line of read(file).split(/\r?\n/)) {
      const m = /^([A-Za-z][\w-]*)[^:=]*:(?!=)(.*)$/.exec(line);
      if (m) targets.set((target = m[1]!), m[2]!);
      else if (target && /^\s+\S/.test(line)) targets.set(target, `${targets.get(target)}\n${line}`);
    }
    const pick = (names: readonly string[]): Command[] => names.filter((n) => targets.has(n) && staysLocal(targets.get(n)!)).slice(0, 1).map((n) => ({ run: `${tool} ${n}`, dir: '' }));
    install.push(...pick(['setup', 'install', 'bootstrap']));
    start.push(...pick(['dev', 'run', 'start', 'serve']));
    tests.push(...pick(['test', 'tests']));
  }

  // What CI runs is a test command that works on a clean checkout, also where no script names it.
  for (const file of files.list.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f))) {
    const steps = read(file).split(/^(?=\s*- )/m);
    // A folder set for the whole job or file applies to steps that do not say so.
    if (steps.some((s) => /^\s*defaults:/m.test(s))) continue;
    for (const step of steps) {
      const line = /^\s*(?:- )?run:\s*(?!\s*[|>])(.+?)\s*$/m.exec(step)?.[1] ?? '';
      const folder = /^\s*(?:- )?working-directory:\s*(.+?)\s*$/m.exec(step)?.[1]?.replace(/^\.\/|\/$/g, '') ?? '';
      if (folder && !/^[\w./-]+$/.test(folder)) continue;
      if (!/^(node --test|npx (vitest|jest|playwright)|(uv run |poetry run |python -m )?pytest|go test|cargo test|dotnet test)\b/.test(line)) continue;
      if (PLAIN_COMMAND.test(line) && staysLocal(line) && !tests.some((t) => t.run === line && t.dir === folder)) tests.push({ run: line, dir: folder === '.' ? '' : folder });
    }
  }

  const services: string[] = [];
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find((f) => has.has(f));
  if (compose) {
    const body = read(compose).split(/\r?\n/);
    const at = body.findIndex((l) => /^services:\s*(#.*)?$/.test(l));
    const rest = at < 0 ? [] : body.slice(at + 1);
    const end = rest.findIndex((l) => /^[^\s#]/.test(l));
    const inside = end < 0 ? rest : rest.slice(0, end);
    const indent = /^ +(?=[\w.-]+:)/.exec(inside.find((l) => /^ +[\w.-]+:/.test(l)) ?? '')?.[0];
    if (indent) for (const l of inside) if (l.startsWith(indent)) services.push(...(/^([\w.-]+):\s*(#.*)?$/.exec(l.slice(indent.length))?.slice(1, 2) ?? []));
  }
  const supabase = has.has('supabase/config.toml');
  if (supabase) used.add('supabase/config.toml');

  const envs = files.list.filter((f) => ENV_EXAMPLE.test(f) && !NOT_APP.test(f)).map((f) => ({ file: f, names: uniq([...read(f).matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]!)) }));

  const documented: string[] = [];
  const accounts: string[] = [];
  let accountEnv: string[] = envs.flatMap((e) => e.names.filter((n) => n.match(TEST_ACCOUNT_ENV)?.[0] === n));
  for (const file of files.list.filter((f) => DOCS.test(f))) {
    const headings: string[] = [];
    let fenced = false;
    for (const [i, line] of read(file).split(/\r?\n/).entries()) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      const h = fenced ? null : /^#{1,4}\s+(.+?)\s*#*$/.exec(line)?.[1]?.replace(/[^\w .,&'()/+-]/g, '').trim();
      if (h && h.length <= 60 && DOC_HEADING.test(h)) headings.push(h);
      if (TEST_ACCOUNT.test(line)) accounts.push(`${file} line ${i + 1}`);
      accountEnv.push(...(line.match(TEST_ACCOUNT_ENV) ?? []));
    }
    if (headings.length) documented.push(`${file} (${uniq(headings).slice(0, 4).join('; ')})`);
  }
  accountEnv = uniq(accountEnv);

  // The cheap check of a command: is its program on this machine at all?
  const tools = uniq([...install, ...start, ...tests].map((c) => c.run.split(' ')[0]!).filter((t) => !t.includes('/')));
  const missing = [...tools, ...(services.length || supabase ? ['docker'] : [])].filter((t) => !installed(t));

  const gaps: string[] = [];
  if (!install.length && !tests.length && !start.length) gaps.push('how to install, start or test it');
  else {
    if (!start.length) gaps.push('a command that starts it');
    if (!tests.length) gaps.push('a test command');
  }
  const signIn = accounts.length > 0 || accountEnv.length > 0;
  if (start.length && !signIn) gaps.push('how to sign in with a local test account (nothing to do when it has no sign-in)');

  const lines = [
    'How to install, start and test this project. mate read this from the files on the default branch and did not run the commands: use them first, and when one fails, work it out from the project and say so.',
    install.length || start.length || tests.length ? '' : 'The files settle no command: work it out from the project.',
    documented.length ? `The project documents it in: ${documented.join(', ')}.` : '',
    node ? `Node version: ${node}.` : '',
    install.length ? `Install: ${install.map(show).join(', then ')}.` : '',
    services.length ? `Local services: \`docker compose -f ${compose} up -d --wait\` starts ${list(services)}. Stop what you started when done.` : '',
    supabase ? 'Local database: `npx supabase start` runs the Supabase stack in supabase/config.toml on this machine.' : '',
    start.length ? `Start: ${start.map(show).join(', ')}.` : '',
    tests.length ? `Tests: ${uniq(tests.map(show)).join(', ')}.${oneFile.length ? ` One file: ${uniq(oneFile.map(show)).join(', ')}.` : ''} Run only the tests for what changed; CI runs the rest.` : '',
    e2e.length ? `Browser or end-to-end tests: ${e2e.map(show).join(', ')}.` : '',
    missing.length ? `Not found on this machine's PATH: ${missing.join(', ')}.` : '',
    ...envs.filter((e) => e.names.length).map((e) => `Environment variables (names only, from ${e.file}; a fresh worktree has no values for them): ${list(e.names)}.`),
    signIn
      ? `Sign-in: use only the project's test account, and only against a local or test backend${accounts.length ? `, described in ${accounts.slice(0, 3).join(', ')}` : ''}${accountEnv.length ? `; its variables are ${list(accountEnv)}` : ''}. When they are not set, test what is reachable without signing in and report the rest as not tested.`
      : start.length
        ? 'Sign-in: the files name no local test account. When a page needs one, test what is reachable without signing in and report the rest as not tested.'
        : '',
    'Stay on this machine: use only localhost and services you started. Never open the deployed site, use a real account, production data or a production key, make a paid API call, or send an email or message. Report what can only be checked that way as not tested.',
    'Never print the value of an environment variable.',
  ].filter(Boolean);
  // Names come from the project: one that looks like a key is a mistake there, and must not be copied on.
  const kept = lines.filter((text) => !secretContents([{ path: 'line', text }]).length);
  return { text: [...kept, `Read from: ${list([...used].sort())}.`].join('\n'), gaps };
}

/** A clone's files on origin's default branch, read from git: never the working tree, and a symlink is only its text. */
export function clonedFiles(clone: string): Files {
  const branch = defaultBranch(clone);
  const git = (args: string[]) => run('git', ['-C', clone, ...args], { timeoutMs: 30_000 });
  const remote = `refs/remotes/origin/${branch}`;
  const ref = branch && git(['rev-parse', '--verify', '--quiet', remote]).status === 0 ? remote : 'HEAD';
  const listed = git(['ls-tree', '-r', '-z', '--name-only', ref]);
  if (listed.error || listed.status !== 0) throw new Error(`git could not list its files: ${(listed.error?.message || listed.stderr).trim().slice(0, 200)}`);
  // A line break in a path would start a line of its own in the guidance.
  const list = listed.stdout.split('\0').filter((f) => f && /^[\w@%+=:,./ ()[\]-]+$/.test(f));
  return {
    list,
    read: (path) => {
      const r = git(['show', `${ref}:${path}`]);
      if (r.error || r.status !== 0) throw new Error(`git could not read ${path}: ${(r.error?.message || r.stderr).trim().slice(0, 200)}`);
      return r.stdout.slice(0, 500_000);
    },
  };
}

export const projectSetup = (clone: string, env: NodeJS.ProcessEnv): Setup => detectSetup(clonedFiles(clone), (tool) => resolveExecutable(tool, env) !== null);
