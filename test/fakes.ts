/** A target repository with a bare origin, and fake claude, tirion, gh and npm programs run by absolute path. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { groupErrors, type CaseRecord, type Cases } from "../src/cases.ts";
import { openJournal } from "../src/journal.ts";
import { PROGRAMS, type Programs } from "../src/programs.ts";
import type { Clock } from "../src/retry.ts";
import { realSteps } from "../src/steps.ts";
import { runCase, type CaseResult } from "../src/workflow.ts";

const NODE_MODULES = fileURLToPath(new URL("../node_modules", import.meta.url));

const GIT = "/usr/bin/git";
/** Only system directories, which tests cannot write to. The fakes are not on it. */
const SYSTEM_PATH = "/usr/bin:/bin";

export interface Scenario {
  /** Usage limit replies before claude answers. */
  claudeLimits?: number;
  /** What each tirion run does, in order, and how it ends if not with success. */
  tirion: `${"goodTest" | "passingTest" | "brokenTest" | "extraFile" | "goodFix" | "badFix" | "editTest" | "repair" | "limit" | "nothing"}${"" | "!incomplete" | "!error" | "!garbled" | "!cutShort" | "!cancelled"}`[];
  /** Conclusion of the SonarQube check for each new commit, in order. */
  checks?: string[];
  /** gh writes whose first call takes effect and then loses the connection. */
  drops?: ("create" | "edit" | "ready")[];
}

const PRELUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const root = path.dirname(__dirname);
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const load = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(root, name), "utf8")); } catch { return fallback; }
};
const save = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
const scenario = load("scenario.json");
const state = load("state.json", { claude: 0, tirion: 0, checks: {}, prs: [], creates: 0 });
const input = () => fs.readFileSync(0, "utf8");
fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({
  program: path.basename(__filename), args, apiKey: "ANTHROPIC_API_KEY" in process.env,
}) + "\\n");
`;

const CLAUDE = `
input();
state.claude += 1;
save("state.json", state);
const limited = state.claude <= (scenario.claudeLimits || 0);
const result = limited ? "Claude AI usage limit reached" : JSON.stringify({
  cause: "total() reads a null list", file: "src/calc.ts", functionName: "total",
  triggerInput: null, expectedBehaviour: "an empty total",
});
console.log(JSON.stringify({ type: "result", is_error: limited, result }));
process.exit(limited ? 1 : 0);
`;

const TIRION = `
const [action, ending] = scenario.tirion[state.tirion].split("!");
state.tirion += 1;
save("state.json", state);
process.chdir(option("--cd"));
const prompt = option("--prompt").slice(1);
fs.appendFileSync(path.join(root, "prompts.txt"), fs.readFileSync(prompt, "utf8"));
const id = path.basename(prompt).match(/case-[0-9a-f]+/);
const test = id && "test/desk/" + id[0] + ".test.ts";
const writeTest = (body, extra = "") => {
  fs.mkdirSync("test/desk", { recursive: true });
  fs.writeFileSync(test, 'import assert from "node:assert/strict";\\nimport { test } from "node:test";\\n' +
    'import { total } from "../../src/calc.ts";\\n' + extra + 'test("empty total", () => { ' + body + ' });\\n');
};
const source = (body) => fs.writeFileSync("src/calc.ts",
  "export function total(items: number[] | null): number {\\n  return " + body + ";\\n}\\n");
if (action === "limit") { console.error("temporarily unavailable"); process.exit(75); }
if (action === "goodTest") writeTest("assert.equal(total(null), 0);");
if (action === "passingTest") writeTest("assert.equal(total([1]), 1);");
if (action === "brokenTest") writeTest("assert.equal(total(null), 0);", 'import "./missing.ts";\\n');
if (action === "extraFile") { writeTest("assert.equal(total(null), 0);"); fs.writeFileSync("notes.txt", "x"); }
if (action === "goodFix") source("(items ?? []).reduce((sum, n) => sum + n, 0)");
if (action === "editTest") { source("0"); fs.appendFileSync("test/desk/" + fs.readdirSync("test/desk")[0], "// weaker\\n"); }
if (action === "repair") source("(items ?? []).reduce((sum, value) => sum + value, 0)");
if (action === "badFix") source("(items ?? [1]).reduce((sum, n) => sum + n, 0)");
const usage = { estimated_usd_micros: 490, pricing: [{ origin: "models_dev_reference" }] };
if (ending === "cutShort" || ending === "cancelled") {
  const error = ending === "cutShort"
    ? "agent error: the run's time limit ended it while the provider was being retried (--timeout 10m 00s): stream reconnect"
    : "agent error: the run's time limit ended it (--timeout 10m 00s)";
  console.log(JSON.stringify({ outcome: { status: "cancelled", reason: null }, error, usage }));
  process.exit(143);
}
if (ending) {
  console.error("warning: first\\nwarning: the last one\\nwarning: cost_usd 3\\ninfo: input_tokens 5050");
  const reason = ending === "error" ? "provider_error" : "recovery_exhausted";
  const error = ending === "error" ? { message: "the provider refused", usage } : null;
  const reply = { outcome: { status: "incomplete", reason }, exit_classification: "incomplete", error, usage };
  console.log(ending === "garbled" ? JSON.stringify(reply).slice(1) : JSON.stringify(reply));
  process.exit(1);
}
console.log(JSON.stringify({ status: "completed" }));
`;

const GH = `
if (args.some((arg) => arg.startsWith(root))) { console.error("gh was given a local path"); process.exit(1); }
const remote = (branch) => cp.execFileSync("git", ["--git-dir", path.join(root, "origin.git"), "rev-parse", branch]).toString().trim();
const print = (value) => console.log(JSON.stringify(value));
if (args[0] === "api") {
  const sha = args[1].split("/commits/")[1].split("/")[0];
  state.checks[sha] ??= (scenario.checks || ["success"])[Object.keys(state.checks).length];
  print({ check_runs: [{
    id: 1, name: "SonarCloud Code Analysis", app: { slug: "sonarqubecloud" }, head_sha: sha,
    status: "completed", conclusion: state.checks[sha], html_url: "https://sonarcloud.io/check",
  }] });
} else {
  if (option("--repo") !== "owner/name") { console.error("no --repo"); process.exit(1); }
  const [, verb] = args;
  if (verb === "list") print(state.prs.filter((pr) => pr.branch === option("--head")).map((pr) => ({ ...pr, headRefOid: remote(pr.branch) })));
  if (verb === "create") {
    state.creates += 1;
    state.prs.push({ number: 7, url: "https://github.com/owner/name/pull/7", state: "OPEN", isDraft: args.includes("--draft"),
      baseRefName: option("--base"), branch: option("--head"), body: input() });
  }
  if (verb === "edit") state.prs[0].body = input();
  if (verb === "ready") state.prs[0].isDraft = false;
  state.dropped ??= [];
  if ((scenario.drops || []).includes(verb) && !state.dropped.includes(verb)) {
    state.dropped.push(verb);
    save("state.json", state);
    console.error('Post "https://api.github.com/graphql": read tcp 10.0.0.1:62359->20.0.0.1:443: wsarecv: An existing connection was forcibly closed by the remote host.');
    process.exit(1);
  }
}
save("state.json", state);
`;

const NPM = `
if (args[0] === "ci") fs.symlinkSync(${JSON.stringify(NODE_MODULES)}, "node_modules");
else if (args[0] === "test") {
  const files = cp.execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "test"]).toString().trim().split("\\n");
  const run = cp.spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}
