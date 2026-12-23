import { readStatus, type StatusEvent } from './status.ts';
import { listTasks, mutateTask, type Task } from './tasks.ts';

/**
 * What the user typed into a crew member's tab, as the crew member passes it on: one `note` status line per message, whose key says
 * which it is. A correction wakes the lead; anything else waits until the lead looks at the task. A line counts as read once it was
 * shown to the lead (mate status <id>, wake drain, inbox, wait, the digest, or a merge that stopped on it): Task.userRead.
 */
export const USER_CORRECTION = 'user-correction';
export const USER_NOTE = 'user-note';

export const saidLines = (id: string, env: NodeJS.ProcessEnv): StatusEvent[] => readStatus(id, env).filter((e) => e.state === 'note' && (e.key === USER_CORRECTION || e.key === USER_NOTE));

export const unreadSaid = (t: Task, env: NodeJS.ProcessEnv): StatusEvent[] => saidLines(t.id, env).filter((e) => e.line > (t.userRead ?? 0));

/** What stands in for a message the crew member did not pass on. */
export const UNSAID = 'the user typed into this tab, and the crew member did not say what';

/** The lines as the lead reads them, oldest first, each text once. */
export function describeSaid(t: Task, lines: readonly StatusEvent[]): string {
  const seen = new Map<string, string>();
  for (const e of lines) seen.set(e.text, e.text === UNSAID ? `${UNSAID}: read it in ${t.transcriptPath ?? 'its tab'}${t.machine ? ` on ${t.machine}` : ''}` : `${e.key === USER_CORRECTION ? 'something is wrong' : 'said'}: ${e.text}`);
  return [...seen.values()].map((l) => `  ${l}`).join('\n');
}

/** Show the lead what it has not read yet of these tasks, and mark it read; an empty string when there is nothing. */
export function readSaid(ids: readonly string[], env: NodeJS.ProcessEnv): string {
  return listTasks(env)
    .filter((t) => ids.includes(t.id))
    .flatMap((t) => {
      const lines = unreadSaid(t, env);
      if (!lines.length) return [];
      // Reading changes nothing about the task's age, which the watcher's signals go by.
      mutateTask(t.id, (cur) => ({ updatedAt: cur.updatedAt, userRead: lines.at(-1)!.line }), env);
      return [`The user typed into the tab of ${t.id} (their words count as said to you: a correction becomes a check, corrections.md; new work goes into the brief's ## Intent before its review):\n${describeSaid(t, lines)}`];
    })
    .join('\n');
}
