import { appendFileSync } from 'node:fs';
import { backlogActive, findItem, holdActive } from './backlog.ts';
import { changeComparer, ownPaths } from './carry.ts';
import { closeMember } from './close.ts';
import { isSatellite, loadConfig } from './config.ts';
import { owedChecks, tooLate, type CheckRole } from './checks.ts';
import { returnMessage, VALIDATE_MESSAGE } from './delivery.ts';
import { withLock } from './fsx.ts';
import { handoffHead } from './landing.ts';
import { lockPath } from './paths.ts';
import { docsOnly, highRisk, needsEnduser, reviewsOf, roleOf, roundLimit, standingReview, verdictOf } from './reviews.ts';
import { readSaid, unreadSaid } from './said.ts';
import { isActive, memberRun, sendFollowUp, spawnMember } from './squad.ts';
import { pendingMessages, sendMessage } from './steer.ts';
import { FINISHED, getTask, listTasks, logFile, mutateTask, requireTask, runnerAlive, type Task } from './tasks.ts';

/**
 * The checks of a no-mistakes build, side by side and without a lead turn. A handoff (a `done` on a clean new commit) starts the
 * pipeline and mate's reviews of that same commit: a code review, and an enduser review once the work is known to need one
 * (needsEnduser): at once when an interface file changed, or after the code review when the build is low risk.
 *
 *   a review fails           its findings go back in one message, which has the crew member stop the run first. The message waits for
 *                            the other reviews of the commit that are already working, at most MATE_REVIEW_WAIT_SECS (300) after the
 *                            first failure; one still queued is not waited for and is closed. A later failure is sent on its own.
 *   the pipeline delivers    a passed review counts for the delivered head while the build's own change is identical (carry.ts);
 *                            otherwise what differs is reviewed again.
 *
 * It decides everything from the task records, so it may run at any time, any number of times: from the wrapper of a crew
 * member's tab when a turn ends (which needs no lead) and from every watcher scan. It leaves to the lead: a build held in the
 * backlog, one the user typed something to that the lead has not read, one with MAX_FAILED_ROUNDS failed rounds, a done that is no clean new handoff, and a review that crashed or was closed.
 */

const reviewWaitMs = (env: NodeJS.ProcessEnv): number => (Number(env.MATE_REVIEW_WAIT_SECS) || 300) * 1000;
/** A validation message nobody picked up after this long wakes the lead. */
const UNREAD_MS = 120_000;

const overlaps = (t: Task | null): t is Task => Boolean(t?.handoff && t.mode === 'no-mistakes' && !t.remote && !t.merge && t.status !== 'closing' && t.status !== 'closed');

/** Record progress on the handoff without touching the record's age, which the watcher's signals go by. */
const note = (t: Task, patch: Partial<NonNullable<Task['checks']>>, env: NodeJS.ProcessEnv): Task =>
  mutateTask(t.id, (cur) => ({ updatedAt: cur.updatedAt, checks: { ...(cur.checks?.head === t.handoff ? cur.checks : {}), ...patch, head: t.handoff as string } }), env);

/** The lead holds a build with `mate hold <id>`. A backlog that cannot be read counts as held: the lead then goes on by hand. */
function held(t: Task, env: NodeJS.ProcessEnv): boolean {
  if (!t.backlogItem || !backlogActive(env)) return false;
  try {
    const item = findItem(t.id, env);
    return item !== null && holdActive(item);
  } catch {
    return true;
  }
}

/** Give the crew member its next instruction, or false when it cannot take one now (the next look tries again). */
function instruct(t: Task, message: string, env: NodeJS.ProcessEnv): boolean {
  if (!runnerAlive(t.id, env)) {
    if (!FINISHED.includes(t.status)) return false;
    sendFollowUp(t.id, message, env);
    return true;
  }
  // An agent that runs once is about to exit: it gets this as its next run.
  if (memberRun(t, loadConfig(env)) === 'once') return false;
  const said = sendMessage(t.id, message, {}, env);
  // Only an unrung crew member still needs the lead.
  if (!said.some((l) => l.startsWith('Did not ring'))) mutateTask(t.id, (cur) => (cur.status === 'done' ? { updatedAt: cur.updatedAt, seen: true } : null), env);
  return true;
}

