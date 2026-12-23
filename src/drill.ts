import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WAIT_MS = 8000;

function startCrew(dir: string, fixDelayMs: number): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      LOG_FILE: join(dir, "service.log"),
      TARGET_DIR: dir,
      STEPS: "stub",
      REPORTS_DIR: join(dir, "reports"),
      STATE_DIR: join(dir, "state"),
      RUNS_DIR: join(dir, "runs"),
      MAX_CASES: "1",
      MIN_MINUTES_BETWEEN_CASES: "0",
      RUN_HOURS: "1",
      STUB_TRACE_FILE: join(dir, "trace.txt"),
      STUB_FIX_DELAY_MS: String(fixDelayMs),
    },
  });
}

function read(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

const exited = (child: ChildProcess): Promise<unknown> =>
  child.exitCode === null && child.signalCode === null
    ? new Promise((done) => child.once("exit", done))
    : Promise.resolve();

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const end = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(what);
}

function verify(dir: string): void {
  const trace = read(join(dir, "trace.txt")).trim().split("\n");
  const times = (step: string): number => trace.filter((name) => name === step).length;
  expect(times("investigate") === 1, `investigate ran ${times("investigate")} times`);
  expect(times("reproduce") === 1, `reproduce ran ${times("reproduce")} times`);
  expect(times("fix") === 2, `fix ran ${times("fix")} times, expected a retry`);
  const intake = JSON.parse(read(join(dir, "state", "intake.json"))) as { cases: Record<string, { status: string }> };
  expect(Object.values(intake.cases)[0]?.status === "done", "the case did not finish");
  const journals = readdirSync(join(dir, "runs"));
  expect(journals.length === 1, "the restart did not continue the same run");
  expect(read(join(dir, "runs", journals[0] ?? "")).includes('"event":"resumed"'), "no resume was recorded");
}

async function drill(dir: string): Promise<void> {
  const stack = `TypeError: boom\n    at handler (${join(dir, "src", "app.js")}:3:7)`;
  const entry = { time: new Date().toISOString(), level: "error", msg: "boom", error: { type: "TypeError", message: "boom", stack } };
  writeFileSync(join(dir, "service.log"), `${JSON.stringify(entry)}\n`);
  const first = startCrew(dir, 60_000);
  let second: ChildProcess | undefined;
  try {
    await waitFor(() => read(join(dir, "trace.txt")).includes("fix\n"), "the fix step");
    first.kill("SIGKILL");
    await exited(first);
    const restarted = startCrew(dir, 0);
    second = restarted;
    await waitFor(() => restarted.exitCode !== null, "the restarted crew to finish");
    expect(restarted.exitCode === 0, `the restarted crew exited with ${restarted.exitCode}`);
    verify(dir);
  } finally {
    first.kill("SIGKILL");
    second?.kill("SIGKILL");
  }
}

const dir = mkdtempSync(join(tmpdir(), "night-drill-"));
try {
  await drill(dir);
  console.log("PLANNED DRILL PASSED: killed during fix; investigate and reproduce ran once, fix was retried, case finished.");
} catch (error) {
  console.log(`DRILL FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
