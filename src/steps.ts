import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askClaude, isSourcePath, parseInvestigation, runTirion, type AgentSetup } from "./agents.ts";
import { readCaseFile, updateCaseFile, type CaseFile, type Counts, type Investigation } from "./casefile.ts";
import type { CaseRecord } from "./cases.ts";
import * as github from "./github.ts";
import type { Journal } from "./journal.ts";
import { redactText, redactValue } from "./redact.ts";
import * as repo from "./repo.ts";
import { investigatePrompt, fixPrompt, repairPrompt, reproducePrompt } from "./prompts.ts";
import { realClock, type Clock } from "./retry.ts";
import type { StepName, Steps } from "./workflow.ts";

export interface StepsConfig {
  stateDir: string;
  targetDir: string;
  /** owner/name on GitHub. */
  targetRepo: string;
}

export interface StepsSetup {
  config: StepsConfig;
  journal: Journal;
  /** Aborted on Ctrl-C and at the run deadline. */
  stop: AbortSignal;
  deadline: number;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  fetch?: typeof fetch;
}

const MAX_FIX_ATTEMPTS = 2;

/** Everything one step needs for one case. */
function caseKit(setup: StepsSetup, record: CaseRecord, step: StepName) {
  const { stateDir, targetDir, targetRepo } = setup.config;
  const env = setup.env ?? process.env;
  const context = {
    clock: setup.clock ?? realClock,
    stop: setup.stop,
    deadline: setup.deadline,
    note: (event: "retrying" | "waiting", detail: string) => setup.journal.record(record.id, step, event, detail),
  };
  const agents: AgentSetup = { env, context };
  const git: repo.RepoSetup = { targetDir, stateDir, env, context };
  const gh: github.GithubSetup = { repo: targetRepo, cwd: stateDir, env, context, fetch: setup.fetch ?? fetch };
  return {
    record,
    agents,
    git,
    gh,
    test: `test/desk/${record.id}.test.ts`,
    read: (): CaseFile => readCaseFile(stateDir, record.id),
    save: (change: Partial<CaseFile>): CaseFile => updateCaseFile(stateDir, record.id, change),
    tree: () => repo.ensureWorktree(git, record.id),
    promptFile: (name: string, text: string): string => {
      const path = join(stateDir, "prompts", `${record.id}-${name}.md`);
      mkdirSync(join(stateDir, "prompts"), { recursive: true });
      writeFileSync(path, text);
      return path;
    },
  };
}

