/**
 * Prints the order of the stages of a no-mistakes build, one that passes its review first time and one whose first review fails:
 *
 *   node test/stage-order.ts
 *
 * mate is the real code; the crew member, its pipeline, the reviewers and the lead are played on a clock of assumed minutes (COST).
 * The lead does what is still undone when it is woken, so the same script shows an older mate too: copy this file and
 * overlap-fixture.ts into a checkout of it.
 */
import { requestedReviewBuild as handoffBuild } from './overlap-fixture.ts';
import { cli } from './helpers.ts';

/** Assumed minutes per stage: only the order and the overlap come from mate. */
export const COST = { pipeline: 25, review: 10, recheck: 5, fix: 5, lead: 2 };

export interface Stage {
  at: number;
  what: string;
}

export async function stages(failFirst: boolean): Promise<Stage[]> {
  const b = await handoffBuild();
  try {
    const out: Stage[] = [];
    let now = 0;
    let queue: { at: number; run: () => void }[] = [];
    let head = '';
    let pipeline: object | null = null;
    let leadWoken = false;
    const verdicts = new Map<string, string>();
    const sentBack = new Set<string>();
    const say = (what: string) => out.push({ at: now, what });
    const later = (minutes: number, run: () => void) => queue.push({ at: now + minutes, run });
    const handoff = (n: number) => {
      head = b.handoff({ 'src/a.ts': `export const a = ${n};\n` });
      say(`crew hands off commit ${n}`);
    };
    /** The crew member reads its inbox: validate, or stop and fix. */
    const crew = () => {
      for (const message of b.inbox()) {
        if (/Run \/no-mistakes now/.test(message)) {
          const mine = (pipeline = {});
          const at = head;
          say('pipeline starts');
          later(COST.pipeline, () => {
            if (pipeline !== mine) return;
            pipeline = null;
            b.deliver(at);
            say('pipeline done: PR ready, checks green');
          });
        } else {
          if (pipeline) say('pipeline stopped');
          pipeline = null;
          later(COST.fix, () => handoff(2));
        }
      }
    };
    const reviewers = () => {
      for (const r of b.reviews().filter((x) => x.status === 'running' && !verdicts.has(x.id))) {
        const again = verdicts.size > 0;
        const verdict = failFirst && !again ? 'FAIL - wrong total' : 'PASS - ran it';
        verdicts.set(r.id, '');
        say(again ? 'review of the fix starts' : 'review starts');
        later(again ? COST.recheck : COST.review, () => {
          b.verdict(r, verdict);
          verdicts.set(r.id, verdict);
          say(`review ${verdict.slice(0, 4)}`);
        });
      }
    };
    /** One lead turn: whatever code has not done already. */
    const lead = () => {
      leadWoken = false;
      const t = b.build();
      const review = b.review();
      const failed = review && verdicts.get(review.id)?.startsWith('FAIL') ? review : undefined;
      if (failed && t.status === 'done' && !pipeline && head === failed.reviewHead && !sentBack.has(failed.id)) {
        sentBack.add(failed.id);
        cli(b.env, ['send', b.id, 'Fix the findings: wrong total, then report done again.']);
        for (const r of b.reviews()) cli(b.env, ['close', r.id]);
        say('lead turn: sends the findings back');
      } else if (t.status === 'done' && !pipeline && t.prHead !== head) {
        cli(b.env, ['send', b.id, '--validate']);
        say('lead turn: starts the pipeline');
      } else if (t.prHead === head && review?.reviewHead !== head) {
        cli(b.env, ['spawn', '--review', b.id], 'Title: Review\nCheck it. MODE:hold');
        say('lead turn: starts the review');
      } else if (t.prHead === head && verdicts.get(review!.id)?.startsWith('PASS')) {
        b.verify(head);
        const merged = b.merge();
        if (merged.code !== 0) throw new Error(merged.err);
        say('lead turn: merged');
      }
    };
    handoff(1);
    while (!b.build().merge) {
      if (b.look().length && !leadWoken) {
        leadWoken = true;
        later(COST.lead, lead);
      }
      crew();
      for (const end = Date.now() + 30_000; b.reviews().some((r) => r.status === 'queued') && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
      reviewers();
      queue = queue.sort((x, y) => x.at - y.at);
      const next = queue.shift();
      if (!next) throw new Error(`nothing left to do after: ${out.map((s) => s.what).join('; ')}`);
      now = next.at;
      next.run();
    }
    return out;
  } finally {
    b.end();
  }
}

export const timeline = (title: string, list: Stage[]): string => [title, ...list.map((s) => `  ${String(s.at).padStart(3)} min  ${s.what}`)].join('\n');

if (import.meta.main) {
  console.log(timeline('passes first time', await stages(false)));
  console.log(timeline('fails one review', await stages(true)));
}
