#!/usr/bin/env node
// Static architecture, budget, security, sync, and comment guardrails for rex-pack.
// Run: node --experimental-strip-types scripts/check-guardrails.ts [--print-allowlist]
// REX_PACK_GUARDRAILS_ROOT points it at another checkout (the negative tests use a scratch copy).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = resolve(process.env.REX_PACK_GUARDRAILS_ROOT ?? fileURLToPath(new URL("..", import.meta.url)));
const REGISTRY = "src/providers/registry.ts";
const PROVIDERS = ["claude", "codex", "grok", "opencode", "muse"];
const HISTORICAL_TAG =
  /\b(Round\s*\d+|R\d+-\d+|P\d+-\d+|P\d+-LIVE|D\d{2}|B\d+|S\d+\/R\d+|plan\s+T\d|plan\s+§|plan-revisions)\b/;
const BANNER = /^\s*(\/\/+|\/\*+|\*)\s*[-=─═]{3,}/;
const COMMENT_TAG = /^(INVARIANT|SAFETY|PROTOCOL):/;
const FILE_LOC_LIMIT = 600;
const FILE_LOC_OVERRIDES: Record<string, number> = { "src/providers/claude.ts": 680 };
const FUNCTION_LOC_LIMIT = 100;
const COMMENT_RATIO_LIMIT = 0.08;

// Exact (rule, file) pairs that violated a rule when the guardrails landed. Entries may only be
// removed: a listed pair that no longer violates is reported as stale, and any unlisted pair fails.
const paths = (list: string) => list.split(/\s+/).filter(Boolean);
const LEGACY_ALLOWLIST: Record<string, readonly string[]> = {
  "arch/layer-dag": paths(`
    src/host/main.ts src/host/protocol.ts src/host/render.ts src/host/resume.ts src/jobs.ts src/mcp/format.ts
    src/ops.ts src/providers/acp-tools.ts src/providers/acp.ts src/providers/claude-auth.ts
    src/providers/claude-errors.ts src/providers/claude-pane.ts src/providers/claude-settings.ts
    src/providers/claude.ts src/providers/codex-errors.ts src/providers/codex-requests.ts src/providers/codex.ts
    src/providers/index.ts src/providers/muse.ts src/store.ts src/update/fleet.ts src/update/probe.ts
  `),
  "arch/no-cycles": paths(`
    src/host/hoststate.ts src/host/locks.ts
  `),
  "arch/no-test-code-in-src": paths(`
    src/host/fake.ts src/host/host.ts src/host/locks.ts src/host/main.ts src/transports/host.ts
  `),
  "budget/file-loc": paths(`
    src/cli.ts src/host/host.ts src/host/hoststate.ts src/host/locks.ts src/host/render.ts
    src/host/tool-summary.ts src/jobs.ts src/mcp/service.ts src/ops.ts src/providers/claude.ts
    src/providers/codex.ts src/providers/muse.ts src/prune.ts src/transports/host.ts src/update/fleet.ts
    src/update/probe.ts src/update/render.ts src/update/runner.ts src/update/types.ts src/workers.ts
  `),
  "budget/function-loc": paths(`
    src/cli.ts src/host/fake.ts src/host/host.ts src/host/render.ts src/host/resume.ts src/jobs.ts src/mcp/http.ts
    src/mcp/service.ts src/mcp/tools.ts src/providers/acp-tools.ts src/providers/claude.ts src/providers/codex.ts
    src/prune.ts src/rex.ts src/transports/host.ts src/update/fleet.ts src/update/probe.ts src/update/render.ts
    src/update/runner.ts src/usage/claude.ts src/workers.ts
  `),
  "budget/no-transport-branching": paths(`
    src/jobs.ts src/ops.ts
  `),
  "comments/density-and-tags": paths(`
    src/cli.ts src/config.ts src/driver.ts src/frontmatter.ts src/host/control.ts src/host/eaw.ts
    src/host/eventlog.ts src/host/fake.ts src/host/format.ts src/host/host.ts src/host/hoststate.ts
    src/host/locks.ts src/host/protocol.ts src/host/resume.ts src/host/retry.ts src/host/session.ts
    src/host/tool-summary.ts src/jobfiles.ts src/jobs.ts src/mcp/context.ts src/mcp/format.ts src/mcp/http.ts
    src/mcp/index.ts src/mcp/progress.ts src/mcp/server.ts src/mcp/service.ts src/mcp/tools.ts src/ops.ts
    src/playbooks.ts src/providers/claude-pane.ts src/providers/claude.ts src/providers/codex.ts
    src/providers/index.ts src/prune.ts src/rex.ts src/secrets.ts src/store.ts src/transport.ts
    src/transports/host.ts src/transports/pane.ts src/trust.ts src/update/fleet.ts src/update/probe.ts
    src/update/render.ts src/update/runner.ts src/update/targets.ts src/update/types.ts src/usage/accounts.ts
    src/usage/claude.ts src/usage/cli-sources.ts src/usage/codex.ts src/usage/render.ts src/usage/types.ts
    src/workers.ts src/worktrees.ts
  `),
  "comments/no-banners": paths(`
    src/host/host.ts src/host/locks.ts src/host/render.ts src/host/resume.ts src/mcp/context.ts src/mcp/service.ts
    src/ops.ts src/playbooks.ts src/rex.ts src/update/fleet.ts src/update/probe.ts src/update/render.ts
    src/update/runner.ts src/update/targets.ts src/update/types.ts src/usage/cli-sources.ts src/usage/render.ts
    src/usage/types.ts test/claude.test.ts test/cli.test.ts test/codex.test.ts test/host.test.ts
    test/mcp-http-context.test.ts test/mcp-http.test.ts test/mcp.test.ts test/rex-session.test.ts
    test/update-cli.test.ts test/update-fleet.test.ts test/update-probe.test.ts test/update-render.test.ts
    test/update-runner.test.ts test/update-targets.test.ts test/usage-claude.test.ts
  `),
  "comments/no-historical-tags": paths(`
    src/host/host.ts src/host/tool-summary.ts src/jobs.ts src/providers/codex-requests.ts src/providers/index.ts
    src/usage/render.ts test/claude.test.ts test/cli.test.ts test/host.test.ts test/jobs.test.ts test/mcp.test.ts
    test/update-cli.test.ts test/update-fleet.test.ts test/update-probe.test.ts test/update-render.test.ts
    test/update-runner.test.ts test/update-targets.test.ts
  `),
  "sec/mcp-http-no-cwd": paths(`
    src/mcp/context.ts
  `),
  "sync/provider-exhaustiveness": paths(`
    src/host/protocol.ts src/update/types.ts src/usage/types.ts
  `),
};

