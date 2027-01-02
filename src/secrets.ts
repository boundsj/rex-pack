import { singleLine, stripTerminalEscapes } from "./ui/format.ts";

const MASK = "***";

const words = (list: string) => new Set(list.split(" "));
const CREDENTIAL_WORDS = words(
  "token secret password passwd passphrase bearer credential credentials cookie apikey auth authorization pat",
);
const KEY_QUALIFIERS = words("api access private secret client auth signing encryption license master session");
const JOINED = /(token|secret|password|passwd|apikey|accesskey|secretkey|privatekey)$/;

/** Judged by the last word of the name (`--maxTokens` is [max, tokens]), so `--max-tokens` and `--auth-mode` are not. */
export function isCredentialName(name: string): boolean {
  const parts = name
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const named = parts.filter(Boolean);
  const last = named.at(-1);
  if (last === undefined) return false;
  if (CREDENTIAL_WORDS.has(last) || JOINED.test(last)) return true;
  return last === "key" && (named.length === 1 || KEY_QUALIFIERS.has(named.at(-2)!));
}

const FLAG = /^--?[A-Za-z]/;
/** An auth scheme word that a credential value can start with: `--authorization Bearer v` masks `v` too. */
const SCHEME = /^(?:bearer|basic|token|digest)$/i;

/** After `basic` only, a short flag or a credential flag with its own value is separate from the credential. */
function afterScheme(scheme: string, word: string, hasValue: boolean): boolean {
  if (!/^basic$/i.test(scheme)) return false;
  if (/^-[A-Za-z]$/.test(word)) return hasValue;
  const eq = word.indexOf("=");
  const name = eq > 0 ? word.slice(0, eq) : word;
  return /^--?[A-Za-z][\w.-]*$/.test(name) && isCredentialName(name) && (eq > 0 || hasValue);
}

const takesValue = (word: string): boolean =>
  (/^--[A-Za-z][\w.-]*$/.test(word) || /^-[A-Za-z]+$/.test(word)) && isCredentialName(word);

/** Mask credential values in an argv list: `--api-key=v`, `NAME=v`, and the element after a credential flag. */
export function maskArgs(args: readonly string[]): string[] {
  // Every position is visited, so a masked value that is itself a credential option masks its own value.
  const masked = new Array<boolean>(args.length).fill(false);
  for (let i = 0; i + 1 < args.length; i++) {
    const arg = args[i]!;
    if (arg.indexOf("=") > 0 || !(masked[i] ? takesValue(arg) : FLAG.test(arg) && isCredentialName(arg))) continue;
    masked[i + 1] = true;
    if (
      SCHEME.test(args[i + 1]!) &&
      i + 2 < args.length &&
      !afterScheme(args[i + 1]!, args[i + 2]!, i + 3 < args.length)
    ) {
      masked[i + 2] = true;
      if (takesValue(args[i + 2]!) && i + 3 < args.length) masked[i + 3] = true;
    }
  }
  return args.map((arg, i) => {
    const eq = arg.indexOf("=");
    if (masked[i]) return MASK;
    return eq > 0 && isCredentialName(arg.slice(0, eq)) ? `${arg.slice(0, eq)}=${MASK}` : arg;
  });
}

const DQ = String.raw`"(?:[^"\\\n]|\\.)*"`;
const VALUE = String.raw`${DQ}|'[^'\n]*'|[^\s"',\]}]+`;
const BEFORE = String.raw`(^|[\s"'\x60[,(;&|])`;
const JSON_STRING_ARRAY = new RegExp(String.raw`\[\s*(?:${DQ}\s*(?:,\s*${DQ}\s*)*)?\]`, "g");
const FLAG_AT = new RegExp(String.raw`${BEFORE}(--?[A-Za-z][\w.-]*)(=|[ \t]+)`, "g");
const VALUE_AT = new RegExp(VALUE, "y");
const ENV_PAIR = new RegExp(`${BEFORE}([A-Za-z_][A-Za-z0-9_]*)=(${VALUE})`, "g");

