import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { STEP_NAMES, type Step, type StepName, type Steps } from "./workflow.ts";

/**
 * Placeholder steps: no model calls, no Git, no network. STUB_TRACE_FILE and STUB_FIX_DELAY_MS
 * let the drill see which steps ran and hold the fix step open.
 */
export function stubSteps(env: NodeJS.ProcessEnv = process.env): Steps {
  const stub = (name: StepName): Step => async () => {
    if (env.STUB_TRACE_FILE) appendFileSync(env.STUB_TRACE_FILE, `${name}\n`);
    if (name === "fix") await sleep(Number(env.STUB_FIX_DELAY_MS ?? 0));
    return { stub: true, step: name };
  };
  return Object.fromEntries(STEP_NAMES.map((name) => [name, stub(name)])) as Steps;
}
