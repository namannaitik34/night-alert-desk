import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { errorDetail, parseInvestigation } from "../src/agents.ts";
import { casePath, readCaseFile } from "../src/casefile.ts";
import { lockState } from "../src/lock.ts";
import { withoutTitles } from "../src/repo.ts";
import { writeReport } from "../src/report.ts";
import { isConnectionError, TransientError, withNetworkRetry } from "../src/retry.ts";
import { checkpointPath } from "../src/workflow.ts";
import { fakeWorld } from "./fakes.ts";

test("gate red then green: one repair, one draft pull request, ready only at the end", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "goodFix", "repair"], checks: ["failure", "success"] });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());

  const file = readCaseFile(world.stateDir, world.record.id);
  const tip = world.git("rev-parse", `desk/${world.record.id}`).trim();
  assert.equal(file.gate?.sha, tip);
  assert.equal(file.published?.sha, tip);
  assert.deepEqual(file.reproduce?.before, { tests: 1, pass: 0, fail: 1 });
  assert.deepEqual(file.fix?.after, { tests: 2, pass: 2, fail: 0 });
  assert.equal(world.git("log", "--format=%s", `main..desk/${world.record.id}`).trim().split("\n").length, 3);

  const [pr] = world.state().prs;
  assert.equal(pr?.isDraft, false);
  assert.match(pr?.body ?? "", new RegExp(`${tip}[\\s\\S]*SonarQube Cloud: success`));
  assert.match(world.fetched[0] ?? "", /componentKeys=owner_name&pullRequest=7&resolved=false/);
  assert.match(world.read("prompts.txt"), /Rename this/);

  const calls = world.calls();
  assert.ok(calls.every((call) => !call.apiKey), "ANTHROPIC_API_KEY reached a child");
  assert.ok(!calls.some((call) => call.args.includes("merge") || call.args.includes("--force")));
  const claude = calls.find((call) => call.program === "claude");
  assert.deepEqual(claude?.args, ["-p", "--model", "haiku", "--output-format", "json", "--tools", ""]);

  const report = await writeReport({ runId: "r", stateDir: world.stateDir, runsDir: world.runsDir, reportsDir: world.root, useModel: false });
  assert.ok(report.endsWith("r.md"));
});

test("a restart after the pull request was opened opens no second one", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "goodFix"] });
  await world.run();
  rmSync(checkpointPath(world.stateDir, world.record.id));
  const { investigation, reproduce, fix } = readCaseFile(world.stateDir, world.record.id);
  writeFileSync(casePath(world.stateDir, world.record.id), JSON.stringify({ investigation, reproduce, fix }));
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.state().creates, 1);
  assert.equal(world.state().tirion, 2);
  assert.equal(world.state().claude, 1);
});

test("a restart with a lost case file finds the commits instead of repeating them", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "goodFix"] });
  await world.run();
  rmSync(checkpointPath(world.stateDir, world.record.id));
  rmSync(casePath(world.stateDir, world.record.id));
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.state().tirion, 2);
  assert.equal(world.state().creates, 1);
});

for (const [name, action, reason] of [
  ["passes too early", "passingTest", /passes on the unfixed code/],
  ["cannot be imported", "brokenTest", /syntax or import error/],
  ["comes with another changed file", "extraFile", /notes\.txt/],
] as const) {
  test(`a test that ${name} is rejected and nothing is pushed`, async () => {
    const world = fakeWorld({ tirion: [action] });
    const result = await world.run();
    assert.equal(result.status, "needs_you");
    assert.match(result.reason ?? "", reason);
    assert.throws(() => world.git("rev-parse", "--verify", `desk/${world.record.id}`));
  });
}

test("a fix that edits the test is rejected; the second attempt gets the reason", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "editTest", "goodFix"] });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.match(world.read("prompts.txt"), /previous attempt was rejected[\s\S]*only src\/ may change/);
  assert.doesNotMatch(world.git("show", `desk/${world.record.id}:test/desk/${world.record.id}.test.ts`), /weaker/);
});

test("an incomplete tirion run is accepted when our own checks pass", async () => {
  const world = fakeWorld({
    tirion: ["goodTest!incomplete", "goodFix!incomplete", "repair!incomplete"],
    checks: ["failure", "success"],
  });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.journal().match(/"event":"unconfirmed","detail":"tirion ended incomplete; checking its work independently"/g)?.length, 3);
  const report = await writeReport({ runId: "r", stateDir: world.stateDir, runsDir: world.runsDir, reportsDir: world.root, useModel: false });
  const text = readFileSync(report, "utf8");
  assert.match(text, /1 entry about failures, waits or restarts\. 3 Tirion runs ended incomplete and were checked independently\./);
  assert.doesNotMatch(text.split("## Timeline")[0] ?? "", /unconfirmed/);
});

test("an incomplete tirion run that wrote no file is rejected", async () => {
  const world = fakeWorld({ tirion: ["nothing!incomplete"] });
  const result = await world.run();
  assert.equal(result.status, "needs_you");
  assert.match(result.reason ?? "", /may change, but these did: nothing/);
});

test("an incomplete fix whose suite fails is rejected", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "badFix!incomplete", "badFix!incomplete"] });
  const result = await world.run();
  assert.match(result.reason ?? "", /no fix after 2 attempts/);
  assert.equal(readCaseFile(world.stateDir, world.record.id).fix, undefined);
  assert.equal(world.state().creates, 0);
});

