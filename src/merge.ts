import { screenshotLine } from './screenshots.ts';
import { assertReviewed, describeReview, reviewsOf, roleOf, verdictOf } from './reviews.ts';
import { recordGreenChecks } from './timing.ts';
import { riskyChanges, riskyKinds, riskyRefusal, type PreApproval } from './risky.ts';
import { productionRefusal, standingApprovals } from './preapproval.ts';
import { awayMergeRefusal, userAway } from './away.ts';
import { changeComparer } from './carry.ts';
import { settleChecks } from './checks.ts';
import { closeMember } from './close.ts';
import { loadProjects, type Project } from './config.ts';
import { sleep, sleepSync } from './fsx.ts';
import { dueReleaseCheck } from './health.ts';
import { branchSha, credentialRefusal, secretRefusal } from './git.ts';
import { run } from './proc.ts';
import { fastForwardLive, localAdded, mergeLocal, pipelineHeadCheck, pipelineReviewProof, refreshRemote, touchedPaths } from './landing.ts';
import { describePr, mergePinned, parsePrUrl, prBindingProblem, observedPrChecks, prLandedFiles, readProducers, requiredChecks, verifyMergeable, viewPr, type PrView } from './pr.ts';
import { readSaid } from './said.ts';
import { appendStatus, formatStatusLine } from './status.ts';
import { defaultBranch } from './projects.ts';
import { syncProject } from './sync.ts';
import { isActive } from './squad.ts';
import { syncRemote } from './remote.ts';
import { listTasks, mutateTask, requireTask, type MergeRecord, type Task } from './tasks.ts';

export interface MergeOptions {
  /** The PR to merge; else the one the task recorded. */
  url?: string;
  /** The user explicitly said to merge this, now. Without it only a yolo project's green work may be merged. */
  approved?: boolean;
  waivePipeline?: boolean;
  /** Waive exactly this one check that is not green (needs --approved). */
  allowRed?: string;
  /** Waive exactly this one required check that has not reported (needs --approved). */
  allowMissing?: string;
  /** Files whose quoted passwords or tokens the user looked at and called harmless (needs --approved). */
  notSecret?: string[];
  /** Merge only if the PR's head is exactly this commit. */
  expectedHead?: string;
  method?: 'squash' | 'merge' | 'rebase';
}

/** How long to keep re-reading a PR whose mergeability GitHub is still computing. MATE_MERGE_RETRY_MS overrides the pause (tests). */
const UNKNOWN_BUDGET_MS = 15_000;

function projectOf(t: Task, env: NodeJS.ProcessEnv): Project {
  const p = loadProjects(env).find((x) => x.name === t.project);
  if (!p) throw new Error(`Task ${t.id}'s project ${t.project} is no longer registered`);
  return p;
}

/**
 * Who may merge: the user's current, explicit instruction, or yolo (the project's standing routine merge authority) for green
 * work only. A red or unreported check is waived only on the user's word.
 */
function authority(t: Task, p: Project, opts: MergeOptions, env: NodeJS.ProcessEnv): 'user' | 'yolo' {
  const waiving = Boolean(opts.allowRed || opts.allowMissing || opts.waivePipeline || opts.notSecret?.length);
  const away = awayMergeRefusal({ localOnly: t.mode === 'local-only', waiving }, env);
  if (away) throw new Error(away);
  if (waiving && !opts.approved) throw new Error('Waiving a check that is not green or has not reported, or a possible secret, needs a current, explicit instruction from the user (--approved). Nothing was merged.');
  if (opts.waivePipeline && t.mode !== 'no-mistakes') throw new Error('--waive-pipeline applies only to no-mistakes builds.');
  if (opts.approved) return 'user';
  const production = p.yolo ? productionRefusal(p, t.id) : null;
  if (production) throw new Error(production);
  if (p.yolo) return 'yolo';
  throw new Error(`${p.name} is not yolo, so ${t.id} merges only when the user says "merge it" (then: mate merge ${t.id} --approved --expected-head <sha>). Nothing was merged.`);
}

