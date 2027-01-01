import { loadProjects, type Project } from './config.ts';
import { PRE_APPROVAL_KINDS, PRE_APPROVALS, type PreApproval } from './risky.ts';

/**
 * The user's standing yes for some kinds of merge of one project. It lives in mate's own registry, set only by `mate add`, which a
 * crew member may not run; nothing in a project's repository is read for it. It stands in for the user's yes and nothing else.
 */

/** The kinds that count: none without yolo. They hold while the user is away too, since they were chosen in advance for exactly that. */
export function standingApprovals(p: Pick<Project, 'yolo' | 'preApproved'> | undefined): PreApproval[] {
  return p?.yolo && p.preApproved ? p.preApproved : [];
}
export const projectApprovals = (name: string, env: NodeJS.ProcessEnv): PreApproval[] => standingApprovals(loadProjects(env).find((p) => p.name === name));

/** Unknown deployment posture is not permission; ask once before any unattended merge. */
export function productionRefusal(p: Project, id: string): string | null {
  if (p.mergeDeploys === undefined) return `not merging ${id} on my own: whether merging ${p.name} deploys to production is not stated. Set --merge-deploys or --no-merge-deploys with mate add, or explicitly approve this merge. Nothing was merged.`;
  if (!p.mergeDeploys || standingApprovals(p).includes('production')) return null;
  return `not merging ${id} on my own: merging ${p.name} deploys to production, so it waits for the user's yes; then run mate merge ${id} --approved --expected-head <sha>. Nothing was merged.`;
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
        ? 'not stated whether a merge deploys; unattended merges wait (--merge-deploys or --no-merge-deploys)'
        : !p.mergeDeploys
          ? 'a merge does not deploy (as you stated)'
          : yes.includes('production')
            ? 'a merge deploys, and mate merges without asking (pre-approved)'
            : 'a merge deploys, so mate asks you before every merge'
    }`,
    ...(yes.length ? ['a pre-approval also holds while you are away (/afk)'] : []),
  ];
}
