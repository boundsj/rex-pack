/**
 * Playbook front matter: a small, strict subset of YAML syntax (no imports, no dependencies).
 *
 * Every plain scalar, key or value, is a string: `true`, `3`, `null`, and `~` are text. Maps are
 * created with a null prototype, and `__proto__`, `constructor`, and `prototype` are rejected as
 * keys, so a key can never reach Object.prototype. Anything outside the subset is an error.
 */

export type FrontMap = { [key: string]: FrontValue };
export type FrontValue = string | null | FrontMap;

export class FrontMatterError extends Error {}

const MAX_DEPTH = 3; // roles > ROLE > FIELD
const KEY = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const QUOTE_FIRST = new Set(["&", "*", "!", "%", "@", "`", "?", ",", "]", "}"]);
const FENCE = /^---[ \t]*$/;

const newMap = (): FrontMap => Object.create(null) as FrontMap;

function fail(line: number, message: string): never {
  throw new FrontMatterError(`line ${line}: ${message}`);
}

/** Split a Markdown file into playbook front matter and body. Throws FrontMatterError. */
export function parseFrontMatter(text: string): { data: FrontMap; body: string } {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (!FENCE.test(lines[0] ?? "")) {
    throw new FrontMatterError("missing front matter: start the file with a line of three dashes (---)");
  }
  let close = -1;
  for (let i = 1; i < lines.length; i++) {
    if (FENCE.test(lines[i] ?? "")) {
      close = i;
      break;
    }
  }
  if (close < 0) throw new FrontMatterError("front matter has no closing --- line");

  const root = newMap();
  type Frame = { indent: number; depth: number; map: FrontMap };
  const stack: Frame[] = [{ indent: 0, depth: 1, map: root }];
  let open: { key: string; map: FrontMap; indent: number } | null = null;

  for (let idx = 1; idx < close; idx++) {
    const line = lines[idx] ?? "";
    const n = idx + 1;
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^ *\t/.test(line)) fail(n, "indent with spaces, not tabs");
    const indent = (/^ */.exec(line) ?? [""])[0].length;
    const rest = line.slice(indent).trimEnd();
    if (/^-(\s|$)/.test(rest) || rest.startsWith("[")) {
      fail(n, "lists (- item or [ ]) aren't supported in playbook front matter");
    }

    if (open) {
      if (indent > open.indent) {
        const parent = stack[stack.length - 1] as Frame;
        if (parent.depth + 1 > MAX_DEPTH) {
          fail(n, "nested too deeply (front matter goes at most roles, role, field)");
        }
        const child = newMap();
        open.map[open.key] = child;
        stack.push({ indent, depth: parent.depth + 1, map: child });
      }
      open = null;
    }
    while (stack.length > 1 && indent < (stack[stack.length - 1] as Frame).indent) stack.pop();
    const top = stack[stack.length - 1] as Frame;
    if (indent !== top.indent) fail(n, "indentation doesn't line up with the lines above");

    const colon = rest.indexOf(":");
    const key = colon < 0 ? "" : rest.slice(0, colon);
    const after = colon < 0 ? "" : rest.slice(colon + 1);
    if (colon < 0 || !KEY.test(key) || (after !== "" && !after.startsWith(" "))) {
      fail(n, 'expected "key: value"');
    }
    if (RESERVED.has(key)) fail(n, `"${key}" can't be used as a key`);
    if (key in top.map) fail(n, `"${key}" is set twice`);

    const value = after.replace(/^ +/, "");
    if (value.startsWith("\t")) fail(n, "use spaces, not a tab, after the colon");
    if (value === "" || value.startsWith("#")) {
      top.map[key] = null;
      open = { key, map: top.map, indent };
    } else if (value.startsWith("{")) {
      if (top.depth + 1 > MAX_DEPTH) {
        fail(n, "nested too deeply (front matter goes at most roles, role, field)");
      }
      top.map[key] = parseInlineMap(value, n);
    } else if (value.startsWith('"') || value.startsWith("'")) {
      const q = scanQuoted(value, 0, n);
      afterQuote(value, q.end, n);
      top.map[key] = q.text;
    } else {
      top.map[key] = plainValue(value, n);
    }
  }

  return { data: root, body: lines.slice(close + 1).join("\n") };
}

