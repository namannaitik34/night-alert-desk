import { setTimeout as delay } from "node:timers/promises";
import { PauseError } from "./workflow.ts";

export interface Clock {
  now(): number;
  /** Resolves early, without error, when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: async (ms, signal) => {
    try {
      await delay(ms, undefined, signal ? { signal } : {});
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  },
};

/** A failure that may pass on its own: a dropped connection, a timeout, a 5xx. */
export class TransientError extends Error {}

/** claude or tirion reports a usage or rate limit. */
export class LimitError extends Error {}

const NETWORK_WINDOW_MS = 10 * 60_000;
const LIMIT_WAIT_MS = 10 * 60_000;

const CONNECTION =
  /could ?n[o']t resolve|could not read from remote|connection (error|reset|refused|timed out|closed)|connect(ion)? ?timeout|timed out|i\/o timeout|TLS handshake|unexpected EOF|temporary failure|network (error|is unreachable)|unreachable|failed to connect|error connecting|dial tcp|hung up|socket hang up|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|wsarecv|wsasend|connectex|forcibly closed|failed to respond|was aborted by the software|\b(HTTP|error:?) ?50[0234]\b/i;
const LIMIT = /usage limit|rate[ _-]?limit|hit your (\w+ )?limit|limit reached|too many requests|\b429\b|overloaded|out of quota|quota exceeded/i;

export const isConnectionError = (text: string): boolean => CONNECTION.test(text);
export const isLimit = (text: string): boolean => LIMIT.test(text);

export interface RetryContext {
  clock: Clock;
  note(event: "retrying" | "waiting" | "unconfirmed", detail: string): void;
}

/** Retry transient failures with backoff for at least ten minutes before giving up. */
export async function withNetworkRetry<T>(context: RetryContext, what: string, operation: () => Promise<T>): Promise<T> {
  let firstFailure: number | undefined;
  for (let wait = 2000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof TransientError)) throw error;
      firstFailure ??= context.clock.now();
      if (context.clock.now() - firstFailure >= NETWORK_WINDOW_MS) {
        throw new Error(`${what} still failing after 10 minutes: ${error.message}`);
      }
      context.note("retrying", `${what} in ${wait / 1000}s: ${error.message.slice(0, 300)}`);
      await context.clock.sleep(wait);
    }
  }
}

export interface LimitContext extends RetryContext {
  stop: AbortSignal;
  deadline: number;
}

/** On a usage limit wait ten minutes and try again; at the run deadline leave the case open. */
export async function withLimitWait<T>(context: LimitContext, operation: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof LimitError)) throw error;
      context.note("waiting", `usage limit, next try in 10 minutes: ${error.message.slice(0, 300)}`);
      await context.clock.sleep(LIMIT_WAIT_MS, context.stop);
      if (context.stop.aborted || context.clock.now() >= context.deadline) {
        throw new PauseError("the run ended while waiting for a usage limit");
      }
    }
  }
}
