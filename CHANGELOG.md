# Changelog

## Unreleased

- Add DeepSeek Harness support (`dsh`, or `deepseek`) through its headless JSON mode, with follow-ups,
  model and effort selection, and `rex-pack update`. It has no ask-first approvals or usage report.

## 1.3.0

- Pass the caller's PATH to detached Rex worker panes so they can find the same tools as the launching shell.

## 1.2.0

- Add native Pi RPC support (`use: pi`, Pi `>= 1.1.0`) including interactive extension dialogs
  (`select`, `confirm`, `input`, `editor`) with timeout expiry and cancellation handling.
- Pin direct runtime dependencies.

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
