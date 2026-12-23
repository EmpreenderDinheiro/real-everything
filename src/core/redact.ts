/**
 * Output hygiene. Reports carry facts about software, never its secrets, and only short excerpts of its text.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // The lookbehinds start each match only at the front of a run, which keeps hostile input linear.
  /(?<![\w-])eyJ[\w-]{8,4096}\.[\w-]{8,8192}(?:\.[\w-]{0,2048})?/g,
  /(?<![\w-])(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g,
  /(?<!\w)gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<!\w)github_pat_\w{20,}/g,
  /(?<![\w-])xox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /(?<!\w)(?:AKIA|ASIA)[A-Z0-9]{16}(?!\w)/g,
  /(?<![\w-])AIza[\w-]{30,}/g,
  /(?<![\w-])ya29\.[\w-]{20,}/g,
  /(?<!\w)phc_[A-Za-z0-9]{20,}/g,
  /(?<!\w)npm_[A-Za-z0-9]{30,}/g,
];
const URL_CREDENTIALS = /:\/\/[^\s/@:]{0,256}:?[^\s/@]{0,512}@/g;
const SECRET_NAME = "(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|passwd|authorization|credentials?)";
const SECRET_ASSIGNMENT = new RegExp(`(${SECRET_NAME}["']?\\s{0,8}[:=]\\s{0,8}["']?(?:(?:bearer|basic)\\s{1,8})?)(?!\\s|\\[redacted\\])[^\\s"'&,;]{8,}`, "gi");

export const REDACTED = "[redacted]";

export function redact(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, REDACTED);
  return result.replace(URL_CREDENTIALS, `://${REDACTED}@`).replace(SECRET_ASSIGNMENT, `$1${REDACTED}`);
}

/** Bare keys have no recognisable prefix; long unbroken high-entropy runs are treated as secrets. */
export function looksLikeSecret(text: string): boolean {
  if (redact(text) !== text) return true;
  if (!/^[A-Za-z0-9+/_=-]{24,}$/.test(text)) return false;
  if (!/\d/.test(text) || !/[A-Za-z]/.test(text)) return false;
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) entropy -= (count / text.length) * Math.log2(count / text.length);
  return entropy >= 3.6 && !/^[a-z]+(?:[-_/][a-z0-9]+)+$/i.test(text);
}

export function excerpt(text: string, max = 80): string {
  const clean = redact(text).replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** Applied to every value that leaves the toolkit, as a second line of defence behind the individual operations. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactDeep(item)]));
  }
  return value;
}
