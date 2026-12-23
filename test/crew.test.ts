import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { CaseRecord } from "../src/cases.ts";
import { openJournal, type Journal } from "../src/journal.ts";
import { configFrom, deadlineSignal, openRun, runCrew } from "../src/main.ts";
import { redactText, redactValue } from "../src/redact.ts";
import { stubSteps } from "../src/stubs.ts";
import { runCase, STEP_NAMES, type Steps } from "../src/workflow.ts";

const temp = (): string => mkdtempSync(join(tmpdir(), "crew-"));
const quiet = (): void => {};

const record: CaseRecord = {
  id: "case-test",
  type: "E",
  function: "f",
  file: "a.js",
  count: 1,
  firstSeen: "t",
  lastSeen: "t",
  status: "open",
  sample: { time: "t", msg: "m", error: { type: "E", message: "m", stack: "" } },
};

function recording(ran: string[], override: Partial<Steps> = {}): Steps {
  const entries = STEP_NAMES.map((name) => [
    name,
    async () => {
      ran.push(name);
      return { name };
    },
  ]);
  return { ...(Object.fromEntries(entries) as Steps), ...override };
}

function setup(): { stateDir: string; journal: Journal; runs: string } {
  const dir = temp();
  return { stateDir: join(dir, "state"), journal: openJournal(join(dir, "runs"), "r", quiet), runs: join(dir, "runs", "r.jsonl") };
}

test("runs every step once and does not repeat a finished case", async () => {
  const { stateDir, journal } = setup();
  const ran: string[] = [];
  const context = { record, stateDir, journal, steps: recording(ran) };
  assert.deepEqual(await runCase(context), { status: "done" });
  assert.deepEqual(await runCase(context), { status: "done" });
  assert.deepEqual(ran, [...STEP_NAMES]);
});

test("a throwing step ends the case as needs_you and is not retried", async () => {
  const { stateDir, journal, runs } = setup();
  const ran: string[] = [];
  const fix = async (): Promise<never> => {
    ran.push("fix");
    throw new Error("no luck, password=hunter2");
  };
  const context = { record, stateDir, journal, steps: recording(ran, { fix }) };
  const expected = { status: "needs_you", reason: "fix: no luck, password=[redacted]" };
  assert.deepEqual(await runCase(context), expected);
  assert.deepEqual(await runCase(context), expected);
  assert.deepEqual(ran, ["investigate", "reproduce", "fix"]);
  assert.ok(!readFileSync(runs, "utf8").includes("hunter2"));
});

test("drain stops after the current step and a later run resumes", async () => {
  const { stateDir, journal } = setup();
  const ran: string[] = [];
  const drain = new AbortController();
  const reproduce = async () => {
    ran.push("reproduce");
    drain.abort();
    return {};
  };
  const steps = recording(ran, { reproduce });
  assert.deepEqual(await runCase({ record, stateDir, journal, steps, drain: drain.signal }), { status: "stopped" });
  assert.deepEqual(await runCase({ record, stateDir, journal, steps }), { status: "done" });
  assert.deepEqual(ran, [...STEP_NAMES]);
});

test("redacts tokens, keys and secret-named fields", () => {
  for (const secret of ["Bearer abcdefgh12345678", "sk-proj-abcdefgh1234", "ghp_abcdefgh12345678", "AKIAABCDEFGHIJKLMNOP"]) {
    assert.ok(!redactText(`x ${secret} y`).includes(secret), secret);
  }
  assert.deepEqual(redactValue({ password: "a", list: ["api_key=zzz"], n: 1 }), {
    password: "[redacted]",
    list: ["api_key=[redacted]"],
    n: 1,
  });
});

test("journal closes a partial line and records heartbeats", async () => {
  const dir = temp();
  writeFileSync(join(dir, "r.jsonl"), '{"partial');
  const stop = openJournal(dir, "r", quiet).startHeartbeat(5);
  await sleep(40);
  stop();
  const lines = readFileSync(join(dir, "r.jsonl"), "utf8").trim().split("\n");
  assert.equal(JSON.parse(lines[1] ?? "").event, "heartbeat");
});

test("the run deadline survives a restart", () => {
  const config = configFrom({ STATE_DIR: temp(), RUN_HOURS: "1" });
  const first = openRun(config, 1000);
  assert.deepEqual(openRun(config, 2000), { run: first.run, resumed: true });
  assert.equal(openRun(config, first.run.deadline + 1).resumed, true);
  assert.equal(openRun(config, first.run.deadline + 3_600_000).resumed, false);
  assert.throws(() => configFrom({ MAX_CASES: "many" }), /MAX_CASES/);
});

test("the deadline follows the wall clock, not elapsed timer time", async () => {
  let wall = 0;
  const end = deadlineSignal(1000, () => wall, 5);
  wall = 999;
  await sleep(30);
  assert.equal(end.signal.aborted, false);
  wall = 1000;
  await sleep(30);
  assert.equal(end.signal.aborted, true);
  assert.equal(deadlineSignal(1000, () => wall).signal.aborted, true);
});

test("a run does not end before its stated deadline", async () => {
  const dir = temp();
  writeFileSync(join(dir, "log"), "");
  const config = configFrom({
    LOG_FILE: join(dir, "log"),
    STATE_DIR: join(dir, "state"),
    RUNS_DIR: join(dir, "runs"),
    RUN_HOURS: String(1500 / 3_600_000),
  });
  const runId = await runCrew(config, stubSteps({}), new AbortController().signal);
  const ended = Date.now();
  const { deadline } = JSON.parse(readFileSync(join(dir, "state", "run.json"), "utf8")) as { deadline: number };
  assert.ok(ended >= deadline, `ended ${deadline - ended} ms early`);
  assert.match(readFileSync(join(dir, "runs", `${runId}.jsonl`), "utf8"), /"finished","detail":"run over"/);
});

test("the crew stops at MAX_CASES", async () => {
  const dir = temp();
  const entry = (type: string): string =>
    JSON.stringify({ time: "t", level: "error", msg: "m", error: { type, message: "m", stack: "" } });
  writeFileSync(join(dir, "log"), `${entry("A")}\n${entry("B")}\nbad\n`);
  const config = configFrom({
    LOG_FILE: join(dir, "log"),
    STATE_DIR: join(dir, "state"),
    RUNS_DIR: join(dir, "runs"),
    MAX_CASES: "1",
  });
  await runCrew(config, stubSteps({}), new AbortController().signal);
  const intake = JSON.parse(readFileSync(join(dir, "state", "intake.json"), "utf8")) as { cases: Record<string, CaseRecord> };
  assert.deepEqual(Object.values(intake.cases).map((item) => item.status).sort(), ["done", "open"]);
});

test("SIGINT stops the crew cleanly", async () => {
  const dir = temp();
  const env = { ...process.env, LOG_FILE: join(dir, "log"), STATE_DIR: join(dir, "state"), RUNS_DIR: join(dir, "runs"), STEPS: "stub" };
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], { env, stdio: ["ignore", "pipe", "inherit"] });
  const exit = new Promise((done) => child.once("exit", done));
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (!child.killed && output.includes("crew started")) child.kill("SIGINT");
  });
  const guard = setTimeout(() => child.kill("SIGKILL"), 10_000);
  assert.equal(await exit, 0);
  clearTimeout(guard);
  assert.match(output, /crew finished "interrupted"/);
});

test("survives a real process kill (drill)", () => {
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/drill.ts"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
