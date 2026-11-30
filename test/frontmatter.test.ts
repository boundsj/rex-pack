import { test } from "node:test";
import assert from "node:assert/strict";
import { FrontMatterError, parseFrontMatter, type FrontMap, type FrontValue } from "../src/frontmatter.ts";

/** Expected values as null-prototype maps, since deepStrictEqual compares prototypes. */
function m(value: { [key: string]: unknown }): FrontMap {
  const out = Object.create(null) as FrontMap;
  for (const [k, v] of Object.entries(value)) {
    out[k] = v !== null && typeof v === "object" ? m(v as { [key: string]: unknown }) : (v as FrontValue);
  }
  return out;
}

/** Parse the front matter of `---\n${lines}\n---\n`. */
const fm = (lines: string) => parseFrontMatter(`---\n${lines}\n---\n`).data;

function everyMapHasNullPrototype(value: FrontValue): boolean {
  if (value === null || typeof value === "string") return true;
  return Object.getPrototypeOf(value) === null && Object.values(value).every(everyMapHasNullPrototype);
}

const PLAYBOOK = `---
description: Claude plans and builds, Codex reviews
roles:
  plan:      { worker: claude, effort: xhigh }
  implement: { worker: claude, effort: high }
  review:    { worker: codex, effort: xhigh }
---
- Plan the change.
- Implement bounded tasks from the plan.
- Review the plan, then the implementation.
- Stop when there's a mergeable PR and tell me.
`;

test("parses the skill example: aligned inline maps, body after the closing line", () => {
  const { data, body } = parseFrontMatter(PLAYBOOK);
  assert.deepEqual(
    data,
    m({
      description: "Claude plans and builds, Codex reviews",
      roles: {
        plan: { worker: "claude", effort: "xhigh" },
        implement: { worker: "claude", effort: "high" },
        review: { worker: "codex", effort: "xhigh" },
      },
    }),
  );
  assert.equal(
    body,
    [
      "- Plan the change.",
      "- Implement bounded tasks from the plan.",
      "- Review the plan, then the implementation.",
      "- Stop when there's a mergeable PR and tell me.",
      "",
    ].join("\n"),
  );
});

test("block form equals inline form", () => {
  const block = fm("roles:\n  plan:\n    worker: claude\n    effort: xhigh\n  review:\n    worker: codex");
  const inline = fm("roles:\n  plan: { worker: claude, effort: xhigh }\n  review: { worker: codex }");
  assert.deepEqual(block, inline);
  assert.deepEqual(block, m({ roles: { plan: { worker: "claude", effort: "xhigh" }, review: { worker: "codex" } } }));
});

test("values: quotes, comments, empty maps, null, and quoted inline content", () => {
  const data = fm(
    [
      `a: "say \\"hi\\" \\\\ and: more"`,
      `b: 'it''s: fine'`,
      `c: "has # inside"`,
      `d: 'also # inside'`,
      `e: a#b`,
      `f: a #b`,
      `g: "q" # comment`,
      `h: 'q' # comment`,
      `i: { x: y } # comment`,
      `j: {}`,
      `k:`,
      `l: # just a comment`,
      `m: { a: "x, y", b: "{z}", c: 'p: q' }`,
      `n: -1`,
      `o: "tab\\there"`,
    ].join("\n"),
  );
  assert.deepEqual(
    data,
    m({
      a: 'say "hi" \\ and: more',
      b: "it's: fine",
      c: "has # inside",
      d: "also # inside",
      e: "a#b",
      f: "a",
      g: "q",
      h: "q",
      i: { x: "y" },
      j: {},
      k: null,
      l: null,
      m: { a: "x, y", b: "{z}", c: "p: q" },
      n: "-1",
      o: "tab\there",
    }),
  );
});

test("plain scalars stay strings, keys and values", () => {
  const data = fm("true: 3\n3: true\nnull: ~\nx: null\ny: ~\nz: false\nw: { true: 1, 2: null }");
  assert.deepEqual(
    data,
    m({ true: "3", 3: "true", null: "~", x: "null", y: "~", z: "false", w: { true: "1", 2: "null" } }),
  );
});

test("CRLF and a leading BOM parse like LF, and every map has a null prototype", () => {
  const lf = parseFrontMatter(PLAYBOOK);
  const crlf = parseFrontMatter(PLAYBOOK.replace(/\n/g, "\r\n"));
  const bom = parseFrontMatter(`\uFEFF${PLAYBOOK}`);
  const both = parseFrontMatter(`\uFEFF${PLAYBOOK.replace(/\n/g, "\r\n")}`);
  for (const other of [crlf, bom, both]) assert.deepEqual(other, lf);
  assert.ok(everyMapHasNullPrototype(lf.data));
  assert.equal(Object.getPrototypeOf(parseFrontMatter("---\n---\n").data), null);
  assert.ok(everyMapHasNullPrototype(fm("a:\n  b: {}\n  c:\n    d: x\ne: {}")));
});

