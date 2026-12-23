import { execFileSync } from 'node:child_process';

// The groups of jobs each lane plans, by the start of their names. The rest of a name is the shard: "test (ubuntu-latest, 24, 1/2)".
const newest = 'test (ubuntu-latest, 24, ';
const planned = { skip: [], linux: [newest], full: [newest, 'test (ubuntu-latest, 24.3.0, ', 'windows-shard ('] };

/** Why the Linux and Windows jobs of a run attempt do not count as passed: nothing when they do. */
function problems({ changes, lane, test, windows }, jobs) {
  if (changes !== 'success' || !Object.hasOwn(planned, lane)) return [`changes ended as "${changes}" with lane "${lane}"`];
  const found = [];
  const expected = { test: lane === 'skip' ? 'skipped' : 'success', windows: lane === 'full' ? 'success' : 'skipped' };
  if (test !== expected.test) found.push(`test ended as "${test}", not "${expected.test}"`);
  if (windows !== expected.windows) found.push(`windows-shard ended as "${windows}", not "${expected.windows}"`);

  // GitHub can report a matrix job as success although one of its shards was cancelled, so each shard counts by itself.
  const ran = jobs.filter((job) => /^(?:test|windows-shard) \(/.test(job.name) && job.conclusion !== 'skipped');
  for (const job of ran) {
    if (job.conclusion !== 'success') found.push(`${job.name} ended as "${job.conclusion}"`);
    if (!planned[lane].some((start) => job.name.startsWith(start))) found.push(`${job.name} is not planned in lane ${lane}`);
  }
  for (const start of planned[lane]) {
    const shards = ran.filter((job) => job.name.startsWith(start)).map((job) => job.name.slice(start.length, -1));
    const count = Number(shards[0]?.split('/')[1]) || 1;
    const whole = Array.from({ length: count }, (_, i) => `${i + 1}/${count}`);
    if (shards.toSorted().join() !== whole.toSorted().join()) found.push(`${start}...) ran shards [${shards.join(', ')}], not each of [${whole.join(', ')}] once`);
  }
  return found;
}

const { CHANGES: changes, LANE: lane, TEST: test, WINDOWS: windows, REPO, RUN_ID, RUN_ATTEMPT } = process.env;
const { total_count: total, jobs } = JSON.parse(execFileSync('gh', ['api', `repos/${REPO}/actions/runs/${RUN_ID}/attempts/${RUN_ATTEMPT}/jobs?per_page=100`], { encoding: 'utf8' }));
if (jobs.length !== total) throw new Error(`GitHub listed ${jobs.length} of ${total} jobs`);
const found = problems({ changes, lane, test, windows }, jobs);
for (const problem of found) console.log(`::error::${problem}`);
if (found.length) process.exitCode = 1;
else console.log(`Every Linux and Windows job of lane ${lane} passed`);
