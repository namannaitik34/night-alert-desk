import { existsSync, lstatSync, mkdirSync, realpathSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { isSourcePath } from "./agents.ts";
import type { Counts } from "./casefile.ts";
import { exec, runIsolated, type ExecResult } from "./exec.ts";
import { byCodeUnit } from "./order.ts";
import type { Programs } from "./programs.ts";
import { isConnectionError, TransientError, withNetworkRetry, type RetryContext } from "./retry.ts";

export const NETWORK_TIMEOUT_MS = 40_000;
const LOCAL_TIMEOUT_MS = 60_000;
const CHECK_TIMEOUT_MS = 300_000;

export interface RepoSetup {
  targetDir: string;
  stateDir: string;
  env: NodeJS.ProcessEnv;
  programs: Programs;
  context: RetryContext;
}

export interface Worktree {
  dir: string;
  branch: string;
  git(...args: string[]): Promise<string>;
}

async function git(setup: RepoSetup, cwd: string, args: string[], network = false): Promise<string> {
  const once = async (): Promise<string> => {
    // Hooks are off: a model has had write access near this repository.
    const run = await exec(setup.programs.git, ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: setup.env,
      timeoutMs: network ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS,
    });
    if (run.code === 0) return run.stdout;
    const message = `git ${args[0]} failed: ${run.stderr.trim().slice(-500)}`;
    throw network && (run.timedOut || isConnectionError(run.stderr)) ? new TransientError(message) : new Error(message);
  };
  return network ? withNetworkRetry(setup.context, `git ${args[0]}`, once) : once();
}

export const push = async (setup: RepoSetup, tree: Worktree): Promise<void> => {
  await git(setup, tree.dir, ["push", "origin", tree.branch], true);
};

async function hasRef(setup: RepoSetup, ref: string): Promise<boolean> {
  const out = await git(setup, setup.targetDir, ["for-each-ref", "--format=%(refname)", ref]);
  return out.split("\n").includes(ref);
}

/** Add the worktree at `dir`, on `branch` as it is here or on origin, or else new from origin/main. */
async function addWorktree(setup: RepoSetup, dir: string, branch: string): Promise<void> {
  await git(setup, setup.targetDir, ["fetch", "--prune", "origin"], true);
  await git(setup, setup.targetDir, ["worktree", "prune"]);
  mkdirSync(dirname(dir), { recursive: true });
  if (await hasRef(setup, `refs/heads/${branch}`)) {
    await git(setup, setup.targetDir, ["worktree", "add", dir, branch]);
  } else {
    const remote = await hasRef(setup, `refs/remotes/origin/${branch}`);
    const start = remote ? `origin/${branch}` : "origin/main";
    await git(setup, setup.targetDir, ["worktree", "add", "--no-track", "-b", branch, dir, start]);
  }
}

/** The case's worktree on branch desk/<caseId>, created from origin/main unless it already exists. */
export async function ensureWorktree(setup: RepoSetup, caseId: string): Promise<Worktree> {
  const dir = join(setup.stateDir, "worktrees", caseId);
  const branch = `desk/${caseId}`;
  const tree: Worktree = { dir, branch, git: (...args) => git(setup, dir, args) };
  if (existsSync(join(dir, ".git"))) {
    const current = (await tree.git("rev-parse", "--abbrev-ref", "HEAD")).trim();
    if (current !== branch) await tree.git("checkout", "--force", branch);
  } else {
    await addWorktree(setup, dir, branch);
  }
  return tree;
}

export const head = async (tree: Worktree): Promise<string> => (await tree.git("rev-parse", "HEAD")).trim();

/** The commit on this branch, not yet on main, with exactly this subject. */
export async function commitNamed(tree: Worktree, subject: string): Promise<string | undefined> {
  const log = await tree.git("log", "--format=%H%x09%s", "origin/main..HEAD");
  return log.split("\n").map((line) => line.split("\t")).find((parts) => parts[1] === subject)?.[0];
}

/** Drop everything uncommitted, including commits an agent made after `sha`. */
export async function resetTo(tree: Worktree, sha: string): Promise<void> {
  await tree.git("checkout", "--force", tree.branch);
  await tree.git("reset", "--hard", sha);
  await tree.git("clean", "-fd");
}

const nul = (text: string): string[] => text.split("\0").filter(Boolean);

/** Every path that differs from `sha`: committed, staged, unstaged or untracked. */
export async function changedSince(tree: Worktree, sha: string): Promise<string[]> {
  const branch = (await tree.git("rev-parse", "--abbrev-ref", "HEAD")).trim();
  if (branch !== tree.branch) throw new Error(`rejected: the agent switched the worktree to ${branch}`);
  const tracked = nul(await tree.git("diff", "--no-renames", "--name-only", "-z", sha));
  const untracked = nul(await tree.git("ls-files", "--others", "--exclude-standard", "-z"));
  return [...new Set([...tracked, ...untracked])].sort(byCodeUnit);
}

