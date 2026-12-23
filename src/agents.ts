import type { Investigation } from "./casefile.ts";
import { superviseAgent, type ExecResult } from "./exec.ts";
import { byCodeUnit } from "./order.ts";
import type { Programs } from "./programs.ts";
import { redactText } from "./redact.ts";
import { isConnectionError, isLimit, LimitError, TransientError, withLimitWait, withNetworkRetry, type LimitContext } from "./retry.ts";

const CLAUDE_ARGS = ["-p", "--model", "haiku", "--output-format", "json", "--tools", ""];
const CLAUDE_TIMEOUT_MS = 180_000;
const TIRION_SECONDS = 600;
const EXIT_TEMPORARY = 75;

interface ClaudeReply {
  result?: unknown;
  is_error?: boolean;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Turn a failed agent run into the error that says whether to wait, retry or give up. `detail` and
 * stderr decide which; `shown` replaces them in the message when they must not be logged.
 */
function failure(name: string, run: ExecResult, detail: string, shown?: string): Error {
  const text = `${detail}\n${run.stderr}`.trim();
  const message = `${name} exited ${run.code}: ${shown ?? text.slice(-600)}`;
  if (run.code === EXIT_TEMPORARY || isLimit(text)) return new LimitError(message);
  // Our own time limit is not a network drop.
  if (!run.timedOut && run.code !== 143 && isConnectionError(text)) return new TransientError(message);
  return new Error(message);
}

export interface AgentSetup {
  env: NodeJS.ProcessEnv;
  programs: Programs;
  context: LimitContext;
}

/** Ask Haiku once, with no tools. Waits out usage limits and dropped connections. */
export function askClaude(setup: AgentSetup, name: string, cwd: string, prompt: string): Promise<string> {
  const once = async (): Promise<string> => {
    const run = await superviseAgent(setup.programs.claude, CLAUDE_ARGS, {
      name,
      cwd,
      env: setup.env,
      stdin: prompt,
      timeoutMs: CLAUDE_TIMEOUT_MS,
    });
    const reply = parseJson(run.stdout) as ClaudeReply | undefined;
    const result = typeof reply?.result === "string" ? reply.result : "";
    if (run.code !== 0 || reply?.is_error) throw failure("claude", run, result || run.stdout.slice(-600));
    return result;
  };
  return withLimitWait(setup.context, () => withNetworkRetry(setup.context, "claude", once));
}

/**
 * The fields of a result-json reply that describe what went wrong. The answer and usage figures are
 * left out: a fix for a rate limiter must not read as a usage limit.
 */
export function errorDetail(stdout: string): string {
  const value = parseJson(stdout);
  if (value === undefined) return stdout.slice(-2000);
  const found: string[] = [];
  const walk = (node: unknown, inError: boolean): void => {
    if (typeof node === "string" && inError) found.push(node);
    if (typeof node !== "object" || node === null) return;
    for (const [key, child] of Object.entries(node)) walk(child, inError || /error|fail|reason/i.test(key));
  };
  walk(value, false);
  return found.join("\n").slice(-2000);
}

interface TirionReply {
  outcome?: { status?: unknown; reason?: unknown };
  error?: unknown;
}

function tirionReply(stdout: string): TirionReply | undefined {
  const value = parseJson(stdout);
  return typeof value === "object" && value !== null && "outcome" in value ? (value as TirionReply) : undefined;
}

const FIGURES = /usage|pric|cost|usd|token|billing/i;

/** What may be logged about a failed Tirion run: its outcome and last warning, never usage or pricing. */
function tirionSummary(run: ExecResult): string {
  const reply = tirionReply(run.stdout);
  const show = (value: unknown): string => {
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null, (key, child) => (FIGURES.test(key) ? undefined : child));
    return redactText(text).replace(/\s+/g, " ").slice(0, 200);
  };
  const result = reply
    ? `status ${show(reply.outcome?.status)}, reason ${show(reply.outcome?.reason)}, error ${show(reply.error)}`
    : "no readable result";
  const warning = run.stderr
    .split("\n")
    .filter((line) => /\bwarn(ing)?\b/i.test(line) && !/pric|cost|usd|\$\d|_tokens|tokens?\W+\d/i.test(line))
    .at(-1);
  return `${result}; last warning: ${warning ? show(warning.trim()) : "none"}`;
}

/**
 * Tirion gave up on its own checks, for example because the failing test it was asked for still
 * fails. Its work may be fine, so the caller's independent checks decide.
 */
function endedUnconfirmed(run: ExecResult): boolean {
  const outcome = tirionReply(run.stdout)?.outcome;
  return run.code === 1 && outcome?.status === "incomplete" && outcome.reason === "recovery_exhausted";
}

const CUT_SHORT_RETRIES = 2;

/** Tirion's own time limit ran out while it was still trying to reach the provider. */
function cutShortByProvider(run: ExecResult): boolean {
  const reply = tirionReply(run.stdout);
  return (
    run.code === 143 &&
    reply?.outcome?.status === "cancelled" &&
    JSON.stringify(reply.error ?? "").includes("time limit ended it while the provider was being retried")
  );
}

/**
 * Run Tirion headless in a worktree. `reset` puts the worktree back before every try, so a try cut
 * short by a limit or a lost provider connection leaves nothing behind. Returns when the work is
 * ready to be checked.
 */
export function runTirion(setup: AgentSetup, worktree: string, promptFile: string, reset: () => Promise<void>): Promise<void> {
  const args = [
    "--prompt", `@${promptFile}`, "--format", "result-json", "--access", "workspace",
    "--timeout", String(TIRION_SECONDS), "--cd", worktree,
  ];
  let cutShort = 0;
  const once = async (): Promise<void> => {
    for (;;) {
      await reset();
      const run = await superviseAgent(setup.programs.tirion, args, {
        name: "Fixer",
        cwd: worktree,
        env: setup.env,
        timeoutMs: (TIRION_SECONDS + 60) * 1000,
      });
      if (run.code === 0) return;
      if (endedUnconfirmed(run)) {
        setup.context.note("unconfirmed", "tirion ended incomplete; checking its work independently");
        return;
      }
      const error = failure("tirion", run, errorDetail(run.stdout), tirionSummary(run));
      if (error instanceof LimitError || !cutShortByProvider(run) || cutShort >= CUT_SHORT_RETRIES) throw error;
      cutShort += 1;
      setup.context.note("retrying", `tirion ran out of time retrying the provider, new try ${cutShort} of ${CUT_SHORT_RETRIES}`);
    }
  };
  return withLimitWait(setup.context, () => withNetworkRetry(setup.context, "tirion", once));
}

const TEXT_KEYS = ["cause", "file", "functionName", "expectedBehaviour"] as const;

export function isSourcePath(file: string): boolean {
  const parts = file.split("/");
  return parts[0] === "src" && parts.length > 1 && !parts.some((part) => part === "" || part === "." || part === "..");
}

/** The investigation as strict JSON, or undefined if it does not have exactly the expected shape. */
export function parseInvestigation(reply: string): Investigation | undefined {
  const text = reply.trim().replace(/^```(?:json)?\n/, "").replace(/\n```$/, "");
  const value = parseJson(text) as Record<string, unknown> | undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const keys = Object.keys(value).sort(byCodeUnit).join();
  if (keys !== [...TEXT_KEYS, "triggerInput"].sort(byCodeUnit).join()) return undefined;
  if (!TEXT_KEYS.every((key) => typeof value[key] === "string" && value[key])) return undefined;
  if (!isSourcePath(value.file as string)) return undefined;
  return value as unknown as Investigation;
}
