# Corrections become checks

Read when the user corrects work, types `/check`, or `mate send` or `mate health` says two builds read alike. `src/checks.ts` owns the rules; `mate checks <project>` shows what there is.

**Is it a correction?** You judge, from the first one: they say something in the work is wrong. A new wish, a changed mind, a question or an answer to your question is not one. `/check` always is. What they type into a crew member's tab counts too: the crew member passes it on in one sentence and says whether it was a correction (unsure counts as one). Such a wake reads `check: <id>: the user corrected the work in its tab`; judge it yourself all the same. Everything else waits for your next look at the task and is no reason for a turn. A preference about no project in particular ("shorter messages") goes to `/remember`. A finding by a reviewer alone is not one either, unless it repeats on another build.

**Pick the strongest kind that can catch it**, in this order:

| Kind | When | Example |
| --- | --- | --- |
| `test` | a result or behaviour code can assert | "this total is wrong" |
| `lint` | a pattern that must not appear in code, and the project already has a linter | "never call the API from a component" |
| `browser` | something seen or done on a screen that no test here covers | "this button should stay visible on mobile" |
| `question` | taste and judgment | "this wording feels cold" |

mate never adds a linter: without one use a test, else a question.

**Choose where it applies.** `--covers` takes the files or the smallest folder where the mistake can come back. Every build that changes something there pays for it, so never a whole `src/`.

**Add it**, in the turn they said it:

```
mate checks shop add --build <id> --kind test --says "Cart totals are rounded to whole cents." --covers src/cart/
```

- `--says` is your own plain sentence about what must hold. Never the user's raw message, a name, customer data or a secret.
- `--how` holds the steps and what must be seen (needed for `browser`), or what a good answer looks like.
- `--build` is the open build that fixes it. Add the check before the build has fixed it, so the wrong version is still a commit. mate tells the build what to add; send the correction itself with `mate send` as usual. While a no-mistakes run owns the branch, `validation-supervision.md` says how a correction gets in.
- **Already merged?** Start the fix first (`mate spawn --type fix`), then add the check with `--build <fix> --from <the merged build>`. A test, lint rule or browser check with no build is refused, because nobody would make it real. A question holds at once and needs none.
- When mate says it reads like another check, compare them. The same problem: `--same-as <check>` (it is widened, and `--build` makes this build strengthen and prove it again, because it did not catch this). Another problem: `--different`.
- Two builds that read alike without a check: the same problem on both makes it a check, with `--from` for each.

Then tell the user the one line it prints after "Tell the user:", in your own words: what was added, and that "just this once" drops it.

**Proof.** The builder runs a new check on the version the user corrected and on the fix. The independent reviewer repeats both and names both commits (for a browser check, the enduser reviewer). Code compares them with the recorded version, the reviewed commit and the build's own files. Until that is done the build cannot merge; after its merge the check is active for every build that changes something it covers.

**What later builds pay.** A test or rule already in the project runs in its own suite or CI; the reviewer is asked only when a build changes that test, the test or lint setup, or when the project has no CI. A build that deletes or switches one off is refused. A browser check adds an enduser review and a question adds an answer to the code review, also for a build that is otherwise too small to need one. A check added while a build's reviews were under way holds from the next build on; `mate merge` says so.

**Blocked on a check?** Read the reason. An unanswered one needs the review the message names. When the check itself is wrong or in the way, ask the user: only they drop one.

**"Just this once", "drop that check":** `mate checks <project> drop <check> [--once]` in the same turn, and one line back. No question first. The correction still gets fixed.

**Keep them few.** When `mate checks` lists checks with no failure in 60 days, a path that is GONE, or one nobody makes real, tell the user once and do what they pick. The session digest names the last kind.