/** The commit the code review looked at, for the merge record, when it is not the one that lands. */
const reviewedAt = (reviews: readonly Task[], head: string): { reviewed?: string } => {
  const at = reviews.find((r) => roleOf(r) === 'reviewer')?.reviewHead;
  return at && at !== head ? { reviewed: at } : {};
};

/** The pre-approvals a self-merge ran on: what it needed among the kinds the user allows. Its gates have passed, so all it needed is there. */
function usedApprovals(t: Task, p: Project, touched: readonly string[], env: NodeJS.ProcessEnv): { preApproved?: PreApproval[] } {
  const current = requireTask(t.id, env);
  const needed: PreApproval[] = [...riskyKinds(touched), ...(current.risk === 'high' || current.verification?.risk === 'high' ? ['high-risk' as const] : []), ...(p.mergeDeploys ? ['production' as const] : [])];
  const used = standingApprovals(p).filter((k) => needed.includes(k));
  return used.length ? { preApproved: used } : {};
}
const authorityText = (m: MergeRecord): string => `${m.authority}${m.preApproved ? `, pre-approved: ${m.preApproved.join(', ')}` : ''}${m.whileAway ? ', while the user was away' : ''}`;

/** Record a merge and settle the user's checks with it (`relied`: the reviews it counted on). Returns lines to show. */
function record(id: string, merge: MergeRecord, relied: readonly Task[], env: NodeJS.ProcessEnv): string[] {
  const t = mutateTask(id, () => ({ merge }), env);
  appendStatus(id, formatStatusLine('note', `merged by mate (${authorityText(merge)}): ${merge.url ?? merge.how} at ${merge.head.slice(0, 12)}`), env);
  try {
    return settleChecks(t, merge.head, relied, env);
  } catch (err) {
    // The merge is done: nothing after it may make it look refused.
    return [`checks: not updated: ${(err as Error).message}`];
  }
}

/**
 * `mate merge <id>`: land a build. A PR is merged only after a live check that it is open, not a draft, mergeable and green on
 * every required check at its current head, with that head pinned (--match-head-commit), and counts only once GitHub reads
 * back merged. A local-only build lands by the guarded fast-forward. Then the after-merge steps run.
 */
