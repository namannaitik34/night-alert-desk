import { exec } from "./exec.ts";
import type { Programs } from "./programs.ts";
import { NETWORK_TIMEOUT_MS } from "./repo.ts";
import { isConnectionError, TransientError, withNetworkRetry, type RetryContext } from "./retry.ts";

export interface GithubSetup {
  repo: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  programs: Programs;
  fetch: typeof fetch;
  context: RetryContext;
}

export interface PullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRefOid: string;
  baseRefName: string;
}

export interface CheckRun {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  app?: { slug?: string; name?: string };
  output?: { title?: string | null; summary?: string | null };
}

const POLL_MS = 30_000;
const CHECK_LIMIT_MS = 15 * 60_000;

/** gh may be a wrapper around a Windows program: no file paths, bodies on stdin, explicit repository. */
async function ghOnce(setup: GithubSetup, args: string[], stdin?: string): Promise<string> {
  const run = await exec(setup.programs.gh, args, {
    cwd: setup.cwd,
    env: setup.env,
    timeoutMs: NETWORK_TIMEOUT_MS,
    ...(stdin === undefined ? {} : { stdin }),
  });
  if (run.code === 0) return run.stdout;
  const message = `gh ${args.slice(0, 2).join(" ")} failed: ${run.stderr.trim().slice(-500)}`;
  const transient = run.timedOut || isConnectionError(run.stderr) || /rate limit/i.test(run.stderr);
  throw transient ? new TransientError(message) : new Error(message);
}

const gh = (setup: GithubSetup, args: string[], stdin?: string): Promise<string> =>
  withNetworkRetry(setup.context, `gh ${args.slice(0, 2).join(" ")}`, () => ghOnce(setup, args, stdin));

const PR_FIELDS = "number,url,state,isDraft,headRefOid,baseRefName";

async function findOnce(setup: GithubSetup, branch: string): Promise<PullRequest | undefined> {
  const out = await ghOnce(setup, ["pr", "list", "--repo", setup.repo, "--head", branch, "--state", "all", "--json", PR_FIELDS]);
  const found = (JSON.parse(out) as PullRequest[]).filter((pr) => pr.baseRefName === "main");
  return found.find((pr) => pr.state === "OPEN") ?? found[0];
}

export const findPullRequest = (setup: GithubSetup, branch: string): Promise<PullRequest | undefined> =>
  withNetworkRetry(setup.context, "gh pr list", () => findOnce(setup, branch));

/** Reuse the branch's pull request, or open a draft. Each retry looks again, so none is opened twice. */
export function ensurePullRequest(setup: GithubSetup, branch: string, title: string, body: string): Promise<PullRequest> {
  return withNetworkRetry(setup.context, "gh pr create", async () => {
    let pr = await findOnce(setup, branch);
    if (!pr) {
      const args = ["pr", "create", "--repo", setup.repo, "--draft", "--head", branch, "--base", "main", "--title", title, "--body-file", "-"];
      await ghOnce(setup, args, body);
      pr = await findOnce(setup, branch);
    }
    if (!pr) throw new Error("the new pull request cannot be found");
    if (pr.state !== "OPEN") throw new Error(`the pull request for ${branch} is already ${pr.state.toLowerCase()}: ${pr.url}`);
    return pr;
  });
}

export async function updateBody(setup: GithubSetup, number: number, body: string): Promise<void> {
  await gh(setup, ["pr", "edit", String(number), "--repo", setup.repo, "--body-file", "-"], body);
}

export async function markReady(setup: GithubSetup, number: number): Promise<void> {
  await gh(setup, ["pr", "ready", String(number), "--repo", setup.repo]);
}

const isSonar = (run: CheckRun): boolean => /sonar(cloud|qube)/i.test(`${run.app?.slug} ${run.app?.name} ${run.name}`);

/** The newest SonarQube check of exactly this commit, if there is one yet. */
export async function sonarCheck(setup: GithubSetup, sha: string): Promise<CheckRun | undefined> {
  const out = await gh(setup, ["api", `repos/${setup.repo}/commits/${sha}/check-runs?per_page=100`]);
  const { check_runs: runs } = JSON.parse(out) as { check_runs: CheckRun[] };
  return runs.filter((run) => run.head_sha === sha && isSonar(run)).sort((a, b) => b.id - a.id)[0];
}

export async function awaitSonarCheck(setup: GithubSetup, sha: string): Promise<CheckRun> {
  const { clock } = setup.context;
  const end = clock.now() + CHECK_LIMIT_MS;
  for (;;) {
    const run = await sonarCheck(setup, sha);
    if (run?.status === "completed") return run;
    if (clock.now() >= end) throw new Error(`no SonarQube result for ${sha.slice(0, 12)} after 15 minutes`);
    await clock.sleep(POLL_MS);
  }
}

interface SonarIssue {
  rule: string;
  component: string;
  line?: number;
  message: string;
}

/** Open issues of the pull request, from the public API (no token). */
export function sonarIssues(setup: GithubSetup, pullRequest: number): Promise<string> {
  const url = new URL("https://sonarcloud.io/api/issues/search");
  url.search = new URLSearchParams({
    componentKeys: setup.repo.replace("/", "_"),
    pullRequest: String(pullRequest),
    resolved: "false",
    ps: "100",
  }).toString();
  return withNetworkRetry(setup.context, "SonarQube issues", async () => {
    let response: Response;
    let text: string;
    try {
      response = await setup.fetch(url, { signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
      text = await response.text();
    } catch (error) {
      throw new TransientError(error instanceof Error ? error.message : String(error));
    }
    if (response.status >= 500 || response.status === 429) throw new TransientError(`HTTP ${response.status}`);
    if (!response.ok) throw new Error(`SonarQube issues: HTTP ${response.status}`);
    const { issues } = JSON.parse(text) as { issues: SonarIssue[] };
    return issues.map((issue) => `${issue.component}:${issue.line ?? "?"} ${issue.rule}: ${issue.message}`).join("\n");
  });
}
