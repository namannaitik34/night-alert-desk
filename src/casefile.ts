import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./files.ts";

export interface Investigation {
  cause: string;
  file: string;
  functionName: string;
  triggerInput: unknown;
  expectedBehaviour: string;
}

export interface Counts {
  tests: number;
  pass: number;
  fail: number;
}

/**
 * The facts our code established about a case. Steps reuse them after a restart and reports are
 * written from them. Checkpoint outputs are redacted, which would also mask commit SHAs.
 */
export interface CaseFile {
  investigation?: Investigation;
  reproduce?: { sha: string; test: string; before: Counts };
  fixAttempts?: number;
  lastFailure?: string;
  fix?: { sha: string; after: Counts };
  repairUsed?: boolean;
  pr?: { number: number; url: string };
  gate?: { sha: string; conclusion: string; url: string };
  published?: { sha: string };
}

export const casePath = (stateDir: string, caseId: string): string => join(stateDir, "cases", `${caseId}.json`);

export const readCaseFile = (stateDir: string, caseId: string): CaseFile =>
  readJson<CaseFile>(casePath(stateDir, caseId)) ?? {};

export function updateCaseFile(stateDir: string, caseId: string, change: Partial<CaseFile>): CaseFile {
  const next = { ...readCaseFile(stateDir, caseId), ...change };
  writeJsonAtomic(casePath(stateDir, caseId), next);
  return next;
}