export function mergeTask(id: string, opts: MergeOptions, env: NodeJS.ProcessEnv = process.env, announce?: (line: string) => void): string[] {
  // The PR and head a remote crew member reported are imported first, and checked against this machine's clone (remote.ts).
  syncRemote(env, Date.now(), id);
  const t = requireTask(id, env);
  if (t.merge) throw new Error(`${id} is already merged (${t.merge.url ?? t.merge.how}, ${t.merge.at}). Run mate land ${id} to finish the cleanup.`);
  if (!t.mode || !t.branch) throw new Error(`${id} is not a build, so there is nothing to merge`);
  // New work the user asked for in a tab changes what the reviews had to check, so nothing lands before the lead has read it.
  const said = readSaid([id, ...listTasks(env).filter((r) => r.reviewOf === id).map((r) => r.id)], env);
  if (said) throw new Error(`Not merging ${id}: you had not read this yet.\n${said}\nIf it changes what was asked, have it done and reviewed first; else run the merge again. Nothing was merged.`);
  const p = projectOf(t, env);
  const by = authority(t, p, opts, env);
  const out: string[] = [];
  const showPictures = (line?: string) => { if (line) (announce ?? ((text) => out.push(text)))(line); };
  if (by === 'yolo' && p.mergeDeploys === undefined) out.push(`note: nobody said whether merging ${p.name} deploys to production, so mate did not ask about it. Ask the user once, then: mate add ${p.source} --name ${p.name} --merge-deploys (or --no-merge-deploys)`);
  if (t.mode === 'local-only') {
    if (opts.url) throw new Error('A local-only build has no PR: leave out --pr');
    if (by === 'user' && t.localDoneHead && (!opts.expectedHead || opts.expectedHead !== t.localDoneHead)) throw new Error('Local approval requires --expected-head matching the accepted local revision.');
    const def = defaultBranch(t.repo as string);
    const base = def ? branchSha(t.repo as string, def) : null;
    const approvals = by === 'yolo' && base && t.localDoneHead ? usedApprovals(t, p, touchedPaths(t.repo as string, base, t.localDoneHead), env) : {};
    const reviews: Task[] = [];
    const notes: string[] = [];
    if (t.localDoneHead) showPictures(screenshotLine(t, t.localDoneHead, env, { base: base ?? undefined }));
    const line = mergeLocal(t, env, by === 'yolo', opts.notSecret, reviews, notes);
    const head = t.localDoneHead as string;
    out.push(line, ...reviews.map((r) => `review: ${describeReview(r, head)}`), ...notes);
    const merge: MergeRecord = { how: 'local fast-forward', head, ...reviewedAt(reviews, head), ...(base ? { base } : {}), at: new Date().toISOString(), authority: by, ...approvals };
    out.push(...record(id, merge, reviews, env));
    out.push(`authority: ${authorityText(merge)}`);
    return [...out, ...afterMerge(id, env)];
  }
  const url = opts.url ?? t.pr;
  if (!url) throw new Error(`${id} has no recorded PR. Wait for its ready line (done: PR <url>), or pass --pr <url>.`);
  const ref = parsePrUrl(url);
  if (t.pr && opts.url && opts.url !== t.pr) throw new Error(`${id} recorded ${t.pr}, not ${opts.url}; refusing to merge a PR the task did not report`);
  const foreign = prBindingProblem(t, ref);
  if (foreign) throw new Error(`refusing to merge ${url}: ${foreign}. Nothing was merged.`);
  // The head to merge is the one the done was accepted at; a user can name another one outright (--expected-head).
  if (opts.expectedHead && opts.expectedHead !== t.prHead && !opts.approved) {
    throw new Error(`--expected-head names a head other than the accepted one${t.prHead ? ` (${t.prHead})` : ''}, which needs a current, explicit instruction from the user (--approved). Nothing was merged.`);
  }
  const accepted = opts.expectedHead ?? t.prHead;
  if (!accepted) throw new Error(`${id} has no accepted PR head to merge: have the crew member report done again, or name the head the user reviewed with --expected-head <sha>. Nothing was merged.`);
  const cwd = t.repo ?? p.path;
  const retryMs = Number(env.MATE_MERGE_RETRY_MS) || 3000;
  let view: PrView;
  let checks: ReturnType<typeof verifyMergeable>;
  for (const end = Date.now() + UNKNOWN_BUDGET_MS; ; ) {
    view = viewPr(url, cwd, env);
    const unbound = prBindingProblem(t, ref, view.headRefName);
    if (unbound) throw new Error(`refusing to merge ${url}: ${unbound}. Nothing was merged.`);
    if (!opts.expectedHead && view.headRefOid !== accepted) {
      const moved = `refusing to merge ${url}: its head moved from ${accepted} to ${view.headRefOid} after ${id}'s done was accepted. The new head was never checked: `;
      if (t.mode !== 'no-mistakes') throw new Error(`${moved}have the crew member report done again, so it is accepted, then merge. Nothing was merged.`);
      // The pipeline's rebase and CI monitor move the head; anything else that did is for the user to look at, not to detach to.
      const ran = pipelineHeadCheck(t, url, view.headRefOid, env);
      throw new Error(ran.state === 'vouched' || ran.state === 'unreadable'
        ? `${moved}the no-mistakes pipeline (its CI monitor rebases when the branch falls behind or conflicts) probably pushed it (${ran.why}). Have the crew member run \`git checkout --detach ${view.headRefOid}\` in its worktree and report done again, so it is accepted, then merge. Nothing was merged.`
        : `${moved}no-mistakes does not vouch for it (${ran.why}), so something other than the pipeline moved the branch. Do not detach to it: the user looks at the PR first. Nothing was merged.`);
    }
    checks = verifyMergeable(view, readProducers(ref, view.headRefOid, requiredChecks(ref, view.baseRefName, cwd, env), cwd, env), { allowRed: opts.allowRed, allowMissing: opts.allowMissing, expectedHead: accepted, noCi: p.noCi });
    if (!checks.unknownOnly || Date.now() >= end) break;
    sleepSync(retryMs);
  }
  if (checks.refusals.length) {
    const pending = checks.unknownOnly ? ' (GitHub is still computing mergeability: run the merge again shortly)' : '';
    throw new Error(`refusing to merge ${url}${pending}:\n${checks.refusals.map((r) => `  - ${r}`).join('\n')}`);
  }
  if (observedPrChecks(view).green) recordGreenChecks(t, checks.head, env);
  // Approval for a risky path does not authorize a missing pipeline review.
  let reviewLine: string | null = null;
  if (t.mode === 'no-mistakes' && !opts.waivePipeline) {
    const proof = pipelineReviewProof(t, url, checks.head, env);
    if (!proof.ok) {
      throw new Error(`refusing ${by === 'yolo' ? 'a yolo self-merge' : 'an approved merge'} of ${id}: no-mistakes does not show a passed review for head ${checks.head.slice(0, 12)} (${proof.why}). Ask the user; only with an explicit pipeline waiver run \`mate merge ${id} --approved --expected-head <sha> --waive-pipeline\`. Nothing was merged.`);
    }
    reviewLine = `no-mistakes: ${proof.why}`;
  }
  // Not a waivable check: secret-looking files refuse even on the user's word, in the final files and in every commit, whatever
  // the method (a merge queue can pick its own). The lists are pinned to the base and head commits verified above, and the PR is
  // read again after them: a moved head, base commit or base branch refuses, so they belong to what the merge pins.
  const method = opts.method ?? 'squash';
  const landed = prLandedFiles(ref, view.baseRefOid, checks.head, cwd, env);
  // What GitHub's patches cannot show (a merge commit's conflict resolution, a file it sent no patch for) the clone reads itself.
  let added = landed.added;
  let unscanned = landed.unscanned.map((u) => u.file);
  if (landed.merges.length || landed.unscanned.length) {
    refreshRemote(cwd, env);
    const local = localAdded(cwd, view.baseRefOid, checks.head, { merges: landed.merges, files: landed.unscanned });
    added = [...added, ...local.added];
    unscanned = local.unscanned;
  }
  const secrets = secretRefusal(url, landed.files, landed.history, added, unscanned);
  if (secrets) throw new Error(secrets);
  const quoted = credentialRefusal(url, id, added, opts.notSecret);
  if (quoted) throw new Error(quoted);
  if (t.riskRouted) {
    const risky = riskyChanges([...new Set([...landed.touched, ...landed.history])], p.riskyPaths);
    if (risky.length) {
      throw new Error(`${id} touched risky paths after it was routed to direct-PR: ${risky.map(({ file }) => file).join(', ')}. Redispatch as a no-mistakes build and review its accepted revision. Nothing was merged.`);
    }
  }
  if (by === 'yolo') {
    const risky = riskyRefusal(url, id, landed.touched, p.riskyPaths, standingApprovals(p));
    if (risky) throw new Error(risky);
  }
  const again = viewPr(url, cwd, env);
  const moved = [
    again.headRefOid !== checks.head ? `its head moved from ${checks.head} to ${again.headRefOid}` : '',
    again.baseRefName !== view.baseRefName ? `its base branch changed from ${view.baseRefName} to ${again.baseRefName}` : '',
    again.baseRefOid !== view.baseRefOid ? `its base ${view.baseRefName} moved from ${view.baseRefOid} to ${again.baseRefOid || 'an unreadable commit'}` : '',
  ].filter(Boolean);
  if (moved.length) throw new Error(`refusing to merge ${url}: ${moved.join(', ')} while its files were read. Nothing was merged; run the merge again.`);
  if (reviewLine) out.push(reviewLine);
  out.push(`verified: ${url} is open and mergeable, with every unwaived required check reported and every unwaived check green at head ${checks.head}, and no secret-looking files in it or any of its commits`);
  // A review of an earlier commit is compared from the base GitHub names, which this clone may not have yet.
  if (view.baseRefOid && run('git', ['-C', cwd, 'cat-file', '-e', `${view.baseRefOid}^{commit}`]).status !== 0) refreshRemote(cwd, env);
  const reviews = assertReviewed(t, checks.head, env, landed.touched, by === 'user', landed.history, view.baseRefOid, out);
  out.push(...reviews.map((r) => `review: ${describeReview(r, checks.head)}`));
  if (by === 'user' && !opts.expectedHead) throw new Error('Approval requires --expected-head matching the revision the user approved.');
  const approvals = by === 'yolo' ? usedApprovals(t, p, landed.touched, env) : {};
  showPictures(screenshotLine(t, checks.head, env, { paths: landed.touched, base: again.baseRefOid, pr: url }));
  const merged = mergePinned(url, checks.head, method, cwd, env);
  const after = viewPr(url, cwd, env);
  if (after.state.toUpperCase() !== 'MERGED') {
    throw new Error(`${merged.ok ? 'gh reported success, but' : `gh pr merge failed (${merged.said}), and`} ${url} reads ${after.state.toLowerCase()}, not merged. Nothing is recorded as landed.`);
  }
  const merge: MergeRecord = { url, head: checks.head, base: again.baseRefOid, at: new Date().toISOString(), authority: by, ...approvals, ...(userAway(env) ? { whileAway: true } : {}), how: method, ...reviewedAt(reviews, checks.head), ...(after.mergeCommit?.oid ? { commit: after.mergeCommit.oid } : {}) };
  out.push(...record(id, merge, reviews, env));
  mutateTask(id, () => ({ prHead: checks.head }), env);
  out.push(`merged ${url} (${method}, head ${checks.head.slice(0, 12)}, authority: ${by === 'user' ? 'the user' : authorityText(merge)})`);
  return [...out, ...afterMerge(id, env)];
}

