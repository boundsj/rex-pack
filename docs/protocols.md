# Which protocol each agent uses, and why

Most coding agents can be driven two ways: through their interactive app (what you type into), or
through a programmable mode meant for other tools. rex-pack prefers the programmable mode, because
then approvals, models, errors, and the end of a turn arrive as data instead of being read off a
screen.

The rule is the one [T3 Code](https://github.com/pingdotgg/t3code) follows: **use an agent's own
protocol when it has one, use ACP when that's all it offers, and fall back to the app in a pane
when it has neither.**

| Worker | How rex-pack talks to it | Command it runs |
|---|---|---|
| `claude` | Claude Agent SDK | your installed `claude` |
| `codex` | Codex app-server (JSON-RPC) | `codex app-server` |
| `muse` | MSP, muse's own protocol | `muse serve` |
| `grok` | ACP | `grok agent stdio` |
| `opencode` | ACP | `opencode acp` |
| `agy` | ACP | `agy acp` |
| `pi` | Pi's native RPC protocol (LF-delimited JSON) | `pi --mode rpc` |
| `dsh` | DeepSeek Harness's headless JSON events, one process per turn | `dsh --profile headless --json` |

## ACP

The [Agent Client Protocol](https://agentclientprotocol.com) is an open standard, started by Zed,
for a tool to drive a coding agent. The tool launches the agent and they exchange JSON-RPC messages
over its standard input and output:

- `initialize`, then `session/new` with a working folder;
- `session/prompt` to start a turn, which stays open until the turn ends with a stop reason;
- `session/update` notifications for streamed text and tool calls;
- `session/request_permission` when the agent wants approval, with one-time or standing choices;
- `session/cancel` to stop.

Its strength is that it's shared. One ACP client in rex-pack works with any agent that speaks it,
with no per-agent code beyond small settings. Its limit is that it covers only what agents have in
common. Model choice, approval modes, and effort are optional extras that each agent may or may not
expose.

**Grok uses ACP** because it's the only programmable mode grok offers. Through it, rex-pack sets
grok's model and reasoning effort from the options grok lists, and gets typed failures and the
report back. One catch: in this mode, grok 1.0.92 runs commands and writes files without asking,
even in its own ask-first mode. So rex-pack refuses `approvals: ask` for grok.

**OpenCode uses ACP too**, through `opencode acp`, and only that way: it has no pane mode. rex-pack
sets the provider-qualified model first, then reads the refreshed options and sets effort, so it
never sends an effort the selected model doesn't advertise. An unknown model or effort fails as
`model_unavailable` before any prompt. It never maps approvals onto OpenCode's `build`/`plan`
session mode. OpenCode's own permission rules decide when to ask, and they are broad by default;
rex-pack refuses `approvals: ask` rather than promise a gate OpenCode does not enforce. Use
OpenCode only for work you would run yourself. ACP `authenticate` does not prove provider
credentials, so `workers --check` reports OpenCode's sign-in as `unverified`. OpenCode has no
folder-trust prompt; project config discovery (plugins, local MCP servers, custom formatters, and
mid-session reloads — plus relative or in-workspace `OPENCODE_CONFIG` / `OPENCODE_CONFIG_DIR`
overrides) is disabled with `OPENCODE_CONFIG_PROJECT_DISABLE=1` unless `--trust-hooks` is passed.
External/global config and globally enabled built-in formatters (which can still invoke repo tools
such as `node_modules/.bin/prettier`) continue to apply, matching the "work you would run yourself"
posture.

**Antigravity (`agy`) uses ACP**, through `agy acp`, as its default transport (the pane app stays
available with `rex-pack config set agy.transport pane`). Unsuffixed model IDs (`gemini-4-carbon`,
`claude-opus-5-5`, `gemini-pro-orchestrator-neon`) pass through to ACP's `model` option; existing
suffixed IDs such as `gemini-4-neon-xhigh` split into the base model (`gemini-4-neon`) plus
`thought_level` (`xhigh`). Passing `-e` now works over ACP; if a model suffix disagrees with an
explicit `-e` or saved effort, rex-pack fails with `model_unavailable` before any prompt rather
than guessing. `approvals: auto` maps onto ACP's `mode: auto`, verified from
`session/set_config_option` (re-checking any requested model and effort afterwards; accounts or
environments without `auto` mode, such as business and enterprise plans, accounts it has not
rolled out to, or hosts without the OS terminal sandbox, fail closed with a hint to use the pane
transport). `approvals: ask` runs agy on the pane transport, and is refused if `agy.transport` is
pinned to `structured`, because agy's own allow rules and `toolPermission` settings
(`always-proceed`, `proceed-in-sandbox`) take precedence over ACP's `default` mode.
Escalations arrive on `session/request_permission`, where only built-in `write_file`/`edit_file`
calls targeting the canonical report path are auto-approved. The job folder is shared via
`additionalDirectories` (session open fails if `agy acp` does not advertise it, directing you to
update `agy` or use the pane transport), and `workers --check` verifies sign-in over ACP with a
read-only `session/list` call from a fresh private empty temporary directory. Because `agy acp` has
no CLI flag to disable workspace hooks, plugins, custom agents, MCP servers, or customization
redirects (`.agents/`, `.agent/`, `_agents/`, `_agent/` containing `hooks.json`, `mcp_config.json`,
`plugins/`, `plugins.json`, `agents/`, `agents.json`, or `settings.json`, plus `.gemini/config.json`,
walking up to `.git`), rex-pack fails closed and requires `--trust-hooks` whenever any of those
entries exist or `.git` discovery cannot be validated; saved folder trust is read from
`~/.gemini/antigravity-cli/settings.json` (`trustedWorkspaces`). agy's terminal sandbox can write
to project folders, temp folders, and common build caches, so rex-pack forbids host state under
`/tmp` and `tmpdir()`, and `REX_PACK_STATE_DIR` must not be placed under a build cache.

## Muse uses MSP, not ACP

Muse offers both ACP (`muse acp`) and its own protocol, MSP (`muse serve`). rex-pack first tried
ACP, and it worked, except for one thing: muse's ACP mode has no way to set reasoning effort, so
every muse worker would run at high.

MSP is muse's native protocol, the way app-server is Codex's. It covers everything:

- `session/setModel`, and `session/setReasoningEffort` (none through ultra), each confirmed by an
  event, so rex-pack logs the values muse actually used;
- approval modes and permission profiles: `onRequest` with muse's reviewer for auto,
  `promptUnmatched` with `:ask-me` for asking you;
- `turn/start`, `turn/completed`, `turn/interrupt`, and approval requests with the real command;
- `turn/steer`, which can add input to a running turn (rex-pack doesn't use this yet).

So muse uses MSP. ACP stays for agents such as agy, grok, and OpenCode that expose it as their
programmable mode.

## Claude and Codex

**Claude** runs through the Claude Agent SDK, using your installed `claude` and your Claude plan
sign-in. rex-pack refuses to start a Claude worker if it would use an API key or any other
credential, so jobs never bill an API account by surprise.

**Codex** runs as `codex app-server`, and rex-pack speaks its JSON-RPC protocol: threads, turns,
approval requests, and errors such as usage limits with their reset time.
For native Computer Use, the worker pane shows the target app and requested action. Press
`y` to allow that call once, `s` for this session or `a` always when Codex offers persistent
grants, or `n` to decline. Keep the ChatGPT desktop app running to see its menu indicator on
that Mac.

### Archiving on pane close

In structured mode (the default), rex-pack tries to archive a Claude session or Codex thread
when the pane closes gracefully. This includes `result`, `run`, `wait --close`, `cleanup`, and
`cancel` of an idle job. The host must still own the session, the provider must be running, and
the event log must sync. A turn in flight, a usage-limit wait, backoff, or reconciliation skips
archiving so recovery can continue. The host waits up to two seconds for the archive call.

- **Claude** uses the Agent SDK's `archiveSession` with the session ID and worker directory.
  It marks the session as archived and leaves the transcript intact. A later prompt in that
  session clears the mark. If the SDK lacks this function, rex-pack skips archiving.
- **Codex** uses `thread/archive` to remove the thread from recent lists in Codex and ChatGPT.
  The ChatGPT app holding a thread open can prevent this. To resume an archived thread, first
  run `codex unarchive <id>` with the job's `native_session_id` and the worker's `CODEX_HOME`
  if it has its own.

To keep finished sessions unarchived, run `rex-pack config set claude.archiveThreads false` or
`rex-pack config set codex.archiveThreads false`. Variants with `use: "claude"` or `use: "codex"`
inherit that worker's setting unless they set their own `archiveThreads`.

## Pi uses its native RPC protocol

Pi runs as `pi --mode rpc`: LF-delimited JSON commands on stdin, responses and session events on
stdout. rex-pack correlates commands by string id, maps `message_update`/`message_end` to text and
message events, `tool_execution_*` to tool events, and `agent_settled` to the end of the turn. A
prompt whose disposition is `handled` ends the turn at once instead of waiting for a run that never
starts. Blocking Pi extension dialogs (`select`, `confirm`, `input`, `editor`) become question requests
answered on the board/terminal; fire-and-forget records are ignored. Malformed or unknown dialogs
with a usable id are cancelled so an extension cannot deadlock the worker, while malformed requests
without a usable id are ignored with a notice.

Model and thinking validation follow Pi's own semantics: `--model` is a case-insensitive pattern
(with an optional `:thinking` suffix) that Pi resolves fuzzily, and thinking levels are clamped to
what the model supports, so rex-pack accepts what Pi applied rather than demanding an exact match.
A model Pi cannot resolve makes Pi exit before replying; that exit surfaces as `model_unavailable`.

Current capability gaps: Pi steering and post-crash turn inspection are not wired up,
so a structured Pi job that crashes mid-turn is held rather than resumed, and no model list is
advertised. Pi keeps its own auto-retry enabled: the host only runs auto-retry for Claude and Codex,
so there is no double retry, but a Pi usage-limit failure ends the job even though its classification
marks it retryable.

Pi has no folder sandbox or approval prompts, so it advertises `approvals: false` and rex-pack
refuses `approvals: ask`. Project-local Pi resources are suppressed with `--no-approve` unless the
launch passed `--trust-hooks`. The pane app (with the Rex status extension) remains available via
`rex-pack config set pi.transport pane`.

## DeepSeek Harness uses headless JSON events

DeepSeek Harness offers ACP (`dsh --profile acp`) and a headless mode. rex-pack uses headless mode,
because dsh's ACP mode accepts no additional folders and no permission mode, so a worker there
couldn't write its report to the job folder. This was checked against dsh `0.3.0-rc.4`.

Headless mode runs one process per turn. rex-pack starts
`dsh --profile headless --json --permission-mode workspace-write --approval-policy never --add-dir
<job folder> -`, sends the task on stdin, and reads JSON events from stdout. The `session` event
names the session and shows that dsh has read the whole task; `final` ends the turn. A follow-up
starts a new process with `--session-id`, after the last one has exited. A process that dies
therefore ends only its own turn, and the next `send` resumes the saved session.

- **Model and effort.** dsh has no flags for these, so rex-pack passes them in a config overlay
  (`--patch`). Each turn creates its own overlay file in the host's private folder, readable only by
  you, and removes it once that dsh process is gone. A model is `<model>` (DeepSeek's own API) or
  `<provider>/<model>` for a provider set up in dsh. The overlay replaces dsh's whole model entry, so
  an effort needs a model too. dsh doesn't report which model ran, so the report names the one you
  asked for. An unknown model fails as `model_unavailable` once the API refuses it.
- **Approvals.** Headless mode can't ask. dsh runs commands in its own sandbox and rejects whatever
  would need approval, so rex-pack refuses `approvals: ask`. Writes outside the worker's folder, the
  job folder, and temp folders fail. That includes `git commit` in a linked worktree, whose Git data
  lives in the main checkout: let the parent agent commit. The sandbox does not block the network.
- **Stopping.** dsh starts each command in a process group of its own, so killing dsh alone would
  leave commands running. rex-pack sends SIGTERM and gives dsh 3.25 seconds, a little over the three
  seconds dsh gives its own commands. A second SIGTERM then makes dsh kill its commands and exit at
  once, and SIGKILL follows if it doesn't. rex-pack notes which processes run below dsh while it is
  alive, checks afterwards that they are gone, and kills any that are left. All of this fits the
  host's five-second limit. If rex-pack can't confirm the result, the pane says so, and the job is
  saved as an unconfirmed exit, so `stop` and `cleanup` report that the worker may still be running.
  Two kinds of process escape this check: a command left behind by a dsh that crashed by itself, and
  one that detached from its parent before the stop began.
- **Errors.** dsh's error text, its error codes and its stderr can quote a key or a URL with a
  password. rex-pack masks anything shaped like a credential before it shortens or saves them, and
  drops a code that isn't a plain name. `HTTP_<status>` codes are classified by their status even
  when dsh sends no separate status.
- **Messages.** dsh cuts long messages in its event stream. rex-pack takes the last one whole from
  `final`, and marks an earlier one that was cut.
- **Project files.** dsh ignores overlays in a project's `.dsh/` folder, and refuses to start where a
  project's `.env` sets variables such as `PATH`. That `.env` may still set `TMPDIR`, a folder dsh's
  sandbox lets the worker write to, so rex-pack always passes the temp folder it checked.
- **`DSH_HOME`.** dsh loads overlays and plugins from this folder and runs them outside its sandbox.
  rex-pack refuses to start dsh when `DSH_HOME` is a relative path, or leads (also through a symlink)
  into the worker's folder or its repository, the job folder, or a temp folder.
- **The check before the first turn.** rex-pack runs `dsh --profile headless --help` in the worker's
  folder, and reports dsh's reason if it fails. That shows that dsh starts there and that its help
  names the flags a turn passes. With a model set, rex-pack also runs `dsh --help` and looks for
  `--patch`, which belongs to dsh's launcher and isn't in the headless help. Neither shows that dsh
  honours a flag, or that the key, the model or the sandbox works.

Current gaps: no steering, and no usage or model list. `workers --check` reports sign-in as
`unverified`, because dsh can't check its key without a model call. A dsh job whose host crashes is
held rather than resumed.

## The pane path

Any structured worker that has a pane form can be put on this path with
`rex-pack config set WORKER.transport pane`. Pane workers know less: an error is whatever the
screen says, and a blocked worker means you look at its pane.
