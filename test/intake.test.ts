import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fingerprint, groupErrors, topFrame } from "../src/cases.ts";
import { collect, type LogError } from "../src/collect.ts";

const line = (message: string, level = "error"): string =>
  JSON.stringify({ time: "2026-01-01T00:00:00Z", level, msg: message, error: { type: "E", message, stack: "" } });

const tempLog = (content: string): string => {
  const path = join(mkdtempSync(join(tmpdir(), "intake-")), "service.log");
  writeFileSync(path, content);
  return path;
};

const messages = (errors: LogError[]): string[] => errors.map((entry) => entry.msg);

test("reads only new complete lines", () => {
  const path = tempLog(`${line("one")}\n${line("skip", "info")}\nnot json\nnull\n${line("tw").slice(0, 10)}`);
  const first = collect(path);
  assert.deepEqual(messages(first.errors), ["one"]);
  assert.equal(first.malformed, 2);
  assert.deepEqual(collect(path, first.cursor).errors, []);
  appendFileSync(path, `${line("tw").slice(10)}\n`);
  assert.deepEqual(messages(collect(path, first.cursor).errors), ["tw"]);
});

test("starts again after truncation, even if the file regrew", () => {
  const path = tempLog(`${line("old")}\n`);
  const { cursor } = collect(path);
  writeFileSync(path, `${line("new")}\n`);
  assert.deepEqual(messages(collect(path, cursor).errors), ["new"]);
  writeFileSync(path, `${line("a much longer replacement line")}\n`);
  assert.equal(collect(path, cursor).errors.length, 1);
});

test("a missing log yields nothing", () => {
  assert.deepEqual(collect("/nonexistent/service.log").errors, []);
});

test("top frame is the first one inside the repo", () => {
  const stack = [
    "E: x",
    "    at emit (node:events:1:1)",
    "    at dep (/repo/node_modules/d/i.js:1:1)",
    "    at other (/elsewhere/a.js:1:1)",
    "    at async Orders.create (file:///repo/src/orders.js:10:5)",
  ].join("\n");
  assert.deepEqual(topFrame(stack, "/repo"), { function: "Orders.create", file: "src/orders.js" });
  assert.deepEqual(topFrame("    at /repo/a.js:1:2", "/repo"), { function: "<anonymous>", file: "a.js" });
  assert.equal(topFrame("no frames", "/repo"), undefined);
});

test("repeats join one case regardless of line numbers", () => {
  const entry = (time: string, lineNumber: number): LogError => ({
    time,
    msg: "m",
    error: { type: "E", message: "token=abc123", stack: `    at f (/repo/a.js:${lineNumber}:1)` },
  });
  const cases = groupErrors({}, [entry("2026-01-02", 1), entry("2026-01-01", 9)], "/repo");
  const [only, ...rest] = Object.values(cases);
  assert.equal(rest.length, 0);
  assert.equal(only?.id, fingerprint("E", { function: "f", file: "a.js" }));
  assert.equal(only?.count, 2);
  assert.equal(only?.firstSeen, "2026-01-01");
  assert.equal(only?.lastSeen, "2026-01-02");
  assert.equal(only?.sample.error.message, "token=[redacted]");
});
