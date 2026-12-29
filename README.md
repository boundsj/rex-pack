<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/banner.svg" alt="rex-pack: one agent in Rex leading a pack of Claude, Codex, and Neon workers" width="100%">
</p>

# rex-pack 🦖

**Orchestrate a pack of coding agents, right inside [Rex](https://www.superlogical.com/rex).**
From the agent you're already talking to, delegate work to **Claude Code**, **Codex**, **Google Neon (`agy`)**, **Pi** (including local models), **Grok**, **OpenCode**, and **Muse**—all on the harnesses and sign-ins you already use. Workers run in parallel beside you, and their reports come straight back into your main conversation.

<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/pack.gif" alt="Your agent launches Claude, Codex, and Muse workers in panes beside it. Each reports its status to Rex, and their reports come back to your agent." width="100%">
</p>

> [!NOTE]
> rex-pack is an independent project, not made by or affiliated with Superlogical, the makers of Rex.
> **macOS** (Apple Silicon) is supported; **Linux** is best effort; **Windows** is unsupported.

---

## Optional Rexling companion (macOS, Dev-only)

`rex-pack` includes an optional, off-by-default **Dev-only** Rexling companion (`rex-pack rexling`,
not yet in a public npm release) for connecting Rexling to Reader threads on macOS with plain
Node/npm (no `mise` required). Login startup (`--login on|off`) is optional and off by default,
updates share the Reader drain guard, single-device revocation (`--revoke-device`) keeps other
enrolled devices, and uninstall removes all companion device grants while preserving shared tools
and Reader history unless `--purge-history` is passed. See
[docs/install.md](docs/install.md#optional-rexling-companion-macos-dev-only) for Mac-first and
phone-guided setup, optional login, update, revocation, and removal steps.

---

## 🚀 Set it up: paste this to your agent

Open your coding agent **inside a Rex terminal** (if you use Codex as the parent, start it with `codex --no-daemon` when available—see [#74](https://github.com/boundsj/rex-pack/issues/74)) and paste:

```text
Set up rex-pack (https://github.com/boundsj/rex-pack) for me.

1. Check prerequisites and tell me what's missing before installing anything:
   - macOS, running inside a Rex pane (`rex whoami --json` works and REX_BLOCK is set)
   - Node 26.15.1 or newer (`node --version`) and `jq`
   - At least one worker CLI installed and signed in
     (`claude auth status`, `codex login status`, `agy models`, `pi --version`, `grok`, `opencode auth list`, or `muse usage`)
2. If rex-pack isn't installed yet, run `npm install -g --prefix ~/.local rex-pack` and verify
   `~/.local/bin` is on PATH. (For a Git checkout or migration, see docs/install.md.)
3. Run `rex-pack install-skill`, `rex-pack doctor`, and `rex-pack workers --check`.
   For Claude, verify `check.ready` for its selected transport and report any suggested fix.
4. Ask me before running a live test job, since it uses that worker's quota.
```

Start a fresh agent session (skills load at startup), and you're ready to go.
Need manual install, update, or uninstall steps? See [docs/install.md](https://github.com/boundsj/rex-pack/blob/main/docs/install.md).

---

## 💬 Just ask your agent

Once the skill is installed, you don't need to memorize commands—just tell your agent what you want:

- **Run workers in parallel:**
  > *"Have a Claude worker write the parser and a Neon worker write its tests, in parallel. Bring back both reports and review the diffs."*
- **Keep overlapping work isolated:**
  > *"Run both workers in their own worktrees so they don't step on each other."*
- **Pick a model, effort, or speed:**
  > *"Use Opus for this one."* · *"Make Neon high my default agy worker."* · *"Run Codex fast on this."*
- **Check headroom before a big run:**
  > *"Check my rex-pack usage before launching the pack."*

Your agent writes each worker a brief, launches them beside you, waits for their status events, folds their reports back in, and closes finished panes automatically.

---

## 🎛️ Consolidated worker board (experimental)

> [!TIP]
> **Experimental · opt-in on Rex `1.1.0-preview.2+`.** Instead of opening a pane per worker,
> keep typing in your main pane while every structured worker shares a single native Rex board on
> the right. Each worker still gets its own pane by default unless you turn this on.

<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/board.gif" alt="Experimental consolidated board: you keep typing in your agent's pane while Claude, Codex, Pi, and agy workers share one board, where you select a worker, answer its question inline, peek at its terminal with o, and press Esc to return to the list." width="100%">
</p>

**Try it with a prompt:**
> *"Enable consolidated mode for rex-pack and check `rex-pack doctor`."*

**Switch back anytime:**
> *"Switch rex-pack back to individual panes."*

On the board: **↑/↓** picks a worker · **Enter** inspects it, answers a question, or sends a follow-up · **o** peeks at or hides the worker's live terminal · **Esc** returns to the list.

<details>
<summary>Details: Rex preview requirement, plugin installation, and offline demo</summary>

- Uses [Rex's experimental Lua custom blocks](https://www.superlogical.com/rex/changelog#server-1.1.0-preview.2) (`rex.block_type` + `rex.tui`). Tested on Rex Server `1.1.0-preview.4` with Claude, Codex, AGY, and Pi.
- Enabling consolidated mode (`rex-pack config set layout consolidated`) installs the bundled Lua plugin at `~/.config/rex/pack/init.lua`, registers it in Rex's `init.lua`, and reloads Rex without restarting the server. If your Rex server doesn't advertise custom blocks, new launches fall back to ordinary panes.
- Closing the board leaves workers running; ask your agent to reopen the console (`rex-pack console`). Before downgrading to a build without the layout setting, unset it with `rex-pack config unset layout`.
- Want to try it offline in a built checkout? Run `npm run demo:console` inside Rex for a 5-worker scripted demo.

</details>

---

## 🧰 The pack & how it talks

Every built-in worker now runs over a **structured protocol by default**—approvals, models, errors, and turn completion arrive as typed data while the pane shows a live transcript. Any worker with a TUI app can still fall back to its pane app (`rex-pack config set WORKER.transport pane`).

<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/transports.gif" alt="A rex-pack host in the worker pane talks to Claude through the Agent SDK, Codex through app-server, Muse through MSP, agy, Grok, and OpenCode through ACP, and Pi through its native RPC mode, with an optional pane fallback that drives an agent's own app." width="100%">
</p>

| Worker | Agent | Default transport |
|---|---|---|
| `claude` | Claude Code | Claude Agent SDK |
| `codex` | Codex | Codex `app-server` |
| `agy` (or `neon`) | Antigravity (Google Neon & Gemini models) | ACP (`agy acp`) |
| `pi` | Pi (any configured or local model, `>= 1.1.0`) | Pi native RPC (`pi --mode rpc`) |
| `grok` | Grok Build | ACP (`grok agent stdio`) |
| `opencode` | OpenCode | ACP (`opencode acp`, structured-only) |
| `muse` | Muse | MSP (`muse serve`) |

Deep dives: [how rex-pack works](https://github.com/boundsj/rex-pack/blob/main/docs/how-it-works.md) · [which protocol each agent uses, and why](https://github.com/boundsj/rex-pack/blob/main/docs/protocols.md) · [live verification receipts](https://github.com/boundsj/rex-pack/blob/main/docs/live-verification.md)

---

## 🌳 Worktrees & stacked PRs

Keep `main` untouched while you, your workers, and your stacked PR steps all share one clean worktree home (`~/.rex-pack/worktrees/<repo>/`).

<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/worktrees.gif" alt="Your agent stays in main while each stacked PR step and wt branch gets its own worktree under ~/.rex-pack/worktrees/. Review any step in rexdiff beside your pane, then restack and submit chained draft PRs." width="100%">
</p>

**Try it with a prompt:**
> *"Start a 2-PR stack for webhooks—schema first, then handler—with Claude building each step in its own worktree."*
> *"Show me step 2 in `rexdiff`, then restack and submit both as draft PRs."*
> *"Clean up my merged worktrees."*

Want the same `wt` shortcut in your own zsh shell too? Add `eval "$(rex-pack wt init zsh)"` after `compinit` in `~/.zshrc` (works in any terminal, no Rex pane needed).

---

## 🛡️ Approvals & guard rails

<p align="center">
  <img src="https://raw.githubusercontent.com/boundsj/rex-pack/main/docs/approvals.gif" alt="A worker's routine commands are approved by the agent's own reviewer. An escalated command appears as an approval box in the worker's pane, and the user types y." width="100%">
</p>

- **Auto by default, never bypass.** Routine steps are handled by each agent's own reviewer inside its sandbox; anything escalated comes to you (`y` / `n`, or session/always only when a request offers it).
- **Want to approve every step yourself?** Ask your agent: *"Set rex-pack approvals to ask for Claude"* (or *"run this job with ask-first approvals"*).
- **No fake guard rails.** Grok, Pi, and OpenCode don't support ask-first approval prompts—rex-pack refuses `approvals: ask` for them rather than pretend. Give them only work you'd run yourself.
- **Your sign-ins, your quotas.** Claude workers run on your Claude subscription and refuse to launch if an API key would be billed instead. And reports aren't proof—your agent checks diffs and tests before integrating.

---

## 📓 Playbooks & custom models

### Save how you like to run the pack
Tired of repeating *"Claude plans and builds, Codex reviews"*? Just tell your agent:

> *"Save a default rex-pack playbook: Claude plans at xhigh and builds at high, Codex reviews at xhigh."*

Or name a playbook for specific workflows (*"rex pack release-audit: check this build"*). Playbooks are plain Markdown files in `~/.config/rex-pack/playbooks/` and can be global or scoped to one repo.

### Bring your own local or custom model
Have a local model behind a Pi alias or a second CLI account? Ask your agent to wire it in:

> *"Add my `pi-inkling` alias to rex-pack as a local worker named `inkling`, then run one small test job."*

Your agent turns the alias into an executable wrapper script (so no secrets end up in config), registers it under `use: pi` with `usage: local`, and verifies it.

---

## 🔌 MCP server & keeping the pack updated

- **Prefer typed MCP tools over shell commands?** Tell your agent:
  > *"Add rex-pack as an MCP server for Claude Code and Codex."*
  For remote clients over Tailscale / Streamable HTTP (with bearer auth and lazy on-demand Rex sessions), see [docs/http-mcp.md](https://github.com/boundsj/rex-pack/blob/main/docs/http-mcp.md).
- **Keep rex-pack and your CLIs current:** Tell your agent:
  > *"Show me a dry-run `rex-pack update` plan for my agent CLIs and Rex Server."*

<details>
<summary>MCP tool list & Rex compatibility notes</summary>

- **MCP tools:** `launch`, `wait`, `run`, `status`, `result`, `send`, `resume`, `recover`, `approve`, `deny`, `answer`, `cancel`, `cleanup`, `ls`, `workers`, `config`, `playbooks`, `usage`, `prune`, `wt`, `stack`, and `help` (serves `skill://rex-pack/SKILL.md`). `doctor` and `update` are CLI-only. Outside a Rex pane, stdio MCP starts empty with zero context cost.
- **Rex compatibility:** Rex stable (`1.0.1+`) works out of the box; newer servers unlock active-screen reads, atomic prompt submission, and the experimental consolidated board. Run `rex-pack doctor` anytime to see what your Rex CLI and server advertise.

</details>

---

## 🤝 Contributing & credits

See [CONTRIBUTING.md](https://github.com/boundsj/rex-pack/blob/main/CONTRIBUTING.md) for architecture, extension recipes, guardrails, and checks.

Orchestration borrows from [T3 Code](https://github.com/pingdotgg/t3code), and pane handling from [rex-orchestrator](https://github.com/mkltxo/rex-orchestrator). Animations are rendered by [`docs/animations/render.mjs`](https://github.com/boundsj/rex-pack/blob/main/docs/animations/render.mjs).

[MIT License](https://github.com/boundsj/rex-pack/blob/main/LICENSE) · Rex is a product of Superlogical; rex-pack is independent and unaffiliated.
