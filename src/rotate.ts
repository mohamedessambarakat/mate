import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pidAlive, readJson, writeJsonAtomic } from './fsx.ts';
import { loadConfig, MIN_CONTEXT_TOKENS } from './config.ts';
import { stateDir } from './paths.ts';
import { lockState, type Identity } from './session.ts';

/**
 * Context rotation for mate's own session. Durable records, not conversation memory, are the truth, so a long session is
 * rotated rather than left to fill up or compact:
 *
 *   1. NUDGE    past config.json's rotateAtTokens (0 turns it off; earlier on a model whose window is too small for it) and MIN_GROWTH_TOKENS past the session's first model call,
 *               the turn-end guard asks mate, once per session and again every RENUDGE_TOKENS more, to run the /remember
 *               sweep and then `mate rotate`
 *   2. REQUEST  `mate rotate` records state/rotate.json for this session's mate command (LAUNCHER_ENV)
 *   3. STOP     the next turn end marks the rotation stopped; the `mate` command that started the session sees the mark and
 *               ends the Claude process tree. It must be the mate command: a hook is inside
 *               that tree, so a tree kill started from a hook ends itself before it reaches Claude
 *   4. RESTART  once the session has exited, the mate command starts a fresh one in the same terminal; its SessionStart
 *               hook prints the full digest
 */
const RENUDGE_TOKENS = 25_000;
/**
 * A session that has not grown this much past its own first model call is never asked: a fresh session whose startup
 * context alone passes the rotation point would otherwise rotate in a loop.
 */
const MIN_GROWTH_TOKENS = 20_000;
/** Room above the rotation point for the turn that passes it, a second nudge, the /remember sweep and `mate rotate`. */
const ROTATE_ROOM = 42_000;
/** Claude Code compacts this many tokens before its auto-compact window is full (the "Autocompact buffer" of its /context). */
const CLAUDE_COMPACT_BUFFER = 33_000;
/** How much of the transcript's end is read to find the latest model call. */
const TAIL_BYTES = 2 * 1024 * 1024;

/**
 * The variable that ties a session to the mate command that started it: `<pid>:<random>`, one per mate command. Only that
 * command ends and restarts its session, so two mate terminals on one home never act on each other's rotation, and a
 * session started by an older mate (no token, no restart loop) is never asked to rotate.
 */
export const LAUNCHER_ENV = 'MATE_LAUNCHER';

interface RotationRecord {
  launcher: string;
  session: string;
  requestedAt: string;
  stoppedAt?: string;
}

interface WindowRecord {
  launcher: string;
  tokens: number;
}

interface NudgeRecord {
  session: string;
  tokens: number;
  at: string;
}

const rotatePath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'rotate.json');
const nudgePath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'rotate-nudge.json');
const readRotation = (env: NodeJS.ProcessEnv): RotationRecord | null => readJson<RotationRecord | null>(rotatePath(env), null);
const windowPath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'lead-window.json');
const kTokens = (n: number): string => `${Math.round(n / 1000)}K`;

/** The rotation point in tokens (config.json's rotateAtTokens); 0 means never rotate. An unreadable config never rotates. */
export function rotateAt(env: NodeJS.ProcessEnv): number {
  try {
    return loadConfig(env).rotateAtTokens;
  } catch {
    return 0;
  }
}

/**
 * Where a lead that rotates at `rotateAtTokens` may compact: a compaction before that point would keep the context below it, so the
 * session would never rotate. Null when rotation is off: the user's own setting stands.
 */
export const compactAt = (rotateAtTokens: number): number | null => (rotateAtTokens ? rotateAtTokens + ROTATE_ROOM : null);
/** The same as Claude Code's autoCompactWindow; Claude Code caps it at the model's own window. */
export const claudeWindow = (rotateAtTokens: number): number | null => (rotateAtTokens ? Math.max(MIN_CONTEXT_TOKENS, rotateAtTokens + ROTATE_ROOM + CLAUDE_COMPACT_BUFFER) : null);

