import "./env.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { groupErrors, type CaseRecord, type Cases } from "./cases.ts";
import { collect, type Cursor } from "./collect.ts";
import { readJson, writeJsonAtomic } from "./files.ts";
import { openJournal, type Journal } from "./journal.ts";
import { lockState } from "./lock.ts";
import { redactText } from "./redact.ts";
import { writeReport } from "./report.ts";
import { realSteps } from "./steps.ts";
import { stubSteps } from "./stubs.ts";
import { checkpointPath, runCase, type CaseResult, type Steps } from "./workflow.ts";

export interface Config {
  logFile: string;
  /** Local clone of the target repository. */
  targetDir: string;
  /** The same repository on GitHub, as owner/name. */
  targetRepo: string;
  stateDir: string;
  runsDir: string;
  reportsDir: string;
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
    targetDir: resolve(env.TARGET_DIR || "."),
    targetRepo: env.TARGET_REPO || "",
    stateDir: resolve(env.STATE_DIR || "state"),
    runsDir: resolve(env.RUNS_DIR || "runs"),
    reportsDir: resolve(env.REPORTS_DIR || join(dirname(resolve(env.RUNS_DIR || "runs")), "reports")),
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
  groupErrors(intake.cases, errors, config.targetDir);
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

/** Steps that need the run's journal and stop signal are given as a function of them. */
export type StepsSource = Steps | ((run: { journal: Journal; stop: AbortSignal; deadline: number }) => Steps);

export interface RunOptions {
  /** Label the run as a planned recovery drill. */
  drill?: boolean;
}

const DEADLINE_CHECK_MS = 1000;

/**
 * Aborts once the wall clock reaches `deadline`, never before. One long timer would follow the
 * monotonic clock, which can run slow (in WSL by about 5%), so look at the wall clock often.
 */
export function deadlineSignal(deadline: number, now: () => number = Date.now, checkMs = DEADLINE_CHECK_MS) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const cancel = (): void => clearInterval(timer);
  const check = (): void => {
    if (now() < deadline) return;
    cancel();
    controller.abort();
  };
  timer = setInterval(check, checkMs);
  timer.unref();
  check();
  return { signal: controller.signal, cancel };
}

/** Run until the deadline, the case limit or an interrupt. Returns the run id. */
export async function runCrew(
  config: Config,
  source: StepsSource,
  interrupt: AbortSignal,
  { drill = false }: RunOptions = {},
): Promise<string> {
  const unlock = lockState(config.stateDir);
  try {
    const { run, resumed } = openRun(config);
    const journal = openJournal(config.runsDir, run.runId);
    const detail = `${drill ? "planned drill, " : ""}deadline ${new Date(run.deadline).toISOString()}`;
    journal.record("-", "crew", resumed ? "resumed" : "started", detail);
    const end = deadlineSignal(run.deadline);
    const stop = AbortSignal.any([interrupt, end.signal]);
    const steps = typeof source === "function" ? source({ journal, stop, deadline: run.deadline }) : source;
    const stopHeartbeat = journal.startHeartbeat();
    try {
      await work({ config, run, journal, steps, stop });
      journal.record("-", "crew", "finished", interrupt.aborted ? "interrupted" : "run over");
    } finally {
      stopHeartbeat();
      end.cancel();
    }
    return run.runId;
  } finally {
    unlock();
  }
}

function checkTarget(config: Config): void {
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.targetRepo)) throw new Error("TARGET_REPO must be owner/name");
  if (!existsSync(join(config.targetDir, ".git"))) throw new Error("TARGET_DIR must be a local clone of TARGET_REPO");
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
  const config = configFrom(process.env);
  const stubbed = process.env.STEPS === "stub";
  if (!stubbed) checkTarget(config);
  const source: StepsSource = stubbed ? stubSteps() : (run) => realSteps({ config, ...run });
  const drill = stubbed || process.env.DRILL === "1";
  const runId = await runCrew(config, source, interrupt.signal, { drill });
  console.log(`report: ${await writeReport({ ...config, runId, useModel: !stubbed })}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
