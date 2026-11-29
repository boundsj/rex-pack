# Agent guidance

## Worktrees

Put git worktrees in `.worktrees/` at the repo root, for example
`git worktree add .worktrees/<name> -b <branch>`. The folder is git-ignored. Don't create worktrees
beside the repo or anywhere else.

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
