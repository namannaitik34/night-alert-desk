import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export interface Cursor {
  offset: number;
  /** Hash of the bytes just before the offset, to notice a file that was truncated and regrew. */
  check: string;
}

export interface LogError {
  time: string;
  msg: string;
  error: { type: string; message: string; stack: string };
  request?: { method?: string; path?: string; body?: unknown };
}

export interface Collected {
  errors: LogError[];
  malformed: number;
  cursor: Cursor;
}

const CHECK_BYTES = 64;
export const START: Cursor = { offset: 0, check: "" };

function readRange(fd: number, from: number, to: number): Buffer {
  const buffer = Buffer.alloc(to - from);
  const read = readSync(fd, buffer, 0, buffer.length, from);
  return buffer.subarray(0, read);
}

function checkAt(fd: number, offset: number): string {
  const bytes = readRange(fd, Math.max(0, offset - CHECK_BYTES), offset);
  return createHash("sha256").update(bytes).digest("hex");
}

function isLogError(value: LogError): boolean {
  return typeof value.error?.type === "string" && typeof value.error.stack === "string";
}

/** Returns the error entry, null for a line to ignore, or "malformed". */
function parseLine(line: string): LogError | null | "malformed" {
  try {
    const value = JSON.parse(line) as LogError & { level?: unknown };
    if (typeof value !== "object" || value === null) return "malformed";
    if (value.level !== "error") return null;
    return isLogError(value) ? value : "malformed";
  } catch {
    return "malformed";
  }
}

function parseLines(text: string): Pick<Collected, "errors" | "malformed"> {
  const errors: LogError[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = parseLine(line);
    if (parsed === "malformed") malformed += 1;
    else if (parsed) errors.push(parsed);
  }
  return { errors, malformed };
}

function readNew(fd: number, saved: Cursor): Collected {
  const size = fstatSync(fd).size;
  const intact = saved.offset <= size && (saved.offset === 0 || checkAt(fd, saved.offset) === saved.check);
  const from = intact ? saved.offset : 0;
  const bytes = readRange(fd, from, size);
  // Only whole lines: a partly written last line stays for the next read.
  const end = bytes.lastIndexOf("\n") + 1;
  const offset = from + end;
  return { ...parseLines(bytes.toString("utf8", 0, end)), cursor: { offset, check: checkAt(fd, offset) } };
}

export function collect(logFile: string, saved: Cursor = START): Collected {
  let fd: number;
  try {
    fd = openSync(logFile, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { errors: [], malformed: 0, cursor: saved };
    throw error;
  }
  try {
    return readNew(fd, saved);
  } finally {
    closeSync(fd);
  }
}