/**
 * After a confirmed merge: refresh the clone, fast-forward the live install, then tear the build down, but only once the
 * landed-work test passes (close refuses otherwise). A crew member still at work keeps its worktree until it stops.
 */
export function afterMerge(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const t = requireTask(id, env);
  if (!t.merge) throw new Error(`${id} has no confirmed merge`);
  const out: string[] = [];
  const p = loadProjects(env).find((x) => x.name === t.project);
  if (p && t.mode !== 'local-only') out.push(`clone: ${syncProject(p, { env })}`);
  const live = p ? fastForwardLive(p, env) : null;
  if (live) out.push(live);
  const check = p ? dueReleaseCheck(p, env) : null;
  if (check) out.push(check);
  if (t.status === 'closed') return out;
  if (isActive(t)) {
    out.push(`cleanup waits: ${id} is still ${t.status}. When it stops: mate land ${id}`);
    return out;
  }
  try {
    out.push(...closeMember(id, {}, env));
  } catch (err) {
    out.push(`cleanup refused: ${(err as Error).message}`);
  }
  return out;
}

/**
 * `mate pr-check <id>`: the after-PR watch. Reads the PR live and reports CI and merge state; a PR merged on GitHub (by the user
 * or anyone) is recorded and the after-merge steps run. With watchMs, polls until it is merged or closed, CI turns red, or time
 * runs out.
 */
