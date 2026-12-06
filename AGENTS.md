# Agent guidance

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the architecture, extension recipes, and guardrails.
Run `npm run check && npm test` before you call work done. For MCP changes, also read
[docs/http-mcp.md](docs/http-mcp.md); its security rules are enforced by `npm run check`.

## Workflow

- Put git worktrees in `.worktrees/` at the repo root (`git worktree add .worktrees/<name> -b <branch>`).
  It is git-ignored. Don't create worktrees anywhere else.
- Run `git push` as its own standalone command (never chained with `&&`, `;`, or `cd ... &&`) so
  prefix-based permission allowlists match it.
- Use `.agent-artifacts/<branch-or-task>/` at the repo root as a git-ignored scratchpad for notes,
  experiments, logs, and screenshots. Never commit it; move anything worth keeping into the repo.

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