const latest = (reviews: Task[], role: string, head: string): Task | undefined => reviews.filter((r) => roleOf(r) === role && r.reviewHead === head).at(-1);

/** Send the findings of the failed reviews of `heads` back, once every review of them that is working has reported or the wait is over. */
function returnFindings(t: Task, reviews: Task[], heads: string[], env: NodeJS.ProcessEnv, now: number): string[] | null {
  const mine = reviews.filter((r) => heads.includes(r.reviewHead ?? ''));
  const failed = mine.filter((r) => r.findings && !r.relayed);
  if (!failed.length) return null;
  if (roundLimit(t.id, reviews)) return [];
  const first = Math.min(...failed.map((r) => Date.parse(r.timings?.done ?? r.updatedAt)));
  if (mine.some((r) => isActive(r) && !r.findings) && now - first < reviewWaitMs(env)) return [];
  if (held(t, env)) return [];
  const text = returnMessage(failed.at(-1)!.reviewHead!, failed.map((r) => ({ id: `${r.id} (${roleOf(r)})`, text: r.findings! })));
  if (!instruct(t, text, env)) return [];
  note(t, { returned: new Date(now).toISOString() }, env);
  for (const r of failed) mutateTask(r.id, (cur) => ({ updatedAt: cur.updatedAt, relayed: true }), env);
  const out = [`Sent the findings of ${failed.map((r) => r.id).join(', ')} back to ${t.id}.`];
  for (const r of mine.filter((x) => x.status === 'queued')) {
    try {
      out.push(...closeMember(r.id, {}, env));
    } catch (err) {
      out.push(`${r.id} stays queued although its commit is out of date: ${(err as Error).message}`);
    }
  }
  return out;
}

/** The reviews `target` still needs and code may start. */
function missingReviews(t: Task, reviews: Task[], target: string, env: NodeJS.ProcessEnv): string[] {
  const own = ownPaths(t, target);
  const exempt = own && docsOnly(own.paths) && docsOnly(own.history) && !highRisk(t, own.paths, env);
  const same = changeComparer(t);
  // A check of the user's that applies needs its review, whatever the change is. One added since the reviews began does not.
  const asked = (role: CheckRole): boolean => {
    const began = standingReview(reviews, 'reviewer', target, same).review ?? standingReview(reviews, 'enduser', target, same).review;
    return owedChecks(t, target, env).owed.some((o) => o.role === role && !tooLate(o, began));
  };
  const wantsCode = !exempt || asked('reviewer');
  const code = standingReview(reviews, 'reviewer', target, same);
  // Until the review of this commit has a verdict, what an earlier commit got says nothing about it.
  const known = code.review && verdictOf(code.review) ? code : { ui: false, look: false };
  // Undecided waits for the code review, unless none is coming.
  const facing = needsEnduser(t, reviews, known, own, env) ?? !wantsCode;
  return (['reviewer', 'enduser'] satisfies CheckRole[]).filter((role) => {
    if (latest(reviews, role, target)) return false;
    const ofHandoff = latest(reviews, role, t.handoff as string);
    // The review of the handoff is still going, failed, or ended without a verdict (the lead looks at that one).
    if (ofHandoff && (!verdictOf(ofHandoff) || verdictOf(ofHandoff) === 'fail')) return false;
    const last = reviews.filter((r) => roleOf(r) === role && verdictOf(r)).at(-1);
    if (last && verdictOf(last) !== 'fail' && same(last.reviewHead ?? '', target)) return false;
    return role === 'enduser' ? facing || asked(role) : wantsCode;
  });
}

