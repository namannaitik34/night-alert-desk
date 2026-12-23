# night-alert-desk

A crash-safe crew that reads errors from a service log, groups them into cases and runs each case
through a durable workflow: investigate, reproduce, fix, gate, publish.

This is the skeleton. **All five steps are stubs**: they make no model calls, change no code and
use no network.

## Run

Needs Node 24.

```sh
npm ci
cp .env.example .env   # set LOG_FILE and TARGET_REPO
npm start
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOG_FILE` | `service.log` | JSON lines log to read |
| `TARGET_REPO` | `.` | Repository whose stack frames identify a case |
| `STATE_DIR` | `state` | Cursor, cases and checkpoints |
| `RUNS_DIR` | `runs` | Run journals |
| `MAX_CASES` | `8` | Cases started per run |
| `MIN_MINUTES_BETWEEN_CASES` | `0` | Gap between new cases |
| `RUN_HOURS` | `6` | Run length; the deadline survives restarts |
| `POLL_SECONDS` | `30` | Wait between log reads when idle |

Ctrl-C (SIGINT) lets the current step finish, then stops. A second Ctrl-C exits at once.

A restart continues the same run (same deadline, case count and journal) until one further
`RUN_HOURS` has passed after its deadline; after that, a new run begins.

## How it works

- Only complete new lines are read. A truncated log is read again from the start. Info lines are
  ignored; malformed lines are counted and skipped.
- A case is identified by the error type plus the function and file of the top stack frame inside
  the target repository.
- Each case has `state/<caseId>.checkpoint.json`, replaced atomically after each step. A finished
  step is not repeated. A step interrupted by a crash runs again, so steps must be safe to repeat.
- A step that throws ends the case as `needs_you` with a reason. Omega reports such a run as
  `failed` and would re-run the step if resumed from that checkpoint, so the crew never does.
- `runs/<runId>.jsonl` records each event, with a heartbeat every 5 minutes.
- Log text is untrusted data and never reaches a shell. Text that looks like a token or key is
  redacted before it is stored. Redaction is pattern based, so it can miss secrets.

Run one crew per state directory; there is no lock.

## Drill

`npm run drill` uses temporary folders. It starts the crew, sends SIGKILL during the fix step,
starts it again and checks from the files that investigate and reproduce ran once, fix was
retried and the case finished. It exits non-zero on failure.

## Develop

```sh
npm run typecheck
npm test
npm run coverage   # writes coverage/lcov.info
```

## License

MIT
