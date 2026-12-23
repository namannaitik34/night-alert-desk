# night-alert-desk

## What it does and why

Errors in a service log often wait until someone is awake to read them. night-alert-desk reads the
log, groups errors into cases and runs each case through five steps: investigate, reproduce, fix,
gate, publish. The aim is a pull request with a failing test, a fix and a SonarQube Cloud result,
ready for a person to review. Each finished step is saved, so the crew can be killed and started
again. It never merges.

## Results

One unattended run, on 23 December 2026:

- Journal: [runs/2026-12-23T07-12-33-868Z-642.jsonl](runs/2026-12-23T07-12-33-868Z-642.jsonl)
- Report: [Markdown](reports/2026-12-23T07-12-33-868Z-642.md),
  [HTML](reports/2026-12-23T07-12-33-868Z-642.html)

It ran from 12:42 to 19:16 IST (6 h 34 min), with one start and no restarts. It handled seven
errors. Five pull requests were ready for review. Two cases needed a person after connection drops.

| Error in | Result of the run |
| --- | --- |
| `priceCart` | [Pull request 2](https://github.com/namannaitik34/orders-service/pull/2), ready |
| `reserve` | [Pull request 4](https://github.com/namannaitik34/orders-service/pull/4), ready |
| `quoteShipping` | [Pull request 5](https://github.com/namannaitik34/orders-service/pull/5), ready |
| `cancelOrder` | [Pull request 6](https://github.com/namannaitik34/orders-service/pull/6), ready |
| `salesReport` | [Pull request 7](https://github.com/namannaitik34/orders-service/pull/7), ready |
| `paginate` | Needed a person: the connection dropped during the gate, after [pull request 3](https://github.com/namannaitik34/orders-service/pull/3) was opened as a draft |
| `applyDiscount` | Needed a person: Tirion's time limit ended it while it was reconnecting, during reproduce |

The run used commit `684486f`. It exposed three gaps, which commit `3cd5e9e` then fixed:

- Some Windows connection errors were not recognised, so they were not retried.
- Tirion was cut short while reconnecting, and the case failed.
- The run ended late (its deadline was 18:57 IST) because the WSL clock ran slow.

During the run a person reconnected the laptop to the phone hotspot once. Nobody answered or changed
the agents.

## Pull-the-plug test

[drills/](drills/) holds the logs of two planned drills with the real steps. In them Ubuntu was
stopped with `wsl --terminate`. The logs do not record that command. They show the crew stopping
partway and a new process resuming the same run. The drills were run on the two cases the unattended
run did not finish.

**`applyDiscount`** ([journal](drills/cart-pricing.jsonl), [report](drills/cart-pricing-report.md)):

- Investigate, reproduce and fix finished. The crew was stopped during gate.
- After the restart, those three steps did not run again. Gate ran again, then publish.
- The case became [pull request 8](https://github.com/namannaitik34/orders-service/pull/8).

**`paginate`** ([journal](drills/page-size.jsonl), [report](drills/page-size-report.md)):

- The crew was stopped twice: first during investigate, then during gate.
- After the first restart, the unfinished investigate step ran again. Reproduce and fix then took a
  few seconds each: the branch already had their commits from the unattended run, so the crew checked
  those commits instead of calling Tirion.
- After the second restart, investigate, reproduce and fix did not run again. Gate ran again, then
  publish.
- The case finished as [pull request 3](https://github.com/namannaitik34/orders-service/pull/3).

### Try it without accounts

Needs Linux, Node 24 and `git`.

```sh
git clone https://github.com/namannaitik34/night-alert-desk.git
cd night-alert-desk
npm ci --ignore-scripts
npm run drill
```

This drill uses placeholder steps: no models, Git remote or network. It starts the crew, sends
SIGKILL during the fix step, starts it again, and checks that investigate and reproduce ran once,
fix was retried and the case finished. It exits non-zero on failure.

### Try it for real

1. Set up the crew as in [How to run it](#how-to-run-it), with a new error in the log.
2. Run `DRILL=1 npm start`.
3. While a step is running, run `wsl --terminate Ubuntu` in Windows PowerShell (use your distro's
   name). This stops everything in that distro. Without WSL, run `kill -9 <pid>`; the crew prints
   its pid in brackets on each line.
4. Open a terminal again and run `DRILL=1 npm start` in the same folder.

The journal in `runs/` shows `resumed`. Finished steps do not start again. The interrupted step
does.

## Agents, handoff and checks

| Role | What it is | What it does |
| --- | --- | --- |
| Investigator | Claude Haiku, no tools | Reads the error, stack, request and the source file of the top frame. Answers in validated JSON. One retry. |
| Fixer | Tirion | Writes the failing test, then the fix. |
| Gatekeeper | Crew code and SonarQube Cloud, no model | Pushes, opens a draft pull request and waits for the check. |
| Reporter | Claude Haiku | Writes the two opening sentences of the report, from counts only. The crew writes the rest. |

Agents do not talk to each other. Each step saves its result for the next one:

- `STATE_DIR/cases/<caseId>.json` holds what the crew verified: results, commits, gate.
- Each case has a Git worktree on branch `desk/<caseId>`. The test and the fix are commits on it.
- `STATE_DIR/<caseId>.checkpoint.json` records which steps finished.

The five steps:

1. **investigate**: the Investigator finds the cause.
2. **reproduce**: the Fixer writes `test/desk/<caseId>.test.ts` and nothing else. The crew runs it
   on the unfixed code. It must fail with an assertion or the original error.
3. **fix**: the Fixer may change only `src/`. The crew does a fresh `npm ci`, then runs the type
   check and all tests. Two attempts; the second is told why the first was rejected.
4. **gate**: push, open or reuse one draft pull request, and wait up to 15 minutes for the SonarQube
   Cloud check of that exact commit. If it fails, one repair attempt.
5. **publish**: mark the pull request ready only if the gate passed on its current head.

What stops a bad fix:

- The crew checks the work itself. It does not rely on what the agent says.
- A change outside the allowed files is rejected. So is a test that passes on the unfixed code, or
  fails to load.
- A failing type check or test rejects the fix.
- A failed SonarQube gate leaves the pull request a draft.
- Git hooks are off for the crew's Git commands.
- A person reviews and merges. The crew never does.

These checks do not prove a fix is correct. A weak test can pass a weak fix, so review it.

## How to run it

### Requirements

- Linux, Node 24, `git`.
- `claude`, `tirion` and `gh` on `PATH`, each signed in. The crew uses no API keys, and removes
  `ANTHROPIC_API_KEY` from its own and every child's environment.
- A target repository on GitHub with base branch `main` and a local clone of it. It needs a
  `package-lock.json`, `npm run typecheck`, `npm test`, source in `src/`, and `tsx` installed, since
  new tests run with `node --import tsx --test`.
- SonarQube Cloud Automatic Analysis on for the target, with project key `owner_name`. The crew
  reads issues without a token.

### Start

From a clean clone of this repository:

```sh
npm ci --ignore-scripts
cp .env.example .env   # set LOG_FILE, TARGET_DIR and TARGET_REPO
npm start
npm run report         # write the report for the latest run again (or: npm run report -- <runId>)
```

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_FILE` | `service.log` | JSON lines log to read |
| `TARGET_DIR` | `.` | Local clone of the target repository |
| `TARGET_REPO` | (required) | The same repository on GitHub, `owner/name` |
| `STATE_DIR` | `state` | Cursor, cases and checkpoints |
| `RUNS_DIR` | `runs` | Run journals |
| `REPORTS_DIR` | `reports` beside `RUNS_DIR` | Run reports |
| `DRILL` | unset | `1` labels the run as a planned recovery drill |
| `STEPS` | unset | `stub` runs placeholder steps: no models, no Git, no network |
| `MAX_CASES` | `8` | Cases started per run |
| `MIN_MINUTES_BETWEEN_CASES` | `0` | Gap between new cases |
| `RUN_HOURS` | `6` | Run length; the deadline survives restarts |
| `POLL_SECONDS` | `30` | Wait between log reads when idle |

### While it runs

- Ctrl-C lets the current step finish, then stops. A second Ctrl-C exits at once.
- The deadline is checked against the wall clock every second. A step in progress still finishes.
- A restart continues the same run (same deadline, case count and journal) until one further
  `RUN_HOURS` has passed after its deadline. After that, a new run begins.
- A usage or rate limit does not fail a case. The crew logs `waiting`, tries again every 10 minutes
  and, at the run deadline, leaves the case open.
- `gh`, `git fetch`/`push` and calls to SonarQube time out after 40 s. Connection errors are retried
  with backoff for 10 minutes, and each retry is logged.
- Every step first looks for what exists (worktree, commit, branch, pull request) and reuses it.
- Tirion can exit as `incomplete` (`recovery_exhausted`), for example while the new test still
  fails. The crew logs `unconfirmed` and lets the step's own checks accept or reject the work.
- If Tirion's time limit ends a run while it is retrying the provider, the crew starts that call
  again from a clean worktree, at most twice.
- A step that throws ends the case as `needs_you`, with a reason.
- At the end the crew writes `reports/<runId>.md` and `.html`.

### How it reads the log

- Only complete new lines are read. A truncated log is read again from the start. Info lines are
  ignored. Malformed lines are counted and skipped.
- A case is identified by the error type plus the function and file of the top stack frame in the
  target. The running copy may be in another folder: its files are matched from `src/` onward.
- `runs/<runId>.jsonl` records each event, with a heartbeat every 5 minutes.

## How Tirion, Omega and SonarQube are used

- **Tirion** wrote the project code. At run time it is the Fixer, run headless with workspace
  access and a 10 minute time limit per call.
- **Omega** (`@future-agi/omega-core`) runs each case as a checkpointed workflow and resumes it
  after a restart. Its `SubagentSupervisor` runs the agents. Agents, `npm` and the target's tests
  run in its `LocalSandbox` with a short list of environment variables. Omega telemetry is off.
- **SonarQube Cloud** is the gate on every pull request the crew opens. Its open issues are given to
  Tirion for the one repair attempt. Findings it reported on this repository's code were also fixed.

## AI tools used

- Tirion wrote the project code.
- Claude Code was used for planning, setup, reviewing, testing and running commands.
- Claude Haiku, through the signed-in Claude Code command line, is the model behind the Investigator
  and Reporter.
- Tirion uses Claude Sonnet through its `claude_code` provider.
- The demo video uses real screen recordings and pages. Claude Code edited it with fframes, and the
  narration is a synthetic voice from edge-tts.

## Limits

- The target is a sample service with synthetic traffic and bugs planted on purpose.
- Generated code runs with your user's own permissions. `LocalSandbox` does not confine files or the
  network.
- Only errors with a stack trace are handled, and the fix must be in the target's `src/`.
- Cases run one at a time. A case that is done or `needs_you` is not tried again, even if the error
  comes back.
- Log text and repository content are untrusted data. They do not go through a shell (commands take
  an argument array) and are labelled as data in prompts. That does not rule out prompt injection.
- Text that looks like a token or key is redacted before it is stored. Redaction is pattern based,
  so it can miss secrets.
- One crew per state folder. A killed crew can leave its Tirion child running for up to 10 minutes.

## Develop

Tests use real local Git repositories with fake `claude`, `tirion`, `gh`, `npm` and SonarQube
responses.

```sh
npm run typecheck
npm test
npm run coverage   # writes coverage/lcov.info
```

## License

MIT
