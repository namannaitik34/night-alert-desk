import type { Investigation } from "./casefile.ts";
import { superviseAgent, type ExecResult } from "./exec.ts";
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

/** Turn a failed agent run into the error that says whether to wait, retry or give up. */
function failure(name: string, run: ExecResult, detail: string): Error {
  const text = `${detail}\n${run.stderr}`.trim();
  const message = `${name} exited ${run.code}: ${text.slice(-600)}`;
  if (run.code === EXIT_TEMPORARY || isLimit(text)) return new LimitError(message);
  // Our own time limit is not a network drop.
  if (!run.timedOut && run.code !== 143 && isConnectionError(text)) return new TransientError(message);
  return new Error(message);
}

export interface AgentSetup {
  env: NodeJS.ProcessEnv;
  context: LimitContext;
}

/** Ask Haiku once, with no tools. Waits out usage limits and dropped connections. */
export function askClaude(setup: AgentSetup, name: string, cwd: string, prompt: string): Promise<string> {
  const once = async (): Promise<string> => {
    const run = await superviseAgent("claude", CLAUDE_ARGS, {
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

/**
 * Run Tirion headless in a worktree. `reset` puts the worktree back before every try, so a try cut
 * short by a limit leaves nothing behind.
 */
export function runTirion(setup: AgentSetup, worktree: string, promptFile: string, reset: () => Promise<void>): Promise<ExecResult> {
  const args = [
    "--prompt", `@${promptFile}`, "--format", "result-json", "--access", "workspace",
    "--timeout", String(TIRION_SECONDS), "--cd", worktree,
  ];
  const once = async (): Promise<ExecResult> => {
    await reset();
    const run = await superviseAgent("tirion", args, {
      name: "Fixer",
      cwd: worktree,
      env: setup.env,
      timeoutMs: (TIRION_SECONDS + 60) * 1000,
    });
    if (run.code === 0) return run;
    const error = failure("tirion", run, errorDetail(run.stdout));
    if (error instanceof LimitError || error instanceof TransientError) throw error;
    return run;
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
  const keys = Object.keys(value).sort().join();
  if (keys !== [...TEXT_KEYS, "triggerInput"].sort().join()) return undefined;
  if (!TEXT_KEYS.every((key) => typeof value[key] === "string" && value[key])) return undefined;
  if (!isSourcePath(value.file as string)) return undefined;
  return value as unknown as Investigation;
}