type Violation = { rule: string; file: string; message: string };
type Source = { rel: string; sf: ts.SourceFile; text: string; lines: number };
const violations: Violation[] = [];
const report = (rule: string, file: string, message: string) => violations.push({ rule, file, message });

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkFiles(path, out);
    else if (name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function load(path: string): Source {
  const text = readFileSync(path, "utf8");
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return { rel: relative(ROOT, path), sf, text, lines: text.split("\n").length - (text.endsWith("\n") ? 1 : 0) };
}

function visit(node: ts.Node, fn: (node: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line;
}

function findDecl(sf: ts.SourceFile, name: string): ts.Node | undefined {
  let found: ts.Node | undefined;
  visit(sf, (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) found = node;
  });
  return found;
}

function stringsIn(node: ts.Node): string[] {
  const out: string[] = [];
  visit(node, (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
  });
  return out;
}

function some(node: ts.Node, test: (n: ts.Node) => boolean): boolean {
  let hit = false;
  visit(node, (n) => {
    hit ||= test(n);
  });
  return hit;
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n);

function layerOf(rel: string): number {
  if (/^src\/(protocol|ui)\//.test(rel) || rel === "src/secrets.ts") return 0;
  if (/^src\/sys\//.test(rel) || ["src/config.ts", "src/store.ts", "src/worktrees.ts", "src/rex.ts"].includes(rel)) {
    return 1;
  }
  if (/^src\/(providers|host)\//.test(rel)) return 2;
  if (/^src\/(mcp|update|usage)\//.test(rel)) return 4;
  return rel === "src/cli.ts" ? 5 : 3;
}

const subsystem = (rel: string) => rel.split("/")[1]?.replace(/\.ts$/, "") ?? "";

function importsOf(src: Source): { spec: string; target: string | null }[] {
  const out: { spec: string; target: string | null }[] = [];
  const add = (spec: string) => {
    const target = spec.startsWith(".")
      ? relative(ROOT, resolve(dirname(join(ROOT, src.rel)), spec.replace(/\.js$/, ".ts")))
      : null;
    out.push({ spec, target });
  };
  visit(src.sf, (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      if (ts.isStringLiteral(n.moduleSpecifier)) add(n.moduleSpecifier.text);
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = n.arguments[0];
      if (arg && ts.isStringLiteral(arg)) add(arg.text);
    }
  });
  return out;
}

function checkLayers(srcFiles: Source[], graph: Map<string, Set<string>>): void {
  for (const src of srcFiles) {
    const from = layerOf(src.rel);
    const edges = new Set<string>();
    for (const { spec, target } of importsOf(src)) {
      if (from === 0 && /^(node:)?(fs|child_process|net)(\/|$)/.test(spec)) {
        report("arch/layer-dag", src.rel, `Layer-0 module imports ${spec}`);
      }
      if (!target?.startsWith("src/")) continue;
      edges.add(target);
      const to = layerOf(target);
      const [a, b] = [subsystem(src.rel), subsystem(target)];
      const why =
        to > from
          ? `imports upward into layer ${to} (${target})`
          : from === 4 && to === 4 && a !== b && !(a === "mcp" && target === "src/usage/index.ts")
            ? `feature subsystem ${a} imports sibling ${target}`
            : a === "host" && /^src\/(store|config|jobs)\.ts$/.test(target)
              ? `host imports ${target}`
              : a === "host" && b === "providers" && !(src.rel === "src/host/main.ts" && target === REGISTRY)
                ? `host imports concrete provider ${target}`
                : a === "providers" && b === "host"
                  ? `provider imports host runtime ${target}`
                  : src.rel === "src/jobs.ts" && (b === "host" || b === "transports")
                    ? `jobs.ts imports ${target}`
                    : null;
      if (why) report("arch/layer-dag", src.rel, why);
    }
    graph.set(src.rel, edges);
  }
}

function checkCycles(graph: Map<string, Set<string>>): void {
  let index = 0;
  const stack: string[] = [];
  const meta = new Map<string, { index: number; low: number; onStack: boolean }>();
  const strong = (v: string): void => {
    meta.set(v, { index, low: index, onStack: true });
    index++;
    stack.push(v);
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      const m = meta.get(w);
      if (!m) {
        strong(w);
        meta.get(v)!.low = Math.min(meta.get(v)!.low, meta.get(w)!.low);
      } else if (m.onStack) meta.get(v)!.low = Math.min(meta.get(v)!.low, m.index);
    }
    if (meta.get(v)!.low !== meta.get(v)!.index) return;
    const component: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      meta.get(w)!.onStack = false;
      component.push(w);
    } while (w !== v);
    if (component.length > 1 || graph.get(v)?.has(v)) {
      for (const file of component) report("arch/no-cycles", file, `import cycle of ${component.length} files`);
    }
  };
  for (const v of graph.keys()) if (!meta.has(v)) strong(v);
}

function checkBudgets(src: Source): void {
  const limit = FILE_LOC_OVERRIDES[src.rel] ?? FILE_LOC_LIMIT;
  if (src.lines > limit) report("budget/file-loc", src.rel, `${src.lines} LOC > ${limit}`);
  // Lines that begin inside literal template text are data; code inside ${...} still counts.
  const dataLines = new Set<number>();
  visit(src.sf, (n) => {
    const literal =
      ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
    if (!literal) return;
    for (let line = lineOf(src.sf, n.getStart()) + 1; line <= lineOf(src.sf, n.end); line++) dataLines.add(line);
  });
  visit(src.sf, (n) => {
    if (!isFunctionLike(n) || !n.body) return;
    const [start, end] = [lineOf(src.sf, n.body.getStart()), lineOf(src.sf, n.body.end)];
    let data = 0;
    for (let line = start; line <= end; line++) if (dataLines.has(line)) data++;
    const loc = end - start + 1 - data;
    if (loc > FUNCTION_LOC_LIMIT) {
      const name = n.name && ts.isIdentifier(n.name) ? n.name.text : "<anonymous>";
      report("budget/function-loc", src.rel, `${name} (line ${start + 1}) is ${loc} LOC > ${FUNCTION_LOC_LIMIT}`);
    }
  });
  if (src.rel === "src/jobs.ts" || src.rel === "src/ops.ts") {
    const transportish = (e: ts.Expression) =>
      ts.isPropertyAccessExpression(e) &&
      (e.name.text === "transport" || (e.name.text === "name" && /transport$/i.test(e.expression.getText())));
    let count = 0;
    visit(src.sf, (n) => {
      if (ts.isBinaryExpression(n) && /^[!=]==?$/.test(n.operatorToken.getText())) {
        if (transportish(n.left) || transportish(n.right)) count++;
      }
      if (ts.isSwitchStatement(n) && transportish(n.expression)) count++;
    });
    if (count) report("budget/no-transport-branching", src.rel, `${count} transport-discriminant branches`);
  }
}

function checkNoTestCode(src: Source): void {
  if (/^(?:.*\.)?fake\.ts$/.test(basename(src.rel)))
    report("arch/no-test-code-in-src", src.rel, "test fake shipped in src/");
  const banned = /REX_PACK_FAKE_|^--fake\b|^(crashBeforeDispatch|lockHooks|fakeProvider)$/;
  const hits = new Set<string>();
  visit(src.sf, (n) => {
    const text = ts.isIdentifier(n) || ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n) ? n.text : null;
    if (text !== null && banned.test(text)) hits.add(text.slice(0, 40));
  });
  if (hits.size) report("arch/no-test-code-in-src", src.rel, `test hooks: ${[...hits].join(", ")}`);
}

