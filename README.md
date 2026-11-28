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

> "Use a Claude worker to write the parser and a Neon worker to write its tests, in parallel,
> each in its own worktree. Bring back both reports and review the diffs."

Your agent reads the `rex-pack` skill, writes each worker a brief, launches them in panes beside
you, waits, and reads their reports. Then it carries on with your task.

## 🧰 The pack

Any coding agent CLI that Rex reports status for can join:

| Worker | CLI | Status |
|---|---|---|
| `claude` | Claude Code | ✅ tested |
| `codex` | Codex | ✅ tested |
| `agy` (or `neon`) | Antigravity: Google Neon and other Gemini models | ✅ tested |
| `grok` | Grok Build | 🧪 untested |
| `muse` | Muse | 🧪 untested |

**Models are yours.** Each worker runs on whatever model its CLI is already set up to use. Want
something else? Just say so: "use Opus for this one" for a single job, or "make Neon high my
default agy worker" to save it. Your agent handles the rest, and every report starts with the
model the worker actually ran on.

Settings live in `~/.config/rex-pack/config.json`. Besides default models, you can name your own
workers there, like `opus` for Claude on Opus or `work` for a second Codex account.

## ⌨️ Driving it by hand

Agents do this for you, but it's all plain commands:

```sh
rex-pack workers                                      # who's in the pack
A=$(rex-pack launch -w claude -d ./a --trust -t "…" | jq -r .id)
B=$(rex-pack launch -w agy    -d ./b --trust -t "…" | jq -r .id)
rex-pack wait "$A" "$B"                               # parallel wait
rex-pack result "$A"                                  # the worker's full report
rex-pack cancel "$A"                                  # close its pane
rex-pack run -w codex -d ./c -t "…"                   # launch + wait + result in one go
rex-pack config set claude.model claude-opus-5-5      # save a default model
```

`wait` exits **0** when everything is done, **10** if a worker needs you, **11** if one failed, and
**124** if one is still working (just `wait` again).

## 🛡️ Guard rails

- **Each worker gets its own directory.** Two workers in one folder are refused, so use worktrees.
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
   brief.md ──► worker pane (claude | codex | agy) ──► result.md
          ▲                                   │
          └──── Rex program status: working → done
```

Every job gets a folder in `~/.local/state/rex-pack/jobs/<id>/` with `brief.md`, `result.md`,
`screen.txt`, and `launch.log`. Job metadata lives in a small SQLite file beside them.

Driving the Rex panes (startup dialogs, typing at the input box, waiting on each agent's own status)
is handled by [rex-orchestrator](https://github.com/mkltxo/rex-orchestrator), vendored unmodified
under its MIT license in `vendor/`.

| File | Job |
|---|---|
| `src/cli.ts` | The `rex-pack` command |
| `src/jobs.ts` | launch, wait, status, result, send, cancel |
| `src/workers.ts` | How to start each worker CLI |
| `src/config.ts` | Your saved defaults and worker names |
| `src/store.ts` | SQLite job records |
| `skills/rex-pack/SKILL.md` | Teaches your agent to delegate |

## ✅ Tested

Tested on macOS with Rex 0.1.0-preview.23 and Node 26. A Claude Code parent sent a task to each
of the three tested workers and got a full report back from each, and a worker with no model
picked ran on its CLI's own default. A mixed Claude + Neon run went in
parallel. `npm test` runs the unit tests against a fake Rex driver.

Not yet tested: Codex as the parent agent. Codex hides Rex's environment from its shell, so
prefix calls with `REX_SESSION=… REX_BLOCK=…` (the skill explains).

## License

[MIT](LICENSE). Vendored rex-orchestrator keeps its own MIT notice in
`vendor/rex-orchestrator/LICENSE`.

Rex is a product of Superlogical. rex-pack is independent and unaffiliated.
