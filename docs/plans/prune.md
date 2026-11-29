# Plan: prune old job state on request

Status: implementation plan, 2026-11-29. Repo: `rex-pack`.

Goal: `rex-pack prune [--older-than 30d] [--dry-run]` removes finished jobs older than a cutoff
(job folder, host folder, and `jobs.sqlite` row together), then runs `VACUUM`. Cleanup only runs
when someone asks for it. There is no automatic sweep, no stored sweep time, no `auto_vacuum`,
and no launchd or cron job.

## Scope

1. `src/prune.ts` holds the logic. `cli.ts` adds the `prune` command and help line.
2. Every check is read-only, so `--dry-run` changes nothing (no row reconciliation, no socket
   removal, no reaping). `liveStatus` is not used, since it writes.
3. A job is a candidate when its last activity is older than the cutoff: the row's times and,
   for host jobs, the newest event in its log (this catches turns started in the worker pane).
   A row still `running` or `blocked` whose host logged the turn's end counts as finished then.
4. A candidate is kept, with a reason, when any of these is true (when unsure, keep):
   - status is `launching`, `running`, or `blocked`, or a send is unfinished
   - a pane-started turn has not ended
   - its pane is open, or Rex can't say it is gone (`rex block inspect` exit 3 means gone)
   - it still records a worktree (`worktreeOf(job)` non-null; `cleanup` clears these only after
     removing the worktree)
   - the host is alive, the provider group is alive, or the provider exit is unconfirmed
   - its ID is not a plain folder name, or `job_dir` is not `<state>/jobs/<id>`
5. Prune refuses to run if Rex can't confirm the caller's pane, or if the state, `jobs/`, or
   `hosts/` folder is a link.
6. A real run checks each job again under its pane lock, deletes the row only if it is unchanged,
   then removes the folders. A folder left behind has no row and a later prune sweeps it.
7. Orphan sweeps: `hosts/<id>` with no row (rechecked just before removal) and no live host or
   provider; `jobs/<id>` with no row, older than the cutoff and at least 10 minutes old (launch
   makes the folder just before the row). VACUUM runs on every real prune and reports whether the
   WAL checkpoint finished.
8. Hosts remove their own token and socket on exit, including startup failures.
9. `launch` writes one line to stderr when the prunable state (`jobs/`, `hosts/`,
   `jobs.sqlite*`) passes 500 MB. stdout stays pure JSON.
10. `--dry-run` lists what would go and the bytes freed, and changes nothing.
11. `durationMs` accepts a `d` suffix.

## Retained behavior

- `ls`, `status`, `cleanup`, `result` are unchanged. Worktrees are never touched by prune.

## Acceptance checks

- Tests: cutoff boundary, each never-prune case, dry run changes nothing and reports bytes,
  orphan host folder removal (dead vs live host), VACUUM shrinks the file, Rex-unreachable
  refusal, host deletes socket and token on exit, launch hint threshold.
- `npm test` passes. Help text lists prune. README and skill mention prune.
- `--dry-run` against the real state does not list the running worker itself.