export async function prCheck(id: string, opts: { url?: string; watchMs?: number; pollMs?: number }, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  let t = requireTask(id, env);
  const url = opts.url ?? t.pr;
  if (!url) throw new Error(`${id} has no recorded PR: pass its URL`);
  const ref = parsePrUrl(url);
  if (!t.pr || t.pr !== url) {
    if (t.pr && !t.merge) throw new Error(`${id} recorded ${t.pr}; refusing to replace it with ${url} while it is not merged`);
    const foreign = prBindingProblem(t, ref, viewPr(url, t.repo ?? process.cwd(), env).headRefName);
    if (foreign) throw new Error(`refusing to record ${url} for ${id}: ${foreign}`);
    t = mutateTask(id, () => ({ pr: url }), env);
  }
  const cwd = t.repo ?? process.cwd();
  const end = Date.now() + (opts.watchMs ?? 0);
  let last = '';
  for (;;) {
    const view = viewPr(url, cwd, env);
    const line = describePr(view);
    if (observedPrChecks(view).green) t = recordGreenChecks(t, view.headRefOid, env);
    if (view.state.toUpperCase() === 'MERGED') return [`${url}: merged`, ...forgeMerged(id, url, view, env)];
    if (view.state.toUpperCase() === 'CLOSED') return [`${url}: closed without merging. The work is not landed; the worktree stays until the user decides.`];
    if (/CI red/.test(line) || Date.now() >= end) return [`${url}: ${line}`];
    if (line !== last && opts.watchMs) last = line;
    await sleep(opts.pollMs ?? (Number(env.MATE_PR_POLL_MS) || 30_000));
  }
}

