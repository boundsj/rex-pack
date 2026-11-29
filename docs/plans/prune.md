# Plan: prune old job state on request

Status: implementation plan, 2026-11-29. Repo: `rex-pack`.

Goal: `rex-pack prune [--older-than 30d] [--dry-run]` removes finished jobs older than a cutoff
(job folder, host folder, and `jobs.sqlite` row together), then runs `VACUUM`. Cleanup only runs
when someone asks for it. There is no automatic sweep, no stored sweep time, no `auto_vacuum`,
and no launchd or cron job.

## Scope

1. `src/prune.ts` holds the logic. `cli.ts` adds the `prune` command and help line.
2. Every check is read-only, so `--dry-run` changes nothing (no row reconciliation, no socket
   removal, no reaping, no git). `liveStatus` is not used, since it writes. A preview opens the
   database read-only and creates no state; a missing state folder gives an empty report.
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
6. A real run checks each job again under its pane lock, deletes the row only if every column
   still matches, then removes the folders. A failed DELETE or folder removal goes to `errors`
   (exit 1) with the path to remove by hand. Rows with an unparseable time are kept.
7. Orphan sweep, host folders only: `hosts/<id>` that no current row's job or host folder overlaps
   and whose host and provider are gone. Orphan `jobs/<id>` folders are out of scope. VACUUM
   runs on every real prune and reports whether the WAL checkpoint finished.
8. Hosts remove their own token and socket on exit, and on a startup failure after the host has
   claimed the job (exclusive event log create). A failure before that, such as unresolved trust,
   leaves the token for prune.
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
