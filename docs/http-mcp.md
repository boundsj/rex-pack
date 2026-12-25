# Remote MCP server over Streamable HTTP

`rex-pack mcp --http` serves the same 22 MCP tools over Streamable HTTP so remote MCP clients (for
example, an agent running on a cloud box joined to your Tailscale tailnet) can launch and watch
workers without sitting inside a pre-existing Rex pane. macOS is supported. The Linux
`systemd --user` service and other Linux instructions are provided on a best-effort basis.

Run **one server per worker machine**. `rex-pack` needs local access to your checkout folders, git
worktrees, SQLite job store, host Unix sockets, and local Rex Server.

---

HTTP launches keep their existing placement. Use the local CLI or stdio MCP on the
Rex host to enable the experimental board. The HTTP config tool can save the preference
but does not edit or reload Rex configuration. Session-scoped `ls` refreshes only the
jobs in the selected session.

## Quick start (background service)

Use Node 26.15.1 or later. After upgrading Node, let workers finish and run `rex-pack update --only rex-pack --yes`
with the new Node on your PATH. This refreshes the matching service file without restarting it.
To load the new Node and build on macOS, reload the
service from your login shell.

```sh
launchctl bootout "gui/$(id -u)/dev.bounds.rex-pack.mcp" &&
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.bounds.rex-pack.mcp.plist"
```

On Linux, run `systemctl --user daemon-reload && systemctl --user restart rex-pack-mcp.service`.
Check `rex-pack mcp service status`. Restart foreground servers and reconnect clients.

[Install rex-pack](install.md) on the machine you want to expose, then install the per-user background
service from your normal login shell (so it captures your `PATH` with `node`, `rex`, and your
worker CLIs):

```sh
rex-pack mcp service install
rex-pack mcp service status
```

What `service install` does by default:

- Listens on `http://127.0.0.1:7429/mcp`.
- Generates a `0600` bearer token at `~/.config/rex-pack/mcp-token` (or `$XDG_CONFIG_HOME/rex-pack/mcp-token`) if missing, and reuses it on reinstall. Pass `--generate-token` to rotate it.
- Sets the default workspace root to `~/Developer` if it exists, else `$HOME` (override with `--default-dir`).
- **macOS:** installs a `launchd` LaunchAgent (`dev.bounds.rex-pack.mcp`) at `~/Library/LaunchAgents/dev.bounds.rex-pack.mcp.plist` with logs in `~/.local/state/rex-pack/logs/mcp-http.{log,err.log}`.
- **Linux:** installs a `systemd --user` unit (`rex-pack-mcp.service`) at `~/.config/systemd/user/rex-pack-mcp.service` (logs via `journalctl --user -u rex-pack-mcp.service`). Run `loginctl enable-linger $USER` if you want it to stay up after logout.

### Expose it on your tailnet

`service install` prints the exact `tailscale serve` command for your bind address and path:

```sh
tailscale serve --bg --set-path=/mcp http://127.0.0.1:7429/mcp
```

This publishes the server privately to your tailnet at `https://<your-host>.<your-tailnet>.ts.net/mcp`.

> **Never use `tailscale funnel`.** Funnel exposes the endpoint to the public internet. Always use
> `tailscale serve` (tailnet-only) with bearer authentication enabled.

---

## Connecting a remote MCP client

Configure your client as a **Streamable HTTP** MCP server:

- **URL:** `https://<your-host>.<your-tailnet>.ts.net/mcp`
- **Header:** `Authorization: Bearer <token>`

Use the client's secret store or token-file setting. Omit the file's trailing newline from
the header. Keep the token out of command arguments, shell history, and logs.

If your MCP client only supports **tools** and cannot read **MCP resources**
(`skill://rex-pack/SKILL.md`), tell it to call the read-only `help` tool to read the full
`rex-pack` usage guide.

---

## Foreground mode and options

**Migration from unauthenticated loopback.** Every HTTP server now requires a bearer token,
including on `127.0.0.1` and `::1`. A foreground server without a token exits with code 2
before listening. For an old service installed with `--no-auth`, run `rex-pack mcp service install`
again with your original options except `--no-auth`. Existing services with a private, valid
token file need no change. Set the Authorization header on every client, including local ones.

For foreground use, pass an existing private token file or create one once. This example
creates a separate file and refuses to overwrite it:

```sh
token_file="${XDG_CONFIG_HOME:-$HOME/.config}/rex-pack/foreground-token"
(umask 077 && mkdir -p "$(dirname "$token_file")" && set -C && openssl rand -hex 32 > "$token_file")
```

Start the server with the path to the file:

```sh
rex-pack mcp --http \
  --host 127.0.0.1 \
  --port 7429 \
  --path /mcp \
  --default-dir ~/Developer \
  --token-file "$token_file"
```

| Setting | Flag | Environment variable | Default |
| --- | --- | --- | --- |
| Bind host | `--host` | `REX_PACK_MCP_HOST` | `127.0.0.1` |
| Bind port | `--port` | `REX_PACK_MCP_PORT` | `7429` |
| Endpoint path | `--path` | `REX_PACK_MCP_PATH` | `/mcp` |
| Default folder | `--default-dir` | `REX_PACK_MCP_DEFAULT_DIR` | `config.mcp.defaultDir`, else `~/Developer`, else `$HOME` |
| Bearer token | `--token-file` | `REX_PACK_MCP_TOKEN` or `REX_PACK_MCP_TOKEN_FILE` | required |