const NESTED = "(front matter goes at most roles, role, field)";
const errors: Array<[name: string, text: string, message: string]> = [
  ["missing ---", "description: x\n", "missing front matter: start the file with a line of three dashes (---)"],
  ["empty file", "", "missing front matter: start the file with a line of three dashes (---)"],
  ["no closing ---", "---\na: b\n", "front matter has no closing --- line"],
  ["tab indent", "---\na:\n\tb: c\n---\n", "line 3: indent with spaces, not tabs"],
  ["no colon", "---\nkey\n---\n", 'line 2: expected "key: value"'],
  ["key:value", "---\nkey:value\n---\n", 'line 2: expected "key: value"'],
  ["duplicate key", "---\na: b\nc: d\na: e\n---\n", 'line 4: "a" is set twice'],
  ["duplicate nested key", "---\nr:\n  a: b\n  a: c\n---\n", 'line 4: "a" is set twice'],
  ["misaligned indent", "---\nr:\n    a: b\n  c: d\n---\n", "line 4: indentation doesn't line up with the lines above"],
  ["unexpected indent", "---\na: b\n  c: d\n---\n", "line 3: indentation doesn't line up with the lines above"],
  ["4 levels", "---\na:\n  b:\n    c:\n      d: e\n---\n", `line 5: nested too deeply ${NESTED}`],
  ["inline map at level 4", "---\na:\n  b:\n    c: { d: e }\n---\n", `line 4: nested too deeply ${NESTED}`],
  ["list item", "---\n- item\n---\n", "line 2: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["list under key", "---\na:\n  - x\n---\n", "line 3: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["bare dash value", "---\na: -\n---\n", "line 2: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["[a]", "---\na: [a]\n---\n", "line 2: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["[a] line", "---\n[a]\n---\n", "line 2: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["|", "---\na: |\n---\n", "line 2: multi-line text (| or >) isn't supported; keep the value on one line"],
  [">", "---\na: >-\n---\n", "line 2: multi-line text (| or >) isn't supported; keep the value on one line"],
  ["&x", "---\na: &x\n---\n", 'line 2: quote a value that starts with "&"'],
  ["@x", "---\na: @x\n---\n", 'line 2: quote a value that starts with "@"'],
  ["*", "---\na: *x\n---\n", 'line 2: quote a value that starts with "*"'],
  ["unquoted a: b", "---\nk: a: b\n---\n", 'line 2: quote a value that contains ": " or ends with ":"'],
  ["a:<TAB>b", "---\nk: a:\tb\n---\n", 'line 2: quote a value that contains ": " or ends with ":"'],
  ["value ends with colon", "---\nk: abc:\n---\n", 'line 2: quote a value that contains ": " or ends with ":"'],
  ["unclosed double quote", '---\nk: "abc\n---\n', "line 2: unclosed quote"],
  ["unclosed single quote", "---\nk: 'abc\n---\n", "line 2: unclosed quote"],
  ["escaped closing quote is unclosed", '---\nk: "abc\\"\n---\n', "line 2: unclosed quote"],
  ["bad escape", '---\nk: "\\q"\n---\n', "line 2: bad escape in double-quoted text"],
  ["text after double quote", '---\nk: "a" b\n---\n', "line 2: unexpected text after the closing quote"],
  ["text after single quote", "---\nk: 'a'b\n---\n", "line 2: unexpected text after the closing quote"],
  ["text after }", "---\nk: { a: b } c\n---\n", "line 2: unexpected text after the closing quote"],
  ["inline map without }", "---\nk: { a: b\n---\n", "line 2: inline map needs a closing } on the same line"],
  ["nested inline map", "---\nk: { a: { b: c } }\n---\n", "line 2: inline maps can't be nested"],
  ["inline list", "---\nk: { a: [b] }\n---\n", "line 2: lists (- item or [ ]) aren't supported in playbook front matter"],
  ["inline { a: x, y }", "---\nk: { a: x, y }\n---\n", "line 2: y in the inline map needs a value"],
  ["inline { a: }", "---\nk: { a: }\n---\n", "line 2: a in the inline map needs a value"],
  ["inline { a: b, }", "---\nk: { a: b, }\n---\n", "line 2: trailing comma in the inline map"],
  ["inline duplicate key", "---\nk: { a: b, a: c }\n---\n", 'line 2: "a" is set twice'],
  ["inline unquoted colon", "---\nk: { a: b: c }\n---\n", "line 2: quote the value of a in the inline map"],
  ["inline unquoted #", "---\nk: { a: b #c, d: e }\n---\n", "line 2: quote the value of a in the inline map"],
  ["inline a:b", "---\nk: { a:b }\n---\n", 'line 2: expected "key: value"'],
  ["tab after the separator before a quote", '---\nk: \t"Hello"\n---\n', "line 2: use spaces, not a tab, after the colon"],
  ["tab after the separator before a brace", "---\nk: \t{ a: b }\n---\n", "line 2: use spaces, not a tab, after the colon"],
  ["__proto__ at the top", "---\n__proto__: x\n---\n", 'line 2: "__proto__" can\'t be used as a key'],
  ["constructor as a role", "---\nroles:\n  constructor:\n---\n", 'line 3: "constructor" can\'t be used as a key'],
  ["prototype in an inline map", "---\nk: { prototype: x }\n---\n", 'line 2: "prototype" can\'t be used as a key'],
];

test("every error message, with its line number", () => {
  for (const [name, text, message] of errors) {
    assert.throws(
      () => parseFrontMatter(text),
      (e: unknown) => {
        assert.ok(e instanceof FrontMatterError, `${name}: FrontMatterError`);
        assert.equal(e.message, message, name);
        return true;
      },
      name,
    );
  }
});

test("line numbers count from the first line of the file, BOM, blanks, and comments included", () => {
  assert.throws(
    () => parseFrontMatter("\uFEFF---\r\n# note\r\n\r\na: b\r\nbad\r\n---\r\n"),
    { message: 'line 5: expected "key: value"' },
  );
});

test("unrelated lines after the closing --- are never parsed", () => {
  const { data, body } = parseFrontMatter("---\na: b\n---\nnot: [valid\n---\n\tmore");
  assert.deepEqual(data, m({ a: "b" }));
  assert.equal(body, "not: [valid\n---\n\tmore");
});
