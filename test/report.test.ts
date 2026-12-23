import assert from "node:assert/strict";
import { test } from "node:test";
import { html, markdown, plainOpening, type Facts } from "../src/report.ts";

const entry = { time: "2026-01-01T00:00:00Z", caseId: "case-a", step: "fix", event: "failed", detail: "<script>x</script> [a](http://evil) @someone" };
const facts: Facts = { runId: "r", drill: true, ready: [], needs: [], trouble: [entry], timeline: [entry] };

test("reports label drills, keep the four sections and escape log text", () => {
  const text = markdown(facts, plainOpening(facts));
  const page = html(facts, plainOpening(facts));
  for (const name of ["Ready for you", "Needs you", "What went wrong overnight", "Timeline"]) {
    assert.ok(text.includes(`## ${name}`));
    assert.ok(page.includes(`<h2>${name}</h2>`));
  }
  assert.match(text, /^# Planned recovery drill: /);
  assert.ok(!page.includes("<script>"));
  assert.ok(!text.includes("<script>") && !text.includes("[a](http") && !/(^|[^\\])@someone/.test(text));
});