/** Commit exactly the checked paths on top of `parent`, replacing anything the agent committed. */
export async function commit(tree: Worktree, parent: string, paths: string[], subject: string): Promise<string> {
  await tree.git("reset", "--soft", parent);
  await tree.git("reset", "--quiet");
  await tree.git("add", "--all", "--", ...paths);
  await tree.git("commit", "--quiet", "-m", subject);
  return head(tree);
}

const isRegularFile = (path: string): boolean => existsSync(path) && lstatSync(path).isFile();

/** Read a source file named by a stack frame, refusing anything that leaves src/. */
export function readSource(tree: Worktree, file: string): string {
  if (!isSourcePath(file)) throw new Error(`rejected: ${file} is not under src/`);
  const path = join(tree.dir, file);
  if (!isRegularFile(path)) throw new Error(`${file} is not a file in the repository`);
  if (!realpathSync(path).startsWith(`${join(realpathSync(tree.dir), "src")}${sep}`)) {
    throw new Error(`rejected: ${file} leads outside src/`);
  }
  return readFileSync(path, "utf8");
}

export function checkPlainFile(tree: Worktree, file: string): void {
  if (!isRegularFile(join(tree.dir, file))) throw new Error(`rejected: ${file} is not a plain file`);
}

const output = (run: ExecResult): string => `${run.stdout}\n${run.stderr}`;

/** Fresh dependencies and no ignored files, so checks see only what is in the commit and lock file. */
export async function install(setup: RepoSetup, tree: Worktree): Promise<void> {
  await tree.git("clean", "-fdX");
  await withNetworkRetry(setup.context, "npm ci", async () => {
    const run = await runIsolated(setup.programs.npm, ["ci", "--ignore-scripts"], { cwd: tree.dir, env: setup.env, timeoutMs: CHECK_TIMEOUT_MS });
    if (run.code === 0) return;
    const message = `npm ci failed: ${output(run).trim().slice(-500)}`;
    throw run.timedOut || isConnectionError(run.stderr) ? new TransientError(message) : new Error(message);
  });
}

export function counts(text: string): Counts {
  const count = (name: string): number => Number([...text.matchAll(new RegExp(`^(?:#|ℹ) ${name} (\\d+)`, "gm"))].at(-1)?.[1] ?? 0);
  return { tests: count("tests"), pass: count("pass"), fail: count("fail") };
}

const BROKEN = /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (module|package)|does not provide an export named|TransformError|ERR_UNSUPPORTED|ERR_UNKNOWN_FILE_EXTENSION/;

const TITLE_LINE = /^[ \t]*(?:# Subtest:|(?:not )?ok \d)/;

/** Blank the TAP lines that carry test titles, keeping every line break. */
export const withoutTitles = (tap: string): string =>
  tap
    .split(/([\n\r\u2028\u2029])/)
    .map((line) => (TITLE_LINE.test(line) ? "" : line))
    .join("");

/**
 * Run the new test on the unfixed source. It must fail because of the bug: an assertion or the
 * original error, never a test that cannot load.
 */
export async function expectFailingTest(
  setup: RepoSetup,
  tree: Worktree,
  test: string,
  error: { type: string; message: string },
): Promise<Counts> {
  const run = await runIsolated(setup.programs.node, ["--import", "tsx", "--test", "--test-reporter=tap", test], {
    cwd: tree.dir,
    env: setup.env,
    timeoutMs: CHECK_TIMEOUT_MS,
  });
  if (run.timedOut) throw new Error("rejected: the new test timed out");
  if (run.code === 0) throw new Error("rejected: the new test passes on the unfixed code");
  // Titles are the model's own words, so they are not evidence.
  const text = withoutTitles(output(run));
  const broken = BROKEN.test(text) || (error.type !== "SyntaxError" && /\bSyntaxError\b/.test(text));
  if (broken) throw new Error(`rejected: the new test has a syntax or import error: ${text.trim().slice(-600)}`);
  const original = text.includes(error.message || error.type) && (error.message !== "" || error.type !== "");
  if (!/ERR_ASSERTION|AssertionError/.test(text) && !original) {
    throw new Error(`rejected: the new test failed, but not with an assertion or the original error: ${text.trim().slice(-600)}`);
  }
  return counts(text);
}

/** Type check and the whole suite. Throws with the output when either fails. */
export async function verify(setup: RepoSetup, tree: Worktree): Promise<Counts> {
  await install(setup, tree);
  const options = { cwd: tree.dir, env: setup.env, timeoutMs: CHECK_TIMEOUT_MS };
  const types = await runIsolated(setup.programs.npm, ["run", "typecheck"], options);
  if (types.code !== 0) throw new Error(`typecheck failed:\n${output(types).trim().slice(-4000)}`);
  const tests = await runIsolated(setup.programs.npm, ["test"], options);
  if (tests.code !== 0) throw new Error(`tests failed:\n${output(tests).trim().slice(-4000)}`);
  return counts(output(tests));
}
