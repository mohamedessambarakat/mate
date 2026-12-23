import { createHash } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, withLock, writeJsonAtomic, writeTextAtomic } from './fsx.ts';
import { nmRoot, runNoMistakes } from './nmdaemon.ts';
import { dataDir, stateDir } from './paths.ts';

/**
 * mate's own part of the user's no-mistakes config (~/.no-mistakes/config.yaml): one marked block per project under
 * `repository_overrides`, and `agent_crash_retries: 1` when the file does not set that key or has the 0 no-mistakes itself writes into a
 * new file (once: a 0 that comes back is the user's).
 *
 * The file is edited by whole lines and never parsed and printed again, so every other byte (comments, order, line ends) stays.
 * no-mistakes itself is the YAML check: a candidate is written only after `no-mistakes doctor` loaded it in a temporary NM_HOME.
 * A shape this cannot place a line in safely is refused with the reason. Nothing here restarts the daemon: no-mistakes reads the file
 * again for every run.
 */

/** Written on mate's own lines. A line that no longer reads exactly like this is the user's. */
const RETRIES_LINE = 'agent_crash_retries: 1 # added by mate (set it to 0 to turn it off)';
/** Added at the end of an `agent_crash_retries: 0` line whose 0 mate made a 1. */
const SWITCHED = ' # switched on by mate, was 0 (set it back to 0 to keep it off)';
const HEADER_LINE = 'repository_overrides: # added by mate';
const BACKUP_SUFFIX = '.before-mate';

export const nmConfigPath = (env: NodeJS.ProcessEnv): string => join(nmRoot(env), 'config.yaml');

export interface Guidance {
  /** The mate project the block belongs to. */
  project: string;
  /** The repository's git URL, without credentials. */
  remote: string;
  text: string;
}

/**
 * A git URL as an override key, without any credentials in it: null when it is not one no-mistakes can match (a folder, file://).
 * An SSH user name stays, because it is part of the address.
 */