/** Keep the context window of the lead's model, which Claude Code tells its status line. A crew member's is not the lead's. */
export function recordLeadWindow(payload: unknown, env: NodeJS.ProcessEnv): void {
  const tokens = (payload as { context_window?: { context_window_size?: unknown } } | null)?.context_window?.context_window_size;
  const launcher = env[LAUNCHER_ENV];
  if (!launcher || env.MATE_TASK !== undefined || typeof tokens !== 'number' || !(tokens > 0)) return;
  const old = readJson<WindowRecord | null>(windowPath(env), null);
  if (old?.launcher !== launcher || old.tokens !== tokens) writeJsonAtomic(windowPath(env), { launcher, tokens } satisfies WindowRecord);
}

/** The context window of the lead's model: from Codex's own log, else from Claude Code's status line. Null when not known. */
function modelWindow(transcript: string | undefined, env: NodeJS.ProcessEnv): number | null {
  const codex = transcript && existsSync(transcript) ? [...readPart(transcript, 'newest').matchAll(/"model_context_window":(\d+)/g)].at(-1)?.[1] : undefined;
  if (codex) return Number(codex);
  const kept = readJson<WindowRecord | null>(windowPath(env), null);
  return kept && kept.launcher === env[LAUNCHER_ENV] ? kept.tokens : null;
}