type Comment = { text: string; start: number; end: number; ownLine: boolean };

function commentsOf(src: Source): Comment[] {
  const seen = new Map<number, ts.CommentRange>();
  const add = (ranges: ts.CommentRange[] | undefined) => {
    for (const r of ranges ?? []) seen.set(r.pos, r);
  };
  const walk = (n: ts.Node) => {
    add(ts.getLeadingCommentRanges(src.text, n.pos));
    add(ts.getTrailingCommentRanges(src.text, n.end));
    for (const child of n.getChildren(src.sf)) walk(child);
  };
  walk(src.sf);
  return [...seen.values()]
    .sort((a, b) => a.pos - b.pos)
    .map((r) => {
      const start = lineOf(src.sf, r.pos);
      const lineStart = src.sf.getPositionOfLineAndCharacter(start, 0);
      const ownLine = src.text.slice(lineStart, r.pos).trim() === "";
      return { text: src.text.slice(r.pos, r.end), start, end: lineOf(src.sf, r.end), ownLine };
    });
}

const commentBody = (text: string) =>
  text
    .replace(/^\/\*+|\*+\/$/g, "")
    .split("\n")
    .map((l) => l.replace(/^\s*(\/\/+|\*)?\s?/, ""))
    .join("\n")
    .trim();

