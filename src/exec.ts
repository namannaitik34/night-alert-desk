import { spawn } from "node:child_process";
import * as omega from "@future-agi/omega-core";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  stdin?: string;
}

const MAX_OUTPUT = 8 * 1024 * 1024;

/** What agents, npm and the target's tests may see. Tokens in the crew's environment stay behind. */
const ISOLATED_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
];

export function isolatedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept = ISOLATED_ENV.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]]));
  return { ...Object.fromEntries(kept), DO_NOT_TRACK: "1", OMEGA_TELEMETRY: "0" };
}

/** For git and gh, which need the user's own credential setup. */
function toolEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  delete child.ANTHROPIC_API_KEY;
  return child;
}

/** Run a program with an argument array. On timeout its whole process group is killed. */
export function exec(command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd: options.cwd, env: toolEnv(options.env), detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) into.push(chunk);
    };
    const kill = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const finish = (code: number, extra = ""): void => {
      clearTimeout(timer);
      const stderr = `${Buffer.concat(err).toString("utf8")}${extra}${timedOut ? "\ncommand timed out" : ""}`;
      done({ code, stdout: Buffer.concat(out).toString("utf8"), stderr, timedOut });
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    child.stdin.on("error", () => {});
    child.on("error", (error) => finish(127, error.message));
    child.on("close", (code) => finish(timedOut ? 124 : (code ?? 1)));
    child.stdin.end(options.stdin ?? "");
  });
}

const supervisor = new omega.SubagentSupervisor({ supervisorId: "night-alert-desk" });

export interface AgentRun extends ExecOptions {
  /** Omega profile name, such as "Investigator". */
  name: string;
}

function sandboxAt(root: string, timeoutMs: number): omega.LocalSandbox {
  return new omega.LocalSandbox({ mode: "local", root, inheritEnv: false, timeoutMs, maxOutputBytes: MAX_OUTPUT });
}

/** Run a command through Omega's SubagentSupervisor, inside a LocalSandbox rooted at `cwd`. */
export async function superviseAgent(command: string, args: readonly string[], run: AgentRun): Promise<ExecResult> {
  const profile = omega.createShellSubagentProfile({
    id: run.name.toLowerCase(),
    name: run.name,
    command,
    args: [...args],
    env: isolatedEnv(run.env),
  });
  const sandbox = sandboxAt(run.cwd, run.timeoutMs);
  try {
    const session = await supervisor.start({
      task: run.stdin ?? `${run.name} task`,
      stdin: run.stdin ?? "",
      profile,
      sandbox,
      timeoutMs: run.timeoutMs,
      cwd: ".",
    });
    const { result, error } = await supervisor.wait(session.id);
    if (!result) return { code: 1, stdout: "", stderr: error ?? "the subagent produced no result", timedOut: false };
    return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
  } finally {
    await sandbox.dispose();
  }
}

/** Run our own checks (npm, tests) in a LocalSandbox: the code under test was written by a model. */
export async function runIsolated(command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const sandbox = sandboxAt(options.cwd, options.timeoutMs);
  try {
    const result = await sandbox.run({ command, args: [...args], env: isolatedEnv(options.env), timeoutMs: options.timeoutMs });
    return { code: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: result.timedOut };
  } catch (error) {
    return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false };
  } finally {
    await sandbox.dispose();
  }
}
