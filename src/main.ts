import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { groupErrors, type CaseRecord, type Cases } from "./cases.ts";
import { collect, type Cursor } from "./collect.ts";
import { readJson, writeJsonAtomic } from "./files.ts";
import { openJournal, type Journal } from "./journal.ts";
import { redactText } from "./redact.ts";
import { stubSteps } from "./stubs.ts";
import { checkpointPath, runCase, type CaseResult, type Steps } from "./workflow.ts";

export interface Config {
  logFile: string;
  targetRepo: string;
  stateDir: string;
  runsDir: string;
  maxCases: number;
  minMinutesBetweenCases: number;
  runHours: number;
  pollSeconds: number;
}

/** Cursor and cases share one file, so a crash cannot count a log line twice or lose it. */
interface Intake {
  cursor?: Cursor;
  cases: Cases;
}

interface Run {
  runId: string;
  deadline: number;
  startedCases: string[];
  lastStart: number;
}

function numberFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return value;
}

export function configFrom(env: NodeJS.ProcessEnv): Config {
  return {
    logFile: resolve(env.LOG_FILE || "service.log"),
    targetRepo: resolve(env.TARGET_REPO || "."),
    stateDir: resolve(env.STATE_DIR || "state"),
    runsDir: resolve(env.RUNS_DIR || "runs"),
    maxCases: numberFrom(env, "MAX_CASES", 8),
    minMinutesBetweenCases: numberFrom(env, "MIN_MINUTES_BETWEEN_CASES", 0),
    runHours: numberFrom(env, "RUN_HOURS", 6),
    pollSeconds: numberFrom(env, "POLL_SECONDS", 30),
  };
}

/**
 * Continue the saved run, so its deadline and case count survive a restart. A new run begins
 * only once a whole run length has passed since the saved deadline.
 */
export function openRun(config: Config, now = Date.now()): { run: Run; resumed: boolean } {
  const path = join(config.stateDir, "run.json");
  const length = config.runHours * 3_600_000;
  const saved = readJson<Run>(path);
  if (saved && now < saved.deadline + length) return { run: saved, resumed: true };
  const runId = `${new Date(now).toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`;
  const run = { runId, deadline: now + length, startedCases: [], lastStart: 0 };
  writeJsonAtomic(path, run);
  return { run, resumed: false };
}

interface Crew {
  config: Config;
  run: Run;
  journal: Journal;
  steps: Steps;
  stop: AbortSignal;
}

function gather({ config, journal }: Crew): Intake {
  const path = join(config.stateDir, "intake.json");
  const intake = readJson<Intake>(path) ?? { cases: {} };
  const { errors, malformed, cursor } = collect(config.logFile, intake.cursor);
  groupErrors(intake.cases, errors, config.targetRepo);
  intake.cursor = cursor;
  writeJsonAtomic(path, intake);
  if (malformed) journal.record("-", "collect", "finished", `skipped ${malformed} malformed line(s)`);
  return intake;
}

/** Unfinished cases come first; new ones only while the run has room. */
function nextCase({ config, run }: Crew, cases: Cases): CaseRecord | undefined {
  const open = Object.values(cases).filter((record) => record.status === "open");
  const room = run.startedCases.length < config.maxCases;
  const allowed = open.filter((record) => room || run.startedCases.includes(record.id));
  const unfinished = allowed.find((record) => existsSync(checkpointPath(config.stateDir, record.id)));
  return unfinished ?? allowed[0];
}

/** Wait out the gap between new cases. Returns false if the run stopped meanwhile. */
async function pace(crew: Crew, caseId: string): Promise<boolean> {
  const { config, run, stop } = crew;
  if (run.startedCases.includes(caseId)) return true;
  await pause(run.lastStart + config.minMinutesBetweenCases * 60_000 - Date.now(), stop);
  if (stop.aborted) return false;
  run.startedCases.push(caseId);
  run.lastStart = Date.now();
  writeJsonAtomic(join(config.stateDir, "run.json"), run);
  return true;
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  try {
    await sleep(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

async function attempt(crew: Crew, record: CaseRecord): Promise<CaseResult> {
  const { config, journal, steps, stop: drain } = crew;
  try {
    return await runCase({ record, steps, journal, drain, stateDir: config.stateDir });
  } catch (error) {
    return { status: "needs_you", reason: redactText(error instanceof Error ? error.message : String(error)) };
  }
}

function saveResult({ config, journal }: Crew, caseId: string, result: CaseResult): void {
  if (result.status === "stopped") return;
  const path = join(config.stateDir, "intake.json");
  const intake = readJson<Intake>(path) ?? { cases: {} };
  Object.assign(intake.cases[caseId] ?? {}, result);
  writeJsonAtomic(path, intake);
  journal.record(caseId, "case", result.status === "done" ? "finished" : "failed", result.reason);
}

async function work(crew: Crew): Promise<void> {
  const { config, run, stop } = crew;
  while (!stop.aborted) {
    const record = nextCase(crew, gather(crew).cases);
    if (record) {
      if (await pace(crew, record.id)) saveResult(crew, record.id, await attempt(crew, record));
    } else if (run.startedCases.length >= config.maxCases) {
      return;
    } else {
      await pause(config.pollSeconds * 1000, stop);
    }
  }
}

export async function runCrew(config: Config, steps: Steps, interrupt: AbortSignal): Promise<void> {
  const { run, resumed } = openRun(config);
  const journal = openJournal(config.runsDir, run.runId);
  journal.record("-", "crew", resumed ? "resumed" : "started", `deadline ${new Date(run.deadline).toISOString()}`);
  const remaining = Math.max(0, run.deadline - Date.now());
  const stop = AbortSignal.any([interrupt, AbortSignal.timeout(remaining)]);
  const stopHeartbeat = journal.startHeartbeat();
  try {
    if (remaining > 0) await work({ config, run, journal, steps, stop });
    journal.record("-", "crew", "finished", interrupt.aborted ? "interrupted" : "run over");
  } finally {
    stopHeartbeat();
  }
}

async function main(): Promise<void> {
  const interrupt = new AbortController();
  // The first Ctrl-C finishes the current step; a second one exits at once (the step is retried later).
  // npm can deliver one keypress twice, so a repeat within a second is the same keypress.
  let firstAt = 0;
  process.on("SIGINT", () => {
    if (!interrupt.signal.aborted) {
      firstAt = Date.now();
      interrupt.abort();
    } else if (Date.now() - firstAt > 1000) {
      process.exit(130);
    }
  });
  await runCrew(configFrom(process.env), stubSteps(), interrupt.signal);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
