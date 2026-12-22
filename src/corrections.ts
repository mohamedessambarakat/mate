import { assertConfigSafe } from './git.ts';
import { runOrThrow } from './proc.ts';
import { listTasks, type Task } from './tasks.ts';

export function correctionKey(text: string): string | undefined {
  return /^(?:FAIL - )?\[correction:([a-z][a-z0-9-]{0,63})\](?:\s|$)/.exec(text.trim())?.[1];
}

// A reviewer and a follow-up often describe the same failure. Count each build once.
export function occurrences(tasks: Task[]) {
  const index = new Map<string, Set<string>>();
  for (const task of tasks) {
    for (const key of task.corrections ?? []) {
      const ids = index.get(key) ?? new Set<string>();
      ids.add(task.reviewOf ?? task.id);
      index.set(key, ids);
    }
  }
  return index;
}

export function regressionKeys(build: Task, env: NodeJS.ProcessEnv) {
  const tasks = listTasks(env).filter(t => t.project === build.project);
  return [...occurrences(tasks)].filter(([, ids]) => ids.has(build.id) && ids.size > 1).map(([key]) => key);
}

export function regressionInstruction(key: string) {
  return 'Regression: ' + key + ' - add or strengthen a test in the normal suite. Reproduce the failure before the fix, then run it again. Report the changed test path and both outcomes.';
}

/** A message without the line mate added to it above. */
export const withoutInstruction = (text: string): string => text.replace(/^Regression: [a-z0-9-]+ - add or strengthen a test in the normal suite\..*$/gm, '');

export function checkRegressions(build: Task, head: string, env: NodeJS.ProcessEnv) {
  const keys = regressionKeys(build, env);
  if (!keys.length) return;
  const { repo, baseSha } = build;
  if (!repo || !baseSha || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(baseSha)) throw new Error('Cannot verify regression checks without the original base.');
  assertConfigSafe(['-C', repo], repo, repo, env);
  const changed = runOrThrow('git', ['--no-replace-objects','diff','--no-ext-diff','--no-textconv','--diff-filter=AM','--name-only','-z',baseSha,head,'--'], { cwd: repo, env }).split('\0');
  for (const key of keys) {
    const row = build.verification?.criteria.find(c => c.criterion === 'Regression: ' + key);
    if (!row) throw new Error(regressionInstruction(key));
    const testFile = /(?:^|\/)(?:test_[^/]+\.py|[^/]+(?:\.test|\.spec|_test|Test)\.(?:[cm]?[jt]sx?|go|py|rb|java|kt|php|cs|swift|dart|rs)|(?:tests?|__tests__)\/(?:[^/]+\/)*[^/]+\.(?:[cm]?[jt]sx?|py|rb|rs))$/;
    if (!changed.includes(row.evidence) || !testFile.test(row.evidence)) {
      throw new Error('Regression: ' + key + ' needs a changed test file path as evidence.');
    }
  }
}