type Kit = ReturnType<typeof caseKit>;

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the case file has no ${what}`);
  return value;
}

async function investigate(kit: Kit): Promise<void> {
  if (kit.read().investigation) return;
  const { record } = kit;
  const tree = await kit.tree();
  const source = repo.readSource(tree, record.file);
  const cwd = join(kit.git.stateDir, "agent-cwd");
  mkdirSync(cwd, { recursive: true });
  const prompt = investigatePrompt(record, record.file, redactText(source));
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const found = parseInvestigation(await askClaude(kit.agents, "Investigator", cwd, prompt));
    if (found) {
      kit.save({ investigation: redactValue(found) as Investigation });
      return;
    }
  }
  throw new Error("the investigator did not return the expected JSON, twice");
}

const reproduceSubject = (kit: Kit): string => `test: reproduce ${kit.record.id}`;
const fixSubject = (kit: Kit): string => `fix: resolve ${kit.record.id}`;
const repairSubject = (kit: Kit): string => `fix: address SonarQube findings for ${kit.record.id}`;

function tirionFailure(code: number, stdout: string, stderr: string): string {
  return `tirion exited ${code}: ${redactText(`${stderr}\n${stdout}`.trim().slice(-1500))}`;
}

async function writeTest(kit: Kit, tree: repo.Worktree): Promise<{ sha: string; before: Counts }> {
  const { record, test } = kit;
  const base = await repo.head(tree);
  const investigation = need(kit.read().investigation, "investigation");
  const tracked = await tree.git("ls-files", "--", test);
  if (tracked) throw new Error(`${test} already exists on the base branch`);
  const prompt = kit.promptFile("reproduce", reproducePrompt(record, investigation, test));
  await repo.install(kit.git, tree);
  const run = await runTirion(kit.agents, tree.dir, prompt, () => repo.resetTo(tree, base));
  if (run.code !== 0) throw new Error(tirionFailure(run.code, run.stdout, run.stderr));
  const changed = await repo.changedSince(tree, base);
  if (changed.length !== 1 || changed[0] !== test) {
    throw new Error(`rejected: only ${test} may change, but these did: ${changed.join(", ") || "nothing"}`);
  }
  repo.checkPlainFile(tree, test);
  await repo.install(kit.git, tree);
  const before = await repo.expectFailingTest(kit.git, tree, test, record.sample.error);
  return { sha: await repo.commit(tree, base, [test], reproduceSubject(kit)), before };
}

async function reproduce(kit: Kit): Promise<void> {
  const tree = await kit.tree();
  if (kit.read().reproduce) return;
  const done = await repo.commitNamed(tree, reproduceSubject(kit));
  if (!done) {
    kit.save({ reproduce: { ...(await writeTest(kit, tree)), test: kit.test } });
    return;
  }
  // Committed, but the result was not saved: run the test again on that commit. Later commits stay.
  await tree.git("checkout", "--force", "--detach", done);
  await repo.install(kit.git, tree);
  const before = await repo.expectFailingTest(kit.git, tree, kit.test, kit.record.sample.error);
  await tree.git("checkout", "--force", tree.branch);
  kit.save({ reproduce: { sha: done, test: kit.test, before } });
}

/** One Tirion attempt on top of `base`: only src/ may change, and every check must pass. */
async function changeSources(kit: Kit, tree: repo.Worktree, base: string, promptFile: string, subject: string): Promise<{ sha: string; after: Counts }> {
  await repo.install(kit.git, tree);
  const run = await runTirion(kit.agents, tree.dir, promptFile, () => repo.resetTo(tree, base));
  if (run.code !== 0) throw new Error(tirionFailure(run.code, run.stdout, run.stderr));
  const changed = await repo.changedSince(tree, base);
  const outside = changed.filter((path) => !isSourcePath(path));
  if (outside.length) throw new Error(`rejected: only src/ may change, but also changed: ${outside.join(", ")}`);
  if (!changed.length) throw new Error("rejected: nothing was changed");
  const after = await repo.verify(kit.git, tree);
  return { sha: await repo.commit(tree, base, changed, subject), after };
}

async function fix(kit: Kit): Promise<void> {
  const tree = await kit.tree();
  if (kit.read().fix) return;
  const base = need(kit.read().reproduce, "failing test").sha;
  const done = await repo.commitNamed(tree, fixSubject(kit));
  if (done) {
    // The branch may already carry a repair on top, so check its tip.
    const tip = await repo.head(tree);
    await repo.resetTo(tree, tip);
    kit.save({ fix: { sha: tip, after: await repo.verify(kit.git, tree) } });
    return;
  }
  const investigation = need(kit.read().investigation, "investigation");
  for (let attempt = (kit.read().fixAttempts ?? 0) + 1; attempt <= MAX_FIX_ATTEMPTS; attempt += 1) {
    const text = fixPrompt(kit.record, investigation, kit.test, kit.read().lastFailure);
    try {
      kit.save({ fix: await changeSources(kit, tree, base, kit.promptFile(`fix-${attempt}`, text), fixSubject(kit)) });
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.name === "PauseError") throw error;
      kit.save({ fixAttempts: attempt, lastFailure: redactText(error.message) });
      kit.agents.context.note("retrying", `fix attempt ${attempt} rejected: ${error.message.slice(0, 300)}`);
    }
  }
  await repo.resetTo(tree, base);
  throw new Error(`no fix after ${MAX_FIX_ATTEMPTS} attempts: ${kit.read().lastFailure}`);
}

/** Untrusted text inside a fence it cannot close, so it is not read as Markdown or as commands. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const tally = ({ tests, pass, fail }: Counts): string => `${tests} tests, ${pass} passed, ${fail} failed`;

export function pullRequestBody(caseId: string, file: CaseFile, sha: string): string {
  const { investigation, reproduce, fix, gate } = file;
  return [
    `Automated fix for ${caseId}. Review before merging.`,
    "## Cause (written by a model from log data)",
    fenced(investigation?.cause ?? "unknown"),
    "## Failing test",
    `\`${reproduce?.test ?? "none"}\``,
    "## Test results",
    `- Before the fix (new test only): ${reproduce ? tally(reproduce.before) : "not recorded"}`,
    `- After the fix (whole suite): ${fix ? tally(fix.after) : "not recorded"}`,
    "## Commit",
    sha,
    "## Gate",
    gate?.sha === sha ? `SonarQube Cloud: ${gate.conclusion} on this commit. ${gate.url}` : "SonarQube Cloud: not passed yet",
  ].join("\n\n");
}

