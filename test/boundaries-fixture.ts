/** Shared by the two boundaries test files, split so the test runner can run them side by side. */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addOrigin, git, makeRepo } from './helpers.ts';

/** A folder of git hooks (named `hooks`), each of which writes `marker` when git runs it. */
export function hooksThatMark(dir: string, marker: string, names: string[]): string {
  const hooks = join(dir, 'planted-hooks');
  mkdirSync(hooks, { recursive: true });
  for (const name of names) {
    const file = join(hooks, name);
    writeFileSync(file, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`);
    chmodSync(file, 0o755);
  }
  return hooks.replaceAll('\\', '/');
}

/** A clone of a fresh origin, the way mate keeps one. */
export function cloneWithOrigin(dir: string): { clone: string; bare: string } {
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const clone = join(dir, 'clone');
  git(dir, 'clone', '-q', bare, clone);
  return { clone, bare };
}