/** Up to TAIL_BYTES from the end (or the start) of a transcript. */
function readPart(transcript: string, which: 'newest' | 'first'): string {
  const fd = openSync(transcript, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, which === 'first' ? 0 : size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * The context size of a main-thread model call in the session's transcript: input plus cache reads and writes. `newest`
 * (the default) is the current size, `first` the session's startup size. Null when the transcript is missing or has no
 * model call with usage yet.
 */
export function contextTokens(transcript: string | undefined, which: 'newest' | 'first' = 'newest'): number | null {
  if (!transcript || !existsSync(transcript)) return null;
  const lines = readPart(transcript, which).split('\n');
  const order = which === 'first' ? lines.map((_, i) => i) : lines.map((_, i) => lines.length - 1 - i);
  for (const i of order) {
    const line = lines[i]!;
    if (!line.includes('"usage"') && !line.includes('"token_count"')) continue;
    let o: { type?: string; isSidechain?: boolean; message?: { usage?: Record<string, number> }; payload?: { type?: string; info?: { last_token_usage?: Record<string, number> } | null } };
    try {
      o = JSON.parse(line);
    } catch {
      continue; // a line at either end of the read may be cut
    }
    // Codex: a token_count event; its input count already includes the cached part.
    const codex = o.payload?.type === 'token_count' ? o.payload.info?.last_token_usage : undefined;
    if (codex) return codex.input_tokens ?? null;
    const u = o.message?.usage;
    if (o.type !== 'assistant' || o.isSidechain || !u) continue;
    return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  }
  return null;
}

/** A new launcher token for an mate command. */
export const newLauncher = (): string => `${process.pid}:${randomUUID()}`;

const launcherPid = (token: string): number => Number(token.split(':')[0]);

/**
 * The turn-end nudge to rotate, or null: only in a session whose mate command can restart it, past the rotation point, once
 * per session and again every RENUDGE_TOKENS.
 */
export function rotationNudge(me: Identity, transcript: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const wanted = rotateAt(env);
  const launcher = env[LAUNCHER_ENV];
  if (!wanted || !me.session || !launcher) return null;
  if (readRotation(env)?.launcher === launcher) return null; // already asked for
  // A model with a small window compacts before it ever reaches the configured point, so its rotation comes earlier.
  const window = modelWindow(transcript, env);
  const limit = window === null ? wanted : Math.min(wanted, window - CLAUDE_COMPACT_BUFFER - ROTATE_ROOM);
  const tokens = contextTokens(transcript);
  if (tokens === null || tokens < limit) return null;
  if (tokens < (contextTokens(transcript, 'first') ?? 0) + MIN_GROWTH_TOKENS) return null;
  const last = readJson<NudgeRecord | null>(nudgePath(env), null);
  if (last?.session === me.session && tokens < last.tokens + RENUDGE_TOKENS) return null;
  writeJsonAtomic(nudgePath(env), { session: me.session, tokens, at: new Date().toISOString() } satisfies NudgeRecord);
  return (
    `mate: this session's context is at ${kTokens(tokens)} tokens, past the rotation point (${kTokens(limit)}). Rotate now: ` +
    'run the /remember sweep (file open work only this session knows, save preferences to the user memory and fleet notes to learnings.md; report it in one line), ' +
    'then run `mate rotate` and end the turn with one line saying mate is restarting fresh. The turn end stops this session and ' +
    'the mate command starts a new one with the full digest.\n'
  );
}

/** `mate rotate`: record that this session wants a fresh one. Only the session that controls the home can rotate. */
export function requestRotation(me: Identity, env: NodeJS.ProcessEnv): string {
  const launcher = env[LAUNCHER_ENV];
  if (!launcher || !me.session) throw new Error('mate rotate runs only inside an mate session started by an mate command that can restart it: if this session was started before rotation existed, the user restarts mate instead.');
  if (lockState(env, me).state !== 'owned') throw new Error('This session does not hold the session lock: only the mate session that controls the home can rotate.');
  writeJsonAtomic(rotatePath(env), { launcher, session: me.session, requestedAt: new Date().toISOString() } satisfies RotationRecord);
  return 'Rotation set. End this turn now with one line to the user: when it ends, mate stops this session and starts a fresh one in this terminal with the full digest.';
}

/**
 * At a turn end of a session whose mate command has a rotation requested: mark it stopped, so that command ends the
 * session (rotationStopped). The session lock is kept: it goes stale when the session ends and the fresh session's digest
 * takes it over. True when it was marked.
 */
export function stopForRotation(env: NodeJS.ProcessEnv): boolean {
  const r = readRotation(env);
  const launcher = env[LAUNCHER_ENV];
  if (!r || !launcher || r.launcher !== launcher || r.stoppedAt) return false;
  writeJsonAtomic(rotatePath(env), { ...r, stoppedAt: new Date().toISOString() } satisfies RotationRecord);
  return true;
}

/** This session (its mate command's token in env) is marked stopped for a rotation and is about to be ended. */
export const stoppingForRotation = (env: NodeJS.ProcessEnv): boolean => Boolean(env[LAUNCHER_ENV]) && rotationStopped(env, env[LAUNCHER_ENV]!);

/** The session this mate command started has reached the turn end of its rotation: the command ends it now. */
export const rotationStopped = (env: NodeJS.ProcessEnv, launcher: string): boolean => {
  const r = readRotation(env);
  return r?.launcher === launcher && Boolean(r.stoppedAt);
};

/**
 * After the session this mate command started has exited: true when it was stopped for a rotation, so the command starts a
 * fresh one. Its record is consumed either way; another command's record is left alone.
 */
export function takeRotation(env: NodeJS.ProcessEnv, launcher: string): boolean {
  const r = readRotation(env);
  if (r?.launcher !== launcher) return false;
  rmSync(rotatePath(env), { force: true });
  return Boolean(r.stoppedAt);
}

/** Before an mate command starts a session: drop a record whose mate command is gone (it died before it could restart). */
export function clearOrphanRotation(env: NodeJS.ProcessEnv): void {
  const r = readRotation(env);
  if (!r) return;
  const pid = launcherPid(r.launcher ?? '');
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) rmSync(rotatePath(env), { force: true });
}

/** The briefing for the session that follows a rotation. */
export const ROTATED_NOTE =
  'This session follows a context rotation: the previous mate session filed what it knew and restarted to free context. Nothing changed for the user; do not repeat the previous session\'s reports. Open with one line that mate restarted fresh, plus only what needs their action.';
