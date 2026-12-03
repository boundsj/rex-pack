// Which flag and variable names carry a credential, and masking their values in argv lists and
// free text. Shared by launch advice (src/workers.ts) and every MCP result (src/mcp/format.ts).

export const MASK = "***";

/** A last name word that by itself names a credential: `--token`, `--client-secret`, `GITHUB_TOKEN`. */
const CREDENTIAL_WORDS = new Set([
  "token", "secret", "password", "passwd", "passphrase", "bearer", "credential", "credentials", "cookie", "apikey", "auth", "authorization", "pat",
]);
/** Words that make a trailing `key` a credential: `--api-key`, `AWS_SECRET_ACCESS_KEY`, `--private-key`. */
const KEY_QUALIFIERS = new Set(["api", "access", "private", "secret", "client", "auth", "signing", "encryption", "license", "master", "session"]);
/** Joined spellings: `--accesstoken`, `--apisecret`, `--secretkey`. Plurals such as `tokens` never match. */
const JOINED = /(token|secret|password|passwd|apikey|accesskey|secretkey|privatekey)$/;

/** The lowercase words of a flag or variable name: `--maxTokens` and `MAX_TOKENS` are both [max, tokens]. */
function nameWords(name: string): string[] {
  return name.replace(/^-+/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Whether a flag (`--api-key`) or variable name (`OPENAI_API_KEY`) carries a credential. Judged by
 * its last word, so ordinary settings that merely contain such a word are not: `--max-tokens`,
 * `--author`, `--auth-mode`, `--keyboard`, `--token-limit`.
 */
export function isCredentialName(name: string): boolean {
  const words = nameWords(name);
  const last = words.at(-1);
  if (last === undefined) return false;
  if (CREDENTIAL_WORDS.has(last) || JOINED.test(last)) return true;
  return last === "key" && (words.length === 1 || KEY_QUALIFIERS.has(words.at(-2)!));
}

const FLAG = /^--?[A-Za-z]/;

/** An auth scheme word that a credential value can start with: `--authorization Bearer v` masks `v` too. */
const SCHEME = /^(?:bearer|basic|token|digest)$/i;
/**
 * The one scheme word that is also commonly an auth method name (`--auth basic --password v`), so a
 * credential option after it may be a flag of its own. After `Bearer`, `Token`, or `Digest` the next
 * word is always the credential, even when it looks like an option (`Bearer -dash-bearer-token`).
 */
const METHOD_SCHEME = /^basic$/i;

/** Whether the word after the scheme word `scheme` is a flag of its own rather than its credential. */
function afterScheme(scheme: string, word: string, hasValue: boolean): boolean {
  return METHOD_SCHEME.test(scheme) && separateFlag(word, hasValue);
}

/**
 * Whether `word`, right after an auth scheme word, is a flag of its own rather than the scheme's
 * credential. It uses the same one-or-two-dash flag rule as `FLAG`: a credential option that carries
 * a value of its own (`--password=v`, `-password=v`, or `--password`/`-password` followed by
 * `hasValue`), which is masked in turn, or a single-letter short flag (`-p`) followed by a value.
 * Anything else, including `-dash-token`, a bare `--password`, or a terminal `-x`, is ambiguous and
 * is taken (and masked) as the credential.
 */
function separateFlag(word: string, hasValue: boolean): boolean {
  if (/^-[A-Za-z]$/.test(word)) return hasValue;
  const eq = word.indexOf("=");
  const name = eq > 0 ? word.slice(0, eq) : word;
  return /^--?[A-Za-z][\w.-]*$/.test(name) && isCredentialName(name) && (eq > 0 || hasValue);
}

/**
 * Whether `word`, taken (and masked) as the credential after a scheme word, is also an identifiable
 * credential option that takes the next word as its value: `--password`, `--api-token`, or a
 * one-word `-password`. Its value is masked too, so neither the ambiguous word nor what may be the
 * option's value is ever shown (`--auth Digest --password v`). A multi-word single-dash word such as
 * `-dash-bearer-token` reads as a credential, not an option, so the word after it is kept.
 */
function takesValue(word: string): boolean {
  return (/^--[A-Za-z][\w.-]*$/.test(word) || /^-[A-Za-z]+$/.test(word)) && isCredentialName(word);
}

/**
 * Mask credential values in an argv-style list: `--api-key=v`, `NAME=v`, and the element after a
 * credential flag even when it starts with a dash (`["--password", "-dash-secret"]`). Other flags
 * and their values are kept, so `["--verbose", "--api-key", "v"]` masks only `v`.
 */
export function maskArgs(args: readonly string[]): string[] {
  // Which original positions are masked as a credential's value. Every position is still visited,
  // so a masked value that is itself a credential option (`--auth Bearer --password --token v`)
  // masks its own value in turn instead of being skipped over.
  const masked = new Array<boolean>(args.length).fill(false);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.indexOf("=") > 0) continue;
    const option = masked[i] ? takesValue(arg) : FLAG.test(arg) && isCredentialName(arg);
    if (!option || i + 1 >= args.length) continue;
    masked[i + 1] = true;
    // `--authorization Bearer v`: the scheme word alone is not the credential. After `basic`, a
    // separate credential flag (`--auth basic --password v`) is left for its own visit, which
    // masks its value. Anything else, including a dash-prefixed value (`Bearer -tok`), is masked.
    const scheme = args[i + 1]!;
    if (SCHEME.test(scheme) && i + 2 < args.length && !afterScheme(scheme, args[i + 2]!, i + 3 < args.length)) {
      masked[i + 2] = true;
      if (takesValue(args[i + 2]!) && i + 3 < args.length) masked[i + 3] = true;
    }
  }
  return args.map((arg, i) => {
    if (masked[i]) return MASK;
    const eq = arg.indexOf("=");
    return eq > 0 && isCredentialName(arg.slice(0, eq)) ? `${arg.slice(0, eq)}=${MASK}` : arg;
  });
}