/** A plain block value: text up to the first " #", trimmed, checked against the plain rules. */
function plainValue(value: string, n: number): string {
  const hash = value.search(/[ \t]#/);
  const text = (hash < 0 ? value : value.slice(0, hash)).trim();
  const first = text.charAt(0);
  if (first === "[" || /^-(\s|$)/.test(text)) {
    fail(n, "lists (- item or [ ]) aren't supported in playbook front matter");
  }
  if (first === "|" || first === ">") {
    fail(n, "multi-line text (| or >) isn't supported; keep the value on one line");
  }
  if (QUOTE_FIRST.has(first)) fail(n, `quote a value that starts with "${first}"`);
  if (/:[ \t]|:$/.test(text)) fail(n, 'quote a value that contains ": " or ends with ":"');
  return text;
}

/** Read a quoted string starting at s[start] (a quote character). */
function scanQuoted(s: string, start: number, n: number): { text: string; end: number } {
  const q = s.charAt(start);
  if (q === '"') {
    let j = start + 1;
    for (; j < s.length; j++) {
      const c = s.charAt(j);
      if (c === "\\") j++;
      else if (c === '"') break;
    }
    if (j >= s.length) fail(n, "unclosed quote");
    let text: unknown;
    try {
      text = JSON.parse(s.slice(start, j + 1).replace(/\t/g, "\\t"));
    } catch {
      fail(n, "bad escape in double-quoted text");
    }
    return { text: text as string, end: j + 1 };
  }
  let out = "";
  for (let j = start + 1; j < s.length; j++) {
    const c = s.charAt(j);
    if (c !== "'") out += c;
    else if (s.charAt(j + 1) === "'") {
      out += "'";
      j++;
    } else return { text: out, end: j + 1 };
  }
  return fail(n, "unclosed quote");
}

/** After a closing quote or brace only whitespace or a " # comment" may follow. */
function afterQuote(s: string, end: number, n: number): void {
  const rest = s.slice(end);
  if (rest.trim() === "" || /^[ \t]+#/.test(rest)) return;
  fail(n, "unexpected text after the closing quote");
}

/** `{ k: v, k: v }` on one line; v is plain or quoted; no nesting. `v` starts at the brace. */
function parseInlineMap(v: string, n: number): FrontMap {
  const map = newMap();
  let i = 1;
  const skip = () => {
    while (v.charAt(i) === " " || v.charAt(i) === "\t") i++;
  };
  const unclosed = (): never => fail(n, "inline map needs a closing } on the same line");

  skip();
  if (v.charAt(i) === "}") {
    afterQuote(v, i + 1, n);
    return map;
  }
  for (;;) {
    skip();
    if (i >= v.length) unclosed();
    const keyStart = i;
    while (i < v.length && !",:}".includes(v.charAt(i))) i++;
    if (i >= v.length) unclosed();
    const key = v.slice(keyStart, i).trim();
    if (v.charAt(i) !== ":") {
      if (KEY.test(key)) fail(n, `${key} in the inline map needs a value`);
      fail(n, 'expected "key: value"');
    }
    if (!KEY.test(key)) fail(n, 'expected "key: value"');
    if (RESERVED.has(key)) fail(n, `"${key}" can't be used as a key`);
    if (key in map) fail(n, `"${key}" is set twice`);
    i++; // the colon
    const gap = v.charAt(i);
    if (i >= v.length) unclosed();
    if (gap !== " " && gap !== "\t" && gap !== "," && gap !== "}") fail(n, 'expected "key: value"');
    skip();
    if (i >= v.length) unclosed();
    const c = v.charAt(i);
    if (c === "," || c === "}") fail(n, `${key} in the inline map needs a value`);

    if (c === '"' || c === "'") {
      const q = scanQuoted(v, i, n);
      map[key] = q.text;
      i = q.end;
      skip();
      if (i >= v.length) unclosed();
      if (v.charAt(i) !== "," && v.charAt(i) !== "}") fail(n, "unexpected text after the closing quote");
    } else if (c === "{") {
      fail(n, "inline maps can't be nested");
    } else if (c === "[") {
      fail(n, "lists (- item or [ ]) aren't supported in playbook front matter");
    } else {
      let end = i;
      while (end < v.length && v.charAt(end) !== "," && v.charAt(end) !== "}") end++;
      if (end >= v.length) unclosed();
      const raw = v.slice(i, end).trim();
      if (
        /[ \t]#|[[\]{]|:[ \t]|:$/.test(raw) ||
        QUOTE_FIRST.has(raw.charAt(0)) ||
        /^[|>]/.test(raw) ||
        /^-(\s|$)/.test(raw)
      ) {
        fail(n, `quote the value of ${key} in the inline map`);
      }
      map[key] = raw;
      i = end;
    }

    if (v.charAt(i) === "}") {
      afterQuote(v, i + 1, n);
      return map;
    }
    i++; // the comma
    skip();
    if (i >= v.length) unclosed();
    if (v.charAt(i) === "}") fail(n, "trailing comma in the inline map");
  }
}
