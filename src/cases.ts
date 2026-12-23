import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { LogError } from "./collect.ts";
import { redactText, redactValue } from "./redact.ts";

export interface CaseRecord {
  id: string;
  type: string;
  function: string;
  file: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  status: "open" | "done" | "needs_you";
  reason?: string;
  sample: LogError;
}

export type Cases = Record<string, CaseRecord>;

export interface Frame {
  function: string;
  file: string;
}

const LOCATION = /:\d+:\d+$/;

function parseFrame(line: string): Frame | undefined {
  const text = line.trim();
  if (!text.startsWith("at ")) return undefined;
  const body = text.slice(3).replace(/^async /, "");
  const open = body.indexOf(" (");
  const named = open >= 0 && body.endsWith(")");
  const location = named ? body.slice(open + 2, -1) : body;
  if (!LOCATION.test(location)) return undefined;
  const file = location.replace(LOCATION, "").replace(/^file:\/\//, "");
  return { function: named ? body.slice(0, open) : "<anonymous>", file };
}

/** The first stack frame inside the target repo, with its file relative to the repo. */
export function topFrame(stack: string, repo: string): Frame | undefined {
  for (const line of stack.split("\n")) {
    const frame = parseFrame(line);
    if (!frame || frame.file.startsWith("node:")) continue;
    const file = relative(resolve(repo), resolve(repo, frame.file));
    const outside = file === ".." || file.startsWith(`..${sep}`) || isAbsolute(file);
    if (!outside && !file.split(sep).includes("node_modules")) return { function: frame.function, file };
  }
  return undefined;
}

export function fingerprint(type: string, frame: Frame | undefined): string {
  const key = JSON.stringify([type, frame?.function ?? "", frame?.file ?? ""]);
  return `case-${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

function newCase(id: string, entry: LogError, frame: Frame | undefined): CaseRecord {
  return {
    id,
    type: redactText(entry.error.type),
    function: redactText(frame?.function ?? ""),
    file: redactText(frame?.file ?? ""),
    count: 0,
    firstSeen: entry.time,
    lastSeen: entry.time,
    status: "open",
    sample: redactValue(entry) as LogError,
  };
}

/** Add errors to their cases, creating cases as needed. Mutates and returns `cases`. */
export function groupErrors(cases: Cases, errors: readonly LogError[], repo: string): Cases {
  for (const entry of errors) {
    const frame = topFrame(entry.error.stack, repo);
    const id = fingerprint(entry.error.type, frame);
    const found = (cases[id] ??= newCase(id, entry, frame));
    found.count += 1;
    if (entry.time < found.firstSeen) found.firstSeen = entry.time;
    if (entry.time > found.lastSeen) found.lastSeen = entry.time;
  }
  return cases;
}
