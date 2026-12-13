// scripts/check-guardrails.ts against scratch copies of the repo: the clean copy passes, and each
// injected violation fails with the right rule and file.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, cpSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { REPO, tempDir } from "../helpers/mcp-harness.ts";

const run = promisify(execFile);
const COPIED = ["src", "test", "scripts", "skills", "libexec", "README.md", "package.json"];

type Edit = (root: string) => void;

function edit(root: string, file: string, from: string | RegExp, to: string): void {
  const path = join(root, file);
  const text = readFileSync(path, "utf8");
  const next = text.replace(from, to);
  assert.notEqual(next, text, `edit did not apply to ${file}`);
  writeFileSync(path, next);
}

const CASES: Array<{ name: string; expect: RegExp; change: Edit }> = [
  {
    name: "Layer 0 doing I/O",
    expect: /error arch\/layer-dag src\/secrets\.ts: Layer-0 module imports node:fs/,
    change: (root) => appendFileSync(join(root, "src/secrets.ts"), '\nimport "node:fs";\n'),
  },
  {
    name: "a new import cycle",
    expect: /error arch\/no-cycles src\/zz-a\.ts: import cycle of 2 files/,
    change: (root) => {
      writeFileSync(join(root, "src/zz-a.ts"), 'import "./zz-b.ts";\n');
      writeFileSync(join(root, "src/zz-b.ts"), 'import "./zz-a.ts";\n');
    },
  },
  {
    name: "an oversized new file",
    expect: /error budget\/file-loc src\/zz-big\.ts: 700 LOC > 600/,
    change: (root) => writeFileSync(join(root, "src/zz-big.ts"), "export const x = 1;\n".repeat(700)),
  },
  {
    name: "a --token flag",
    expect: /error sec\/no-mcp-token-flag src\/mcp\/cli\.ts: parseArgs declares a --token flag/,
    change: (root) => edit(root, "src/mcp/cli.ts", '"token-file": { type: "string" },', 'token: { type: "string" },'),
  },
  {
    name: "an exported token property",
    expect: /error sec\/no-mcp-token-flag src\/mcp\/cli\.ts: exported Options has a token property/,
    change: (root) => appendFileSync(join(root, "src/mcp/cli.ts"), "\nexport interface Options { token: string }\n"),
  },
  {
    name: "real comments among regex and template literals",
    expect: /error comments\/no-historical-tags test\/zz-comments\.ts: 2 comments/,
    change: (root) =>
      writeFileSync(
        join(root, "test/zz-comments.ts"),
        `const pattern = /[//] Round 1/; /* Round 2 */
const value = \`head \${fn(/* Round 3 */)} // Round 4\`;`,
      ),
  },
  {
    name: "a tool missing from README.md",
    expect: /error sync\/mcp-skill-tools README\.md: does not document tools: prune/,
    change: (root) => edit(root, "README.md", "`prune`", "prune"),
  },
  {
    name: "drift between claude-worker and claude-auth.ts",
    expect: /error sync\/claude-worker-scrub libexec\/claude-worker: .*prefix:REX_PACK_/,
    change: (root) => edit(root, "libexec/claude-worker", "|REX_PACK_[A-Za-z0-9_]*", ""),
  },
  {
    name: "a review tag in a test comment",
    expect: /error comments\/no-historical-tags test\/helpers\/fake-rex-cli\.ts/,
    change: (root) => appendFileSync(join(root, "test/helpers/fake-rex-cli.ts"), "\n// Round 3: fixed.\n"),
  },
  {
    name: "a new provider importing the host runtime",
    expect: /error arch\/layer-dag src\/providers\/zz\.ts: provider imports host runtime src\/host\/eventlog\.ts/,
    change: (root) => writeFileSync(join(root, "src/providers/zz.ts"), 'import "../host/eventlog.ts";\n'),
  },
  {
    name: "a registered tool missing from TOOL_NAMES",
    expect: /error sync\/mcp-skill-tools src\/mcp\/tools\.ts: TOOL_NAMES and registered tools differ: .*\[help\]/,
    change: (root) =>
      edit(
        root,
        "src/mcp/tools.ts",
        "TOOLS.map((tool) => tool.name)",
        'TOOLS.map((tool) => tool.name).filter((n) => n !== "help")',
      ),
  },
  {
    name: "the wt subsystem importing its mcp sibling",
    expect: /error arch\/layer-dag src\/wt\/zz\.ts: feature subsystem wt imports sibling src\/mcp\/format\.ts/,
    change: (root) => writeFileSync(join(root, "src/wt/zz.ts"), 'import "../mcp/format.ts";\n'),
  },
  {
    name: "the stack subsystem importing its mcp sibling",
    expect: /error arch\/layer-dag src\/stack\/zz\.ts: feature subsystem stack imports sibling src\/mcp\/format\.ts/,
    change: (root) => writeFileSync(join(root, "src/stack/zz.ts"), 'import "../mcp/format.ts";\n'),
  },
  {
    name: "mcp bypassing the stack facade",
    expect: /error arch\/layer-dag src\/mcp\/zz\.ts: feature subsystem mcp imports sibling src\/stack\/ops\.ts/,
    change: (root) => writeFileSync(join(root, "src/mcp/zz.ts"), 'import "../stack/ops.ts";\n'),
  },
  {
    name: "a raw Trojan Source bidi override",
    expect: /error sec\/no-raw-bidi src\/zz-bidi\.ts: 1 raw invisible\/bidi characters \(U\+202E\)/,
    change: (root) => writeFileSync(join(root, "src/zz-bidi.ts"), `export const admin = "user\u202E";\n`),
  },
  {
    name: "a hardcoded provider list outside the registry",
    expect: /error sync\/provider-exhaustiveness src\/zz-providers\.ts: 1 hardcoded provider lists/,
    change: (root) =>
      writeFileSync(join(root, "src/zz-providers.ts"), 'export const ids = ["claude", "codex", "muse"];\n'),
  },
  {
    name: "HostSpec.provider drifting from PROVIDER_IDS",
    expect:
      /error sync\/provider-exhaustiveness src\/protocol\/host\.ts: HostSpec\.provider must be z\.enum\(PROVIDER_IDS\)/,
    change: (root) => edit(root, "src/protocol/host.ts", "z.enum(PROVIDER_IDS)", 'z.enum(["claude", "codex"])'),
  },
  {
    name: "a provider registry that is not exhaustive",
    expect:
      /error sync\/provider-exhaustiveness src\/providers\/registry\.ts: PROVIDERS must satisfy Record<ProviderId, ProviderDescriptor>/,
    change: (root) => edit(root, "src/providers/registry.ts", "satisfies Record<ProviderId, ProviderDescriptor>", ""),
  },
];

async function guardrails(root: string): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await run(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(root, "scripts", "check-guardrails.ts")],
      {
        env: { ...process.env, REX_PACK_GUARDRAILS_ROOT: root },
      },
    );
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, output: e.stdout + e.stderr };
  }
}

function copyRepo(root: string): void {
  for (const entry of COPIED) cpSync(join(REPO, entry), join(root, entry), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"), "dir");
}

// Each guardrail process starts its own native TypeScript service.
test("guardrails pass on a clean copy and catch each injected violation", { concurrency: 2 }, async (t) => {
  const clean = tempDir(t, "rex-pack-guardrails-");
  copyRepo(clean);
  const baseline = await guardrails(clean);
  assert.equal(baseline.code, 0, baseline.output);
  assert.match(baseline.output, /, 0 errors/);
  await Promise.all(
    CASES.map((c) =>
      t.test(c.name, async (t) => {
        const root = tempDir(t, "rex-pack-guardrails-");
        copyRepo(root);
        c.change(root);
        const result = await guardrails(root);
        assert.equal(result.code, 1, `expected a failure\n${result.output}`);
        assert.match(result.output, c.expect);
      }),
    ),
  );
});