const quoted = (value: string) => value[0] === '"' || value[0] === "'";
const masked = (value: string): string => (quoted(value) ? `${value[0]}${MASK}${value[0]}` : MASK);
const isMasked = (value: string | undefined) => value !== undefined && masked(value) === value && value.includes(MASK);
/** A bare value's length without the Markdown closing around it (`` `--api-key v` ``, `` (`--token=v`). ``). */
const bareLength = (value: string): number => {
  const closing = quoted(value) ? null : /[`)\]]+[.,;:!?]*$/.exec(value);
  return closing && closing.index > 0 ? closing.index : value.length;
};
const valueAt = (text: string, at: number): string | undefined => {
  VALUE_AT.lastIndex = at;
  return VALUE_AT.exec(text)?.[0];
};

/** Mask credential flag values in free text, one flag at a time, never consuming the next flag's name. */
function maskFlagValues(text: string): string {
  let out = "";
  let copied = 0;
  const maskAt = (at: number, value: string) => {
    out += text.slice(copied, at) + masked(value.slice(0, bareLength(value)));
    copied = at + bareLength(value);
  };
  FLAG_AT.lastIndex = 0;
  for (let m = FLAG_AT.exec(text); m; m = FLAG_AT.exec(text)) {
    const nameEnd = m.index + m[1]!.length + m[2]!.length;
    const valueStart = m.index + m[0].length;
    const found = isCredentialName(m[2]!) ? valueAt(text, valueStart) : undefined;
    const value = found?.slice(0, bareLength(found));
    if (value === undefined || isMasked(value)) {
      FLAG_AT.lastIndex = Math.max(nameEnd, isCredentialName(m[2]!) ? valueStart : nameEnd);
      continue;
    }
    const end = valueStart + value.length;
    const gap = SCHEME.test(value) ? /^[ \t]+/.exec(text.slice(end))?.[0] : undefined;
    const next = gap ? valueAt(text, end + gap.length) : undefined;
    if (gap && isMasked(next)) {
      FLAG_AT.lastIndex = end + gap.length + next!.length;
      continue;
    }
    const nextEnd = end + (gap?.length ?? 0) + (next?.length ?? 0);
    if (gap && next !== undefined && !afterScheme(value, next, /^[ \t]+[^\s]/.test(text.slice(nextEnd)))) {
      maskAt(end + gap.length, next);
      const optionGap = takesValue(next) ? /^[ \t]+/.exec(text.slice(copied))?.[0] : undefined;
      const option = optionGap ? valueAt(text, copied + optionGap.length) : undefined;
      if (optionGap && option !== undefined) {
        const at = copied + optionGap.length;
        maskAt(at, option);
        FLAG_AT.lastIndex = takesValue(option) ? at - 1 : copied;
      } else FLAG_AT.lastIndex = copied;
      continue;
    }
    out += text.slice(copied, valueStart) + masked(value);
    copied = end;
    FLAG_AT.lastIndex = takesValue(value) && /[ \t]/.test(text[valueStart - 1]!) ? valueStart - 1 : copied;
  }
  return out + text.slice(copied);
}

/** Mask credential-bearing argv arrays, flag/value pairs (quoted or not), and NAME=value pairs in free text. */
export function maskArgText(text: string): string {
  const arrays = text.replace(JSON_STRING_ARRAY, (all) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(all);
    } catch {
      return all;
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return all;
    const out = maskArgs(parsed);
    return out.some((item, i) => item !== parsed[i]) ? JSON.stringify(out) : all;
  });
  return maskFlagValues(arrays).replace(ENV_PAIR, (all, pre: string, name: string, value: string) => {
    const keep = bareLength(value);
    return isCredentialName(name) ? `${pre}${name}=${masked(value.slice(0, keep))}${value.slice(keep)}` : all;
  });
}

const KEY = String.raw`\b((?:[A-Za-z0-9]+[_.-])*(?:token|secret|password|passwd|api[_-]?key|apikey|access[_-]?key|auth))\b(["']?)(\s*[=:]\s*)`;
const bareSecret = (markdown: boolean) =>
  [
    new RegExp(String.raw`${KEY}(["']?)(?!\*\*\*)[^\s"'&,;}${markdown ? "\\x60" : ""}]+`, "gi"),
    `$1$2$3$4${MASK}`,
  ] as const;
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@?#]+@/gi, `$1${MASK}@`],
  [/\b((?:Proxy-)?Authorization)(\s*:\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  [/\b((?:Set-)?Cookie)(\s*:\s*)[^\r\n]*/gi, `$1$2${MASK}`],
  [/\b(X-API-Key|X-Auth-Token|Api-Key)(\s*:\s*)[^\s,;]+/gi, `$1$2${MASK}`],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${MASK}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, MASK],
  [/\b(?:sk|pk)[-_][A-Za-z0-9_-]{8,}/g, MASK],
  // "API key" as prose: only a long value with a digit is a key, so "API key: run login" stays readable.
  [/\b(API key)(\s*[=:]\s*|\s+)(["']?)(?=[^\s"']*\d)[A-Za-z0-9._~+/=-]{12,}/gi, `$1$2$3${MASK}`],
  [new RegExp(String.raw`${KEY}"(?!\*\*\*")(?:[^"\\\r\n]|\\.)*"`, "gi"), `$1$2$3"${MASK}"`],
  [new RegExp(String.raw`${KEY}'(?!\*\*\*')[^'\r\n]*'`, "gi"), `$1$2$3'${MASK}'`],
];
const PATTERNS = { plain: [...SECRET_PATTERNS, bareSecret(false)], markdown: [...SECRET_PATTERNS, bareSecret(true)] };

/** PROTOCOL: a `)` or `]` ends a URL only before closing punctuation then a blank, `[`, `(` (after `]`), or the end. */
const URL_END = String.raw`(?:\)(?=[)\]}>.,;:!?*_\x60]*(?:[\s\[]|$))|\](?=[)\]}>.,;:!?*_\x60]*(?:[\s\[(]|$)))`;
const SCHEME_USER = String.raw`\b((?:https?|ssh):\/\/)(?:[^\s'"<>/?#]*@)?`;
const EMBEDDED_URL = new RegExp(
  String.raw`${SCHEME_USER}((?:(?!${URL_END})[^\s'"<>?#])*)((?:[?#](?:(?!${URL_END})[^\s'"<>])*)?)`,
  "gi",
);
const WHOLE_URL = new RegExp(String.raw`^${SCHEME_USER.slice(2)}([^?#]*)([\s\S]*)$`, "i");

/** Where a Markdown link destination ends: its closing `)` (balanced, `\)` escaped), or a blank or quote. */
function destinationEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (/[\s'"<>]/.test(c)) return i;
    if (c === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1]!)) i++;
    else if (c === "(") depth++;
    else if (c === ")" && depth-- === 0) return i;
  }
  return text.length;
}

/** Keep scheme, host and path of every embedded URL; in Markdown also a plain anchor and closing punctuation. */
function redactUrls(text: string, markdown: boolean): string {
  let out = "";
  let copied = 0;
  EMBEDDED_URL.lastIndex = 0;
  for (let m = EMBEDDED_URL.exec(text); m; m = EMBEDDED_URL.exec(text)) {
    let end = m.index + m[0].length;
    let [scheme, hostPath, tail] = [m[1]!, m[2]!, m[3]!];
    if (text.slice(Math.max(0, m.index - 2), m.index) === "](") {
      end = destinationEnd(text, m.index);
      const whole = WHOLE_URL.exec(text.slice(m.index, end));
      if (whole) [scheme, hostPath, tail] = [whole[1]!, whole[2]!, whole[3]!];
    }
    const trailer = /[)\]}>.,;:!?*_`]*$/.exec(tail)![0];
    const core = tail.slice(0, tail.length - trailer.length);
    const kept = markdown ? (/^#[\w.~/-]*$/.test(core) ? core : "") + trailer : "";
    out += text.slice(copied, m.index) + scheme + hostPath + kept;
    copied = end;
    EMBEDDED_URL.lastIndex = Math.max(end, m.index + 1);
  }
  return out + text.slice(copied);
}

/** Canonical base64 of a printable `user:password` pair, however short (`ZGVtbzph` is `demo:a`). */
function decodesToPair(value: string): boolean {
  if (value.length < 4 || value.length % 4 !== 0) return false;
  const bytes = Buffer.from(value, "base64");
  const decoded = bytes.toString("utf8");
  return bytes.toString("base64") === value && decoded.includes(":") && !/[\x00-\x1f\x7f\uFFFD]/.test(decoded);
}

/** `Basic` before base64-shaped credentials rather than a word: "Basic checks passed." stays prose. */
const looksEncoded = (value: string): boolean =>
  (value.length >= 8 && (/[0-9+/=]/.test(value) || (value.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2)) ||
  decodesToPair(value);

function redact(text: string, markdown: boolean): string {
  let out = redactUrls(stripTerminalEscapes(text), markdown);
  for (const [pattern, replacement] of PATTERNS[markdown ? "markdown" : "plain"])
    out = out.replace(pattern, replacement);
  return out.replace(/\bBasic(\s+)([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=])/gi, (all, gap: string, value: string) =>
    looksEncoded(value) ? `Basic${gap}${MASK}` : all,
  );
}

/** Strip terminal escapes, drop URL credentials, queries and fragments, and mask credential-shaped text. */
export const redactSecrets = (text: string): string => redact(text, false);

/** redactSecrets for Markdown: a URL keeps its closing punctuation and a plain in-page anchor. */
export const redactMarkdownSecrets = (text: string): string => redact(text, true);

/**
 * INVARIANT: escapes go first, or a color prefix hides a quoted secret from later passes; flag values
 * are masked before the generic `Bearer` rule, which would hide the option name the flag matcher needs.
 */
export function sanitizeText(text: string): string {
  return redactMarkdownSecrets(maskArgText(stripTerminalEscapes(text)));
}

const LABEL_ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x9b[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
const SECRET_SHAPED = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  /(?:^|[^A-Za-z0-9])(?:sk-|sk_|pk-|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{8}|eyJ)/,
  /[A-Za-z0-9]{20,}/,
];
const PATH_SHAPED = [/:\/\//, /^www\./i, /^[~.]{0,2}[\\/]/, /^[a-z]:[\\/]/i, /\w[\\/]\w+[\\/]\w/];
const clean = (text: string) =>
  singleLine(text.replace(LABEL_ESCAPES, "").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u061c]/g, ""));
const limit = (text: string) => Array.from(text).slice(0, 40).join("").trimEnd();
const shaped = (text: string, patterns: RegExp[]) => patterns.some((pattern) => pattern.test(text));

/** Provider text for display (single line, no ANSI/control/bidi, at most 40 chars); null when secret- or path-shaped. */
export function safeLabel(text: unknown): string | null {
  const label = typeof text === "string" ? clean(text) : "";
  return label === "" || shaped(label, SECRET_SHAPED) || shaped(label, PATH_SHAPED) ? null : limit(label) || null;
}

/** Project config-owned names and models for display: never throws, never leaks secret-shaped text. */
export function sanitizeConfigText(text: string): string {
  const label = clean(typeof text === "string" ? text : "");
  return shaped(label, SECRET_SHAPED) ? "[redacted]" : limit(label);
}