/** A JSON array of strings, as launch advice prints saved args. */
const JSON_STRING_ARRAY = /\[\s*(?:"(?:[^"\\\n]|\\.)*"\s*(?:,\s*"(?:[^"\\\n]|\\.)*"\s*)*)?\]/g;
/** A flag followed by `=` or blanks, where its value starts. A Markdown code span may open right before it. */
const FLAG_AT = /(^|[\s"'`\[,(;&|])(--?[A-Za-z][\w.-]*)(=|[ \t]+)/g;
/** A flag value: quoted (the quotes are kept), or a bare run up to a delimiter. */
const VALUE_AT = /"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"',\]\}]+/y;
/** `NAME=value` environment-style assignments. */
const ENV_PAIR = /(^|[\s"'`\[,(;&|])([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"',\]\}]+)/g;

const masked = (value: string): string => (value[0] === '"' || value[0] === "'" ? `${value[0]}${MASK}${value[0]}` : MASK);

/** Markdown that closes around a value (a code span's backtick, a link's or aside's bracket), then sentence punctuation. */
const CLOSING_MARKUP = /[`)\]]+[.,;:!?]*$/;

/**
 * The length of a bare value without the Markdown that closes around it: `` `--api-key v` ``,
 * `` (`--token=v`) ``, and `` `API_KEY=v`. `` keep their closing markup. A quoted value is whole.
 */
function bareLength(value: string): number {
  if (value[0] === '"' || value[0] === "'") return value.length;
  const closing = CLOSING_MARKUP.exec(value);
  return closing && closing.index > 0 ? closing.index : value.length;
}

/** Mask credential flag values in free text, one flag at a time, never consuming the next flag's name. */
function maskFlagValues(text: string): string {
  let out = "";
  let copied = 0;
  FLAG_AT.lastIndex = 0;
  for (let m = FLAG_AT.exec(text); m; m = FLAG_AT.exec(text)) {
    const [, pre, name] = m;
    const nameEnd = m.index + pre!.length + name!.length;
    if (!isCredentialName(name!)) {
      // Resume right after the name, so a following flag (`--verbose --api-key v`) is still seen.
      FLAG_AT.lastIndex = nameEnd;
      continue;
    }
    const valueStart = m.index + m[0].length;
    VALUE_AT.lastIndex = valueStart;
    const found = VALUE_AT.exec(text)?.[0];
    const value = found?.slice(0, bareLength(found));
    if (value === undefined || value === MASK || value === `"${MASK}"` || value === `'${MASK}'`) {
      FLAG_AT.lastIndex = Math.max(nameEnd, valueStart);
      continue;
    }
    const end = valueStart + value.length;
    // `--authorization Bearer v`: mask the credential after the scheme word as well.
    if (SCHEME.test(value)) {
      const gap = /^[ \t]+/.exec(text.slice(end))?.[0];
      if (gap) {
        VALUE_AT.lastIndex = end + gap.length;
        const next = VALUE_AT.exec(text)?.[0];
        if (next === MASK || next === `"${MASK}"` || next === `'${MASK}'`) {
          // Already masked after its scheme word (`Bearer ***`): nothing left to hide.
          FLAG_AT.lastIndex = end + gap.length + next.length;
          continue;
        }
        const nextEnd = end + gap.length + (next?.length ?? 0);
        // As in maskArgs: only after `basic` can a short flag, or a credential flag with a value of its own, be separate.
        const separate = next !== undefined && afterScheme(value, next, /^[ \t]+[^\s]/.test(text.slice(nextEnd)));
        if (next !== undefined && !separate) {
          out += text.slice(copied, end + gap.length) + masked(next.slice(0, bareLength(next)));
          copied = end + gap.length + bareLength(next);
          // `--auth Digest --password v`: the masked word is also a credential option, so its value goes too.
          const optionGap = takesValue(next) ? /^[ \t]+/.exec(text.slice(copied))?.[0] : undefined;
          if (optionGap) {
            VALUE_AT.lastIndex = copied + optionGap.length;
            const value = VALUE_AT.exec(text)?.[0];
            if (value !== undefined) {
              const valueAt = copied + optionGap.length;
              out += optionGap + masked(value.slice(0, bareLength(value)));
              copied = valueAt + bareLength(value);
              // `--auth Bearer --password --token v`: a masked value that is itself a credential
              // option is scanned again from the blank before it, so its own value is masked too.
              FLAG_AT.lastIndex = takesValue(value) ? valueAt - 1 : copied;
              continue;
            }
          }
          FLAG_AT.lastIndex = copied;
          continue;
        }
      }
    }
    out += text.slice(copied, valueStart) + masked(value);
    copied = end;
    // `--password --token v`: a masked value that is itself a credential option is scanned again
    // from the blank before it, so its own value is masked too rather than skipped.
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
  return maskFlagValues(arrays)
    .replace(ENV_PAIR, (all, pre: string, name: string, value: string) => {
      if (!isCredentialName(name)) return all;
      const keep = bareLength(value);
      return `${pre}${name}=${masked(value.slice(0, keep))}${value.slice(keep)}`;
    });
}
