# Changelog

## 2.0.0

- Remove the optional `rex-pack rexling` command and its background service. If you enabled it,
  [uninstall it with 1.2.0](docs/install.md#retiring-the-optional-rexling-companion) before upgrading.
  Existing worker commands, Pi RPC and worktrees still work as before.
- Pass the caller's PATH to Rex worker panes so they can find the same tools as the launching shell.

## 1.2.0

- Add native Pi RPC support (`use: pi`, Pi `>= 1.1.0`) including interactive extension dialogs
  (`select`, `confirm`, `input`, `editor`) with timeout expiry and cancellation handling.
- Add the optional macOS Rexling companion (`rex-pack rexling`), off by default until explicitly
  configured: read-only pre-setup inspection (`status --json`), Mac-first and phone-guided setup
  over authenticated Tailscale HTTPS or verified SSH, versioned device grants (`scopeVersion: 1`),
  explicit `--providers on|off` opt-in, drain-guarded updates with rollback, and history retention
  with explicit `--purge-history`.
- Enforce production Reader provider boundaries: reviewed `Write`-only in-project permissions for
  Claude (`PreToolUse` plus pre/post-approval rechecks), text-only `sandbox-exec` chat with
  `session/load` replay for Antigravity (`agy` `1.6.5`), and text-only chat with
  `--no-tools --exclude-tools "*"`, zero-tools extension attestation, literal-text guard, and
  fail-closed dialog refusal for Pi (`pi-inkling` / `pi`).
- Pin direct runtime dependencies and support a private non-`-g` npm prefix (`~/.rexling/prefix`)
  that omits the unused optional native Claude platform binary on Apple Silicon.

## 1.1.0

- Opt in to the experimental Rex custom block with `rex-pack config set layout consolidated`.
  Compatible local servers get automatic plugin setup. Pane-per-worker remains the default.
- Inspect workers, pick answers and reply to conversational questions in one right split.
- CLI and MCP `ls` refresh active structured workers and save completed turn results.

## 1.0.1

- npm installs the pinned Claude Agent SDK on fresh installs and updates. Claude workers
  use your signed-in CLI. See the [install guide](docs/install.md#claude-workers) for disk usage.
- `rex-pack doctor` and `rex-pack workers --check` distinguish Claude sign-in from
  readiness and suggest a repair when the structured worker cannot load the SDK.

## 1.0.0

First npm release. Install the CLI with `npm install -g --prefix ~/.local rex-pack`,
then run `rex-pack install-skill` to link the bundled skill for Codex and Claude Code.

- Delegate work to coding agents in Rex panes and collect their reports.
- Use Git worktrees and saved playbooks to coordinate parallel work.
- Run the CLI or connect through MCP. HTTP connections require a bearer token.
- Check installation paths with `rex-pack doctor` and update with `rex-pack update --only rex-pack --yes`.

See the [installation guide](docs/install.md) for prerequisites, migration and optional Claude support.
