# Contributing to rex-pack

## 🧭 Quick start

Use Node 26.15.1 or later. Earlier Node 26 builds have a [critical JSON.parse vulnerability](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).
For a dedicated install, follow the [update instructions](docs/install.md#updating-rex-pack).
For development, use `npm run build` and `node dist/cli.js` from your worktree. If you use
`npm link`, repeat it after switching Node versions. Keep linked development builds separate
from the install you use to run workers.

Run `npm ci` from the repository root, then follow the checks for your platform.

## Platform checks

For npm release preparation, staging and approval, see [Releasing rex-pack](docs/releasing.md).

**macOS** is the supported platform. Run the full suite before submitting changes and before
release. Verify platform-sensitive changes on macOS before release.

```sh
npm run check      # Biome lint/format + strict tsc + scripts/check-guardrails.ts
npm test           # build, then real-process integration tests + security tables
npm run test:pack  # build, then the packed-tarball smoke test
```

**Linux** support is best effort. Run the fast Ubuntu checks below and tests for the behavior
you changed. If a test uses the built CLI, run `npm run build` first.

```sh
npm run check
node --test --experimental-strip-types test/security-tables.test.ts test/integration/guardrails.test.ts
```

Investigate new failures. Compare with the base revision in the same environment and report
existing failures separately. Preserve macOS behavior and test coverage. A Linux-only failure
in the optional full suite does not by itself block a release.

**Live verification** uses real Rex panes and signed-in CLIs on macOS. Get permission before
running `REX_PACK_LIVE=1 npm run test:live` because worker turns consume quota.
See [docs/live-verification.md](docs/live-verification.md).

## 🏗️ Architecture

`src/` is a layered, acyclic module graph. Every import points to the same layer or lower. The
`arch/layer-dag` and `arch/no-cycles` guardrails enforce this on every run.

```text
Layer 5  src/cli.ts                     composition root: COMMANDS table, dispatch
           │
Layer 4  src/mcp/   src/stack/   src/update/   src/usage/   src/wt/   feature subsystems
           │   (siblings never import each other, except mcp -> usage/index, stack/index)
           │
Layer 3  ops.ts jobs.ts lifecycle.ts resume.ts prune.ts playbooks.ts workers.ts
         trust.ts transport.ts jobfiles.ts admin.ts src/transports/
           │   (jobs.ts and ops.ts never branch on transport name)
           │
Layer 2  src/providers/  (registry.ts is the single source of provider truth)
         src/host/       (only host/main.ts imports providers/registry.ts)
           │
Layer 1  src/sys/ config.ts store.ts worktrees.ts rex.ts     OS, storage, Rex
           │
Layer 0  src/protocol/ src/ui/ secrets.ts     pure schemas and formatting, zero I/O
```

`layerOf()` in `scripts/check-guardrails.ts` is the authoritative mapping. A new file under a
listed folder inherits that folder's layer; any other new `src/*.ts` file is Layer 3.

## 🔌 Extension recipes

Each extension point is a declarative table. Missing a required entry is a type error or a
guardrail failure, not a silent gap.

### 1. A new provider (structured protocol or ACP)

1. Add the id to `PROVIDER_IDS` and `PROVIDER_LABELS` in `src/protocol/common.ts`.
2. Add a descriptor to `PROVIDERS` in `src/providers/registry.ts`. For an ACP agent, declare an
   `AcpAgent` (see `opencodeAcp`) and return `new AcpSession(spec, hooks, yourAgent)`. For a native
   protocol, add `src/providers/<name>.ts` built on `RpcProcess` and `shared.ts`.
3. Add its trust policy in `src/trust.ts` and worker defaults in `src/workers.ts`.

`PROVIDERS` and the trust table `satisfies Record<ProviderId, ...>`, so a forgotten entry fails
`tsc`. `sync/provider-exhaustiveness` rejects hardcoded provider lists anywhere else.

### 2. A new transport

1. Implement the full `Transport` interface from `src/transport.ts` in `src/transports/<name>.ts`.
2. Register it in the `TRANSPORTS` map in `src/transport.ts`.

`budget/no-transport-branching` fails if `jobs.ts` or `ops.ts` checks `transport.name` or
`job.transport`; put behavior differences behind the interface instead.

### 3. A new CLI command

1. Add the operation to `src/ops.ts` (shared by CLI and MCP).
2. Add one `command({...}, run)` entry to `COMMANDS` in `src/cli.ts`, and a line to the usage text.

Subsystem commands live in `src/mcp/cli.ts`, `src/stack/cli.ts`, `src/update/cli.ts`, and `src/wt/cli.ts`.

### 4. A new MCP tool

1. Add one `defineTool({...})` entry to `TOOLS` in `src/mcp/tools.ts`, calling into `ops.ts`.
2. Document the tool in `skills/rex-pack/SKILL.md` and `README.md`.

`TOOL_NAMES` derives from `TOOLS`; `sync/mcp-skill-tools` fails until both docs list the tool.

### 5. A new usage source

1. Write a `UsageSource` (see `src/usage/cli-sources.ts`) and add it to `builtIn` in
   `src/usage/index.ts`.
2. Add the provider's chart accent to `USAGE_ACCENTS` in `src/usage/types.ts`.

A provider with no source reports "doesn't report usage." without spawning anything.

### 6. A new update target

Add one entry to `CLI_ADAPTERS` in `src/update/adapters.ts` (`command`, `aliases`,
`nativeUpdateArgs`, `versionPrefix`/`versionSuffix`, `procBin`/`procPath`, optional probe extras).
`src/update/scripts.ts` generates the shell process matchers from this table.

## 🛡️ Guardrail reference

`npm run check` runs three tools. Every finding is an error; there is no allowlist.

**Biome** (`biome.json`): lint and format (2-space indent, double quotes, 120 columns), including
unused imports/variables, `noExplicitAny`, empty blocks, and switch hygiene.

**TypeScript** (`tsconfig.json`): `strict`, `noUncheckedIndexedAccess`,
`exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `noUnusedLocals`, `noUnusedParameters`,
`noImplicitReturns`.

**`scripts/check-guardrails.ts`** (TypeScript compiler API, no extra dependencies):

| Rule | What it enforces |
|---|---|
| `arch/layer-dag` | Imports point down the layer graph; Layer 0 does no I/O; Layer 4 siblings stay isolated (`mcp` reaches only the `usage/index.ts` and `stack/index.ts` facades); host runtime stays provider-agnostic |
| `arch/no-cycles` | Zero import cycles in `src/` |
| `arch/no-test-code-in-src` | No `fake.ts` files or test hooks (`REX_PACK_FAKE_*`, `--fake`, ...) in `src/` |
| `budget/file-loc` | Each `src/` file is at most 600 lines (`src/providers/claude.ts`: 680) |
| `budget/function-loc` | Each function body is at most 100 lines |
| `budget/no-transport-branching` | `jobs.ts` and `ops.ts` never branch on the transport name |
| `sec/no-mcp-token-flag` | MCP CLI and service never accept a `--token` flag |
| `sec/mcp-env-scrub` | `REX_PACK_MCP_TOKEN` is scrubbed at startup; services never embed tokens or Rex env |
| `sec/mcp-http-no-cwd` | HTTP mode uses `cwd: null` and never falls back to `process.cwd()` or client roots |
| `sec/mcp-stdio-gate` | stdio mode keeps its strict `REX_BLOCK` gate |
| `sec/mcp-sdk-redaction` | The installed MCP SDK still exposes the error-redaction hook |
| `sec/no-raw-bidi` | No raw invisible or bidi control characters in `src/`, `scripts/`, `test/`; use `\u` escapes |
| `sync/mcp-skill-tools` | Every MCP tool is documented in `SKILL.md` and `README.md`; `help` serves `SKILL.md` |
| `sync/claude-worker-scrub` | `libexec/claude-worker` scrubs the same env vars as `claude-auth.ts` |
| `sync/provider-exhaustiveness` | Provider lists derive from `PROVIDER_IDS`; registries are exhaustive |
| `comments/no-historical-tags` | No review-round or plan tags in comments |
| `comments/no-banners` | No decorative divider comments |
| `comments/density-and-tags` | Comment policy below |

`test/integration/guardrails.test.ts` injects one violation per rule into a scratch copy and
checks that it fails with the right rule and file.

## 💬 Comment policy

- Code says what; comments say why, and only when types, lint, and tests cannot.
- In `src/`, comment lines stay at or under 8% of each file.
- A comment block longer than two lines starts with `INVARIANT:`, `SAFETY:`, or `PROTOCOL:`.
- No banners, no review or plan tags, no comment-only `if`/`catch` blocks.

## 🧪 Testing philosophy

- Prefer integration tests that run the built `dist/cli.js`, real MCP clients, and real child
  processes (`test/integration/`), with scripted fakes only at the edge (`test/helpers/`).
- Prefer a static guardrail over a unit test when a rule is structural.
- Table tests (`test/security-tables.test.ts`) cover pure security parsing and redaction.
- Live behavior against real Rex and signed-in CLIs is `npm run test:live`, run by a human or an
  agent and attached to the PR as a receipt.

## 📬 Pull requests

[GitHub Actions](.github/workflows/ci.yml) runs the required fast Ubuntu checks on pull requests
and pushes to `main`. You can also run the full Linux suite manually with `workflow_dispatch`
and `full_suite: true`. CI does not run macOS or live tests.
[Dependabot auto-merge](.github/workflows/dependabot-auto-merge.yml) runs `npm test` and
`npm run test:pack` on an eligible pull request head before arming auto-merge.

Use [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md). Report the platform,
checks run, failures and any missing macOS or live verification.