The first configured source wins in this order — `--token-file`, `REX_PACK_MCP_TOKEN`, then
`REX_PACK_MCP_TOKEN_FILE`. An empty or invalid value stops startup. Use a random token made of
letters, digits, or `-._~+/` with optional trailing `=` padding. A regular file may end with
one newline and must have no group or other permissions (`chmod 600`). If other users could
read it, rotate the token and update clients. Restart the server to load the new token.

There is intentionally **no `--token` CLI flag**, so secrets never appear in `ps` output, shell
history, or service unit files. When `REX_PACK_MCP_TOKEN` is used, the server deletes it from
`process.env` at startup before spawning any child process.

---

## On-demand Rex sessions

HTTP callers do not need a pre-existing `REX_BLOCK`:

- **Lazy session per MCP session:** the first untargeted `launch` or `run` in an MCP session creates a labeled
  Rex session (`rex-pack-<6hex>`) directly with that worker pane (no idle dummy shell pane).
  Subsequent parallel or follow-up workers split into the same Rex session.
- **Live visibility:** `launch`, `run`, and `ls` return `session_id` and `session_label` so you can
  open the session in any Rex client, watch workers live, and approve prompts directly.
- **Disconnects keep sessions alive:** closing or disconnecting the MCP client never kills Rex
  sessions or open worker panes. (`launch` + `wait` or `run` with `keep: true` leaves panes open;
  default `run` closes settled panes.)
- **Worker placement:** External clients can omit both placement arguments for the on-demand
  session. From a Rex pane, [verify the caller](../skills/rex-pack/SKILL.md) and supply `session` (full `session:<uuid>` or exact
  unique label) and `block` (full parent `block:<uuid>`). The first worker splits to the right.
  Further workers stack below it in the same window with focus unchanged. Reuse the parent ID
  for every call. Omitting `block` requires a single pane across the entire session.
  A missing, ambiguous or mismatched target fails without fallback. Placement grants no
  ownership of jobs from the target pane. Use `session` with `tab: true` and no `block`
  for a dedicated tab. Use `new_session: true` alone for a fresh session. These options
  leave the default session for later calls unchanged.
- **Attaching to an existing session or pane:**
  - For `launch` and `run`, see **Worker placement** above.
    Pass `session: "<session-id-or-label>"` on `ls`, `cleanup`, or `recover`.
    (`ls`, `cleanup`, and `recover` with `session` only touch HTTP-launched jobs, never local
    terminal-launched panes.) `stack` takes `session` only for `action: "diff"` and `"open"`, to
    open the diff viewer or shell pane in that session.
  - Or send an `X-Rex-Block: block:<uuid>` header on MCP `initialize` to attach the whole MCP
    session to an existing open Rex pane.

---

## Security model

- **Bearer authority:** Anyone with the token and network access can use all HTTP tools as the
  service account, including launching workers, modifying worktrees, and pushing branches with
  the host's credentials. The default folder does not restrict access to that folder. Give the
  token only to trusted clients. Keep the default loopback bind and use HTTPS for remote access.
- **Constant-time auth before body read:** invalid or missing bearer tokens receive `401` before
  any request body is read.
- **`Host` and `Origin` guard:** any well-formed `Host` is allowed after auth succeeds, and any browser
  `Origin` must be loopback or match `Host`.
- **No daemon-cwd auto-trust:** HTTP mode disables `inParentFolder` auto-trust and never falls back
  to `process.cwd()` or client `roots/list`. Callers pass an explicit `dir` (absolute, or relative
  to `--default-dir`), and standard `rex-pack` trust, approval, and redaction rules apply.
- **Worktrees:** `wt` works on whatever repository `dir` resolves to, and `cleanup` with `force`
  removes uncommitted work, which gives a caller no capability beyond what `launch` already has.
- **Stacked PRs:** `stack` resolves `dir` the same way (absolute, or relative to `--default-dir`;
  pass a step's worktree to target that step) and can push branches and open or retarget pull
  requests with the host's `git` and `gh` credentials. `diff` and `open` open their pane in this MCP
  session's on-demand Rex session (or `session`), never anchored to a synthetic `mcp:` ID, and fall
  back to `git diff --stat` or the worktree path when Rex is not reachable. Every reply, including
  `diff` patches, goes through the same secret redaction as other tools.
- **Stdio unchanged:** `rex-pack mcp` (without `--http`) keeps its strict `REX_BLOCK` verification
  gate and returns an empty server outside Rex.

---

## Managing and uninstalling the service

```sh
rex-pack mcp service status                    # running state, PID, URL, auth, log paths, tailscale hint
rex-pack mcp service install --generate-token  # rotate token and restart the service
rex-pack mcp service uninstall                 # stop and remove the LaunchAgent / systemd unit
```

`uninstall` keeps `~/.config/rex-pack/mcp-token` on disk and prints its path so you can delete it
explicitly if you want. To stop publishing over Tailscale, run `tailscale serve --https=443 off`.
