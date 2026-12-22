import { userAway } from './away.ts';
import { loadProjects, type Project } from './config.ts';
import { PRE_APPROVAL_KINDS, PRE_APPROVALS, type PreApproval } from './risky.ts';

/**
 * The user's standing yes for some kinds of merge of one project. It lives in mate's own registry, set only by `mate add`, which a
 * crew member may not run; nothing in a project's repository is read for it. It stands in for the user's yes and nothing else.
 */

/** The kinds that count right now: none without yolo, and none while the user is away. */
export function standingApprovals(p: Pick<Project, 'yolo' | 'preApproved'> | undefined, env: NodeJS.ProcessEnv): PreApproval[] {
  return p?.yolo && p.preApproved && !userAway(env) ? p.preApproved : [];
}
export const projectApprovals = (name: string, env: NodeJS.ProcessEnv): PreApproval[] => standingApprovals(loadProjects(env).find((p) => p.name === name), env);

/** Why a self-merge of a project whose merges deploy to production waits for the user, or null. */
export function productionRefusal(p: Project, id: string, env: NodeJS.ProcessEnv): string | null {
  if (!p.mergeDeploys || standingApprovals(p, env).includes('production')) return null;
  const why = p.preApproved?.includes('production') ? ' (pre-approved, but the user is away)' : '';
  return `not merging ${id} on my own: merging ${p.name} deploys to production${why}, so it waits for the user's yes; then run mate merge ${id} --approved --expected-head <sha>. Nothing was merged.`;
}

/** The merge choices of a project in plain lines, for `mate add` and `mate projects`. */
export function mergeChoices(p: Project): string[] {
  const yes = p.preApproved ?? [];
  if (!p.yolo) return yes.length ? [`pre-approved, but without effect while yolo is off: ${yes.join(', ')}`] : [];
  const asks = PRE_APPROVAL_KINDS.filter((k) => k !== 'production' && !yes.includes(k));
  const files = yes.filter((k) => k !== 'production');
  return [
    `merges without asking (pre-approved): ${files.length ? files.map((k) => `${k}: ${PRE_APPROVALS[k]}`).join(' | ') : 'none of the risky kinds'}`,
    ...(asks.length ? [`asks you before merging: ${asks.join(', ')}`] : []),
    `production: ${
      p.mergeDeploys === undefined
        ? 'not stated whether a merge deploys, so mate does not ask about it (--merge-deploys or --no-merge-deploys)'
        : !p.mergeDeploys
          ? 'a merge does not deploy (as you stated)'
          : yes.includes('production')
            ? 'a merge deploys, and mate merges without asking (pre-approved)'
            : 'a merge deploys, so mate asks you before every merge'
    }`,
  ];
}