for (const [ending, summary] of [
  ["error", 'status incomplete, reason provider_error, error {"message":"the provider refused"}'],
  ["garbled", "no readable result"],
] as const) {
  test(`an exit 1 with ${ending === "error" ? "another reason" : "an unparsable result"} fails with a readable message`, async () => {
    const world = fakeWorld({ tirion: [`goodTest!${ending}`] });
    const result = await world.run();
    assert.equal(result.status, "needs_you");
    assert.equal(result.reason, `reproduce: tirion exited 1: ${summary}; last warning: warning: the last one`);
    assert.doesNotMatch(world.journal(), /usd|pricing|input_tokens|unconfirmed/);
  });
}

test("two rejected fixes end the case", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "editTest", "editTest"] });
  const result = await world.run();
  assert.match(result.reason ?? "", /no fix after 2 attempts/);
  assert.equal(world.state().creates, 0);
});

test("a gate that stays red leaves the pull request a draft", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "goodFix", "repair"], checks: ["failure", "neutral"] });
  const result = await world.run();
  assert.match(result.reason ?? "", /gate neutral after one repair/);
  assert.equal(world.state().prs[0]?.isDraft, true);
});

test("usage limits are waited out", async () => {
  const world = fakeWorld({ claudeLimits: 1, tirion: ["limit", "goodTest", "goodFix"] });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.journal().match(/"event":"waiting"/g)?.length, 2);
});

test("a limit that outlasts the run leaves the case open for the next run", async () => {
  const world = fakeWorld({ claudeLimits: 1, tirion: ["goodTest", "goodFix"] });
  assert.deepEqual(await world.run({ deadline: 1_000_001 }), { status: "stopped" });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
});

test("connection errors are retried for ten minutes, with each retry logged", async () => {
  let time = 0;
  const notes: string[] = [];
  const clock = { now: () => time, sleep: async (ms: number) => void (time += ms) };
  const context = { clock, note: (_: string, detail: string) => notes.push(detail) };
  const down = async (): Promise<never> => {
    throw new TransientError("connection reset");
  };
  await assert.rejects(withNetworkRetry(context, "git push", down), /after 10 minutes/);
  assert.ok(time >= 600_000);
  assert.ok(notes.length > 10);
});

test("Windows socket errors are connection errors", () => {
  for (const text of [
    "read tcp 10.0.0.1:62359->20.0.0.1:443: wsarecv: An existing connection was forcibly closed by the remote host.",
    "write tcp 10.0.0.1:1->20.0.0.1:443: wsasend: broken",
    "dial: connectex: No connection could be made because the target machine actively refused it.",
    "An existing connection was forcibly closed by the remote host.",
    "established connection failed because connected host has failed to respond.",
    "An established connection was aborted by the software in your host machine.",
  ]) {
    assert.ok(isConnectionError(text), text);
  }
  assert.ok(!isConnectionError("GraphQL: Resource not accessible by integration"));
});

test("a connection lost after a gh write took effect is retried without repeating the pull request", async () => {
  const world = fakeWorld({ tirion: ["goodTest", "goodFix"], drops: ["create", "edit", "ready"] });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.state().creates, 1);
  assert.equal(world.state().prs[0]?.isDraft, false);
  assert.equal(world.journal().match(/"event":"retrying"[^\n]*wsarecv/g)?.length, 3);
});

test("a tirion run cut short while retrying the provider starts again from a clean worktree, twice at most", async () => {
  const world = fakeWorld({ tirion: ["extraFile!cutShort", "extraFile!cutShort", "goodTest", "goodFix"] });
  assert.deepEqual(await world.run(), { status: "done" }, world.journal());
  assert.equal(world.state().tirion, 4);
  assert.equal(world.journal().match(/new try [12] of 2/g)?.length, 2);
});

test("a third cut-short tirion run fails the case", async () => {
  const world = fakeWorld({ tirion: ["nothing!cutShort", "nothing!cutShort", "nothing!cutShort"] });
  const result = await world.run();
  assert.equal(result.status, "needs_you");
  assert.match(result.reason ?? "", /^reproduce: tirion exited 143: status cancelled.*provider was being retried/);
  assert.equal(world.state().tirion, 3);
});

test("any other exit 143 fails at once", async () => {
  const world = fakeWorld({ tirion: ["goodTest!cancelled"] });
  const result = await world.run();
  assert.match(result.reason ?? "", /tirion exited 143/);
  assert.equal(world.state().tirion, 1);
  assert.doesNotMatch(world.journal(), /"retrying"/);
});

test("test titles are removed from TAP output, everything else is kept", () => {
  const tap = "# Subtest: AssertionError\r\n    not ok 1 - SyntaxError\n\tok 22\nok then\n  error: 'ok 1'\n# fail 1";
  assert.equal(withoutTitles(tap), "\r\n\n\nok then\n  error: 'ok 1'\n# fail 1");
});

test("only one crew can hold a state folder", () => {
  const { stateDir } = fakeWorld({ tirion: [] });
  const unlock = lockState(stateDir);
  assert.throws(() => lockState(stateDir), /another crew/);
  unlock();
  lockState(stateDir)();
});

test("only the error fields of a tirion reply can report a limit", () => {
  const reply = { final_message: "added a rate limit", usage: { rate_limit: 5 }, error: { message: "HTTP 429" } };
  assert.equal(errorDetail(JSON.stringify(reply)), "HTTP 429");
});

test("the investigation must be exactly the expected JSON", () => {
  const good = { cause: "c", file: "src/a.ts", functionName: "f", triggerInput: null, expectedBehaviour: "e" };
  assert.deepEqual(parseInvestigation(JSON.stringify(good)), good);
  for (const bad of [{ ...good, file: "../a.ts" }, { ...good, file: "src/../a.ts" }, { ...good, extra: 1 }, { ...good, cause: "" }]) {
    assert.equal(parseInvestigation(JSON.stringify(bad)), undefined);
  }
  assert.equal(parseInvestigation("Here you go: {}"), undefined);
});
