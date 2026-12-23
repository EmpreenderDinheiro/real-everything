/**
 * Output hygiene. Reports carry facts about software, never its secrets, and only short excerpts of its text.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // Each of these consumes the whole run it starts in, so hostile input stays linear.
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_\w{20,}/g,
  /(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9])AIza[\w-]{30,}/g,
  /(?<![A-Za-z0-9])ya29\.[\w-]{20,}/g,
  /(?<![A-Za-z0-9])phc_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g,
];
/** Key prefixes that are also ordinary words: `sk` is the Slovak locale and starts OpenSSL's stack functions. */
const PREFIXED_KEY = /(?<![A-Za-z0-9])(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g;
/**
 * With a user name before a colon, the password may hold any character; otherwise `?` and `#` end the host.
 * A colon with only a port behind it is a host.
 */
const URL_CREDENTIALS = /:\/\/(?![^\s/?#"`<>:@]*:\d{1,5}[?#`])(?:[^\s/?#"`<>:@]*:[^\s/"<>]*|[^\s/?#"`<>]*)@/g;
const SECRET_NAME = "(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|passwd|authorization|credentials?)";
/** Groups: name and separator, opening quote, scheme, value. */
const SECRET_ASSIGNMENT = new RegExp(`(${SECRET_NAME}["']?\\s{0,8}[:=]\\s{0,8})(["'\`]?)((?:(?:bearer|basic)\\s{1,8})?)(?!\\s|\\[redacted\\])([^\\s"'&,;]{8,})`, "gi");

export const REDACTED = "[redacted]";

/**
 * Random keys hold several digits, or switch between cases inside one part. Names made of words do neither, and
 * OpenSSL's `sk_X509_NAME_free` keeps each part in one case.
 */
function isPrefixedKey(text: string): boolean {
  if (/^..[-_](?:live|test|proj|ant)[-_]/.test(text) || (text.match(/\d/g)?.length ?? 0) >= 5) return true;
  return text.split(/[-_]/).some((part) => (part.length >= 5 && /[a-z]/.test(part) && /[A-Z]/.test(part)) || (part.length >= 12 && /\d/.test(part) && /[A-Za-z]/.test(part)));
}

/** `token:refresh-all` names something; a secret written that way mixes digits or cases into its letters. */
function looksRandom(value: string): boolean {
  const digits = value.match(/\d/g)?.length ?? 0;
  if (digits >= (value.length >= 20 ? 2 : 4) && /[A-Za-z]/.test(value)) return true;
  return value.split(/[-_.:/]/).some((part) => {
    if (part.length < 8 || !/[A-Za-z]/.test(part)) return false;
    if (part.length < 12) return /\d\D*\d/.test(part);
    // Words joined in camel case change case about once in six or more letters.
    return /\d/.test(part) || (part.match(/[a-z][A-Z]/g)?.length ?? 0) * 6 >= part.length;
  });
}

function redactAssignment(match: string, name: string, quote: string, scheme: string, value: string): string {
  // The settings of fetch() are the one well-known value that is not a secret.
  if (/^credentials/i.test(name) && value === "same-origin") return match;
  if (quote === "" && scheme === "") {
    // Code that computes the value.
    if (/^[A-Za-z_$.]{1,80}\(/.test(value)) return match;
    // A colon with no space or quote is also how names are built, so there the value must look like a secret.
    if (/[A-Za-z_-]:$/.test(name) && !looksRandom(value)) return match;
  }
  return `${name}${quote}${scheme}${REDACTED}`;
}

/** Tokens of two or three dotted parts. Found by hand, because a pattern for them backtracks over long runs. */
function redactJwt(run: string): string {
  const parts = run.split(".");
  const result: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as string;
    const start = part.search(/(?<![A-Za-z0-9])eyJ/);
    if (start < 0 || part.length - start < 11 || (parts[index + 1]?.length ?? 0) < 8) {
      result.push(part);
      continue;
    }
    result.push(part.slice(0, start) + REDACTED);
    index += 2;
  }
  return result.join(".");
}

export function redact(text: string): string {
  let result = text.includes("eyJ") ? text.replace(/[\w.-]+/g, (run) => (run.includes("eyJ") ? redactJwt(run) : run)) : text;
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, REDACTED);
  result = result.replace(PREFIXED_KEY, (key) => (isPrefixedKey(key) ? REDACTED : key));
  return result.replace(URL_CREDENTIALS, `://${REDACTED}@`).replace(SECRET_ASSIGNMENT, redactAssignment);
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
