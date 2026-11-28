<p align="center">
  <img src="docs/banner.svg" alt="rex-pack: one agent in Rex leading a pack of Claude, Codex, and Neon workers" width="100%">
</p>

# rex-pack 🦖

**Orchestrate subagents, in Rex.** From the coding agent you're already talking to in
[Rex](https://www.superlogical.com/rex), delegate to other agents in their own harnesses including **Claude Code**, **Codex**, **Google Neon**, and more. Each worker gets its own Rex pane and runs in parallel on its own existing sign-in. Their results are folded into the main conversation automatically. All with the Rex setup, agent harnesses, and subscriptions you already use.

> [!NOTE]
> rex-pack is an independent project. It is not made by, affiliated with, or endorsed by
> Superlogical, the makers of Rex.

## 🚀 Set it up: paste this to your agent

Open your coding agent (Claude Code, Codex, or similar) **inside a Rex terminal** and paste:

```text
Set up rex-pack (https://github.com/boundsj/rex-pack) for me.

1. Check prerequisites and tell me what's missing before installing anything:
   - macOS, and you are running inside a Rex pane: `rex whoami --json` works and REX_BLOCK is set
   - Node 26 or newer (`node --version`) and `jq`
   - At least one worker CLI installed and signed in:
     `claude auth status`, `codex login status`, `agy models`
2. Clone the repo to ~/Developer/rex-pack (or wherever I keep code), then run
   `npm install && npm run build && npm test && npm link`.
3. Install the skill for all my agents by symlinking the repo's skills/rex-pack folder into
   ~/.claude/skills/rex-pack and ~/.agents/skills/rex-pack. Don't overwrite anything already there.
4. Confirm `rex-pack providers` runs, and report which providers are ready.
5. Ask me before running a live test job, since it uses that provider's quota.
```

That's it. Start a fresh agent session (skills load at startup) and try orchestration.

## 🦕 Then just ask

> "Use a Claude worker to write the parser and a Neon worker to write its tests, in parallel.
> Bring back both reports and review the diffs."

Your agent reads the `rex-pack` skill, writes each worker a brief, launches them in panes beside
you, waits, and reads their reports. Then it carries on with your task.

Workers work right in your current branch, side by side, each on the files its task covers. Want
them kept apart? Add "each in its own worktree" to your request.

## 🧰 The pack

Any coding agent CLI that Rex reports status for can join:

| Worker | CLI |
|---|---|
| `claude` | Claude Code |
| `codex` | Codex |
| `agy` (or `neon`) | Antigravity: Google Neon and other Gemini models |
| `pi` | Pi, with any model it's set up for, local ones included |
| `grok` | Grok Build |
| `muse` | Muse |

**Models are yours.** Each worker runs on whatever model its CLI is already set up to use. Want
something else? Just say so: "use Opus for this one" for a single job, or "make Neon high my
default agy worker" to save it. Your agent handles the rest, and every report starts with the
model the worker actually ran on.

Settings live in `~/.config/rex-pack/config.json`. Besides default models, you can name your own
workers there, like `opus` for Claude on Opus or `work` for a second Codex account.

## 🏠 Bring your own agent: local and custom models

Got a local model or a custom setup, like a shell alias that starts Pi on your own model server?
Ask your agent to add it to the pack:

```text
Add my `pi-inkling` alias to rex-pack as a worker named `inkling`.
Look at what the alias does, turn it into an executable wrapper script (ending in "$@") in
~/.local/bin, then save it with `rex-pack config set inkling.use pi` and
`rex-pack config set inkling.command <script path>`. Run one small test job and show me the report.
```

Then just ask for it: "have an inkling worker write the tests."

Why a script? Workers start in a fresh pane without your shell setup, so an alias or shell
function isn't visible there. The script also loads any keys at run time, so no secret goes into
the config file.

The same recipe works for a wrapper around any CLI in the pack, such as a second Claude account
(`use claude`). An agent can join only if it reports its status to Rex, since that's how rex-pack
knows a job is finished. rex-pack adds that for Pi with a small extension.

> [!WARNING]
> Pi has no approval prompts. A Pi worker acts with your full user permissions, so give it only
> work you'd run yourself.

## ⌨️ Driving it by hand

Agents do this for you, but it's all plain commands:

```sh
rex-pack workers                                      # who's in the pack
A=$(rex-pack launch -w claude -t "…" | jq -r .id)       # runs in the current directory
B=$(rex-pack launch -w agy -d ../wt-b --trust -t "…" | jq -r .id)   # or in another folder
rex-pack wait "$A" "$B"                               # parallel wait
rex-pack result "$A"                                  # the worker's full report
rex-pack cancel "$A"                                  # close its pane
rex-pack run -w codex -t "…"                          # launch + wait + result in one go
rex-pack config set claude.model claude-opus-5-5      # save a default model
```

`wait` exits **0** when everything is done, **10** if a worker needs you, **11** if one failed, and
**124** if one is still working (just `wait` again).

## 🛡️ Guard rails

- **Workers share your checkout, politely.** Each brief tells the worker other agents may be in
  the same folder, to change only its task's files, and to leave git alone (no commits, resets,
  or branch switches). Your agent reviews and integrates. Ask for worktrees when tasks overlap.
