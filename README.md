# night-alert-desk

A crash-safe crew that reads errors from a service log, groups them into cases and runs each case
through a durable workflow: investigate, reproduce, fix, gate, publish.

**The target is a sample service with synthetic traffic and bugs placed on purpose. Planned
recovery drills are labelled as drills.**

## Run

Needs Linux, Node 24, `git`, and signed-in `claude`, `tirion` and `gh` on `PATH`. The crew uses no
API keys, and removes `ANTHROPIC_API_KEY` from its own and every child's environment. SonarQube
Cloud Automatic Analysis must be on for the target; its project key is `owner_name`.

```sh
npm ci --ignore-scripts
cp .env.example .env   # set LOG_FILE, TARGET_DIR and TARGET_REPO
npm start
npm run report         # write the report for the latest run again (or: npm run report -- <runId>)
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_FILE` | `service.log` | JSON lines log to read |
| `TARGET_DIR` | `.` | Local clone of the target repository, base branch `main` |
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

Ctrl-C (SIGINT) lets the current step finish, then stops. A second Ctrl-C exits at once.

The deadline is checked against the wall clock every second, so a slow monotonic clock (seen in
WSL) does not stretch the run. A step already in progress still finishes.

A restart continues the same run (same deadline, case count and journal) until one further
`RUN_HOURS` has passed after its deadline; after that, a new run begins.

## The five steps

Each case gets a worktree `STATE_DIR/worktrees/<caseId>` on branch `desk/<caseId>`.

1. **investigate** (Investigator): Claude Haiku, with no tools, reads the error, stack, request and
   the source file of the top frame, and answers in validated JSON. One retry.
2. **reproduce** (Fixer): Tirion writes `test/desk/<caseId>.test.ts` and nothing else. The crew runs
   it on the unfixed code; it must fail with an assertion or the original error. Commit.
3. **fix** (Fixer): Tirion may change only `src/`. The crew runs the type check and all tests. Two
   attempts; the second sees why the first was rejected. Commit.
4. **gate** (Gatekeeper): push, open or reuse one draft pull request, and wait up to 15 minutes for
   the SonarQube Cloud check of that exact commit. If red, one repair attempt from the open issues.
5. **publish**: if the gate passed on the current head, write the body and mark the pull request
   ready. The crew never merges.

Tirion can exit 1 as `incomplete` (`recovery_exhausted`), for example while the new test still fails.
The crew then logs `unconfirmed` and lets the step's own checks accept or reject the work.

If Tirion's time limit ends a run while it is still retrying the provider (exit 143, `cancelled`),
the crew starts that call again from a clean worktree, at most twice. Any other exit 143 fails.

At the end of a run the **Reporter** writes `reports/<runId>.md` and `.html` from the journal and
case files. Haiku writes only the two-sentence opening, from counts.

- A usage or rate limit does not fail a case: the crew logs `waiting`, tries again every 10 minutes
  and, at the run deadline, leaves the case open.
- `gh`, `git fetch`/`push` and HTTP calls time out after 40 s. Connection errors are retried with
  backoff for 10 minutes, and each retry is logged.
- Every step first looks for what exists (worktree, commit, branch, pull request) and reuses it.
- `STATE_DIR/cases/<caseId>.json` holds what the crew verified: results, commits, gate.

## How it works

- Only complete new lines are read. A truncated log is read again from the start. Info lines are
  ignored; malformed lines are counted and skipped.
- A case is identified by the error type plus the function and file of the top stack frame of the
  target. The running copy may be in another folder: its files are matched from `src/` onward.
- Each case has `state/<caseId>.checkpoint.json`, replaced atomically after each step. A finished
  step is not repeated. A step interrupted by a crash runs again, so steps must be safe to repeat.
- A step that throws ends the case as `needs_you` with a reason. Omega reports such a run as
  `failed` and would re-run the step if resumed from that checkpoint, so the crew never does.
- `runs/<runId>.jsonl` records each event, with a heartbeat every 5 minutes.
- Log text and repository content are untrusted data. They never reach a shell (every command takes
  an argument array) and are delimited and labelled as such in prompts. Text that looks like a token
  or key is redacted before it is stored. Redaction is pattern based, so it can miss secrets.
- Agents, `npm` and the target's tests run in Omega's `LocalSandbox` with a short list of
  environment variables. That sandbox does not confine files or the network, so code written by a
  model runs with your user's rights.

A lock allows one crew per state directory; it is released when its process dies. A killed crew can
leave its Tirion child running for up to 10 minutes.

## Drill

`npm run drill` is a planned recovery drill with placeholder steps, so it needs no network. It uses
temporary folders, starts the crew, sends SIGKILL during the fix step,
starts it again and checks from the files that investigate and reproduce ran once, fix was
retried and the case finished. It exits non-zero on failure.

## Develop

Tests use real local Git repositories with fake `claude`, `tirion`, `gh`, `npm` and SonarQube
responses.

```sh
npm run typecheck
npm test
npm run coverage   # writes coverage/lcov.info
```

## AI tools used

Tirion is the main build tool and wrote the project code. Claude Code was used for planning, setup,
review and checks. At run time the crew uses Claude Haiku through Claude Code, and Tirion with
Claude Sonnet.

## License

MIT
