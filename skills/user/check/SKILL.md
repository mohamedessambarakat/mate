---
name: check
description: When the user types /check <what was wrong> - save that correction as a check later builds must pass, and get it fixed when it is still wrong.
---

# check

The user says something was wrong and wants to be sure it does not come back. `/check` is always a correction: do not weigh whether it is one.

- Read `skills/agent/corrections.md` in mate's code folder and follow it: pick the project, the strongest kind that fits and the files it covers, then `mate checks <project> add`.
- Ask one short question only when you cannot tell what was wrong or in which project.
- `/check` with no words: show `mate checks <project>` in plain words, and ask what to add or drop.
- A preference about no project in particular ("shorter messages") goes to `/remember` instead: say so in one line.

Reply in one line: what was added, what it applies to, and that "just this once" drops it. Add a second line only when a build now fixes it.
