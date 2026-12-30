# Agent guidance

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the architecture, extension recipes, and guardrails.
For MCP changes, also read [docs/http-mcp.md](docs/http-mcp.md). Run the
[platform checks](CONTRIBUTING.md#platform-checks) before you call work done.

- macOS is supported. Run `npm run check && npm test && npm run test:pack` on macOS.
- Linux support is best effort. Run the fast Ubuntu checks and tests for the affected behavior.
  Investigate new failures and report existing failures separately, with evidence from the base revision.
- Preserve macOS behavior and test coverage. Verify platform-sensitive changes on macOS before
  release. Report any missing verification.

## Workflow

- When starting an interactive parent session to run rex-pack in Rex, use `codex --no-daemon`
  (if `codex --help` lists it) or `agy --no-server` so the session doesn't inherit a shared
  daemon's stale `REX_BLOCK`. This applies to the parent session. Leave worker arguments alone.
  In a shared session, `REX_BLOCK` and `rex whoami` can identify another pane. If you can't
  verify the caller, ask which session and pane to use before launching workers.
- Create or enter worktrees with `rex-pack wt <name>` (or the MCP `wt` tool); they live in
  `~/.rex-pack/worktrees/<repo>/<name>` beside worker worktrees (`launch --worktree`). Clean up with
  `rex-pack wt cleanup <name>` (or `--merged`). Don't create them by hand with `git worktree add`.
- Run `git push` as its own standalone command (never chained with `&&`, `;`, or `cd ... &&`) so
  prefix-based permission allowlists match it.
- Use `.agent-artifacts/<branch-or-task>/` at the repo root as a git-ignored scratchpad for notes,
  experiments, logs, and screenshots. Never commit it; move anything worth keeping into the repo.

## Consolidated worker board (experimental)

> [!IMPORTANT]
> Keep pane-per-worker as the default. Enable consolidated mode only when requested.
> This uses [Rex custom blocks](https://www.superlogical.com/rex/changelog#server-1.1.0-preview.2)
> and changes the host’s Lua configuration.

Follow
[the consolidated worker board setup](README.md#consolidated-worker-board-experimental) on the Rex
server host. Run `rex-pack config set layout consolidated` to install the bundled Lua
plugin and reload Rex configuration on a compatible server. Verify `nativeBoard: true`
with `rex-pack doctor --json` and the saved layout with `rex-pack config`.
Use `rex-pack config set layout panes` to switch back and `rex-pack config unset layout` before a downgrade. If support is missing,
report the pane fallback and leave the server running.

## Rex compatibility

- Support the current stable Rex Server. For new Rex APIs, check the advertised method and
  argument schema at runtime. Share the probe and decision with `doctor` (see
  `src/sys/rex-command.ts` and `src/protocol/terminal.ts`). Check protocol revision requirements on both ends.
  Do not infer capabilities from release versions.
- Test supported, missing, partial and unknown responses. Keep a safe stable path. Never
  repeat a write if the server might have applied it. If a higher minimum is necessary,
  document the reason, affected users and migration steps.
- For compatibility changes, verify stable and the relevant preview with permission for
  live turns. Record exact versions, API revisions, date, transports and gaps in
  [live verification](docs/live-verification.md). Keep the README recommendation in sync.

## Project tracking

If a task came from a ticket (Notion, Linear, GitHub Issues), keep it current:

- Move it to in progress when you start and to done when the work is merged or pushed. If you
  stop partway, leave it in progress or blocked and say why.
- When you finish, add a short note: what changed, and the commit or pull request.
- Record scope decisions on the ticket, not only in the conversation.
- Don't create, close, or reword other tickets unless asked.

## Pull requests

- Follow [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md): short emoji-marked
  bullets, no file-by-file lists.
- Before opening a PR, suggest running `REX_PACK_LIVE=1 npm run test:live` (with flags matching the
  change) rather than running it unprompted, and note in the PR whether live verification was run or
  not.

## Maintenance

For dependency reviews and Rex release checks, follow the
[rex-pack maintenance skill](.agents/skills/rex-pack-maintenance/SKILL.md).
Agents without skill discovery can read that file directly.

For an npm release, use the [rex-pack release skill](.agents/skills/rex-pack-release/SKILL.md)
and [maintainer guide](docs/releasing.md). Staging requires authorization.
The maintainer approves the staged package on npm.
