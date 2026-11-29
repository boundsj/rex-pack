# Plan: prune old job state on request

Status: implementation plan, 2026-11-29. Repo: `rex-pack`.

Goal: `rex-pack prune [--older-than 30d] [--dry-run]` removes finished jobs older than a cutoff
(job folder, host folder, and `jobs.sqlite` row together), then runs `VACUUM`. Cleanup only runs
when someone asks for it. There is no automatic sweep, no stored sweep time, no `auto_vacuum`,
and no launchd or cron job.

## Scope

1. `src/prune.ts` holds the logic. `cli.ts` adds the `prune` command and help line.
2. A job is a candidate when its live status (from `liveStatus`, the same call `status` uses; for
   pane jobs that is the stored row, as `ls` shows) is finished (`done`, `no_result`, `error`,
   `exited`, `cancelled`) and `finished_at` (or `created_at` if unset) is older than the cutoff.
3. A candidate is kept, with a reason, when any of these is true:
   - status is `launching`, `running`, or `blocked`
   - `block_id` is set and `rex.exists(block_id)` (the same check `cleanup` uses for "existed")
   - the job still records a rex-pack worktree (`worktreeOf(job)` non-null). `cleanup` clears
     these fields only after it removes the worktree, so recorded fields mean either `cleanup`
     kept it (work not combined, reason from `integration()`) or `cleanup` has not run yet.
     Removing the row would lose the only record of that worktree and branch.
   - host jobs: the `host.started` process is still alive (`hostAlive`)
   - its `job_dir` is not `<state>/jobs/<id>`, so prune never removes a path outside the state dir
4. If Rex can't confirm the caller's own pane exists, prune refuses to run, since a broken Rex
   would make every pane look closed.
5. Host folders under `hosts/` that have no job row and whose host process is gone (no
   `host.started`, or `hostAlive` false) are removed too.
6. Hosts remove their own socket and token on a clean exit (`src/host/host.ts` shutdown).
7. `launch` writes one line to stderr when the prunable state (`jobs/`, `hosts/`,
   `jobs.sqlite*`) passes 500 MB. stdout stays pure JSON.
8. `--dry-run` lists what would go and the bytes freed, and changes nothing.
9. `durationMs` accepts a `d` suffix.

## Retained behavior

- `ls`, `status`, `cleanup`, `result` are unchanged. Worktrees are never touched by prune.
- Orphan `jobs/<id>` folders with no row are left alone (not in scope).

## Acceptance checks

- Tests: cutoff boundary, each never-prune case, dry run changes nothing and reports bytes,
  orphan host folder removal (dead vs live host), VACUUM shrinks the file, Rex-unreachable
  refusal, host deletes socket and token on exit, launch hint threshold.
- `npm test` passes. Help text lists prune. README and skill mention prune.
- `--dry-run` against the real state does not list the running worker itself.
