import { reviewScreenshots } from './screenshots.ts';
import { readFileSync } from 'node:fs';
import { checkFeatureEvidence } from './features.ts';
import { openChecks, owedChecks, tooLate } from './checks.ts';
import { changeComparer, differenceCommand, ownPaths } from './carry.ts';
import { loadProjects } from './config.ts';
import { taskSections } from './delivery.ts';
import { assertEvidence } from './evidence.ts';
import { riskyChanges } from './risky.ts';
import { briefFile, listTasks, RETIRED_REVIEW_ROLE, requireTask, type Task } from './tasks.ts';

export const reviewResult = (note: string): 'pass' | 'fail' => (/^PASS - \S/.test(note) ? 'pass' : 'fail');

/** High-impact work gets a full review whenever its code changed, never one of only the difference. */
export const highRisk = (t: Task, paths: readonly string[], env: NodeJS.ProcessEnv): boolean =>
  [t.risk, t.verification?.risk].some((r) => r === 'high' || r === 'irreversible') ||
  riskyChanges(paths, loadProjects(env).find((p) => p.name === t.project)?.riskyPaths).length > 0;

export const roleOf = (r: Task): string => r.role ?? 'reviewer';

/** What a review found: its verdict once it is complete. Undefined while it works, and for one that crashed, was closed early or gave no usable verdict. */
export function verdictOf(r: Task): 'pass' | 'fail' | undefined {
  if (r.findings) return 'fail';
  const passed = ['closed', 'done'].includes(r.status) && r.reviewVerdict && r.reviewVerdict !== 'fail' && reviewResult(r.summary ?? '') === 'pass';
  return passed ? 'pass' : undefined;
}

export const reviewsOf = (t: Task, env: NodeJS.ProcessEnv): Task[] => listTasks(env).filter((r) => r.id !== t.id && r.project === t.project && r.reviewOf === t.id && r.role !== RETIRED_REVIEW_ROLE);

/** Failed review rounds after which a build waits for the user (spawn --review refuses another one without --approved-round). */
export const MAX_FAILED_ROUNDS = 2;

/** How many rounds failed. Reviewers of several roles on one commit are one round; a second failure of the same role there is another. */
export function failedRounds(reviews: readonly Task[]): number {
  const heads = new Map<string, Map<string, number>>();
  for (const r of reviews.filter((x) => x.findings)) {
    const roles = heads.get(r.reviewHead ?? '') ?? new Map<string, number>();
    heads.set(r.reviewHead ?? '', roles.set(roleOf(r), (roles.get(roleOf(r)) ?? 0) + 1));
  }
  return [...heads.values()].reduce((sum, roles) => sum + Math.max(...roles.values()), 0);
}

/** Why another review of this build may not start, or null. */
export function roundLimit(id: string, reviews: readonly Task[]): string | null {
  const rounds = failedRounds(reviews);
  if (rounds < MAX_FAILED_ROUNDS) return null;
  return `${rounds} review rounds of ${id} already failed. Tell the user what keeps failing and ask how to go on; only on their explicit word: mate spawn --review ${id} --approved-round`;
}

type Same = (reviewed: string, head: string) => boolean;

/**
 * The review of this role that counts for `head`: the latest one of that commit or of another commit with the same change.
 * A review of only a difference counts together with the review it builds on.
 */
export function standingReview(reviews: readonly Task[], role: string, head: string, same: Same, high = false): { review?: Task; verdict?: 'pass' | 'fail'; why?: string } {
  const mine = reviews.filter((r) => roleOf(r) === role && r.reviewHead);
  const review = mine.filter((r) => same(r.reviewHead!, head)).at(-1);
  if (!review) return {};
  const verdict = verdictOf(review) ?? 'fail';
  const seen = new Set<Task>();
  for (let r: Task | undefined = review; r?.reviewSince; ) {
    seen.add(r);
    if (high) return { review, verdict: 'fail', why: `${review.id} checked only what changed since ${r.reviewSince.slice(0, 12)}, and high-impact work needs a full review` };
    const since: string = r.reviewSince;
    const before: Task | undefined = mine.filter((x) => x.reviewHead === since && !seen.has(x) && verdictOf(x)).at(-1);
    if (!before) return { review, verdict: 'fail', why: `${review.id} checked only what changed since ${since.slice(0, 12)}, which has no completed review` };
    r = before;
  }
  return { review, verdict };
}

/**
 * The brief of a review mate writes itself: what was asked, never what the builder concluded. When this role completed a review of
 * an earlier commit, only what changed since is checked (`since`), unless the work is high-impact. Earlier findings are listed.
 */