const title = (kit: Kit): string => `Fix ${kit.record.type.replace(/[^\w .-]/g, "").slice(0, 60)} (${kit.record.id})`;

/** One repair of what SonarQube reported. It is used up once Tirion has had its turn. */
async function repair(kit: Kit, tree: repo.Worktree, check: github.CheckRun, pullRequest: number): Promise<void> {
  const issues = await github.sonarIssues(kit.gh, pullRequest);
  const found = issues || `No open issues listed. Check summary: ${check.output?.title ?? ""}\n${check.output?.summary ?? ""}`;
  const base = await repo.head(tree);
  const prompt = kit.promptFile("repair", repairPrompt(redactText(found)));
  try {
    kit.save({ fix: await changeSources(kit, tree, base, prompt, repairSubject(kit)), repairUsed: true });
  } catch (error) {
    if (error instanceof Error && error.name !== "PauseError") {
      kit.save({ repairUsed: true });
      await repo.resetTo(tree, base);
    }
    throw error;
  }
}

async function gate(kit: Kit): Promise<void> {
  const tree = await kit.tree();
  need(kit.read().fix, "fix");
  for (;;) {
    const sha = await repo.head(tree);
    await repo.push(kit.git, tree);
    const pr = await github.ensurePullRequest(kit.gh, tree.branch, title(kit), pullRequestBody(kit.record.id, kit.read(), sha));
    kit.save({ pr: { number: pr.number, url: pr.url } });
    const check = await github.awaitSonarCheck(kit.gh, sha);
    kit.save({ gate: { sha, conclusion: check.conclusion ?? "none", url: check.html_url } });
    if (check.conclusion === "success") return;
    if (kit.read().repairUsed || (await repo.commitNamed(tree, repairSubject(kit)))) {
      throw new Error(`SonarQube gate ${check.conclusion} after one repair: ${pr.url}`);
    }
    kit.agents.context.note("retrying", `SonarQube gate ${check.conclusion}, one repair attempt`);
    await repair(kit, tree, check, pr.number);
  }
}

/** Mark ready only if the gate passed on the commit that is the pull request's head right now. */
async function publish(kit: Kit): Promise<void> {
  const tree = await kit.tree();
  const file = kit.read();
  const passed = need(file.gate, "gate result");
  const sha = await repo.head(tree);
  const pr = await github.findPullRequest(kit.gh, tree.branch);
  if (!pr || pr.state !== "OPEN") throw new Error("there is no open pull request to publish");
  const check = await github.sonarCheck(kit.gh, pr.headRefOid);
  if (passed.sha !== sha || pr.headRefOid !== sha || check?.status !== "completed" || check.conclusion !== "success") {
    throw new Error(`not published: the gate has not passed on the current head of ${pr.url}`);
  }
  await github.updateBody(kit.gh, pr.number, pullRequestBody(kit.record.id, file, sha));
  if (pr.isDraft) await github.markReady(kit.gh, pr.number);
  kit.save({ published: { sha }, pr: { number: pr.number, url: pr.url } });
}

const WORK: Record<StepName, (kit: Kit) => Promise<void>> = { investigate, reproduce, fix, gate, publish };

export function realSteps(setup: StepsSetup): Steps {
  const entries = Object.entries(WORK).map(([name, work]) => [
    name,
    async (record: CaseRecord) => {
      await work(caseKit(setup, record, name as StepName));
      return { step: name };
    },
  ]);
  return Object.fromEntries(entries) as Steps;
}