function checkComments(src: Source, inSrc: boolean): void {
  const comments = commentsOf(src);
  const tags = comments.filter((c) => HISTORICAL_TAG.test(c.text)).length;
  if (tags) report("comments/no-historical-tags", src.rel, `${tags} comments carry review/plan tags`);
  const banners = comments.filter((c) => c.text.split("\n").some((l) => BANNER.test(l))).length;
  if (banners) report("comments/no-banners", src.rel, `${banners} decorative banner comments`);
  if (!inSrc) return;
  const problems: string[] = [];
  const lines = new Set(comments.flatMap((c) => Array.from({ length: c.end - c.start + 1 }, (_, i) => c.start + i)));
  if (lines.size / src.lines > COMMENT_RATIO_LIMIT) {
    problems.push(`${((100 * lines.size) / src.lines).toFixed(1)}% comment lines > ${COMMENT_RATIO_LIMIT * 100}%`);
  }
  let emptyBlocks = 0;
  visit(src.sf, (n) => {
    if (!ts.isBlock(n) || n.statements.length > 0) return;
    if (!(ts.isIfStatement(n.parent) || ts.isCatchClause(n.parent))) return;
    if (src.text.slice(n.getStart() + 1, n.end - 1).trim() !== "") emptyBlocks++;
  });
  if (emptyBlocks) problems.push(`${emptyBlocks} empty if/else/catch blocks hold only a comment`);
  let untagged = 0;
  for (let i = 0; i < comments.length; ) {
    let j = i;
    while (j + 1 < comments.length && comments[j + 1]!.ownLine && comments[j + 1]!.start === comments[j]!.end + 1) j++;
    const first = comments[i]!;
    if (first.ownLine && comments[j]!.end - first.start + 1 > 2 && !COMMENT_TAG.test(commentBody(first.text))) {
      untagged++;
    }
    i = j + 1;
  }
  if (untagged) problems.push(`${untagged} comment blocks over 2 lines lack INVARIANT:/SAFETY:/PROTOCOL:`);
  if (problems.length) report("comments/density-and-tags", src.rel, problems.join("; "));
}

