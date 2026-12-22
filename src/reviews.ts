import { checkFeatureEvidence } from './features.ts';
import { checkRegressions } from './corrections.ts';
import { assertEvidence } from './evidence.ts';
import { listTasks, requireTask, type Task } from './tasks.ts';

export function reviewResult(t: Task, note: string): Task['reviewVerdict'] {
  if (t.role === 'enduser') return /^PASS - \S/.test(note) ? 'pass' : 'fail';
  if (/^PASS - UI - \S/.test(note)) return 'ui';
  return /^PASS - INTERNAL - \S/.test(note) ? 'internal' : 'fail';
}

const uiPath = /(?:^|\/)(?:components|screens|views|pages|styles|templates|ui)\/|\.(?:jsx|tsx|html?|vue|svelte|css|scss|astro)$/i;

export function assertReviewed(t: Task, head: string, env: NodeJS.ProcessEnv, paths: string[], approved = false): void {
  const reviews = listTasks(env).filter(r => r.id !== t.id && r.project === t.project && r.reviewOf === t.id && r.reviewHead === head);
  function verdict(role: string) {
    const latest = reviews.filter(r => (r.role ?? 'reviewer') === role).at(-1);
    if (!latest) return;
    if (!['closed', 'done'].includes(latest.status) || !latest.reviewVerdict || latest.reviewVerdict !== reviewResult(latest, latest.summary ?? '')) return 'fail';
    return latest.reviewVerdict;
  }
  const code = verdict('reviewer');
  if (code !== 'internal' && code !== 'ui') throw new Error(`Missing or unsuccessful independent review at ${head}. Run mate spawn --review ${t.id} on the clean accepted commit and obtain PASS - UI or PASS - INTERNAL with evidence.`);
  const enduser = verdict('enduser');
  if ((code === 'ui' || enduser || paths.some(p => uiPath.test(p))) && enduser !== 'pass') {
    throw new Error(`A passing enduser review is required at ${head}. Run mate spawn --review ${t.id} --role enduser.`);
  }
  assertEvidence(t, head, env, approved);
  const current = requireTask(t.id, env);
  checkRegressions(current, head, env);
  checkFeatureEvidence(current, head, paths, env);
}