`;

const quiet = (): void => {};

export function fakeWorld(scenario: Scenario) {
  const root = mkdtempSync(join(tmpdir(), "world-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries({ claude: CLAUDE, tirion: TIRION, gh: GH, npm: NPM })) {
    writeFileSync(join(bin, name), PRELUDE + body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(root, "scenario.json"), JSON.stringify(scenario));

  const env: NodeJS.ProcessEnv = {
    PATH: SYSTEM_PATH,
    HOME: root,
    ANTHROPIC_API_KEY: "must-not-reach-children",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  writeFileSync(join(root, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n");
  const git = (cwd: string, ...args: string[]): string => execFileSync(GIT, args, { cwd, env, encoding: "utf8", stdio: "pipe" });

  const target = join(root, "target");
  git(root, "init", "--quiet", "--bare", "origin.git");
  git(root, "clone", "--quiet", "origin.git", "target");
  mkdirSync(join(target, "src"));
  mkdirSync(join(target, "test"));
  const files = {
    ".gitignore": "node_modules\n",
    "package.json": '{ "type": "module" }\n',
    "src/calc.ts": "export function total(items: number[] | null): number {\n  return items!.reduce((sum, n) => sum + n, 0);\n}\n",
    "test/calc.test.ts": 'import { test } from "node:test";\ntest("loads", () => {});\n',
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(target, name), content);
  git(target, "add", ".");
  git(target, "commit", "--quiet", "-m", "start");
  git(target, "push", "--quiet", "origin", "HEAD:main");
  git(target, "fetch", "--quiet", "origin");

  const message = "Cannot read properties of null (reading 'reduce')";
  const stack = `TypeError: ${message}\n    at total (/srv/running-copy/src/calc.ts:2:17)`;
  const sample = { time: "t", msg: "request failed", error: { type: "TypeError", message, stack }, request: { path: "/total" } };
  const cases: Cases = groupErrors({}, [sample], target);
  const record = Object.values(cases)[0] as CaseRecord;

  const programs: Programs = {
    ...PROGRAMS,
    claude: join(bin, "claude"),
    tirion: join(bin, "tirion"),
    gh: join(bin, "gh"),
    git: GIT,
    npm: join(bin, "npm"),
    node: process.execPath,
  };

  const stateDir = join(root, "state");
  const runsDir = join(root, "runs");
  let time = 1_000_000;
  const clock: Clock = { now: () => time, sleep: async (ms) => void (time += ms) };
  const fetched: string[] = [];
  const fakeFetch = (async (url: URL) => {
    fetched.push(String(url));
    return Response.json({ issues: [{ rule: "typescript:S1", component: "src/calc.ts", line: 2, message: "Rename this" }] });
  }) as unknown as typeof fetch;

  const run = (options: { deadline?: number; clock?: Clock } = {}): Promise<CaseResult> => {
    const journal = openJournal(runsDir, "r", quiet);
    const config = { stateDir, targetDir: target, targetRepo: "owner/name" };
    const stop = new AbortController().signal;
    const deadline = options.deadline ?? 1e12;
    const steps = realSteps({ config, journal, stop, deadline, env, programs, clock: options.clock ?? clock, fetch: fakeFetch });
    return runCase({ record, steps, journal, stateDir });
  };

  const read = (name: string): string => readFileSync(join(root, name), "utf8");
  return {
    root,
    record,
    stateDir,
    runsDir,
    env,
    fetched,
    run,
    read,
    git: (...args: string[]) => git(join(root, "origin.git"), ...args),
    state: () => JSON.parse(read("state.json")) as { claude: number; tirion: number; creates: number; prs: { isDraft: boolean; body: string }[] },
    journal: () => readFileSync(join(runsDir, "r.jsonl"), "utf8"),
    calls: () => read("calls.jsonl").trim().split("\n").map((line) => JSON.parse(line) as { program: string; args: string[]; apiKey: boolean }),
  };
}