const isExported = (n: ts.Node) =>
  ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** The name of a render* function, method, or function-valued property/variable, else null. */
function renderName(n: ts.Node): string | null {
  const named =
    ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)
      ? n.name
      : (ts.isPropertyAssignment(n) || ts.isVariableDeclaration(n)) &&
          n.initializer &&
          (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
        ? n.name
        : undefined;
  const text = named && (ts.isIdentifier(named) || ts.isStringLiteral(named)) ? named.text : "";
  return /^render/.test(text) ? text : null;
}

function checkMcpSecurity(srcFiles: Source[], get: (rel: string) => Source | undefined): void {
  for (const src of srcFiles.filter((s) => /^src\/mcp\/[^/]+\.ts$/.test(s.rel) || s.rel === "src/cli.ts")) {
    const rel = src.rel;
    visit(src.sf, (n) => {
      if (ts.isCallExpression(n) && n.expression.getText() === "parseArgs") {
        const arg = n.arguments[0];
        const options =
          arg && ts.isObjectLiteralExpression(arg)
            ? arg.properties.find((p) => p.name?.getText() === "options")
            : undefined;
        if (options && ts.isPropertyAssignment(options) && ts.isObjectLiteralExpression(options.initializer)) {
          for (const p of options.initializer.properties) {
            if (p.name && /^["']?token["']?$/.test(p.name.getText())) {
              report("sec/no-mcp-token-flag", rel, "parseArgs declares a --token flag");
            }
          }
        }
      }
      const exported = (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && isExported(n);
      if (exported && some(n, (m) => ts.isPropertySignature(m) && m.name.getText() === "token")) {
        report("sec/no-mcp-token-flag", rel, `exported ${n.name.text} has a token property`);
      }
    });
  }

  const http = get("src/mcp/http.ts");
  const load = http && findDecl(http.sf, "loadBearerToken");
  const scrubs =
    load &&
    some(
      load,
      (n) => ts.isDeleteExpression(n) && /\.REX_PACK_MCP_TOKEN$|\["REX_PACK_MCP_TOKEN"\]$/.test(n.expression.getText()),
    );
  if (!scrubs) report("sec/mcp-env-scrub", "src/mcp/http.ts", "loadBearerToken must delete REX_PACK_MCP_TOKEN");
  const service = get("src/mcp/service.ts");
  const never = service && findDecl(service.sf, "NEVER_ENV");
  const neverKeys = never ? stringsIn(never) : [];
  for (const key of ["REX_BLOCK", "REX_SESSION", "REX_PACK_MCP_TOKEN", "REX_PACK_MCP_TOKEN_FILE"]) {
    if (!neverKeys.includes(key)) report("sec/mcp-env-scrub", "src/mcp/service.ts", `NEVER_ENV is missing ${key}`);
  }
  if (service) {
    visit(service.sf, (n) => {
      const name = renderName(n);
      if (!name) return;
      const leaks = some(
        n,
        (x) =>
          (ts.isIdentifier(x) && /^(token|randomToken)$/.test(x.text)) ||
          (ts.isStringLiteralLike(x) && /^REX_PACK_MCP_TOKEN$/.test(x.text)),
      );
      if (leaks) report("sec/mcp-env-scrub", "src/mcp/service.ts", `${name} references a token value`);
    });
  }

  const context = get("src/mcp/context.ts");
  const caller = context && findDecl(context.sf, "httpCaller");
  if (!caller) report("sec/mcp-http-no-cwd", "src/mcp/context.ts", "httpCaller not found");
  else {
    let nullCwd = 0;
    visit(caller, (n) => {
      if (ts.isIdentifier(n) && /^(firstRootDir|listRoots)$/.test(n.text)) {
        report("sec/mcp-http-no-cwd", "src/mcp/context.ts", `httpCaller references ${n.text}`);
      }
      if (ts.isPropertyAccessExpression(n) && n.getText() === "process.cwd") {
        report("sec/mcp-http-no-cwd", "src/mcp/context.ts", "httpCaller references process.cwd");
      }
      const isCtx =
        ts.isObjectLiteralExpression(n) &&
        ((ts.isPropertyAssignment(n.parent) && n.parent.name.getText() === "ctx") ||
          (ts.isVariableDeclaration(n.parent) && n.parent.name.getText() === "ctx"));
      if (!isCtx) return;
      const cwd = n.properties.find((p) => p.name?.getText() === "cwd");
      if (cwd && ts.isPropertyAssignment(cwd) && cwd.initializer.kind === ts.SyntaxKind.NullKeyword) nullCwd++;
      else
        report(
          "sec/mcp-http-no-cwd",
          "src/mcp/context.ts",
          `a Ctx at line ${lineOf(context.sf, n.pos) + 1} lacks cwd: null`,
        );
    });
    if (!nullCwd) report("sec/mcp-http-no-cwd", "src/mcp/context.ts", "no Ctx in httpCaller sets cwd: null");
  }

  const server = get("src/mcp/server.ts");
  const create = server && findDecl(server.sf, "createRexPackMcpServer");
  let gate = -1;
  let wire = -1;
  if (create) {
    visit(create, (n) => {
      if (
        gate < 0 &&
        ts.isIfStatement(n) &&
        /^!\s*verified$/.test(n.expression.getText()) &&
        some(n.thenStatement, ts.isReturnStatement) &&
        some(n.thenStatement, (x) => ts.isNewExpression(x) && x.expression.getText() === "McpServer")
      ) {
        gate = n.pos;
      }
      if (ts.isCallExpression(n) && n.expression.getText() === "wireMcpServer" && wire < 0) wire = n.pos;
    });
  }
  const verifies = create && some(create, (n) => ts.isIdentifier(n) && n.text === "verifyBlock");
  if (!verifies || gate < 0 || wire < 0 || gate > wire) {
    report("sec/mcp-stdio-gate", "src/mcp/server.ts", "verifyBlock gate must return an empty McpServer before wiring");
  }
}

async function checkSdkRedaction(): Promise<void> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const server = new McpServer({ name: "check", version: "0" }) as unknown as Record<string, unknown>;
  if (typeof server.createToolError !== "function") {
    report(
      "sec/mcp-sdk-redaction",
      "src/mcp/server.ts",
      "McpServer.createToolError is gone; tool errors bypass redaction",
    );
  }
}

async function checkMcpSkillSync(get: (rel: string) => Source | undefined, tests: Source[]): Promise<void> {
  const { TOOL_NAMES } = (await import(pathToFileURL(join(ROOT, "src/mcp/tools.ts")).href)) as {
    TOOL_NAMES: readonly string[];
  };
  for (const doc of ["skills/rex-pack/SKILL.md", "README.md"]) {
    const text = readFileSync(join(ROOT, doc), "utf8");
    const missing = TOOL_NAMES.filter((name) => !text.includes(`\`${name}\``));
    if (missing.length) report("sync/mcp-skill-tools", doc, `does not document tools: ${missing.join(", ")}`);
  }
  const urlArg = (src: Source | undefined, name: string) => {
    const decl = src && findDecl(src.sf, name);
    return decl ? stringsIn(decl)[0] : undefined;
  };
  const server = get("src/mcp/server.ts");
  const tools = get("src/mcp/tools.ts");
  const file = urlArg(server, "SKILL_FILE");
  if (!file || file !== urlArg(tools, "DEFAULT_SKILL_FILE")) {
    report("sync/mcp-skill-tools", "src/mcp/tools.ts", "help reads a different SKILL.md than the skill resource");
  }
  if (urlArg(server, "SKILL_URI") !== urlArg(tools, "DEFAULT_SKILL_URI")) {
    report("sync/mcp-skill-tools", "src/mcp/tools.ts", "help reports a different skill URI than the resource");
  }
  const registered = new Set<string>();
  if (tools) {
    visit(tools.sf, (n) => {
      if (!ts.isCallExpression(n)) return;
      const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText();
      const arg = n.arguments[0];
      if (callee === "registerTool" && arg && ts.isStringLiteral(arg)) registered.add(arg.text);
      if (callee === "defineTool" && arg && ts.isObjectLiteralExpression(arg)) {
        const name = arg.properties.find((p) => p.name?.getText() === "name");
        if (name && ts.isPropertyAssignment(name) && ts.isStringLiteral(name.initializer)) {
          registered.add(name.initializer.text);
        }
      }
    });
  }
  const unregistered = TOOL_NAMES.filter((name) => !registered.has(name));
  const unlisted = [...registered].filter((name) => !TOOL_NAMES.includes(name));
  if (unregistered.length || unlisted.length) {
    report(
      "sync/mcp-skill-tools",
      "src/mcp/tools.ts",
      `TOOL_NAMES and registered tools differ: unregistered [${unregistered}], not in TOOL_NAMES [${unlisted}]`,
    );
  }
  const wire = server && findDecl(server.sf, "wireMcpServer");
  const passes = wire && /registerTools\([^)]*\breadSkill\b/s.test(wire.getText());
  if (!passes)
    report("sync/mcp-skill-tools", "src/mcp/server.ts", "registerTools must receive the resource's readSkill");
  for (const test of tests) {
    for (const m of test.text.matchAll(/tools\.length\s*(?:,|===?)\s*(\d+)/g)) {
      if (Number(m[1]) !== TOOL_NAMES.length) {
        report("sync/mcp-skill-tools", test.rel, `hardcodes ${m[1]} tools; TOOL_NAMES has ${TOOL_NAMES.length}`);
      }
    }
  }
}

function checkClaudeWorkerScrub(get: (rel: string) => Source | undefined): void {
  const file = "libexec/claude-worker";
  const shell = readFileSync(join(ROOT, file), "utf8");
  const awk = /\$1 ~ \/\^\((.*)\)\$\//.exec(shell)?.[1];
  const shellRules = new Set(
    (awk ?? "")
      .split("|")
      .map((alt) => (alt.endsWith("[A-Za-z0-9_]*") ? `prefix:${alt.slice(0, -13)}` : `exact:${alt}`)),
  );
  const auth = get("src/providers/claude-auth.ts");
  const tsRules = new Set<string>();
  for (const name of ["isClaudeCredentialVariable", "claudeEnvironment"]) {
    const fn = auth && findDecl(auth.sf, name);
    if (!fn) continue;
    visit(fn, (n) => {
      if (ts.isCallExpression(n) && /\.startsWith$/.test(n.expression.getText())) {
        const arg = n.arguments[0];
        if (arg && ts.isStringLiteral(arg)) tsRules.add(`prefix:${arg.text}`);
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        if (ts.isStringLiteral(n.right) && n.left.getText() === "key") tsRules.add(`exact:${n.right.text}`);
      }
    });
  }
  const diff = [...shellRules].filter((r) => !tsRules.has(r)).concat([...tsRules].filter((r) => !shellRules.has(r)));
  if (!awk || !tsRules.size || diff.length) {
    report("sync/claude-worker-scrub", file, `awk pattern and claude-auth.ts differ: ${diff.join(", ") || "unparsed"}`);
  }
  const sdkDir = join(ROOT, "node_modules/@anthropic-ai/claude-agent-sdk");
  const sdk = existsSync(sdkDir)
    ? readdirSync(sdkDir)
        .filter((f) => f.endsWith(".mjs"))
        .map((f) => readFileSync(join(sdkDir, f), "utf8"))
        .join("\n")
    : "";
  for (const [, name] of shell.matchAll(/^\s*([A-Z_]+)\) \[ "\$\{\1-\}" = /gm)) {
    const scrubbed = [...shellRules].some((r) =>
      r.startsWith("prefix:") ? name!.startsWith(r.slice(7)) : name === r.slice(6),
    );
    if (!scrubbed) report("sync/claude-worker-scrub", file, `preserved ${name} is not in the scrub pattern`);
    if (sdk && !sdk.includes(name!)) report("sync/claude-worker-scrub", file, `pinned SDK never sets ${name}`);
  }
}

function checkProviderEnums(srcFiles: Source[]): void {
  const allowed = new Set(["src/providers/registry.ts", "src/update/adapters.ts"]);
  for (const src of srcFiles) {
    if (allowed.has(src.rel)) continue;
    let hits = 0;
    visit(src.sf, (n) => {
      if (!ts.isArrayLiteralExpression(n)) return;
      const names = n.elements.filter((e) => ts.isStringLiteral(e) && PROVIDERS.includes(e.text));
      if (names.length >= 3) hits++;
    });
    if (hits) report("sync/provider-exhaustiveness", src.rel, `${hits} hardcoded provider lists`);
  }
  const protocol = srcFiles.find((s) => s.rel === "src/protocol/host.ts" || s.rel === "src/host/protocol.ts");
  const spec = protocol && findDecl(protocol.sf, "HostSpec");
  if (spec && !/provider:\s*z\.enum\(PROVIDER_IDS\)/.test(spec.getText())) {
    report("sync/provider-exhaustiveness", protocol.rel, "HostSpec.provider must be z.enum(PROVIDER_IDS)");
  }
}

function settle(): number {
  const actual = new Map<string, Violation[]>();
  for (const v of violations) actual.set(`${v.rule} ${v.file}`, [...(actual.get(`${v.rule} ${v.file}`) ?? []), v]);
  if (process.argv.includes("--print-allowlist")) {
    const byRule: Record<string, string[]> = {};
    for (const key of [...actual.keys()].sort()) {
      const [rule, file] = key.split(" ") as [string, string];
      byRule[rule] = [...(byRule[rule] ?? []), file];
    }
    console.log(JSON.stringify(byRule, null, 2));
    return 0;
  }
  const allowed = new Set(
    Object.entries(LEGACY_ALLOWLIST).flatMap(([rule, files]) => files.map((f) => `${rule} ${f}`)),
  );
  let failures = 0;
  for (const [key, list] of actual) {
    if (allowed.has(key)) continue;
    failures++;
    for (const v of list.slice(0, 5)) console.error(`error ${v.rule} ${v.file}: ${v.message}`);
  }
  for (const key of allowed) {
    if (actual.has(key)) continue;
    failures++;
    console.error(`error stale-allowlist ${key}: no longer violates; remove it from LEGACY_ALLOWLIST`);
  }
  const summary = `${violations.length} findings, ${allowed.size} allowlisted (rule, file) pairs, ${failures} errors`;
  console[failures ? "error" : "log"](`guardrails: ${summary}`);
  return failures ? 1 : 0;
}

const srcFiles = walkFiles(join(ROOT, "src")).map(load);
const testFiles = walkFiles(join(ROOT, "test")).map(load);
const bySrc = new Map(srcFiles.map((s) => [s.rel, s]));
const graph = new Map<string, Set<string>>();
checkLayers(srcFiles, graph);
checkCycles(graph);
for (const src of srcFiles) {
  checkBudgets(src);
  checkNoTestCode(src);
  checkComments(src, true);
}
for (const test of testFiles) checkComments(test, false);
checkMcpSecurity(srcFiles, (rel) => bySrc.get(rel));
await checkSdkRedaction();
await checkMcpSkillSync((rel) => bySrc.get(rel), testFiles);
checkClaudeWorkerScrub((rel) => bySrc.get(rel));
checkProviderEnums(srcFiles);
process.exitCode = settle();
