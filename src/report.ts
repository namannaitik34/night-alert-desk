import "./env.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { askClaude } from "./agents.ts";
import { PROGRAMS } from "./programs.ts";
import { readCaseFile, type CaseFile } from "./casefile.ts";
import type { CaseRecord } from "./cases.ts";
import { readJson } from "./files.ts";
import { redactText } from "./redact.ts";
import { realClock } from "./retry.ts";

interface Entry {
  time: string;
  caseId: string;
  step: string;
  event: string;
  detail: string;
}

interface Item {
  id: string;
  record: CaseRecord;
  file: CaseFile;
}

export interface Facts {
  runId: string;
  drill: boolean;
  ready: Item[];
  needs: Item[];
  trouble: Entry[];
  timeline: Entry[];
}

export interface ReportSetup {
  runId: string;
  stateDir: string;
  runsDir: string;
  reportsDir: string;
  /** Ask Haiku for the opening. Without it the plain sentences are used. */
  useModel: boolean;
  env?: NodeJS.ProcessEnv;
}

function readJournal(path: string): Entry[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as Entry] : [];
      } catch {
        return [];
      }
    });
}

export function gatherFacts(setup: ReportSetup): Facts {
  const entries = readJournal(join(setup.runsDir, `${setup.runId}.jsonl`));
  const intake = readJson<{ cases: Record<string, CaseRecord> }>(join(setup.stateDir, "intake.json"));
  const ids = [...new Set(entries.map((entry) => entry.caseId).filter((id) => id !== "-"))];
  const items = ids.flatMap((id) => {
    const record = intake?.cases[id];
    return record ? [{ id, record, file: readCaseFile(setup.stateDir, id) }] : [];
  });
  return {
    runId: setup.runId,
    drill: entries.some((entry) => entry.step === "crew" && entry.detail.startsWith("planned drill")),
    ready: items.filter((item) => item.record.status === "done"),
    needs: items.filter((item) => item.record.status === "needs_you"),
    trouble: entries.filter((entry) => ["failed", "waiting", "retrying", "resumed"].includes(entry.event)),
    timeline: entries.filter((entry) => entry.event !== "heartbeat"),
  };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function plainOpening(facts: Facts): string {
  const needs = `${plural(facts.needs.length, "case")} need${facts.needs.length === 1 ? "s" : ""} you`;
  const count = facts.trouble.length;
  const trouble = `${count} ${count === 1 ? "entry" : "entries"}`;
  return `${plural(facts.ready.length, "case")} finished and ${needs}. The log has ${trouble} about failures, waits or restarts.${unconfirmedNote(facts)}`;
}

/** Counted apart from failures: our own checks, not Tirion's verdict, decided these runs. */
function unconfirmedNote(facts: Facts): string {
  const count = facts.timeline.filter((entry) => entry.event === "unconfirmed").length;
  return count ? ` ${plural(count, "Tirion run")} ended incomplete and ${count === 1 ? "was" : "were"} checked independently.` : "";
}

/** Haiku sees counts only, so no log text reaches it and it has no other numbers to repeat. */
async function opening(facts: Facts, setup: ReportSetup): Promise<string> {
  const plain = plainOpening(facts);
  if (!setup.useModel || facts.timeline.every((entry) => entry.caseId === "-")) return plain;
  const counts = { finished: facts.ready.length, needYou: facts.needs.length, failuresWaitsRestarts: facts.trouble.length };
  const prompt = `Write exactly two short sentences opening an overnight report. Honest, slightly dry. Use only these facts, no links: ${JSON.stringify(counts)}`;
  const cwd = join(setup.stateDir, "agent-cwd");
  mkdirSync(cwd, { recursive: true });
  const context = { clock: realClock, stop: AbortSignal.abort(), deadline: 0, note: () => {} };
  try {
    const text = (await askClaude({ env: setup.env ?? process.env, programs: PROGRAMS, context }, "Reporter", cwd, prompt)).trim();
    const known = new Set(Object.values(counts).map(String));
    const invented = (text.match(/\d+/g) ?? []).some((number) => !known.has(number));
    const usable = text && text.length <= 400 && !text.includes("\n") && !text.includes("://") && !invented;
    return usable ? `${text}${unconfirmedNote(facts)}` : plain;
  } catch {
    return plain;
  }
}

interface Line {
  text: string;
  link?: string;
}

function readyLine({ id, record, file }: Item): Line {
  const gate = file.gate ? `gate ${file.gate.conclusion}` : "no gate result";
  const sha = file.published ? `commit ${file.published.sha.slice(0, 12)}` : "not published";
  const link = file.pr?.url.startsWith("https://github.com/") ? file.pr.url : undefined;
  return { text: `${id}: ${record.type} in ${record.function || "unknown function"}, seen ${record.count} time(s); ${sha}, ${gate}`, ...(link ? { link } : {}) };
}

const eventLine = (entry: Entry): Line => ({
  text: `${entry.time} ${entry.caseId} ${entry.step} ${entry.event}${entry.detail ? `: ${entry.detail}` : ""}`,
});

function sections(facts: Facts): [string, Line[]][] {
  const needs = facts.needs.map((item) => {
    const line = readyLine(item);
    return { ...line, text: `${item.id}: ${item.record.type} in ${item.record.function || "unknown function"}. Reason: ${item.record.reason ?? "none recorded"}` };
  });
  return [
    ["Ready for you", facts.ready.map(readyLine)],
    ["Needs you", needs],
    ["What went wrong overnight", facts.trouble.map(eventLine)],
    ["Timeline", facts.timeline.map(eventLine)],
  ];
}

const flat = (text: string): string => redactText(text).replace(/\s+/g, " ").trim().slice(0, 500);
const markdownText = (text: string): string => flat(text).replace(/[\\`*_{}[\]<>()#+!|~@]/g, "\\$&");
const htmlText = (text: string): string =>
  flat(text).replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0)};`);

const heading = (facts: Facts): string => `${facts.drill ? "Planned recovery drill: " : ""}Night report ${facts.runId}`;

export function markdown(facts: Facts, intro: string): string {
  const body = sections(facts).map(([name, lines]) => {
    const items = lines.map((line) => `- ${markdownText(line.text)}${line.link ? ` ([pull request](${encodeURI(line.link).replace(/\)/g, "%29")}))` : ""}`);
    return `## ${name}\n\n${items.join("\n") || "Nothing."}`;
  });
  return `# ${heading(facts)}\n\n${markdownText(intro)}\n\n${body.join("\n\n")}\n`;
}

export function html(facts: Facts, intro: string): string {
  const body = sections(facts).map(([name, lines]) => {
    const items = lines.map((line) => `<li>${htmlText(line.text)}${line.link ? ` <a href="${htmlText(line.link)}">pull request</a>` : ""}</li>`);
    return `<h2>${name}</h2>\n${items.length ? `<ul>\n${items.join("\n")}\n</ul>` : "<p>Nothing.</p>"}`;
  });
  const title = htmlText(heading(facts));
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem}li{overflow-wrap:anywhere}</style>
<h1>${title}</h1>
<p>${htmlText(intro)}</p>
${body.join("\n")}
</html>
`;
}

export async function writeReport(setup: ReportSetup): Promise<string> {
  const facts = gatherFacts(setup);
  const intro = await opening(facts, setup);
  mkdirSync(setup.reportsDir, { recursive: true });
  const path = join(setup.reportsDir, `${setup.runId}.md`);
  writeFileSync(path, markdown(facts, intro));
  writeFileSync(join(setup.reportsDir, `${setup.runId}.html`), html(facts, intro));
  return path;
}

/** `npm run report [runId]`: report on the given run, or the latest one. */
async function main(): Promise<void> {
  const { configFrom } = await import("./main.ts");
  const config = configFrom(process.env);
  const runId = process.argv[2] ?? readJson<{ runId: string }>(join(config.stateDir, "run.json"))?.runId;
  if (!runId || !/^[\w-]+$/.test(runId)) throw new Error("no run to report on");
  const useModel = process.env.STEPS !== "stub";
  console.log(await writeReport({ ...config, runId, useModel }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
