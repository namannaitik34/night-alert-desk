import { join } from "node:path";
import * as omega from "@future-agi/omega-core";
import type { CaseRecord } from "./cases.ts";
import { readJson, writeJsonAtomic } from "./files.ts";
import type { Journal } from "./journal.ts";
import { redactText, redactValue } from "./redact.ts";

export const STEP_NAMES = ["investigate", "reproduce", "fix", "gate", "publish"] as const;
export type StepName = (typeof STEP_NAMES)[number];
export type StepOutput = omega.JsonObject;
export type Step = (record: CaseRecord, previous: Readonly<Record<string, StepOutput>>) => Promise<StepOutput>;
export type Steps = Record<StepName, Step>;

export interface CaseResult {
  status: "done" | "needs_you" | "stopped";
  reason?: string;
}

/** Thrown by a step that cannot go on in this run. The case stays open and the step runs again later. */
export class PauseError extends Error {
  override name = "PauseError";
}

interface Saved {
  checkpoint?: omega.AgentWorkflowCheckpoint;
  outputs: Record<string, StepOutput>;
  failure?: string;
  /** Never written: after a pause the last good checkpoint is what stays on disk. */
  paused?: boolean;
}

export interface CaseContext {
  record: CaseRecord;
  steps: Steps;
  stateDir: string;
  journal: Journal;
  /** Stop after the step in progress; the case can be resumed later. */
  drain?: AbortSignal;
}

export const checkpointPath = (stateDir: string, caseId: string): string => join(stateDir, `${caseId}.checkpoint.json`);

function stepTool(name: StepName, context: CaseContext, saved: Saved): omega.ToolDefinition {
  const { record, journal } = context;
  return omega.defineTool({
    name,
    description: `${name} step`,
    inputSchema: { type: "object" },
    execute: async () => {
      journal.record(record.id, name, "started");
      try {
        const output = await context.steps[name](record, saved.outputs);
        saved.outputs[name] = redactValue(output) as StepOutput;
        return output;
      } catch (error) {
        if (error instanceof PauseError) {
          saved.paused = true;
          journal.record(record.id, name, "waiting", error.message);
          throw error;
        }
        saved.failure = redactText(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        journal.record(record.id, name, "failed", saved.failure);
        throw error;
      }
    },
  });
}

/** Save the checkpoint, then report the steps it newly records as finished. */
function checkpointWriter(context: CaseContext, saved: Saved): (checkpoint: omega.AgentWorkflowCheckpoint) => void {
  return (checkpoint) => {
    if (saved.paused) return;
    const before = new Set(saved.checkpoint?.completedNodeIds);
    saved.checkpoint = checkpoint;
    writeJsonAtomic(checkpointPath(context.stateDir, context.record.id), saved);
    for (const step of STEP_NAMES) {
      if (checkpoint.completedNodeIds.includes(step) && !before.has(step)) {
        context.journal.record(context.record.id, step, "finished");
      }
    }
  };
}

/** A result already decided by the saved checkpoint, so nothing needs to run. */
function settled(saved: Saved): CaseResult | undefined {
  // Resuming a failed checkpoint would run the failed step again, so it is final.
  if (saved.checkpoint?.phase === "failed") return { status: "needs_you", reason: saved.failure ?? "a step failed" };
  if (saved.checkpoint?.completedNodeIds.includes("publish")) return { status: "done" };
  return undefined;
}

function toResult(run: omega.AgentWorkflowRunOutput, saved: Saved): CaseResult {
  if (run.status === "succeeded") return { status: "done" };
  if (saved.paused || run.status === "waiting") return { status: "stopped" };
  const error = run.steps.find((step) => step.status === "failed")?.error;
  return { status: "needs_you", reason: saved.failure ?? redactText(error ?? `workflow ${run.status}`) };
}

async function execute(context: CaseContext, saved: Saved): Promise<omega.AgentWorkflowRunOutput> {
  const tools = STEP_NAMES.map((name) => stepTool(name, context, saved));
  const { workflow } = omega.defineWorkflow({
    id: "night-alert-case",
    name: "night-alert-case",
    steps: tools.map((tool) => omega.toolStep(tool.name, tool)),
  });
  const runtime = new omega.OmegaRuntime();
  for (const tool of tools) runtime.tools.register(tool);
  // No tool journal: it would refuse to retry a step that was interrupted by a crash.
  const runner = new omega.AgentWorkflowRunner({ runtime, journal: false, onCheckpoint: checkpointWriter(context, saved) });
  const input: omega.AgentWorkflowRunInput = { input: { caseId: context.record.id }, drain: context.drain };
  const { checkpoint } = saved;
  return checkpoint ? runner.resume(workflow, input, { checkpoint }) : runner.run(workflow, input);
}

/** Run a case, or resume it from its checkpoint. Finished steps are not repeated. */
export async function runCase(context: CaseContext): Promise<CaseResult> {
  const saved = readJson<Saved>(checkpointPath(context.stateDir, context.record.id)) ?? { outputs: {} };
  const known = settled(saved);
  if (known) return known;
  if (saved.checkpoint) context.journal.record(context.record.id, "workflow", "resumed");
  return toResult(await execute(context, saved), saved);
}