function step(id: string, env: NodeJS.ProcessEnv, now: number): string[] {
  let t = requireTask(id, env);
  if (!overlaps(t)) return [];
  const handoff = t.handoff as string;
  const checks = () => (t.checks?.head === handoff ? t.checks : undefined);
  const delivered = t.deliveredFor === handoff;
  const out: string[] = [];
  if (!checks()?.validated && !delivered) {
    // What the user typed into the tab may change what was asked, which the reviews check against: the lead reads it first. Its
    // done wakes the lead, and the next look goes on.
    if (t.status !== 'done' || unreadSaid(t, env).length || roundLimit(id, reviewsOf(t, env)) || held(t, env) || !instruct(t, VALIDATE_MESSAGE, env)) return [];
    const at = new Date(now).toISOString();
    mutateTask(id, (cur) => ({ updatedAt: cur.updatedAt, timings: { ...cur.timings, validation: at } }), env);
    t = note(t, { validated: at }, env);
    out.push(`Asked ${id} to validate ${handoff}.`);
  }
  const asked = checks()?.validated;
  if (asked && !delivered && t.status === 'done' && !checks()?.reminded && now - Date.parse(asked) > UNREAD_MS && pendingMessages(id, env).length) {
    note(t, { reminded: true }, env);
    t = mutateTask(id, () => ({ seen: false }), env);
  }
  const target = delivered ? (t.prHead as string) : handoff;
  const reviews = reviewsOf(t, env);
  const returned = returnFindings(t, reviews, [handoff, target], env, now);
  if (returned) return [...out, ...returned];
  if (checks()?.returned || checks()?.problem || roundLimit(id, reviews)) return out;
  for (const role of missingReviews(t, reviews, target, env)) {
    try {
      const { task } = spawnMember({ review: id, role, brief: '', ...(t.mateAddress ? { mateAddress: t.mateAddress } : {}) }, {}, env);
      out.push(`Started ${task.id} (${role}) on ${target}.`);
      // Setting a review up takes seconds: the build may have been closed meanwhile.
      if (!overlaps(getTask(id, env))) return [...out, ...closeMember(task.id, { force: true }, env)];
    } catch (err) {
      const problem = `the ${role} review of ${target.slice(0, 12)} could not start: ${(err as Error).message} Start it by hand: mate spawn --review ${id}${role === 'reviewer' ? '' : ` --role ${role}`}`;
      note(t, { problem }, env);
      return [...out, problem];
    }
  }
  return out;
}

/** Do whatever the build's checks need next; safe to repeat. `waitMs` is how long to wait for another process doing the same. */
export function advance(id: string, env: NodeJS.ProcessEnv = process.env, opts: { waitMs?: number; now?: number } = {}): string[] {
  if (isSatellite(env) || !overlaps(getTask(id, env))) return [];
  const out = withLock(lockPath(`advance-${id}`, env), () => step(id, env, opts.now ?? Date.now()), 60_000, opts.waitMs ?? 120_000);
  if (out.length) appendFileSync(logFile(id, env), out.map((l) => `mate: ${l}\n`).join(''));
  return out;
}

/** How long a watcher scan waits for a tab doing the same step (it leases a checkout), so it does not wake the lead for a turn being handled. */
const SCAN_WAIT_MS = 30_000;

/** Every build whose checks are under way (each watcher scan). One that cannot advance now is tried again at the next scan. */
export function advanceAll(env: NodeJS.ProcessEnv = process.env, now = Date.now()): void {
  for (const t of listTasks(env).filter(overlaps)) {
    try {
      advance(t.id, env, { waitMs: SCAN_WAIT_MS, now });
    } catch {
      // another process holds it, or a tool did not answer
    }
  }
}

/** `mate send <id> --validate`: the lead's own word to start the pipeline, whatever kept code from it; the reviews start with it. */
export function validate(id: string, resolveKeys: string[] | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const said = readSaid([id], env);
  if (said) throw new Error(`Not started: you had not read this yet.\n${said}\nRelay or record what matters, then run it again.`);
  let t = requireTask(id, env);
  if (t.mode === 'no-mistakes' && !t.remote && t.status === 'done' && t.repo && t.branch && t.worktree) {
    const patch = handoffHead(t, env, true);
    if (patch.handoff) t = mutateTask(id, () => patch, env);
  }
  const out = sendMessage(id, VALIDATE_MESSAGE, { validation: true, resolveKeys }, env);
  if (!overlaps(t) || t.deliveredFor === t.handoff) return out;
  note(t, { validated: new Date().toISOString() }, env);
  const limit = roundLimit(id, reviewsOf(t, env));
  return [...out, ...advance(id, env), ...(limit ? [`No review started: ${limit}`] : [])];
}
