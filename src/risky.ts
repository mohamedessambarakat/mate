/**
 * Changes mate never merges on its own standing authority (yolo), even green and reviewed: dependencies, CI, hooks, deploy and
 * infrastructure. They need the user's yes (`mate merge --approved`). Matched by path, so the rule is the same on every project;
 * auth, payments, migrations and production settings live under project-specific names, so the contract leaves those to judgment.
 */
const RISKY: { why: string; re: RegExp }[] = [
  { why: 'dependencies', re: /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|deno\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|[^/]+\.csproj|packages\.lock\.json|Podfile(\.lock)?|pubspec\.(yaml|lock)|mix\.(exs|lock))$/i },
  { why: 'CI', re: /(^|\/)(\.github\/|\.gitlab-ci\.yml$|\.circleci\/|azure-pipelines\.yml$|Jenkinsfile$|\.buildkite\/)/i },
  { why: 'hooks', re: /(^|\/)(\.husky\/|\.githooks\/|lefthook\.ya?ml$|\.pre-commit-config\.yaml$|\.claude\/settings(\.local)?\.json$|\.codex\/)/i },
  { why: 'deploy or infrastructure', re: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|vercel\.json|netlify\.toml|fly\.toml|render\.yaml|app\.yaml|Procfile|wrangler\.toml|serverless\.ya?ml|[^/]+\.tf|terraform\/|k8s\/|kubernetes\/|helm\/|\.platform\/|infra\/)/i },
];

/**
 * What the user can pre-approve for one project (`mate add --pre-approve <kind>`), so mate merges it without asking. All off by
 * default. Nothing else can be: a project's own risky paths, irreversible work, secrets, waivers and missing proof always stop.
 */
export const PRE_APPROVALS = {
  dependencies: 'dependency manifests and lockfiles',
  ci: 'CI files',
  hooks: 'hook files',
  'deploy-files': 'deploy and infrastructure files',
  'high-risk': 'high-risk work (auth, payments, migrations that can be undone, production config)',
  production: 'merges that deploy to production',
} as const;
export type PreApproval = keyof typeof PRE_APPROVALS;
export const PRE_APPROVAL_KINDS = Object.keys(PRE_APPROVALS) as PreApproval[];

/** The pre-approval that covers a reason below; a project's own risky paths have none. */
const COVERED_BY: Record<string, PreApproval | undefined> = { dependencies: 'dependencies', CI: 'ci', hooks: 'hooks', 'deploy or infrastructure': 'deploy-files' };

/** The kinds a pre-approval must name before these files merge without asking. */
export const riskyKinds = (files: readonly string[]): PreApproval[] => [...new Set(riskyChanges(files).flatMap((f) => COVERED_BY[f.why] ?? []))];

/** The risky paths among `files`, each with why. `own` adds the project's own risky path prefixes (its registry's riskyPaths). A file that is risky for several reasons is listed once for each. */
export function riskyChanges(files: readonly string[], own: readonly string[] = []): { file: string; why: string }[] {
  return files.flatMap((file) => {
    const path = file.replaceAll('\\', '/');
    const marked = own.some((p) => path === p.replace(/\/$/, '') || path.startsWith(p.endsWith('/') ? p : `${p}/`));
    return [...RISKY.filter((r) => r.re.test(path)).map((r) => r.why), ...(marked ? ['marked risky for this project'] : [])].map((why) => ({ file, why }));
  });
}

/** Why a self-merge must wait for the user, or null. `approved` holds the kinds the user pre-approved for this project. */
export function riskyRefusal(what: string, id: string, files: readonly string[], own: readonly string[] = [], approved: readonly PreApproval[] = []): string | null {
  const found = riskyChanges(files, own).filter(({ why }) => !approved.some((kind) => kind === COVERED_BY[why]));
  if (!found.length) return null;
  const list = found.map((f) => `${f.file} (${f.why})`).join(', ');
  return `not merging ${what} on my own: it changes ${list}. Changes like these wait for the user's yes; then run mate merge ${id} --approved --expected-head <sha>. Nothing was merged.`;
}
