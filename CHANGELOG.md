# Changelog

## 1.0.0

First npm release. Install the CLI with `npm install -g --prefix ~/.local rex-pack`,
then run `rex-pack install-skill` to link the bundled skill for Codex and Claude Code.

- Delegate work to coding agents in Rex panes and collect their reports.
- Use Git worktrees and saved playbooks to coordinate parallel work.
- Run the CLI or connect through MCP. HTTP connections require a bearer token.
- Check installation paths with `rex-pack doctor` and update with `rex-pack update --only rex-pack --yes`.

See the [installation guide](docs/install.md) for prerequisites, migration and optional Claude support.