export function overrideKey(source: string): string | null {
  const s = source.trim();
  const url = /^(https?|ssh):\/\/(?:([^/@]*)@)?([^/@\s]+\/[^\s?#]+)$/i.exec(s);
  if (url) {
    const user = url[1]!.toLowerCase() === 'ssh' && url[2] ? `${url[2].split(':')[0]}@` : '';
    return `${url[1]!.toLowerCase()}://${user}${url[3]}`;
  }
  // scp-like (git@host:owner/repo.git), but not a Windows drive (C:\...).
  return /^(?:[\w.-]+@)?[\w.-]{2,}:(?!\/\/)[^\s\\]+$/.test(s) ? s : null;
}

/** What no-mistakes compares two override keys by (its "repository_overrides" reference). */
function sameRepository(a: string, b: string): boolean {
  const n = (key: string): string => {
    const m = /^(?:[a-z]+:\/\/)?(?:[^/@]*@)?([^/:]+)(?::(\d+)(?=\/))?[/:](.*)$/i.exec(key);
    if (!m) return key;
    const host = m[1]!.toLowerCase();
    const hosted = ['github.com', 'gitlab.com', 'bitbucket.org'].includes(host);
    const port = m[2] && !['80', '443', '22'].includes(m[2]) ? `:${m[2]}` : '';
    return `${host}${port}/${hosted ? m[3]!.toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\.git$/, '') : m[3]}`;
  };
  return n(a) === n(b);
}

/** A file's lines as split at \n: a \r stays on its line, and a final newline is an empty last line, so join('\n') gives the same bytes. */
const bare = (line: string): string => line.replace(/\r$/, '');
const indentOf = (line: string): number => /^ */.exec(line)![0].length;
const isContent = (line: string): boolean => !/^\s*(#|$)/.test(bare(line));

interface Key {
  at: number;
  name: string;
  /** What follows the colon on the same line, without a comment. */
  value: string;
}

function keyAt(lines: readonly string[], at: number, indent: number): Key | null {
  const line = bare(lines[at]!).replace(/^\uFEFF/, '');
  if (!isContent(line) || indentOf(line) !== indent) return null;
  const m = /^ *("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#-].*?)\s*:(?:\s+(.*))?$/.exec(line);
  if (!m) return null;
  const raw = m[1]!;
  const name = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw.startsWith("'") ? raw.slice(1, -1).replaceAll("''", "'") : raw;
  return { at, name, value: (m[2] ?? '').replace(/(^|\s)#.*$/, '').trim() };
}

/** The keys directly under the block key at line `parent` (-1: the top level), with the indent they share. */
function childKeys(lines: readonly string[], parent: number, fallbackIndent: number): { indent: number; keys: Key[] } {
  const own = parent < 0 ? -1 : indentOf(lines[parent]!);
  let indent: number | null = parent < 0 ? 0 : null;
  const keys: Key[] = [];
  for (let i = parent + 1; i < lines.length; i++) {
    if (!isContent(lines[i]!)) continue;
    const at = indentOf(lines[i]!);
    if (at <= own) break;
    indent ??= at;
    const key = keyAt(lines, i, indent);
    if (key) keys.push(key);
  }
  return { indent: indent ?? fallbackIndent, keys };
}

const START = /^( *)# >>> mate test setup: (\S+) ([0-9a-f]{12})\b/;
const startLine = (project: string, hash: string): string => `# >>> mate test setup: ${project} ${hash} (mate keeps this up to date until you edit it)`;
const endLine = (project: string): string => `# <<< mate test setup: ${project}`;
const hashOf = (body: readonly string[]): string => createHash('sha256').update(body.map(bare).join('\n')).digest('hex').slice(0, 12);

interface Block {
  start: number;
  end: number;
  indent: number;
  /** The lines between the markers. */
  body: string[];
  /** The body is not what mate wrote: it is the user's now. */
  edited: boolean;
}

function findBlock(lines: readonly string[], project: string): Block | null {
  const start = lines.findIndex((l) => START.exec(bare(l))?.[2] === project);
  if (start < 0) return null;
  const [, pad, , hash] = START.exec(bare(lines[start]!))!;
  const end = lines.findIndex((l, i) => i > start && bare(l).trim() === endLine(project));
  // Without its end marker nobody can say where mate's part stops, so it counts as edited.
  if (end < 0) return { start, end: start, indent: pad!.length, body: [], edited: true };
  const body = lines.slice(start + 1, end);
  // Deeper lines right after the end marker still belong to mate's key: the user added settings of their own to the entry.
  const next = lines.slice(end + 1).find(isContent);
  const extended = next !== undefined && indentOf(next) > pad!.length;
  return { start, end, indent: pad!.length, body, edited: extended || hashOf(body) !== hash };
}

/** A line only mate writes: a file that has one is no longer the user's file from before mate. */
const isMates = (line: string): boolean => [RETRIES_LINE, HEADER_LINE].includes(bare(line)) || bare(line).endsWith(SWITCHED) || START.test(bare(line));

/** The guidance inside a block, as no-mistakes reads it. */
const blockText = (b: Block): string => {
  const at = b.body.findIndex((l) => /^\s*instructions:/.test(l));
  const text = b.body.slice(at + 1).map(bare);
  const pad = Math.min(...text.filter((l) => l.trim()).map(indentOf));
  return text.map((l) => l.slice(pad)).join('\n').trimEnd();
};

/** A block's lines. `key` is left out inside an entry the user wrote, which has the key already. */
function renderBlock(g: Guidance, indent: number, withKey: boolean): string[] {
  const pad = ' '.repeat(indent);
  const inner = withKey ? `${pad}  ` : pad;
  const text = g.text.split(/\r?\n/).map((l) => l.trimEnd());
  const body = [...(withKey ? [`${pad}${JSON.stringify(g.remote)}:`] : []), `${inner}test:`, `${inner}  instructions: |`, ...text.map((l) => (l ? `${inner}    ${l}` : ''))];
  return [pad + startLine(g.project, hashOf(body)), ...body, pad + endLine(g.project)];
}

/** Put `added` after line `at`, with the file's own line ends and without giving a file that had no final newline one. */
function insert(lines: string[], at: number, added: readonly string[]): void {
  const cr = lines.length > 1 && lines[0]!.endsWith('\r') ? '\r' : '';
  const atEnd = at === lines.length - 1;
  if (atEnd && cr && !lines[at]!.endsWith('\r')) lines[at] += cr;
  lines.splice(at + 1, 0, ...added.map((l, i) => (atEnd && i === added.length - 1 ? l : l + cr)));
}

/** The reverse of insert. */
function cut(lines: string[], from: number, count: number): void {
  const last = lines[from + count - 1]!;
  lines.splice(from, count);
  if (from === lines.length && from > 0 && !last.endsWith('\r')) lines[from - 1] = bare(lines[from - 1]!);
}

/** Add a top-level line at the end of the file; returns where it is. */
function append(lines: string[], line: string): number {
  if (lines.length === 1 && lines[0] === '') {
    lines.unshift(line);
    return 0;
  }
  const at = lines.at(-1) === '' ? lines.length - 2 : lines.length - 1;
  insert(lines, at, [line]);
  return at + 1;
}

/** What became of a project's guidance in the file. */
export type Placed =
  | { kind: 'mate'; text: string }
  /** The block is there, changed by the user: left as it is. */
  | { kind: 'edited'; text: string }
  /** The user's own entry (or another project's block) already says how to test this repository. */
  | { kind: 'taken' };

function put(lines: string[], g: Guidance): Placed {
  const old = findBlock(lines, g.project);
  if (old?.edited) return { kind: 'edited', text: blockText(old) };
  if (old) {
    const next = renderBlock(g, old.indent, !/^\s*test:/.test(old.body[0] ?? ''));
    if (next.slice(1, -1).join('\n') !== old.body.map(bare).join('\n')) {
      cut(lines, old.start, old.end - old.start + 1);
      if (old.start === 0) throw new Error('its first line is a mate marker, which belongs under repository_overrides');
      insert(lines, old.start - 1, next);
    }
    return { kind: 'mate', text: g.text };
  }
  if (lines.filter(isContent).slice(1).some((l) => /^(---|\.\.\.)(\s|$)/.test(l))) throw new Error('it holds more than one YAML document');
  const overrides = childKeys(lines, -1, 0).keys.find((k) => k.name === 'repository_overrides');
  if (overrides?.value) throw new Error('its repository_overrides is written on one line; put each entry on its own lines');
  const at = overrides ? overrides.at : append(lines, HEADER_LINE);
  const { indent, keys } = childKeys(lines, at, 2);
  const own = keys.find((k) => sameRepository(k.name, g.remote));
  if (!own) {
    insert(lines, at, renderBlock(g, indent, true));
    return { kind: 'mate', text: g.text };
  }
  if (own.value) return { kind: 'taken' };
  const inside = childKeys(lines, own.at, indent + 2);
  if (inside.keys.some((k) => k.name === 'test')) return { kind: 'taken' };
  insert(lines, own.at, renderBlock(g, inside.indent, false));
  return { kind: 'mate', text: g.text };
}

/** Take a project's block out, and mate's header with the last entry under it. An edited block stays unless `edited` says to take it too. */
function drop(lines: string[], project: string, edited: boolean): { dropped: string | null; kept: boolean } {
  const old = findBlock(lines, project);
  if (!old) return { dropped: null, kept: false };
  if (old.edited && (!edited || old.end === old.start)) return { dropped: null, kept: true };
  cut(lines, old.start, old.end - old.start + 1);
  const header = lines.findIndex((l) => bare(l) === HEADER_LINE);
  if (header >= 0) {
    const next = lines.slice(header + 1).find((l) => bare(l).trim() !== '');
    if (next === undefined || !/^\s/.test(next)) cut(lines, header, 1);
  }
  return { dropped: blockText(old), kept: false };
}

const CHECK_PREFIX = 'nm-config-';
/** A check takes seconds: a folder older than this was left behind. */
const CHECK_LEFT_MS = 10 * 60_000;

/** Delete a folder a config was checked in. One that is still held stays for a later check: the verdict must not depend on it. */
function discard(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // sweep() takes it next time
  }
}

function sweep(parent: string): void {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(CHECK_PREFIX)) continue;
    const at = statSync(join(parent, name), { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && Date.now() - at > CHECK_LEFT_MS) discard(join(parent, name));
  }
}

/** What `no-mistakes doctor` says about a config text, read from a temporary NM_HOME: null when it loads. No model call, no daemon. */
function refusal(text: string, env: NodeJS.ProcessEnv): string | null {
  const parent = stateDir(env);
  mkdirSync(parent, { recursive: true });
  sweep(parent);
  const dir = mkdtempSync(join(parent, CHECK_PREFIX));
  try {
    writeFileSync(join(dir, 'config.yaml'), text, { mode: 0o600 });
    // doctor starts a detached check for a newer no-mistakes, which outlives it: on a slow network it would hold the folder it runs in for
    // as long as the request takes. So that check is off, and doctor runs outside the folder.
    const r = runNoMistakes(['doctor'], parent, { ...env, NM_HOME: dir, NO_MISTAKES_NO_UPDATE_CHECK: '1' });
    if (!r) return 'no-mistakes is not installed';
    const verdict = /gate validation\s+([\s\S]*)/.exec(r.stdout)?.[1];
    if (verdict === undefined) return `no-mistakes doctor did not say whether it can read it (${r.said || 'no output'})`;
    const problem = /load config \(([\s\S]*)\)/.exec(verdict)?.[1];
    return problem === undefined ? null : `no-mistakes cannot load it: ${problem.replace(/\s+/g, ' ').slice(0, 300)}`;
  } finally {
    discard(dir);
  }
}

function readConfig(path: string): string | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path);
  const text = raw.toString('utf8');
  if (!Buffer.from(text).equals(raw)) throw new Error('it is not UTF-8 text');
  return text;
}

/**
 * Change the config under its lock: `change` edits the lines in place, and the result is written only when it differs and no-mistakes
 * can load it. The first write keeps a copy of the user's file beside it (config.yaml.before-mate).
 */
function edit<T>(env: NodeJS.ProcessEnv, change: (lines: string[]) => T): { result: T; changed: boolean } {
  const named = nmConfigPath(env);
  // A config kept elsewhere through a symlink (a dotfiles folder) is changed there; the link stays.
  const path = existsSync(named) ? realpathSync(named) : named;
  const problem = (why: string) => new Error(`${named} was not changed: ${why}`);
  return withLock(`${named}.mate.lock`, () => {
    for (let attempt = 0; ; attempt++) {
      let before: string | null;
      let result: T;
      const lines: string[] = [];
      try {
        before = readConfig(path);
        lines.push(...(before ?? '').split('\n'));
        result = change(lines);
      } catch (err) {
        throw problem((err as Error).message);
      }
      const after = lines.join('\n');
      if (after === (before ?? '')) return { result, changed: false };
      if (after.trim()) {
        const why = refusal(after, env);
        if (why) throw problem(why);
      }
      // The user's editor takes no lock: start over when the file changed while no-mistakes read the candidate.
      if (readConfig(path) !== before) {
        if (attempt < 3) continue;
        throw problem('it keeps changing');
      }
      const backup = `${named}${BACKUP_SUFFIX}`;
      if (before !== null && !before.split('\n').some(isMates) && !existsSync(backup)) copyFileSync(path, backup, constants.COPYFILE_EXCL);
      // Without a copy there was no file before mate's first write, so nothing left in it means no file again.
      if (!after && !existsSync(backup)) rmSync(path, { force: true });
      else writeTextAtomic(path, after, before === null ? undefined : statSync(path).mode);
      return { result, changed: true };
    }
  }, 60_000, 15_000);
}

/** The config files in which mate already turned the crash retries on: a 0 found there later was set by the user. */
const turnedOnPath = (env: NodeJS.ProcessEnv): string => join(dataDir(env), 'nm-crash-retries.json');
const turnedOn = (env: NodeJS.ProcessEnv): string[] => readJson<string[]>(turnedOnPath(env), []);
const noteTurnedOn = (env: NodeJS.ProcessEnv, on: boolean): void => {
  const others = turnedOn(env).filter((f) => f !== nmConfigPath(env));
  writeJsonAtomic(turnedOnPath(env), on ? [...others, nmConfigPath(env)] : others);
};

/** What mate did to agent_crash_retries: added the missing key, or switched a 0 to 1. */
export type RetriesChange = 'added' | 'switched' | null;

const retriesKey = (lines: readonly string[]): Key | undefined => childKeys(lines, -1, 0).keys.find((k) => k.name === 'agent_crash_retries');
const RETRIES_VALUE = /^(\uFEFF?["']?agent_crash_retries["']?\s*:\s+)([01])(?=\s|$)/;

function turnRetriesOn(lines: string[], env: NodeJS.ProcessEnv): RetriesChange {
  const key = retriesKey(lines);
  if (!key) {
    append(lines, RETRIES_LINE);
    return 'added';
  }
  const line = bare(lines[key.at]!);
  // mate's own words behind a 0 also say the user set it back, for a mate home that has no note of it.
  if (key.value !== '0' || line.includes('by mate') || turnedOn(env).includes(nmConfigPath(env)) || !RETRIES_VALUE.test(line)) return null;
  lines[key.at] = `${line.replace(RETRIES_VALUE, '$11')}${SWITCHED}${lines[key.at]!.slice(line.length)}`;
  return 'switched';
}

/** Give back what turnRetriesOn changed, unless the user has changed the line since. */
function turnRetriesBack(lines: string[]): RetriesChange {
  const key = retriesKey(lines);
  if (!key) return null;
  const line = bare(lines[key.at]!);
  if (line === RETRIES_LINE) {
    cut(lines, key.at, 1);
    return 'added';
  }
  if (key.value !== '1' || !line.endsWith(SWITCHED)) return null;
  lines[key.at] = `${line.slice(0, -SWITCHED.length).replace(RETRIES_VALUE, '$10')}${lines[key.at]!.slice(line.length)}`;
  return 'switched';
}

/** Turn the crash retries on unless the user decided about them, and save (`g`) or take out (`off`) one project's guidance. */
export function saveGuidance(project: string, g: Guidance | 'off' | null, env: NodeJS.ProcessEnv): { placed: Placed | null; changed: boolean; retries: RetriesChange } {
  const { result, changed } = edit(env, (lines) => {
    const retries = turnRetriesOn(lines, env);
    if (g === 'off') drop(lines, project, false);
    return { retries, placed: g === null || g === 'off' ? null : put(lines, g) };
  });
  if (result.retries) noteTurnedOn(env, true);
  return { ...result, changed };
}

/**
 * Take a project's guidance out again. `last` also gives back agent_crash_retries as it was before mate. A block the user edited stays
 * (`kept`) unless `edited` is set; what was taken out is returned.
 */
export function removeGuidance(project: string, opts: { edited?: boolean; last?: boolean }, env: NodeJS.ProcessEnv): { dropped: string | null; kept: boolean; retries: RetriesChange } {
  if (!existsSync(nmConfigPath(env))) return { dropped: null, kept: false, retries: null };
  const { result } = edit(env, (lines) => ({ ...drop(lines, project, Boolean(opts.edited)), retries: opts.last ? turnRetriesBack(lines) : null }));
  // Undone by mate, not by the user: a project added later may turn them on again.
  if (result.retries) noteTurnedOn(env, false);
  return result;
}

/** What the file holds now for a project (null: nothing of mate's), and its agent_crash_retries. */
export function readGuidance(project: string, env: NodeJS.ProcessEnv): { block: { text: string; edited: boolean } | null; retries: { value: string; mate: RetriesChange } | null } {
  const lines = (readConfig(nmConfigPath(env)) ?? '').split('\n');
  const b = findBlock(lines, project);
  const key = retriesKey(lines);
  const line = key ? bare(lines[key.at]!) : '';
  const mate = line === RETRIES_LINE ? 'added' : key?.value === '1' && line.endsWith(SWITCHED) ? 'switched' : null;
  return { block: b && { text: blockText(b), edited: b.edited }, retries: key ? { value: key.value, mate } : null };
}
