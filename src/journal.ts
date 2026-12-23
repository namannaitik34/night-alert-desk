import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactText } from "./redact.ts";

export type JournalEvent = "started" | "finished" | "failed" | "resumed" | "retrying" | "waiting" | "unconfirmed" | "heartbeat";

export interface Journal {
  record(caseId: string, step: string, event: JournalEvent, detail?: string): void;
  startHeartbeat(intervalMs?: number): () => void;
}

const HEARTBEAT_MS = 5 * 60 * 1000;

/** A kill can leave a partial last line; close it so the next record starts cleanly. */
function endPartialLine(path: string): void {
  if (!existsSync(path)) return;
  const content = readFileSync(path, "utf8");
  if (content && !content.endsWith("\n")) appendFileSync(path, "\n");
}

export function openJournal(
  runsDir: string,
  runId: string,
  print: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Journal {
  mkdirSync(runsDir, { recursive: true });
  const path = join(runsDir, `${runId}.jsonl`);
  endPartialLine(path);

  const record: Journal["record"] = (caseId, step, event, detail = "") => {
    const entry = { time: new Date().toISOString(), pid: process.pid, caseId, step, event, detail: redactText(detail) };
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
    const suffix = entry.detail ? ` ${JSON.stringify(entry.detail)}` : "";
    print(`${entry.time} [${entry.pid}] ${caseId} ${step} ${event}${suffix}`);
  };

  const startHeartbeat: Journal["startHeartbeat"] = (intervalMs = HEARTBEAT_MS) => {
    const timer = setInterval(() => record("-", "crew", "heartbeat"), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  };

  return { record, startHeartbeat };
}
