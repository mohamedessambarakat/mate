![mate wordmark with an amber square. Your right hand. One lead, a crew of agents, your projects done.](docs/images/2026-12-17-banner.png)

# mate

Your right hand. Runs the crew. You talk to one agent, **mate**, your foreman, about any software work across your projects. mate does not do the work itself. It writes instructions and hands each piece to a **crew member** (another agent in its own herdr-app tab, with its own git worktree for code), runs them in parallel, watches them, and brings you outcomes: the pull request with its full link, the finished report, or the one decision only you can make.

Each task is a **build** (it changes a project) or a **survey** (it produces a written report). Each project has a delivery mode: the crew member runs the [no-mistakes](https://github.com/kunchenguid/no-mistakes) pipeline to a pull request, opens the pull request itself, or leaves a clean ready branch. mate merges green, reviewed work itself on projects set to `yolo` (the default) and asks you before anything risky.

mate itself, the **lead**, runs on Claude Code or Codex inside the herdr desktop app; crew members can run on any supported agent CLI. It is a small Node.js tool with no runtime dependencies and works natively on Windows, Linux and macOS. (mate was called amigo before; see [Upgrading](#upgrading).)

Made by [essam](https://essam.pro).

```
you ──▶ mate ──spawn──▶ crew member 1 (build: worktree, branch fix/<title>, PR)
          ▲              crew member 2 (survey: data/<id>/report.md)
          │              crew member 3 (queued until capacity frees up)
          └── "The footer fix is merged: https://github.com/me/my-app/pull/12"
```

## Install

You need Node.js 24.3 or newer, git, Claude Code or Codex (at least one, to lead), and the herdr desktop app (`herdr-app`, with `herdr-app` and `hc` on PATH). mate runs only inside a herdr-app terminal and refuses to start anywhere else. It was tested with herdr-app 0.1.16 and hc 0.1.21; the session-start digest warns when another version is installed. Builds use [treehouse](https://github.com/kunchenguid/treehouse) for worktrees, `gh` for GitHub, no-mistakes for `no-mistakes` projects (its `init` also adds a no-mistakes skill to `~/.claude/skills` and `~/.agents/skills`; mate asks you once whether to keep it and otherwise has it removed after init), and [tasks-axi](https://github.com/kunchenguid/tasks-axi) (0.2.6 or newer) for the backlog.

```sh
git clone https://github.com/mohamedessambarakat/mate
cd mate
npm install -g .
mate setup
```

- `npm install -g .` links the `mate` command to this folder, so keep the folder where it is (`git pull` or `/updatemate` updates it). Installing straight from GitHub (`npm install -g github:...`) does not work: Node will not run TypeScript from inside `node_modules`.
- `mate setup` asks a few questions, once: your first name (mate uses it now and then), your agent memory folder (where your preferences are saved), the lead's `agent:model:effort`, and the models of each crew category (see [Configuration](#configuration)). Enter keeps the value shown. `mate setup --yes` takes every default (add `--name`, `--memory-dir` and `--lead` to set those), and you can run it again any time to change your answers.
- `mate install-skill` adds every supported agent CLI it finds to your config (`mate setup` does this too) and writes mate's commands. It prints every file it writes, never overwrites a file it did not write, and `mate install-skill --remove` takes them out again.
- mate's commands are `/mate` (reloads mate's instructions), `/afk`, `/quiet`, `/catchup`, `/rundown`, `/remember`, `/check` and `/updatemate`. They live in the mate home (`~/.mate/.claude/skills` and `~/.mate/.agents/skills`) and are written again at every lead start, so only mate sessions list them. `mate install-skill` and `mate setup` remove the copies an older version (or amigo) left in `~/.claude/skills`, when mate uses the default home `~/.mate`.
- Everything mate stores lives in `~/.mate/` (`MATE_HOME` puts it elsewhere): `config/` (local choices), `data/` (durable records: the project registry, `learnings.md`, the backlog, briefs and survey reports), `state/` (runtime records, status events, the wake queue, the worktree pool) and `projects/` (mate's own clones).
- mate finds `gh`, `treehouse`, `tasks-axi` and `no-mistakes` on `PATH`. `MATE_GH`, `MATE_TREEHOUSE`, `MATE_TASKS_AXI` and `MATE_NO_MISTAKES` point it at another program instead (a path or a command name; the tests use them for fakes, and `MATE_TASKS_AXI` or `MATE_NO_MISTAKES` may also be a `.js`/`.mjs` script that Node runs).

### Upgrading

- **From amigo.** The first time you run `mate`, an existing `~/.amigo` moves to `~/.mate` by itself, once no task is open and no amigo session still runs there. Until then mate says what is still running and changes nothing. A custom `MATE_HOME` stays where it is. Your old `data/boss.md` is retired: the digest shows it until you move what still matters into your own memory folder with `/remember`, then delete it.
- **Renamed.** The flag `--boss` is now `--approved` and `--boss-max` is `--approved-max`. A brief's sections are `## Intent` and `## mate spec`, and the `amigo` key in `config.json` is now `lead` (the old name is still read).
- A project with no CI needs `mate add <source> --no-ci` once: a pull request with no check reported is not merged.
- A build accepted before the head was recorded has no recorded PR head and cannot be merged: have its crew member report done again (then verify and review that revision).
- A PR is tied to its project through the clone's origin, which must be a github.com repository, as `https://github.com/<owner>/<repo>` or `git@github.com:<owner>/<repo>`. A pull request that lives on an upstream repository of a fork is refused.

## Add your projects

```sh
mate add https://github.com/me/my-app.git
mate add git@github.com:me/website.git --name site --mode direct-PR --no-yolo --notes "Never touch .env."
```

`add` clones the project into `~/.mate/projects/<name>` and registers your standing posture for it: `--mode no-mistakes` (the default), `direct-PR` or `local-only`; `--yolo` (mate may merge green reviewed work itself; **on by default**, `--no-yolo` turns it off); `--no-ci` (the project has no CI: a PR with no check reported may merge; off by default, because an empty check list is not green, and `--ci` turns it off again); `--trust-hooks` (the project's own `.claude/settings.json` defines hooks and you confirm them: crew worktrees are then trusted in `~/.claude.json`; without it, or when a crew member changed a `.claude/settings*.json` file, the worktree is not trusted and Claude Code asks you itself, see [Safety](#safety)); and `--live <folder>`, a folder you run the project from, fast-forwarded after every confirmed merge. What a yolo project may merge without asking you is a choice of its own, see "What may merge without asking" under [How it works](#how-it-works). Running `add` again with the same name and source updates the entry. For a no-mistakes project, add `--risk-based` to use direct PRs for builds dispatched with `--risk low` or `--risk normal`. High, irreversible and unclassified work still uses no-mistakes. `--no-risk-based` turns off routing. Notes are hard rules for every crew member on that project (`mate note my-app "Use the v2 endpoint."`).

**Test setup.** For a `no-mistakes` project, mate reads how to install, start and test it from its files on the default branch (package scripts, lockfiles, a compose file, CI steps, `.env.example` names, and the headings of README, AGENTS.md and CLAUDE.md), and gives that to the pipeline's Test step, which otherwise works it out again on every run. It is saved when you add the project and brought up to date at every build that uses the pipeline, so a project you added earlier gets it at its next build. No command is run and no model is asked: the text says the commands are unverified, names a program that is missing on this machine, holds names of environment variables but never a value, and tells the pipeline to stay on localhost, away from live sites, real accounts and paid calls.

- **Where.** In this machine's `~/.no-mistakes/config.yaml` (or `NM_HOME`), as `test.instructions` of the repository's entry under `repository_overrides`: never in the project. mate changes only its own marked lines, copies your file to `config.yaml.before-mate` before its first change, and writes only what `no-mistakes doctor` can load. no-mistakes reads the file again for every run, so nothing is restarted. It also adds `agent_crash_retries: 1` when the file does not set that key (a step whose agent crashed is tried once more), and switches a 0 to 1 once, because no-mistakes writes that 0 itself into a new file. mate says when it did either. Set it back to 0 and it stays 0; any other value is never touched, and removing the last `no-mistakes` project gives the key back as it was.
- **See, change, turn off.** `mate test-setup my-app` shows it. `--note "Sign in with the account in docs/TESTING.md."` adds your own lines, which stay when the rest is brought up to date. `--off` takes it out and keeps it out until `--on`. You can also edit the block in the file: mate then leaves it alone, and an entry of yours that already has `test` instructions is never touched. `mate remove` takes mate's part out again, except a block you edited.
- **What it cannot know.** When the files name no local test account or no start command, `add` says so, and the text tells the pipeline to report that part as not tested.
- **This machine only.** Builds on [another machine](#remote-crew-members) never use the pipeline, so nothing is written there; a mate you run on another machine keeps its own. A project added from a folder instead of a git URL gets none, because no-mistakes keeps these settings per git URL.

mate never writes to a clone except through `mate sync` (a fast-forward from origin when that is safe; anything else is reported and left alone), the guarded local-only landing and the refresh after a merge. Each crew member gets a worktree leased from treehouse's pool, checked to be separate from the clone, reset to origin's current default branch, with a new branch. To keep mate itself up to date with `/updatemate`, register this folder as the live folder of a project named `mate`.

## Start working

In a herdr-app terminal, run `mate`. It starts the lead (Claude Code or Codex, as `lead` in your config says) with mate's hooks; an ordinary agent session has none of them, so `/mate` there refuses and tells you to start with `mate`. The session-start digest runs once (and again after a compaction): it takes the session lock (a second session is read-only and says why), checks your tools, presents queued notifications, shows every open task and reconciles anything that stopped while you were gone. Then you just talk:

In herdr-app, mate pins its own terminal to the top of the agent list and, the first time it starts in a space, names that space "main" (rename it and mate keeps your name). Each crew member's tab is named after its task, and its id is made from the title (`fix-footer-link`, then `fix-footer-link-2` when that name was used before), with no numbers.

```
> fix the broken footer link in my-app, and look into why the site build got slow
```

mate picks the project, writes the instructions (your own words under `## Intent`, its build instructions under `## mate spec`) and starts a crew member per task. When nothing needs you, mate ends its turn with no message at all: no "all good", no "still waiting". It speaks for a review, a decision or approval only you can give, a credential or login, a real failure after recovery ran out, and a finished request, with the full pull request link. Your commands inside the session:

- `/catchup` recaps what happened since your last message and walks you through open decisions one at a time.
- `/rundown` gives a fresh four-part snapshot: Your call, Landed, Underway, Next up (`/rundown file` also saves it).
- `/remember` saves your preferences into your own memory folder and mate's fleet notes into `data/learnings.md`, files unfiled open work, and keeps that memory small.
- `/check <what was wrong>` saves a correction as a check that later builds must pass (see [Corrections become checks](#corrections-become-checks)).
- `/afk [instructions]` tells mate you are away: it records your words verbatim, acts on them under its standing authority, and holds anything that needs you for your return. Your next ordinary message is the return, with a brief of what happened.
- `/quiet` keeps you in the session with fewer routine updates; `/quiet off` ends it.
- `/updatemate` fast-forwards mate's own folder from origin and picks up the new instructions.

### The lead on Codex

Set `lead` to a Codex profile (`"lead": { "agent": "codex", "model": "<model>", "effort": "high" }`, or answer so in `mate setup`). mate then writes the contract and hooks into a Codex profile, `$CODEX_HOME/mate-lead.config.toml` (default `~/.codex`), and starts Codex with it. Each wake from the watcher reaches the lead through Codex's own queue (`codex queue`), which wakes an idle session and leaves anything you are typing alone; only if that fails is it typed into the lead's herdr-app tab with `hc send`. Everything else works as it does on Claude Code.

### Newer models

When a new model comes out, ask mate to update the models, or run it yourself:

```sh
mate models          # your models and what is newer (reads local files only, no model call)
mate models update   # tries each new model, saves the ones that work
mate models undo     # puts back what the last update changed
```

```
  lead     claude-opus-5-5  ->  opus (now 5.6)   effort: medium, kept
  simple   haiku            up to date
  hard     gpt-6.1-sol      ->  gpt-6.2-sol      effort: medium, kept
```

- **Same family only.** A model moves to a newer version of itself, never to another family. The lead and every category are covered; `effort` and `bestFor` stay. When a newer Codex model does not take your effort, it gets the nearest lower one it takes, and the output says so.
- **Claude Code.** A full name such as `claude-opus-5-5` becomes its alias, `opus`, which follows the newest version by itself (`opus[1m]` keeps its suffix). Only a live call shows which version an alias means, so `mate models` alone does not name it. An old Claude Code, another provider or an `ANTHROPIC_DEFAULT_OPUS_MODEL` variable can make an alias mean an older version: update then keeps your model and says why.
- **Codex.** The newest visible model of the family in Codex's own list (`$CODEX_HOME/models_cache.json`), which Codex refreshes when it runs. If the list is missing, unreadable or a week old, mate says so and leaves the Codex models alone.
- **One tiny call per new model** proves it works on your account, without hooks, tools or a project folder. It counts toward your usage like any other call. A model that does not answer stays as it was, with the reason; the others still update.
- **Lock a model** with `"locked": true` beside it in `config.json`.
- mate mentions a newer model once, at the start of a session. A new lead model starts with the next session; crew members already running keep theirs.
- Agents other than Claude Code and Codex are shown as not checked. A remote machine's own mate config is not covered: change it on that machine.

### Remote crew members

A crew member can run on another machine that hc reaches (`hc machine ls`), such as an always-on Mac mini. mate stays on this machine and in charge; the other machine runs its own mate as a **satellite**.

```sh
mate add https://github.com/me/app.git --mode direct-PR --machine my-mac   # every build of app runs on my-mac
mate spawn --project app --on my-mac --type fix < brief.md                  # or one task at a time
```

- **Set up the machine once.** Clone mate there (`git clone <mate's repository> ~/mate`; it needs no install), with git, `gh`, Node, Claude Code and treehouse installed and logged in. Open Claude Code there once and answer its first-run questions (such as the auto mode one), or the first crew member's tab waits on that dialog. Do not run `mate install-skill` there. The first `--on` creates its home `~/.mate`, marked as a satellite (`config/satellite.json`): it never starts, refreshes or closes anything on its own.
- **How it runs.** The crew member's tab is a herdr-app space on that machine, running the satellite's own crew command, so its hooks, `mate report`, the done gate, heartbeats and inbox all work as they do here. mate reads the machine's state with one `hc exec` per watcher scan (and before `status`, `send`, `close` and `merge`), copies back only what the machine owns (status, summary, PR and head, session facts) and re-checks a reported PR head against its own clone. Steering goes to the crew member's inbox on its machine. mate never signals a process id for a remote crew member; the machine stops it.
- **The machine does not answer.** Nothing changes until it has failed three scans in a row and 10 minutes have passed since the outage began (a PC that has just woken from sleep, with its network not up yet, fails nobody), then its running crew members fail with "machine <name> unreachable" and the lead is woken. A machine that comes back finds them running again if their tabs are.
- **Version.** Every call carries this machine's mate commit; a machine on another one fetches origin and checks out that commit first, but only when a branch of origin contains it (`git branch -r --contains`); any other commit is refused with a message to push it. One machine follows one commit: if you run mate from two code folders on different commits (say a worktree and your live install), each will move the machine to its own commit and back. Run remote tasks from the live install.
- **What is refused.** `--on` (and a project's machine) with `local-only` delivery (the branch would exist only there), with `no-mistakes` delivery (phase 2: it needs no-mistakes and its daemon on the machine), and with `--survey`, `--review`, `--scratch` and `--after`; a project cloned from a local path; and agents other than Claude Code.

## How it works

**The contract.** mate's instructions are `prompts/mate.md`: a short always-loaded contract (identity and hard rules, when to speak, intake, delivery and merge authority, supervision, memory) plus agent-only playbooks in `skills/agent/` that it reads only at their trigger (stuck crew recovery, landing, survey completion, validation, ask-user findings, diagnosis, decisions, projects, away mode). Crew members get `prompts/member.md` and, for a build, a brief generated from code. Inside a mate session the contract wins over your other standing instructions, except your security rules.

**Choosing the crew.** `mate dispatch` lists the categories (simple, normal, hard, premium), the models each gives, and how much usage each agent has left. mate judges the category, then the model whose `bestFor` note fits. When several models fit equally, mate names only the category (`spawn --category <name>`, no `--agent` or `--model`) and the spawn picks the model whose agent has the most usage left: Codex's from its own session logs, Claude Code's from the status line mate wraps (your own status line still runs). An agent that is nearly out is passed over while another can take the work. When a reading is missing, work is spread by how many crew members each agent already runs. Your explicit choice ("use Codex", "do it as premium") always wins.

**Roles.** A role is a kind of crew member: `designer`, `frontend`, `backend`, `debugger`, `tester`, `reviewer`, `security`, `devops`, `researcher` and `enduser` are built in (`roles/<name>.md`: a description, a default category, the skills to load, a few lines of instructions). `spawn --role designer` puts the role's instructions and notes into the crew member's prompt and, when you named no category, agent or model, uses the role's category. A reviewer (`spawn --review`) is the `reviewer` role, so `hard` by default, unless `--role` names another; whatever its role, a reviewer or a survey changes nothing. An `enduser` is a reviewer that runs the app locally and uses it like a real person, first as a non-technical first-timer and then as someone trying to break it; Automatic review below says when a merge needs one, and its FAIL blocks the merge. A role file removed or broken later never stops a crew member from starting again: it keeps the role as it was at spawn. Add or replace a role with a file of the same shape in `~/.mate/roles/`. Role notes are what earlier crew members of a role taught mate, one line each: `~/.mate/data/roles/<role>/_general.md` for every project and `<project>.md` for one, curated by mate through `/remember`. Each notes file counts up to 1.5 KB in a prompt (about 30 lines); the digest flags one over it. A big job is several crew members of one role in parallel, each on its own slice; there are no standing specialist sessions.

**Task timing.** Run `mate timing start --routine` when an ordinary build request arrives and pass its token to `mate spawn --request <token>`. Start the timer just before briefing. If briefing is delayed, pass `--defer-brief` at start and record it separately with `mate timing brief <token>`. Use `mate timing wait <token>` / `mate timing resume <token>` for confirmed periods where the user blocks progress. `mate timing <id>` shows both gross and wait-adjusted elapsed time. Use `mate timing outcome <id>` with clean, unknown, reopened, rollback, or user-fix to record observed post-merge outcomes. `mate timing baseline` reports the latest ten explicitly marked routine builds with measurement coverage, interruptions, rework signals and confirmed incidents. Missing outcomes stay unknown. Timing does not contact the forge.

**Builds and delivery.** A build's brief (`data/<id>/brief.md`) is your intent and mate's spec, wrapped by code in an isolation check, the rules, the status protocol, the steering inbox and the definition of done of the build's selected mode, which opens with a fixed `Delivery contract: mode=<mode>` line; spawn refuses a brief whose mode conflicts with the selected delivery policy. `no-mistakes`: the crew member commits and reports a first done (the handoff); mate's code then starts the pipeline and the reviews of that commit side by side (see Overlapping checks), and the crew member reports `done: PR <url> checks green`. `direct-PR`: it pushes and opens a ready pull request and reports `done: PR <url>`. Independent code review and applicable enduser review can start on that accepted commit while CI runs, each in its own checkout. `local-only`: it commits on its branch and reports `done: ready in branch <branch>`. A done line is gated in code: a pull request line counts only when the head is pushed and the worktree is clean, a local-only line only when the head is the branch itself.

**Surveys.** `spawn --survey` writes `~/.mate/data/<id>/report.md` and never pushes (every push from its session is refused). Its worktree is a laboratory, thrown away at cleanup. `close` refuses a survey until its report exists and its open questions for you are held in the backlog and attested (`mate complete`).

**Status and steering.** A crew member reports with `mate report <state> "<one line>"` (working, needs-decision, blocked, paused, done, failed, resolved, note), and ends each turn with a matching `STATUS:` line. `mate send <id>` writes a durable message to its inbox and rings its tab (a crew member still starting is rung in the background once its agent is up, waiting up to 60s); it acknowledges by moving the message to `handled/`. Lifecycle is separate: `mate control <id> interrupt|exit|relaunch`.

**Supervision.** A zero-token watcher, armed by mate's Stop hook at every turn end while work is open, sleeps on the fleet and wakes mate only for something actionable: a status event, a crew member that stopped responding, a registered check, a pull request whose CI turned red or green or that was merged or closed on GitHub, or a periodic heartbeat. Wakes go through a durable queue that mate drains and acknowledges, so a restart never loses one. The turn-end guard stops a turn from ending blind while work is under way.

**Automatic review.** Every landing needs a separate reviewer on the clean accepted commit, except one that changes only documentation (`README.md` and the text and images under `docs/`, without the feature map) and is not marked high risk. With `categories` in `config.json`, mate gives the review to another model family than the one that built the work, else to another model of the same family, and says which it got. An agent nearly out of usage is passed over, and `--agent` or `--model` still wins. A review with no brief gets one written from the build's own intent and criteria. The reviewer reports `PASS - INTERNAL - <evidence>`, `PASS - UI - <evidence>` or, when only the look or wording of something existing changed, `PASS - LOOK - opened <page>, screenshot <image file>`, an image mate checks is in that reviewer's own data folder. User-facing changes and known UI paths also require an enduser to report `PASS - <evidence>`. The one exception is a `LOOK` verdict on a build started with `--risk low`, whose verification is also `low` and whose commits touch no risky path: the reviewer's own look at the page is enough. A browser check that applies, or an enduser review that failed, still needs an enduser pass. Remote and pipeline revisions use an isolated local checkout when the original worktree is unavailable or differs. Approval never replaces the independent review.

**Overlapping checks.** A no-mistakes handoff needs no lead turn: the crew member's tab, or the watcher, sends it into the pipeline and starts the code review of that exact commit, plus the enduser review when an interface file changed or the code review says `UI`. A low-risk build that changes an interface file waits for the code review first: `LOOK` starts no enduser review, `UI` or `INTERNAL` does. When it also touches a risky path, in any of its commits, both start at once. A verdict on an earlier commit starts nothing for a changed one, except that a failed enduser review stays open until one passes. With no room for another crew member the reviews wait in the queue. `mate hold <id>` keeps a build from starting until `mate answer <id> --release`. When a review fails, one message tells the crew member to stop the run with `no-mistakes axi abort`, keep the pipeline's fixes, fix all findings and hand off again. It waits for the other reviews already working on that commit, at most 5 minutes after the first failure (`MATE_REVIEW_WAIT_SECS`); a queued one is not waited for. After two failed rounds on a build nothing starts by itself, and `spawn --review` refuses until you say so (`--approved-round`). Roles reviewing one commit are one round; a crashed or abandoned review is none.

**When a review still counts.** A passed review and its evidence count for a newer commit only while the build's own change is identical: the same files, modes and exact contents before and after, measured from the branch it lands on, with no other content in its history. A clean rebase keeps that. Anything else, including a file the main branch changed too, a resolved conflict or a pipeline fix, needs a review of what differs, or a full one for high-risk work (its `--risk`, its verification, or files on the risky list). When git cannot answer, the review does not count. `mate status <id>` and `mate merge` name the commit that was really reviewed.

### Corrections become checks

Correct mate the way you would anyone: "this total is wrong". From the first time, mate also turns the correction into a check, so later work cannot repeat it. Type `/check <what was wrong>` to be sure it is saved. mate answers in one line, and "just this once" or "drop that check" removes it at once:

> I added a check: "Cart totals are rounded to whole cents" (an automated test), for changes in src/cart/. Say "just this once" to drop it.

mate picks the strongest kind that can catch the mistake:

| You say | It becomes | Where it lives | What later builds in that area pay |
| --- | --- | --- | --- |
| "This total is wrong" | An automated test | The project, in the pull request that fixes it | Nothing extra: your suite or CI runs it |
| "Never call the API from a component" | A lint rule, only where the project already lints | The project, in the same way | Nothing extra |
| "This button should stay visible on mobile" | A browser check: steps for the enduser review | mate's home on this machine | An enduser review |
| "This wording feels cold" | A question the code review must answer | mate's home on this machine | One more answer in the review |

- **What counts as a correction** is mate's judgment, not a keyword: a new wish, a changed mind or a question is none. What you type straight into a crew member's tab reaches mate too: the crew member passes it on in one sentence and says whether something was wrong (when unsure, it says so). A correction wakes mate, once for several in a row. Everything else is only recorded, so chatting with a crew member costs mate nothing: mate reads it the next time it looks at the task, and at the latest when the build reports done. Before that a no-mistakes build does not start its pipeline and reviews, and `mate merge` stops once to show it, since new work you asked for there changes what the reviews check. If the crew member passes nothing on, mate goes by the work: a turn that changed files or commits is sent back once to say it, any other just ends and leaves a line with where to read it. Agents other than Claude Code and Codex are only asked to report. A preference about no project in particular ("shorter messages") goes to your memory through `/remember`.
- **Proof.** A test, lint rule or browser check must fail on the version you corrected and pass on the fix. The builder runs both, the independent reviewer repeats both and names both commits, and code compares them with the commit you corrected, the reviewed commit and the files the build changed. Until then that build cannot merge, and the check holds for nobody else. When the wrong work had merged already, the build that fixes it makes the check, so none is recorded that nobody makes real.
- **Where it holds.** For builds that change a file or folder it covers; the list and the line you get name them. Other builds skip it. When files move, the check follows the rename. A path that is really gone is reported at the next merge and in the list, never skipped in silence.
- **A test or rule already in the project** counts as passed through the suite or CI. The gate looks at the build instead: deleting it, renaming it away or switching it off is refused. A build that changes its file, the test or lint setup, or adds comments that switch lint rules off, needs the reviewer's word that the check is as strict as before. So does a build that started before the check existed, and any build in its area when the project has no CI (`local-only`, or `direct-PR` with `--no-ci`).
- **A review that is normally skipped** (documentation, or work that needs no enduser) still runs when a question or browser check applies. A review of only a difference answers them again, and one that carries over a clean rebase counts for them too. A check added while a build's reviews are already running holds from the next build on, and `mate merge` says so; one about that very build always holds for it.

`mate checks <project>` lists them with what they cover, their proof, how often they were asked and when they last failed. It names the ones with no failure in 60 days, so you can drop what no longer earns its time. A correction that reads like an existing check is not added twice: mate widens and strengthens that one (`--same-as`). Only you and mate change checks, never a crew member. The records hold one plain sentence, never your message, names or secrets, and stay in `~/.mate/data/checks.json`.

Not covered: code cannot tell whether a changed test became weaker, which is why the reviewer is asked. A helper that a test imports is not watched, and neither is a test that something outside mate takes off the default branch, until you look at the list.

### Affected tests

Every new build needs a unique, nonempty checkbox per outcome under `## mate spec`. Issue-only builds get a default reproduction check. Examples in code fences do not count.

For projects using Node's built-in test runner, opt into automatic selection in docs/FEATURE-MAP.md with this table. Include route and navigation columns if useful.

| Feature | Files | Tests | Related |
| --- | --- | --- | --- |
| Cart | src/cart/, src/totals.js | test/cart.test.js | Checkout |
| Checkout | src/checkout/ | test/checkout.test.js | Cart |

Use comma-separated repository paths, trailing slashes for directories and exact feature names. Crew `mate report done` runs tracked Node test files for changed features and their immediate neighbors in either direction. It runs Node directly inside the build worktree with crew permissions. Map entries cannot contain commands or globs. Projects using other runners should keep the existing human-readable map without these four headers.

For each selected test include a passing `Affected: test/cart.test.js` criterion with the observed result. Landing checks the committed map and accepted revision, including when a pipeline changes the head. The lead never runs scripts from the map. Reviewers must independently check evidence, especially for remote or rebased work. Run `node --test test/features.test.ts "test/checks*.test.ts" test/evidence.test.ts test/delivery.test.ts` for focused verification.

**Verification before landing**

After the build reports ready, the lead pipes a sanitized JSON report to `mate verify <id>`. Match the accepted full commit and copy each brief checkbox label exactly. Independently compare results with the original intent. Never include secrets or customer data. Use low, normal, high or irreversible risk. High and irreversible work needs explicit approval (high risk can be pre-approved per project). Mark failures fail and unavailable checks blocked. Either blocks landing until corrected. Recheck after any change.

```text
{"head":"<full commit>","risk":"normal","criteria":[{"criterion":"Coupon reduces total","expected":"80","observed":"80","evidence":"cart.spec.ts - apply coupon","status":"pass"}]}
```

In the mate spec, write each outcome as a Markdown checkbox. For older briefs, check completeness manually. Approval always requires `--expected-head <sha>` and does not waive evidence or independent review. Run `node --test test/evidence.test.ts "test/safety*.test.ts"` to exercise these checks.

**Project health.** Run `mate health <project>` from the lead session to see local task history, evidence on landed revisions, failed reviews, and any mapped coverage and latency changes reported in the latest completed release survey. Counts reflect records on this machine. A correction of work that had already merged counts as an escaped regression. (Corrections recorded the older way, with tags and `correction`, `protect` or `escaped`, are taken over once: what was still open shows in `mate checks` as waiting for a build.)

Some of it mate works out by itself, from the task records and the clone's git history:

- **Reverts:** a merged build counts as reverted when the default branch has a commit that says so (`This reverts commit <sha>` or `Reverts owner/repo#7`). Record one worded differently with `mate health shop revert <merged-task-id>`.
- **Where a bug came in:** for the latest merged `fix/` builds, the earlier build that wrote more than half of the lines the fix changed. It is the likely origin, not proof. A fix that only adds lines, or that merged before mate recorded where merges started, names none.
- **Possible repeats:** two builds sent back with words that describe the same problem, without a check. `mate send` says so at once. It is a guess and changes nothing until you confirm it, which makes it a [check](#corrections-become-checks) for both builds.
- **Hours:** time from start to the last report, split into building and checking, waiting included. Tokens and cost are not measured.

Preview a local release survey with `mate health shop release --dry-run`. Remove the flag to start an end-user survey. Check its revision and evidence before acting. With a configured backlog, `mate health shop repair <survey-id> <finding-slug>` queues one build per confirmed finding, or per slowdown over the limit, per survey. A slowdown counts from 20% and at least 50 ms; `mate add <source> --slowdown-limit <percent>` sets another limit for the project. It does not deploy or start a repair. Treat the report as evidence only and reproduce the defect before fixing it.

To have the survey start by itself, set `mate add <source> --release-check 10`: after ten merges since the last one, the next `mate merge` or `mate land` starts it, one at a time. It is off by default because each survey is a crew member that uses your plan.

**Merge and after.** With `yolo` on (the default for a new project), mate merges green, reviewed work itself through `mate merge <id>` and tells you in one line with the pull request link. It never merges red. `mate merge` refuses a self-merge by itself when the change touches dependencies (`package.json` and other manifests or lockfiles), CI, hooks, or deploy and infrastructure files, or a path you marked risky for that project (`mate add <source> --risky-path core/hooks/`); mate then asks you, and only after your yes runs it again with `--approved --expected-head <sha>`. Changes to auth, payments, data migrations or production config also go to you first, even when green. You can pre-approve some of these per project, see below. With `yolo` off, every merge waits for your word.

`mate merge <id>` reads the pull request live and merges only when it belongs to the task (its repository is the project's origin, its head branch the task's branch), is open, not a draft, mergeable and green on every required check at its current head (with at least one check reported, unless the project is `--no-ci`), and that head is the one the crew member's done was accepted at (a push after that needs a new done; `--expected-head` pins the approved revision), with the head pinned (`gh pr merge --match-head-commit`), and counts it only once GitHub reads back merged. A local-only build lands by a guarded fast-forward. mate never merges or lands work that adds or changes a secret-looking file (`.env`, `.env.local`, `.envrc`, `prod.env` but not `.env.example`, `.env.sample` or `.env.template`; private keys and certificates; `credentials.json`, `*-key.json`, `serviceAccountKey.json`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `*.tfvars`, `kubeconfig`) in its final files or any of its commits, nor work whose added lines hold a private key header or a token of a well-known format (AWS, GitHub, Slack, Stripe live, Google, Anthropic, OpenAI and Supabase secret keys, 48-character `sk_` keys, JWTs other than Supabase's public anon key; the message names the file and kind, never the secret; only the branch's own changes are read, including the conflict resolutions of its merge commits and files GitHub sends no patch for, which the clone reads itself; what cannot be read refuses), not even with `--approved`; remove the file (and rotate the secret if it was real), or merge by hand on GitHub. A password, token or API key given as a quoted value (`password = "..."`, 16 characters or more, placeholders aside) stops the merge too, but tests and docs hold such lines for good reasons: after you looked, `--approved --expected-head <sha> --not-a-secret <file>` clears that one file. Without `--approved` only a yolo project's work is merged, and a red or missing check is waived only on your explicit word. On a `no-mistakes` project the merge also needs `no-mistakes axi status` (read in the task's worktree) to list a run of the task's branch whose `head_sha` is the head being merged, for that PR (the newest such run counts, so a newer failed run at the same head blocks), with a status that is not failed or cancelled, a clean outcome (`passed`, `checks-passed` or `handed-off`, not an override or a skip; a run still going has none yet), no failed step, the `review`, `push` and `pr` steps completed, and the `ci` step completed, running or skipped (the only CI signal a `--no-ci` project has). mate refuses the self-merge when the status is unreadable, does not list that run (a worktree on no branch lists only the newest runs of all branches), or lacks its status line, steps table or outcome, and only an explicit pipeline waiver (`--approved --expected-head <sha> --waive-pipeline`) skips this check; while you are away, waivers and local-only landings wait for your return. After a merge mate refreshes the clone, fast-forwards the `--live` folder (skipped and reported when it is dirty or diverged) and cleans up only after the landed-work test. `close` applies the same test; `--force` discards work only on your explicit word.

**What may merge without asking.** Every kind below asks you first until you pre-approve it for one project, when you add it or later by running `mate add` again:

| `--pre-approve` | What then merges without asking |
| --- | --- |
| `dependencies` | Dependency manifests and lockfiles |
| `ci` | CI files |
| `hooks` | Git and agent hook files |
| `deploy-files` | Deploy and infrastructure files |
| `high-risk` | Work marked high risk: auth, payments, migrations that can be undone, production config |
| `production` | Merges of a project whose merges deploy to production |

```
mate add git@github.com:me/website.git --name site --merge-deploys --pre-approve dependencies --pre-approve ci
```

The flags you give replace the project's old list, and `--pre-approve ""` clears it. mate cannot tell whether a merge deploys, so you say it: with `--merge-deploys` every merge asks you unless `production` is pre-approved, with `--no-merge-deploys` that question is settled, and until you say either, `mate projects` shows it as not stated and each merge prints a reminder. A file that is risky for two reasons needs both kinds.

A pre-approval replaces only your yes. These still stop whatever you pre-approved: failed or missing checks, a missing review, pipeline or evidence, anything that looks like a secret, waivers, irreversible work, the project's own `--risky-path` files, and a build routed to a direct pull request as low or normal risk that turns out to touch risky files (it skipped the pipeline, so it is redone as a no-mistakes build). A pre-approval holds while you are away (`/afk`) too, `production` included: a merge that needs one you did not give waits for your return, as waivers and local-only landings always do. The list lives in mate's own registry: crew members cannot run `mate add`, and nothing in a project's repository can change it. The merge record, the output of `mate merge` and the task's status name the pre-approvals a merge ran on, and say when it merged while you were away.

**Backlog, dispatch and capacity.** Once `~/.mate/data/backlog.md` exists, tasks-axi keeps the work queue: spawn and close move items, and a decision is an item held for you (`mate hold`, `--until <date>` when you say "later"; `mate answer` records your exact words). `categories`, `laneCapacity` and `projectCapacity` in `config.json` choose the model for each kind of work and cap how many crew members run at once (see [Configuration](#configuration)); a spawn beyond a cap stays queued and starts by itself.

**Memory.** Your preferences and working style live in your own agent memory folder (`memoryDir`, asked in `mate setup`), in that folder's own format; mate reads its index when a preference matters and adds to it only through `/remember`. mate keeps only fleet notes (how mate, the tools and your projects behave) in `data/learnings.md`: short, current, one line each. The old `data/boss.md` is retired; the digest shows it until you have moved what still matters.

You can use every command yourself too:

```
mate: your right hand. Runs the crew.

  mate [--agent <name>] [--dry-run]                start mate in this terminal: a briefing first, then you just talk to it
  mate setup [--yes] [--name <name>] [--memory-dir <folder>] [--lead <agent:model:effort>]
                                                    the install questions: your name, your memory folder, the lead's and each crew category's
                                                    agent, model and effort (run again to change them; --yes takes the defaults)
  mate install-skill [<agent>] [--remove]          add your agent CLIs to config.json and write mate's commands into the home
  mate brief [--agent <name>]                      print mate's instructions and the briefing (what /mate runs; only inside a session mate started)
  mate add <git url or path> [--name <name>] [--mode no-mistakes|direct-PR|local-only] [--risk-based | --no-risk-based] [--yolo | --no-yolo] [--no-ci | --ci]
            [--trust-hooks | --no-trust-hooks] [--live <folder>] [--notes <text>] [--live-command <cmd>]... [--watch <text>]...
            [--machine <hc machine>] [--risky-path <path prefix>]... [--release-check <merges>] [--slowdown-limit <percent>]
            [--pre-approve dependencies|ci|hooks|deploy-files|high-risk|production]... [--merge-deploys | --no-merge-deploys]
                                                    clone a project into projects/<name> and register it; the same name and source again updates it
                                                    (--machine: its builds run on that machine, direct-PR only; --machine "" clears it;
                                                    --risky-path: files under it never self-merge, they wait for your yes; --risky-path "" clears them;
                                                    --pre-approve: kinds mate merges without asking you, none by default; the flags given replace the
                                                    old list and --pre-approve "" clears it. It also holds while you are away (/afk). Failed checks, missing
                                                    review or evidence, secrets, waivers, irreversible work and risky paths still stop;
                                                    --merge-deploys: a merge deploys to production, so every merge asks unless "production" is pre-approved;
                                                    --release-check: start a release survey after that many merges; --slowdown-limit: when its
                                                    latency change counts, 20 by default; 0 clears either)
  mate projects                                    list registered projects
  mate remove <project> [--delete-clone [--force]] unregister a project; refused while it has open tasks. Its clone stays on disk (path printed) unless --delete-clone,
                                                    which refuses a clone with uncommitted changes or commits no remote has unless --force
  mate sync [<project>]                            refresh the clones from origin (fast-forward only; anything unsafe is reported, never touched)
  mate note <project> <text>                       add a line to a project's notes (every later crew member gets it)
  mate test-setup <project> [--note <text>] [--off | --on]
                                                    how the no-mistakes pipeline installs, starts and tests a project: show it, add your own lines
                                                    (--note "" clears them), or turn it off or on. mate reads it from the project's files and
                                                    saves it in this machine's no-mistakes config, never in the project
  mate spawn (--project <name> | --review <id> | --scratch) [--type <t>] [--title <t>] [--agent <name>] [--after <id>] [--issue <n>] [--brief-file <file>] [--request <token>] [--dry-run]
            [--on <hc machine>]
            [--approved-round]
                                                    start a crew member; the brief comes from stdin unless --brief-file is given (a review with none gets one
                                                    written from the build's own). A build's
                                                    brief is "## Intent" and "## mate spec"; mate adds the rules and the definition of done.
                                                    A build needs --type feat|fix|refactor|docs|style|test|chore|perf|build|ci: its
                                                    branch is <type>/<title words>, as fix/sidebar-alignment
            [--category simple|normal|hard|premium] [--risk low|normal|high|irreversible] [--role <name>] [--survey] [--task <backlog id>] [--model <m>] [--effort low|medium|high|xhigh|max] [--approved-max]
                                                    --category takes agent, model and effort from config.json (--agent or --model picks another of its models);
                                                    --role gives the crew member a role's instructions and notes, and its category when none is named
                                                    (mate dispatch lists the roles; a reviewer is one by default);
                                                    --approved-round: the user said yes to another review after two failed rounds;
                                                    a survey writes data/<id>/report.md and never pushes; --task dispatches a backlog item;
                                                    --on runs a direct-PR build on another machine (not with --survey, --review, --scratch or --after)
  mate checks [<project>] [--all]                  what your corrections became: the checks later builds of a project must pass (/check adds one)
  mate checks <project> add --kind test|lint|browser|question --says <one sentence> --covers <file or folder>... [--build <id>] [--how <text>]
            [--from <id>]... [--same-as <check> | --different]
                                                    record one. --build is the open build that proves it: a test, lint rule or browser check must
                                                    fail on the version you corrected and pass on the fix (--from: where it was wrong, when that is
                                                    another build; --same-as strengthens or widens a check; --different: it only reads like another)
  mate checks <project> drop <check> [--once]      remove one at once, on your word (--once: you said just this once); the record stays
  mate health <project> [release [--dry-run] | repair <survey-id> <slug> | revert <task-id>]
                                                    local quality history, release survey and confirmed repairs
  mate timing <id>                                 local task milestones and elapsed time
  mate timing start [--routine] [--defer-brief]    record request and briefing start, print token for spawn --request
  mate timing brief|wait|resume <token>             record briefing start or confirmed user wait boundaries
  mate timing outcome <id> clean|unknown|reopened|rollback|user-fix
                                                    record a confirmed post-merge outcome or leave it unknown
  mate timing baseline                             latest ten explicitly marked routine builds
  mate status [<id>]                               tasks by station, or one in detail (status, inbox, PR, uncommitted files)
  mate inbox                                       crew members that finished since you last looked, and background results
  mate wait [<id>...] [--timeout-min <n>]          wait until a crew member finishes a turn (default 60 min)
  mate send <id> [--resolve-key <key>]... [--validate | --file <file> | <message>]
                                                    steer a crew member: the message goes to its durable inbox and its tab is rung
                                                    (--validate: start a build's pipeline and reviews by hand, when code left its handoff to you; --resolve-key closes that open decision)
  mate control <id> interrupt|exit|relaunch [--note <text> | --note-file <file>]
                                                    lifecycle: stop its turn, stop its agent (worktree kept), or start it again with a note
  mate report <state> [--key <key>] [--task <id>] <text>
                                                    (crew members; mate passes --task <id>) append a status line: working, needs-decision, blocked, paused, done, failed, resolved, note
  mate preflight                                   run mapped affected tests now (inside your build worktree)
  mate attach <id>                                 print a crew member's results and follow it while it runs
  mate pr-check <id> [<pr url>] [--watch [--timeout-min <n>]]
                                                    read a build's PR live (CI, merge state); a merge on GitHub is recorded and cleaned up after
  mate verify <id>                                 record sanitized verification JSON from stdin for this accepted revision
  mate merge <id> [--approved] [--waive-pipeline] [--pr <url>] [--expected-head <sha>] [--allow-red <check>] [--allow-missing <check>] [--not-a-secret <file>]... [--method squash|merge|rebase]
                                                    land a build: a PR only when open, not a draft, mergeable and green at its pinned head;
                                                    local-only by a guarded fast-forward. Without --approved (the user said "merge it") only a yolo project's work is merged:
                                                    no-mistakes requires a passed pipeline unless explicitly waived with --approved --expected-head <sha> --waive-pipeline;
                                                    all landings but docs need independent review of the accepted commit, or of one with the identical change;
                                                    --not-a-secret: you looked at this file's quoted password, token or key and it is not real
  mate land <id>                                   finish after a merge: refresh the clone, fast-forward the live folder, clean up once landed
  mate close <id> [--force]                        tear a crew member down; a build only once its work has landed (--force: the user said discard it)
  mate clear [--dry-run] | clear (tasks | worktrees | scratch | chats | reports | unknown)... [--keep <item>]... --yes
                                                    delete what finished work left on disk. In a terminal it shows a checklist and asks once;
                                                    --dry-run only lists, and --yes deletes nothing that listing did not show. Open tasks, unmerged work, settings and sessions outside the crew's folders are never offered
  mate digest [--again]                            the session-start digest: take the session lock, drain wakes, show the fleet (once per session)
  mate rotate                                      (mate itself) restart mate's session fresh at this turn end, to free context
  mate wake (drain | ack --through <seq> --generation <n> | status)
                                                    the durable wake queue: show it, acknowledge what was handled, or count it
  mate watch                                       run one watcher cycle here and print the wake it closes on (the Stop hook does this itself)
  mate daemon                                      read the shared no-mistakes daemon; on Windows start it only when it is positively down
  mate check (add <name> [--every <s>] [--cwd <dir>] -- <command>... | rm <name> | list)
                                                    commands the watcher runs on an interval; anything they print wakes mate
  mate backlog [<tasks-axi command> [args...]]     the work queue (data/backlog.md) through tasks-axi: list, ready, add, show, update...
  mate hold <id> --reason <text> [--until YYYY-MM-DD] [--title <t> [--project <p>]] [--origin <survey id>]
                                                    hold a backlog item for the user's call (--title creates it); --until defers it to a date
  mate answer <id> [--release] (<the user's words> | --file <file>)
                                                    record the user's exact answer: closes the call, or --release lets the held work go on
  mate complete <survey id> (--none | <held item id>...)
                                                    attest a survey's open user calls (or none), so close may tear it down
  mate dispatch                                    the categories (simple, normal, hard, premium) and the models config.json gives each
  mate models [update | undo]                      your lead's and crew's models and what is newer; update proves each newer model with one tiny
                                                    live call, then saves it; undo puts back what the last update changed
  mate notify (decision | failed | pr) <text>      one line to the user's phone through ntfy; sends nothing while ENABLE_NOTIFICATIONS is not true
  mate capacity                                    lanes in use, open lanes and host headroom, and project caps
  mate away (afk | quiet) [--words-file <file> | --words <text>] [--expected-return <time>] | away (return | off | status)
                                                    record the user's /afk or /quiet posture and their words verbatim; return (or off) archives it
  mate update                                      fast-forward mate's own code folder (a project's live folder) from origin
  mate help                                        this text (-h or --help anywhere in a command prints it too)
  mate --version                                   print the version

Data lives in $MATE_HOME (default ~/.mate): config/, data/, state/ and projects/.
```

## Configuration

Everything you can tune is in one file, `~/.mate/config/config.json`. `mate setup` fills in the first half for you. The file is read on every command, so an edit counts from the next crew member (and, for the lead, the next start). A misspelled or invalid setting is reported by name and nothing starts until it is fixed. Your projects are not in it: mate keeps those itself (`mate add`).

```json
{
  "ENABLE_NOTIFICATIONS": false,
  "ntfyTopic": "",
  "userName": "Sam",
  "memoryDir": "~/memory",
  "lead": { "agent": "claude", "model": "opus", "effort": "medium" },
  "categories": {
    "simple": {
      "when": "mechanical work with no judgment: a rename, a typo, rewording a doc, running a command and reporting its output",
      "use": [
        { "agent": "claude", "model": "haiku", "effort": "medium", "bestFor": "quick, high-volume work" },
        { "agent": "codex", "model": "gpt-6-luna", "effort": "medium", "bestFor": "quick mechanical edits and shell chores" }
      ]
    },
    "normal": {
      "when": "a well-specified build: the change, the area and how it is checked are all known",
      "use": [
        { "agent": "claude", "model": "sonnet", "effort": "medium", "bestFor": "most builds" },
        { "agent": "codex", "model": "gpt-6.1-terra", "effort": "medium", "bestFor": "well-specified builds, tests and refactors" }
      ]
    },
    "hard": {
      "when": "an unknown cause, a change across several modules, risky areas (auth, payments, data), or design work that needs taste",
      "use": [
        { "agent": "claude", "model": "opus", "effort": "medium", "bestFor": "long agentic coding and design that needs taste" },
        { "agent": "codex", "model": "gpt-6.2-sol", "effort": "medium", "bestFor": "hard debugging and careful multi-module changes" }
      ]
    },
    "premium": {
      "when": "the hardest work: architecture with open questions, or a problem a hard attempt did not solve",
      "use": [
        { "agent": "claude", "model": "fable", "effort": "medium", "bestFor": "demanding reasoning over a long task" },
        { "agent": "codex", "model": "gpt-6.3-astra", "effort": "medium", "bestFor": "deep reasoning on a problem other models did not crack" }
      ]
    }
  },
  "agents": {
    "claude": {
      "lead": ["claude", "{prompt}"],
      "member": ["claude", "--permission-mode", "auto", "{prompt}"]
    },
    "codex": {
      "lead": ["codex", "--sandbox", "danger-full-access", "--ask-for-approval", "never", "{prompt}"],
      "member": ["codex", "--approve-for-me", "{prompt}"]
    }
  },
  "memberMb": 600,
  "reserveMb": 2048,
  "rotateAtTokens": 300000,
  "memberContextTokens": 300000
}
```

| Setting | What it does |
|---|---|
| `ENABLE_NOTIFICATIONS` | `true` sends a line to your phone when a decision needs you, work failed or got stuck, or a pull request waits for your yes. Anything else sends nothing. |
| `ntfyTopic` | The [ntfy](https://ntfy.sh) topic they go to. Empty: the `NTFY_TOPIC` environment variable. Anyone who knows the name can read and send its messages, so pick one nobody can guess. |
| `userName` | Your first name, which mate uses now and then in chat, never in a commit, pull request or brief. Empty: mate uses none. |
| `memoryDir` | The folder of your own agent memory, where `/remember` saves your preferences. Empty: none. `mate setup` offers the folder Claude Code is set to use. |
| `lead` | Agent, model and effort of the session you talk to (`agent:model:effort` in `mate setup`). Claude Code takes the efforts `low`, `medium`, `high`, `xhigh` and `max`; Codex takes those and `ultra`. Left out: your CLI's own defaults. Keep `--model` and `--effort` out of the agent's command in `agents`: they belong here and in `categories`. Only an agent whose entry has a `lead` command can lead (Claude Code and Codex). |
| `categories` | The models for `simple`, `normal`, `hard` and `premium` work. mate picks the category from `when`, then a model from `bestFor`; when several fit equally, the spawn takes the one whose agent has the most usage left. Say "do this as premium" to choose yourself. `agent` is a name in `agents`; `effort` is checked against that agent's list above. Left out: every crew member uses the default agent. |
| `locked` | `true` beside a `model` (in `lead` or in a category's entry) keeps exactly that model: `mate models update` leaves it alone. |
| `agents`, `defaultAgent` | How each agent CLI is started: see [Agents](#agents). |
| `memberMb`, `reserveMb`, `rotateAtTokens`, `memberContextTokens` | Memory and context limits: see [Agents](#agents). |
| `hideConnectors` | claude.ai connectors to keep out of mate's own Claude Code sessions on this machine, the lead's and the crew's, for example `["Slack", "Google Drive"]`: every connector costs context in every session. Use the names `claude mcp list` shows, spelled exactly (the `claude.ai ` in front is optional); a name that matches nothing hides nothing, without a warning. Claude Code reports the hidden ones as blocked by policy. Left out: nothing is hidden. Your own sessions are not touched. A remote crew member follows the list in its own machine's config. Codex sessions are not affected. |
| `laneCapacity` | How many crew members run at once: `{ "cap": 4, "admitSpawns": true }`, or `"cap": "auto"` to measure memory, CPU and disk (with `maxLanes` as a ceiling). Also `minAvailGb`, `minDiskGb`, `maxLoad1` and `reserveFlags` (`[{ "path": "~/busy", "label": "rendering" }]`: nothing starts while that file exists). Without `admitSpawns` it only reports (`mate capacity`). |
| `projectCapacity` | At most this many crew members of a project at once: `{ "my-app": 1 }`. |

Coming from `crew-dispatch.json`, `lane-capacity` or `project-capacity`? They are no longer read: move their settings here and delete them.

## Agents

`agents` in `config.json` holds one entry per agent. `lead` starts the session you talk to; only Claude Code and Codex have one, because the supervision hooks and your commands are theirs, so `mate` refuses another agent as the lead. `member` starts a crew member: Claude Code and Codex run it as a live interactive session; other agents run one task and exit, unless the agent sets `"interactive": true`. `{prompt}` is replaced by the instructions, and `{cwd}` by the crew member's folder with forward slashes. `mate install-skill` and `mate setup` fill this in for you; edit it to change flags.

| Agent | `lead` | `member` |
|---|---|---|
| Claude Code | `["claude", "{prompt}"]` | `["claude", "--permission-mode", "auto", "{prompt}"]` |
| Codex | `["codex", "--sandbox", "danger-full-access", "--ask-for-approval", "never", "{prompt}"]` | `["codex", "--approve-for-me", "{prompt}"]` |

Flags come from each tool's documentation; check them against your installed version.

- **Permissions are yours to choose.** Crew members work without anyone approving each step, so a crew member can only do what its flags allow, and whatever you allow applies to every crew member. Claude Code's `auto` mode lets a classifier approve safe actions and blocks risky ones. Codex keeps its `workspace-write` sandbox on, limited to the crew member's folder; `--approve-for-me` sends what the sandbox blocks (a commit in a linked worktree, git over https) to Codex's automatic reviewer instead of to you. Flags that skip all checks belong only inside a container or VM, with one exception: the Codex lead runs without the sandbox (`danger-full-access`, no approval prompts), as a Claude lead runs under your own permission mode. Codex's Windows sandbox is a separate offline user, so mate's git calls in its clones and its GitHub calls would fail there; nothing but your instructions keeps that lead to mate's own guarded commands (it could run `gh pr merge` itself), so this is a trust choice, the same one your Claude lead's permission mode makes. Its crew stays sandboxed.
- **Codex crew members** are live sessions in their tab, like Claude Code ones. They share one Codex profile, `$CODEX_HOME/mate-member.config.toml` (mate's hooks and the folders mate trusts for them), so Codex asks you to approve mate's hooks once, the first time; each task's model and effort go on its command line. A closed task's folder leaves the trust table. Codex picks the session id itself; mate keeps it and resumes the session with `codex resume <id>`, for example after `mate control <id> relaunch`.
- **Efforts are checked per agent**: Claude Code takes `low`, `medium`, `high`, `xhigh` and `max`; Codex takes those and `ultra`. A setting or flag the agent does not take is refused by name. `max` on a task needs your word (`--approved-max`) unless a category declares it.
- Crew members use the same agent as the lead unless a category or you pick another (`--agent`). `"defaultAgent": "<name>"` in `config.json` sets which configured agent is used when none is asked for; without it, the first agent in `agents` is.
- A crew member starts only while free memory, minus `memberMb`, stays at or above `reserveMb`; other tasks wait in a queue. Only one crew member runs in a folder at a time.
- The lead's own session rotates once its context passes `rotateAtTokens` (default 300000; `0` turns it off): mate saves what only that session knows with `/remember`, and the `mate` command restarts it fresh in the same tab with the full digest. So that it rotates instead of compacting first, the lead gets a compaction point of its own, 42,000 tokens above `rotateAtTokens`, over the `autoCompactWindow` in your `~/.claude/settings.json` (Claude Code) or your `model_auto_compact_token_limit` (Codex); with `0` your own setting stands. On a model whose context window is too small for that (200,000 tokens, say), the lead rotates 75,000 tokens before the window is full (125,000) as soon as the agent has reported the window. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` environment variable wins over the lead's setting too: leave it unset.
- A Claude Code crew member works in a context window of `memberContextTokens` (default 300000, at least 100000; `0` leaves your own Claude Code setting): it compacts about 33,000 tokens before that and carries on. It applies to that session only, over the `autoCompactWindow` in your `~/.claude/settings.json`, on this machine or a remote one, from the crew member's next start. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` environment variable wins over it. Other agents manage their own context.
- **Interactive crew members of other agents.** Set `"interactive": true` on an agent whose `member` template starts an interactive session:

  ```json
  "member": ["my-agent", "--interactive", "--trust-folder", "{cwd}", "{prompt}"],
  "interactive": true
  ```

  Its crew member then gets its tab's terminal, so you can watch it work and type into it, and its session stays open after each turn. It reports with `mate report`, and `mate send`, `mate control` and `mate close` work as for Claude Code; `output.log` keeps only its stderr. Nobody answers a dialog in an unattended tab, so the template must not stop to ask: give it the agent's own flags for approving safe actions and for trusting the crew member's folder (`{cwd}`). Without the field, the template runs one task and exits, and its output is kept in `output.log`.
- **Claude Code crew members** are interactive sessions named `mate-<id>` that you can type into in their tab. Hooks record each turn's report, and a turn that ends without one is sent back once. Before one starts, mate marks its folder trusted in `~/.claude.json` and removes that entry when the worktree is closed.
- On Windows, agents installed by npm are `.cmd` files that cannot carry a multi-line prompt, so they get one line: "Read the file <path> and follow the instructions in it exactly." The same happens for any prompt longer than 24,000 characters.

Check a template without running anything: `mate spawn --project <name> --type docs --dry-run --brief-file README.md` prints the exact command.

## Install with an AI agent

Give your agent the link to this repository and ask it to set up mate. Agent, do these steps in order:

1. Check `node --version` (24.3 or newer) and `git --version`. If one is missing, stop and tell the user.
2. Clone the repository into a folder the user will keep, and run `npm install -g .` inside it. Check: `mate help` prints the command list.
3. **Ask the user** their first name, their agent memory folder, which agent should lead (Claude Code or Codex) and whether the crew member permission flags are right for them; never switch to flags that skip all checks on your own. Then run `mate setup --yes --name <name> --memory-dir <folder> --lead <agent:model:effort>` (or tell the user to run `mate setup` themselves to answer each question). Check: `~/.mate/config/config.json` has the `lead` and `agents` entries.
4. **Ask the user** which projects to add, their delivery mode, whether any should not be yolo, whether a merge deploys to production, and which kinds of risky change may merge without asking (none unless they pick them), then run `mate add <git url or path> [--mode ...] [--no-yolo] [--merge-deploys | --no-merge-deploys] [--pre-approve <kind>]... [--notes "..."]` for each. Check: `mate projects` lists them.
5. Check the template: `mate spawn --project <name> --type docs --dry-run --brief-file README.md` must print a command, not an error.
6. Tell the user to run `mate` in a herdr-app terminal. Do not start it yourself.

## Safety

- mate never edits a project itself: crew members change projects on their own branches, and mate writes to a clone only through `sync`, the guarded local-only landing and the refresh after a merge.
- Merges happen only through `mate merge`, only for green work, and only on a yolo project or after your word. Even then mate does not merge on its own a change to dependencies, CI, hooks, or deploy and infrastructure files: that waits for your yes (`--approved --expected-head <sha>`), unless you [pre-approved](#how-it-works) that kind for the project. Away mode neither widens nor narrows that; waivers and local-only landings wait for your return.
- A `no-mistakes` yolo project merges itself only when the no-mistakes pipeline shows a passed run (review step completed) for exactly the head being merged; otherwise mate asks you. That check is evidence, not a proof of review: `review: completed` can follow a crew member's own `--yes` or `respond --action approve`, an explicit `--skip=test` or `--skip=document` still shows passed, and review may have approved an earlier head of the same run. So every landing, in every mode, also needs a separate reviewer's pass and passing `mate verify` evidence at that exact head. `direct-PR` has no pipeline, so those and green CI are its only checks. `local-only` has no pull request or pipeline, so it relies on them alone before the guarded fast-forward. Turn yolo off (`--no-yolo`) for a project where that is too much trust.
- Crew members cannot run mate's managing commands (`spawn`, `send`, `control`, `merge`, `land`, `pr-check`, `close`, `add`, `note`, `install-skill`, `inbox`, `wait`, `brief`, `away`, `update` and the rest) or start a session.
- Crew members run code they wrote (tests, scripts, the no-mistakes pipeline) with your permissions, so a permission mode is not a sandbox. Run them only on projects whose code you would run yourself, or run mate inside a container or VM.
- `close` refuses to throw away work that has not landed unless you add `--force`.
- Crew isolation is best-effort accident-proofing, not a security boundary. Crew members run as your own OS user, with no sandbox, and share the clone's `.git`, so a determined or hijacked crew member can get around every check below (a check of the config cannot be made atomic with the git command that follows it). Real isolation would need OS-level sandboxing and a clone only the crew uses. What mate does to keep honest mistakes from reaching you: a crew member can write the clone's shared git config from its worktree, so every git command mate runs carries `core.hooksPath` (no hooks), `core.fsmonitor=false`, `color.ui=never`, `gc.auto=0`, `maintenance.auto=false`, a transport allowlist (`GIT_ALLOW_PROTOCOL=https:http:ssh:file`, so no `ext::` or other `<x>::` remote helper runs a program, whatever the config says), no lazy fetch and no credential or terminal prompt. Every fetch into a registered project's clone names the project's registered source URL and the default refspec on the command line. mate also refuses to act on a clone or worktree whose local config holds a key that is not on a short list of exact keys, whose `remote.origin.url` differs from the registered source, or whose `remote.<n>.fetch` is not the default refspec, naming it: git's own `core.*` platform keys, `remote.<n>.url|pushurl|fetch` (no `<x>::` helper, no UNC share), `branch.<n>.remote|merge|rebase`, `user.name|email`, `init.defaultBranch`, `extensions.worktreeConfig|objectFormat` and the exact git-lfs values. Aliases, `credential.helper`, `core.sshCommand`, `gc.*`, `color.*`, `log.*`, `url.*.insteadOf`, `http.*`, `include.path` and everything else are refused. The no-mistakes daemon mate starts gets the same environment except the hooks switch (its pipeline runs the project's own hooks). The one exception is a project's `--live` folder: it is your own checkout, so its fast-forward runs git there as you configured it, hooks included; a `--live` folder inside mate's projects folder or worktree pool, or sharing a git directory with mate's clone, is refused.
- mate trusts a Claude crew member's worktree in `~/.claude.json` only while its `.claude/settings.json` and `.claude/settings.local.json` read the same as on the origin default branch, and only when that branch's own settings define no hooks, or you confirmed them with `mate add <source> --trust-hooks`. Otherwise the session opens with Claude Code's own trust dialog and the inbox tells you why.
- The Codex profiles mate writes (`mate-lead.config.toml` and `mate-member.config.toml`) hold only hooks, the lead's model, effort and instructions, and trusted folders. Codex saves your hook approvals in the same files; mate keeps them when it rewrites a profile.

## Development

```sh
npm install
npm run typecheck
npm test
```

Tests run the real CLI against a fake agent (`test/fake-agent.mjs`), a fake GitHub CLI (`test/fake-gh.mjs`, found through `MATE_GH`, with a local bare repo as `origin`), a fake tasks-axi and a fake treehouse, in temporary folders, with crew member tabs replaced by detached processes (`MATE_TERMINAL=test`). With `MATE_HOME` in the temp folder, `MATE_CODEX_HOME` must be set too, so a test never touches your real Codex settings.

CI requires Linux and Windows. macOS runs only after a merge, on main, because hosted macOS runners are often not available: when it really fails there, the workflow opens an issue ("macOS tests fail on main"), adds to it on every further failure and closes it when macOS passes again. A run that no runner picked up changes nothing. `node --test ".github/*.test.mjs"` checks the CI rules (it needs Ruby, to read the workflow file).

| Folder | What is in it |
|---|---|
| `src/` | The CLI: commands, agent launching, task state, delivery, merge, supervision, git worktrees, skill files |
| `prompts/` | The instructions given to mate (`mate.md`) and to every crew member (`member.md`) |
| `roles/` | The built-in roles a crew member can be spawned as (`spawn --role`) |
| `skills/` | mate's agent-only playbooks (`agent/`) and your slash commands (`user/`) |
| `test/` | Unit tests, end-to-end tests and the fakes |
| `docs/` | Images for this README, plans (`docs/plans/`), research (`docs/research/`) and design mockups (`docs/design/`); the design system itself is `DESIGN.md` |
