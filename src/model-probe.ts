import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ownSessionEnv } from './claude.ts';
import { resolveExecutable } from './command.ts';
import { claudeProfileArgs } from './dispatch.ts';
import { stateDir } from './paths.ts';
import { runProgram } from './verify.ts';

/**
 * The live proof that this account can use a model: one question with a one-word answer, through the agent CLI the config names, with
 * no hooks, no tools, no saved session and an empty folder of its own. The user's sign-in and provider settings do count: they
 * decide whether a crew member or the lead can run the model.
 */
export interface ProbeInput {
  kind: 'claude' | 'codex';
  /** The agent template's command. */
  command: string;
  model: string;
  effort?: string;
}

/** `used`: the models that answered, as the CLI names them (Claude Code only; Codex does not say). */
export type ProbeResult = { ok: true; used: string[] } | { ok: false; reason: string };

/** How long one call may take. MATE_MODEL_TIMEOUT_MS overrides it (tests). */
const timeoutMs = (env: NodeJS.ProcessEnv): number => Number(env.MATE_MODEL_TIMEOUT_MS) || 60_000;

const QUESTION = 'Reply with OK.';

const probeArgs = (p: ProbeInput): string[] =>
  p.kind === 'claude'
    ? ['-p', ...claudeProfileArgs(p), '--output-format', 'json', '--safe-mode', '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--system-prompt', QUESTION, QUESTION]
    : [
        ...['exec', '-m', p.model, ...(p.effort ? ['-c', `model_reasoning_effort=${p.effort}`] : [])],
        ...['--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--ignore-user-config', '--ignore-rules'],
        ...['hooks', 'shell_tool', 'apps', 'plugins'].flatMap((f) => ['--disable', f]),
        QUESTION,
      ];

/** The JSON objects in a CLI's output, one per line; anything else (warnings) is skipped. */
function events(output: string): Record<string, unknown>[] {
  return output.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith('{')) return [];
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 300);

/** What a finished call proves. Only the CLI's own success record counts, never the exit code alone. */
function readAnswer(kind: ProbeInput['kind'], output: string, exitCode: number | null): ProbeResult {
  const all = events(output);
  const failed = (said: unknown): ProbeResult => ({ ok: false, reason: oneLine(typeof said === 'string' && said.trim() ? said : output) || `it exited with code ${exitCode} and no message` });
  if (kind === 'claude') {
    const r = all.findLast((e) => e.type === 'result');
    if (exitCode === 0 && r?.is_error === false) return { ok: true, used: Object.keys((r.modelUsage as object | undefined) ?? {}) };
    return failed(r?.result);
  }
  if (exitCode === 0 && all.some((e) => e.type === 'turn.completed')) return { ok: true, used: [] };
  return failed((all.findLast((e) => e.type === 'turn.failed')?.error as { message?: unknown } | undefined)?.message ?? all.findLast((e) => e.type === 'error')?.message);
}

/** Ask every model at once: each call takes seconds, and one that hangs must not hold up the others. */
export async function probeModels(inputs: ProbeInput[], env: NodeJS.ProcessEnv): Promise<ProbeResult[]> {
  const folder = join(stateDir(env), 'model-check');
  mkdirSync(folder, { recursive: true });
  try {
    return await Promise.all(
      inputs.map(async (p): Promise<ProbeResult> => {
        const file = resolveExecutable(p.command, env);
        if (!file) return { ok: false, reason: `${p.command} is not on PATH` };
        const r = await runProgram(file, probeArgs(p), folder, timeoutMs(env), ownSessionEnv(env), p.model, true);
        return r.timedOut ? { ok: false, reason: `no answer within ${timeoutMs(env) / 1000}s` } : readAnswer(p.kind, r.output, r.exitCode);
      }),
    );
  } finally {
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a call that was just stopped can hold its empty folder a moment longer; the next check uses it again
    }
  }
}
