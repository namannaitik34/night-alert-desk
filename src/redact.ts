const MASK = "[redacted]";
const SECRET_NAME = /token|secret|passw(or)?d|api[_-]?key|authorization|cookie|private[_-]?key/i;

const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(Bearer|Basic)\s+[\w.+/=-]{8,}/gi,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  /\b(sk|pk|rk)[-_][\w-]{8,}/g,
  /\b(ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs])[-_][\w-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{32,}\b/g,
];

// name=value, name: value and "name":"value"
const ASSIGNMENT = /((?:token|secret|password|passwd|api[_-]?key|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi;

export function redactText(text: string): string {
  const masked = PATTERNS.reduce((result, pattern) => result.replace(pattern, MASK), text);
  return masked.replace(ASSIGNMENT, `$1${MASK}`);
}

/** Redact every string in a JSON value, and whole values stored under secret-looking names. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redactText(key), SECRET_NAME.test(key) ? MASK : redactValue(item)]),
  );
}