export function reviewBrief(t: Task, role: string, head: string, env: NodeJS.ProcessEnv): { brief: string; since?: string } {
  const reviews = reviewsOf(t, env).filter((r) => r.reviewHead && r.reviewHead !== head);
  const last = reviews.filter((r) => roleOf(r) === role && verdictOf(r)).at(-1);
  const own = ownPaths(t, head);
  // Files git cannot list may be high-impact ones.
  const since = last && own && !highRisk(t, own.paths, env) ? last.reviewHead : undefined;
  const parts = [`Title: Review ${t.title}\nCheck commit ${head} against what was asked.`, taskSections(readFileSync(briefFile(t.id, env), 'utf8'))];
  parts.push(reviewScreenshots(t, head, env));
  if (last) {
    const found = reviews.filter((r) => r.reviewHead === last.reviewHead && r.findings);
    parts.push(
      [
        '## Scope',
        since
          ? `${last.id} already reviewed commit ${since}. Check what changed since then, and what that could break:\n\`${differenceCommand(t, since, head)}\``
          : `${last.id} reviewed the earlier commit ${last.reviewHead}. The whole change needs a full review again.`,
        ...(found.length ? [`Confirm that each of these findings is fixed:\n${found.map((r) => `- ${r.id}: ${r.findings}`).join('\n')}`] : []),
        `Your verdict is about the whole change at ${head}: pass it only when nothing found earlier is still open.`,
      ].join('\n'),
    );
  }
  return { brief: parts.join('\n\n'), ...(since ? { since } : {}) };
}

/** One line per review that counts for `head`, naming the commit it really looked at. */
export function describeReview(r: Task, head: string): string {
  const at = r.reviewHead ?? '';
  const scope = r.reviewSince ? `, checking what changed since ${r.reviewSince.slice(0, 12)}` : '';
  return `${roleOf(r)} ${r.id} reviewed ${at}${scope}${at === head ? '' : `; ${head.slice(0, 12)} holds the same change`}`;
}

/** The review lines of `mate status`: per role, the commit really reviewed and whether that covers `head`. */
export function reviewLines(t: Task, head: string, env: NodeJS.ProcessEnv): string[] {
  const reviews = reviewsOf(t, env);
  const same = changeComparer(t);
  const lines = [...new Set(reviews.map(roleOf))].map((role) => {
    const { review } = standingReview(reviews, role, head, same);
    const r = review ?? reviews.filter((x) => roleOf(x) === role).at(-1)!;
    const result = verdictOf(r) ?? `no verdict yet, ${r.status}`;
    return `review:  ${review ? describeReview(r, head) : `${role} ${r.id} reviewed ${r.reviewHead ?? 'no pinned commit'}, which does not cover ${head.slice(0, 12)}`} - ${result}`;
  });
  const rounds = failedRounds(reviews);
  return rounds ? [...lines, `rounds:  ${rounds} failed review round${rounds === 1 ? '' : 's'} of ${MAX_FAILED_ROUNDS}`] : lines;
}

/**
 * An explicitly requested review or a user-authored correction check needs a passing review. Ordinary builds rely on their
 * selected delivery path; evidence is still checked for every build. A review and evidence from another commit count only while
 * the build's own change is identical there (carry.ts); `tip` is the commit it lands on, when the caller knows it. Returns the
 * reviews it relied on, and adds what is worth a line to `notes`. The user's earlier corrections are gated here too (checks.ts): one
 * that a review must answer makes that review necessary, whatever the change is.
 */
export function assertReviewed(t: Task, head: string, env: NodeJS.ProcessEnv, paths: string[], approved = false, _history: readonly string[] = [], tip?: string, notes: string[] = []): Task[] {
  const same = changeComparer(t, tip);
  const reviews = reviewsOf(t, env);
  const high = highRisk(t, paths, env);
  const code = standingReview(reviews, 'reviewer', head, same, high);
  const owes = owedChecks(t, head, env, tip);
  const asked = owes.owed.filter((o) => !tooLate(o, code.review)).map((o) => o.check.id);
  const required = asked.length > 0 || reviews.some((r) => roleOf(r) === 'reviewer');
  if (required && code.verdict !== 'pass') {
    throw new Error(`Missing or unsuccessful independent review at ${head}${code.why ? ` (${code.why})` : ''}${asked.length ? ` (it also answers ${asked.join(', ')})` : ''}. Run mate spawn --review ${t.id} on the clean accepted commit and obtain PASS with evidence.`);
  }
  const requested: Task[] = code.review ? [code.review] : [];
  for (const role of new Set(reviews.map(roleOf))) {
    if (role === 'reviewer') continue;
    const other = standingReview(reviews, role, head, same, high);
    if (other.verdict !== 'pass' || !other.review) {
      throw new Error(`Missing or unsuccessful requested ${role} review at ${head}${other.why ? ` (${other.why})` : ''}. Run mate spawn --review ${t.id} --role ${role} on the clean accepted commit and obtain PASS with evidence.`);
    }
    requested.push(other.review);
  }
  const current = requireTask(t.id, env);
  assertEvidence(t, head, env, approved, same);
  checkFeatureEvidence(current, head, paths, env);
  const open = openChecks(current, owes, code.review);
  notes.push(...open.notes);
  if (open.why) throw new Error(`Not merging ${t.id}: ${open.why}\nNothing was merged.`);
  return requested;
}