/** A PR found merged on GitHub (by the user or anyone): record it, if not yet, then run the after-merge steps. */
function forgeMerged(id: string, url: string, view: PrView, env: NodeJS.ProcessEnv): string[] {
  const t = requireTask(id, env);
  // A merge is recorded only for the task's own branch: that record is what close's landed test trusts.
  if (!t.merge && view.headRefName !== t.branch) throw new Error(`refusing to record ${url} as the merge of ${id}: its head branch is ${view.headRefName}, not this task's branch ${t.branch}`);
  const out: string[] = [];
  if (!t.merge) {
    const same = changeComparer(t, view.baseRefOid || undefined);
    out.push(...record(id, { url, head: view.headRefOid, ...(view.baseRefOid ? { base: view.baseRefOid } : {}), at: new Date().toISOString(), authority: 'forge', how: 'merged on GitHub', ...(view.mergeCommit?.oid ? { commit: view.mergeCommit.oid } : {}) }, reviewsOf(t, env).filter((r) => r.reviewHead && same(r.reviewHead, view.headRefOid) && verdictOf(r) && verdictOf(r) !== 'fail'), env));
    mutateTask(id, () => ({ prHead: view.headRefOid }), env);
  }
  return [...out, ...afterMerge(id, env)];
}

/**
 * One live read of a build's recorded PR, for the watcher: a signature of its state (`merged`, `closed`, `red:<head>`,
 * `green:<head>:<mergeable>`, or `pending:<head>` while CI runs) and a line to show. A PR merged on GitHub is recorded and
 * cleaned up here, as pr-check does. Throws when the PR cannot be read.
 */
export function prWatch(id: string, env: NodeJS.ProcessEnv = process.env): { sig: string; line: string } {
  const t = requireTask(id, env);
  if (!t.pr) throw new Error(`${id} has no recorded PR`);
  const view = viewPr(t.pr, t.repo ?? process.cwd(), env);
  const state = view.state.toUpperCase();
  if (state === 'MERGED') return { sig: 'merged', line: `${t.pr}: merged on GitHub. ${forgeMerged(id, t.pr, view, env).join(' ')}` };
  if (state === 'CLOSED') return { sig: 'closed', line: `${t.pr}: closed without merging. The work is not landed; the worktree stays until the user decides.` };
  const line = describePr(view);
  const head = view.headRefOid;
  if (observedPrChecks(view).green) recordGreenChecks(t, head, env);
  if (/CI red/.test(line)) return { sig: `red:${head}`, line: `${t.pr}: ${line}` };
  const project = loadProjects(env).find((p) => p.name === t.project);
  // No check has reported yet: CI may not have started, so that is not green (unless the project has no CI).
  if (/CI running/.test(line) || view.isDraft || (!view.statusCheckRollup.length && !project?.noCi)) return { sig: `pending:${head}`, line: `${t.pr}: ${line}` };
  const next = project?.yolo && !productionRefusal(project, id) ? `ready: mate merge ${id}` : `ready for the user's "merge it" (mate merge ${id} --approved --expected-head <sha>)`;
  return { sig: `green:${head}:${view.mergeable}`, line: `${t.pr}: ${line}${view.mergeable === 'MERGEABLE' ? ` - ${next}` : ''}` };
}

/** `mate land <id>`: finish the after-merge steps of a merged build (after its crew member stopped, or a refusal was fixed). */
export function landTask(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const t = requireTask(id, env);
  if (!t.merge) throw new Error(`${id} has no confirmed merge: mate merge ${id}, or mate pr-check ${id} when it was merged on GitHub`);
  return afterMerge(id, env);
}
