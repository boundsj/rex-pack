# Agent guidance

## Worktrees

Put git worktrees in `.worktrees/` at the repo root, for example
`git worktree add .worktrees/<name> -b <branch>`. The folder is git-ignored. Don't create worktrees
beside the repo or anywhere else.

## Git

Run `git push` as its own standalone command (never chained with `&&`, `;`, or `cd ... &&`) so
prefix-based permission allowlists match it reliably.

## Scratch files

Use `.agent-artifacts/` at the repo root as a scratchpad for anything that helps the current
work but doesn't belong in the repo. The folder is git-ignored. For example:

- A Markdown summary of a change you just made, with screenshots or GIFs that show it.
- Temporary tests, scripts, and experiments to try before committing to an approach.
- Notes, logs, and captured output you want to refer back to.

Give each workstream its own subfolder, such as `.agent-artifacts/<branch-or-task>/`. Never
commit these files; if something there turns out to be worth keeping, move it into the repo
properly.

## Project tracking

If a task came from a ticket in a project tracker (such as Notion, Linear, or GitHub Issues),
keep that ticket current:

- Move it to in progress when you start, and to done when the work is merged or pushed. If you
  stop partway, leave it in progress or blocked and say why.
- When you finish, add a short note: what changed, and the commit or pull request.
- Record decisions that change the ticket's scope on the ticket itself, not only in the
  conversation.
- Don't create, close, or reword other tickets unless asked.

Skip this when the task didn't come from a ticket or you can't reach the tracker.

## Pull requests

Keep PR descriptions extremely to the point. A reviewer should get the picture in under a minute.

- Use short bullets, not paragraphs. Use emoji as section markers to make it easy to scan.
- Use a simple visualization when it says more than words: a small table, a before/after, an
  ASCII diagram, or captured output.
- Cover these, in this order, and skip any that don't apply:
  - 🎯 **What and why:** what changed and the user impact, in plain words.
  - 🧪 **Testing and proof:** what you ran and what it showed (test counts, live runs, output).
    Say what you didn't test.
  - ⚠️ **Caveats and tradeoffs:** risks, limits, follow-ups, and choices the reviewer should know.
- Leave out file-by-file change lists and anything the diff already shows.

## HTTP MCP server

See [docs/http-mcp.md](docs/http-mcp.md) for the `rex-pack mcp --http` and `rex-pack mcp service`
setup and security model. When changing MCP code:

- Keep stdio mode (`rex-pack mcp`) and its strict `REX_BLOCK` gate untouched.
- Never add a `--token` CLI flag or embed bearer tokens in service unit files, logs, or child env;
  tokens come from `--token-file` (`0600`), `REX_PACK_MCP_TOKEN_FILE`, or `REX_PACK_MCP_TOKEN`
  (scrubbed from `process.env` at startup).
- Keep `inParentFolder` auto-trust disabled in HTTP mode (`cwd: null`), and never fall back to
  `process.cwd()` or client `roots/list`.
- Keep the read-only `help` tool in sync with `skills/rex-pack/SKILL.md` so tool-only MCP clients
  can read the guide without MCP resource support.