- **Trust is opt-in.** `--trust` answers a worker's folder-trust prompt only when it names that
  exact folder. Use it for folders made for the task or your own projects.
- **Hands off your permissions.** rex-pack auto-approves only a worker writing its own report.
  Anything else that needs approval comes back to you as `blocked`. Workers otherwise follow
  their CLI's own approval settings. For example, `agy` in `auto` mode edits without asking.
- **Your sign-ins, your quotas.** Claude workers drop `ANTHROPIC_API_KEY` so they use your
  Claude plan instead of an API key.
- **Reports aren't proof.** Agents should check the diff and run the tests before integrating.

## 🔍 How it works

```text
 you ↔ your agent (Rex pane)
          │  rex-pack launch / wait / result
          ▼
   brief.md ──► worker pane (claude | codex | agy | pi …) ──► result.md
          ▲                                   │
          └──── Rex program status: working → done
```

Every job gets a folder in `~/.local/state/rex-pack/jobs/<id>/` with `brief.md`, `result.md`,
`screen.txt`, and `launch.log`. Job metadata lives in a small SQLite file beside them.

**Where workers run.** By default, in your current directory and branch, side by side. Each brief
tells the worker other agents may share the folder, to change only its task's files, and to leave
git alone, so your agent stays in charge of combining and committing.

**Worktrees, when you ask.** With "each in its own worktree" in your request (`--worktree` by
hand), rex-pack makes a worktree in `~/.local/state/rex-pack/worktrees/<id>/` on a new branch
`rex-pack/<id>`, from your checkout's current commit. Uncommitted edits in your checkout aren't in
it, and launch warns you if there are any. The worker commits on its branch, and your agent
combines the work however it likes: merge, cherry-pick, squash, or copy.

**Cleanup.** `rex-pack cleanup` closes the workers' panes and removes each worktree and branch
rex-pack made, but only once every file that worker changed matches your checkout. Anything
uncommitted or not yet combined is kept, with the reason. `--force` throws it away. rex-pack never
touches worktrees it didn't make.

rex-pack drives the panes itself with the `rex` CLI: it opens a pane, gets past the folder-trust
prompt when allowed, types the brief, and follows Rex's status events until the turn that brief
started is over. Its orchestration model borrows from [T3 Code](https://github.com/pingdotgg/t3code),
and its pane handling from [rex-orchestrator](https://github.com/mkltxo/rex-orchestrator).

## License

[MIT](LICENSE).

Rex is a product of Superlogical. rex-pack is independent and unaffiliated.
