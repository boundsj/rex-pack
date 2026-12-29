# Install rex-pack

You'll need [Rex](https://www.superlogical.com/rex), `jq` and at least one signed-in worker CLI.
Use Node 26.15.1 or newer and put `~/.local/bin` on your PATH. Pick one install.

## From npm

Use a prefix you can keep when you change Node versions.

```sh
npm install -g --prefix ~/.local rex-pack
```

## From GitHub

Keep a clean checkout on `main` for rex-pack.

```sh
git clone https://github.com/boundsj/rex-pack.git ~/Developer/rex-pack
cd ~/Developer/rex-pack
npm ci && npm run install-cli
```

Already using `npm link`? With the Node version you linked under, check `npm ls -g --depth=0`
and run `npm unlink -g rex-pack` to remove the development link. If your checkout is clean
and tracks `origin/main`, run `git pull --ff-only && npm ci && npm run install-cli` there
instead of cloning again.

## Finish either install

```sh
command -v rex-pack
rex-pack install-skill
rex-pack doctor
rex-pack workers --check
```

The skill links in `~/.agents/skills` and `~/.claude/skills` follow your install. If you already
have a skill named `rex-pack`, the command leaves it alone. Start a fresh agent session to load it.

### Claude workers

Since 1.0.1, npm installs the matching Claude Agent SDK automatically. rex-pack
uses your existing Claude Code CLI and its plan sign-in. Run `rex-pack doctor`
and `rex-pack workers --check` before reporting success. For Claude, `check.status`
describes sign-in. Look for `check.ready: true` for the selected transport.

If the SDK is missing or broken, follow the suggested repair and check again.
To use a pane instead, run `rex-pack config set claude.transport pane`.
Pane workers do not need the SDK.

On Apple Silicon, npm 11.21.3 installs about 368 MiB more than 1.0.0.
That includes a 317 MiB platform binary that rex-pack does not run. In our
global install tests npm included that binary even with `--omit=optional`.

## Updating rex-pack

Let workers finish first. The update replaces files in place, so other rex-pack commands may
be unavailable during the update. Use this command for either install after a Node upgrade too.
Make sure `node --version` shows 26.15.1 or newer and npm is on your PATH.

```sh
rex-pack update --only rex-pack --yes
```

Use `--dry-run` in place of `--yes` to see the plan first. This updates just this machine.
It installs `rex-pack@latest` into the same npm prefix, or fast-forwards your Git checkout and
rebuilds the launcher. Git updates require a clean, dedicated clone of `boundsj/rex-pack` on
`main` tracking `origin/main`. If the build fails after Git advances, run
`npm ci && npm run install-cli` from that checkout and retry the update.

After updating or reinstalling, run `rex-pack workers --check` to verify
[Claude readiness](#claude-workers).

Run `rex-pack doctor` to see which copy you're using and how to fix stale paths.

Start fresh sessions to pick up the new code and skill. Restart any
MCP servers you run. For the
[HTTP service](https://github.com/boundsj/rex-pack/blob/main/docs/http-mcp.md#quick-start-background-service),
the update refreshes paths on disk and leaves the running service alone.

## Uninstalling rex-pack

If you installed the HTTP service, run `rex-pack mcp service uninstall` first. Check the links
with `ls -l ~/.agents/skills/rex-pack ~/.claude/skills/rex-pack`. Use `unlink` on each symlink
that points to the copy you're removing. Keep any skills you installed separately.

- **npm** — Run `npm uninstall -g --prefix ~/.local rex-pack` (use your original prefix).
- **GitHub** — Remove the generated `~/.local/bin/rex-pack` launcher. Once you've checked
  the checkout for work you want to keep, you can delete the checkout too.

## Optional Rexling companion (macOS)

The Rexling companion is optional and stays off (`providers: false`, `login: false`,
`monitoring: false`) until you explicitly review and apply setup. On macOS, use a plain Node
26.15.1+ and npm installation (no `mise` or shims required; `nodePath` must be a canonical,
non-writable executable). Setting up the companion never installs the `rex-pack` skill, never
registers MCP servers, never modifies Rex Lua config, and never starts Rex or the companion
automatically.

### Canonical private paths & reuse

- **Private Rexling prefix (recommended when installing only for Rexling):** Install without `-g`
  so npm omits the unused ~324 MiB optional native Claude binary while keeping the exact tested JS
  SDK (`@anthropic-ai/claude-agent-sdk@0.3.358`) and reusing your existing installed `claude` CLI:

  ```sh
  npm install --prefix ~/.rexling/prefix --no-save --package-lock=false --omit=optional --ignore-scripts --no-fund --no-audit rex-pack@<version>
  ```

  This places the canonical CLI at `~/.rexling/prefix/node_modules/rex-pack/dist/cli.js` (~76 MiB
  approximate allocated disk space on an Apple Silicon test Mac, distinct from download size).
  `rex-pack update --only rex-pack` leaves private non-`-g` prefixes alone; `rex-pack rexling update`
  owns updating a private companion prefix once releases are enabled.
- **Reusing an existing verified global install:** If `rex-pack` is already installed globally
  (`~/.local/bin/rex-pack` via `npm install -g --prefix ~/.local rex-pack`) on a canonical Node
  `>= 26.15.1`, `rex-pack rexling` reuses that verified installation without reinstalling. Note that
  npm's `-g` flag installs the optional native Claude platform binary on Apple Silicon (~401 MiB
  approximate allocated disk space on the test Mac vs ~76 MiB in the private non-`-g` prefix,
  distinct from download size).
- **Companion runtime (`0700`):** `~/.rexling/companion/` (`installation.json`, `locks.sqlite`,
  private `0600` sockets under the 104-byte Unix socket limit, and transient plist when login
  startup is off).
- **Reader state & history (`0700`):**
  `${REX_PACK_STATE_DIR:-${XDG_STATE_HOME:-~/.local/state}/rex-pack}/rexling/` (`reader.sqlite`,
  `.rexling-history`).
- **Optional login plist (`0600`, off by default):**
  `~/Library/LaunchAgents/dev.bounds.rex-pack.rexling.plist`.

### Read-only inspection before setup

Inspect the host before writing any files, installing anything, or starting any process:

```sh
rex-pack rexling status --json
rex-pack rexling setup --list-devices --json
```

Before setup, `status --json` exits `0` with `state: "off"`, `installedVersion`, `runningVersion: null`,
`versions: [1]`, `login: false`, `monitoring: false`, `providers: false`, read-only `rexCli` /
`rexServer` / `tunnel` probes (checked only from trusted fixed Rex locations, never untrusted `PATH`),
and `missing: ["setup_required"]` (plus `"retained_history"` if history from an earlier uninstall
remains). It writes nothing to disk.

### Mac-first setup, provider opt-in, reuse, optional login startup, and stop/start

Review the setup plan first with `--dry-run --json` (shows `planId`, `installed`, `nodePath`,
`cliPath`, `nodeVersion`, `npmVersion`, `files`, `startup`, `providers`, `monitoring`, `scope`,
`missing`, and `recovery` without writing anything), then repeat the **same flags** with
`--yes --plan-id "PLAN_ID"` to apply the reviewed plan.

- **Production provider launches (`--providers on|off`)** are **off by default** (`providers: false`
  in `status --json`, `providers: "off"` in `setup --dry-run --json`), independent of `--login` and
  `monitoring`. Toggling `--providers` changes `planId`. Switching `--providers off` stops any
  running companion and removes active worker grants so stale grants cannot resume later.
  - **Claude:** reviewed `Write`-only permissions constrained to the trusted project directory (with
    `settingSources: []`, `skills: []`, `getSettings()`, `PreToolUse`, `ConfigChange`, and
    post-approval target + settings rechecks).
  - **Antigravity & Pi:** text-only chat enforced (`tools: []` + `sandbox-exec` + `session/load` for
    Antigravity; `--no-tools --exclude-tools "*"` + zero-tools extension attestation + literal-text
    guard for Pi).
- Re-running setup on an already configured Mac reuses the existing `hostId`, `accountId`, and
  enrolled devices unless you explicitly enroll or revoke a key.
- Login startup (`--login on|off`) is off by default; pass `--login on` on both `--dry-run` and
  `--yes` only if you want `launchd` to start the companion at macOS login.

```sh
# Manual start, providers off (default)
rex-pack rexling setup --login off --providers off --dry-run --json
rex-pack rexling setup --login off --providers off --yes --plan-id "PLAN_ID"

# Explicit opt-in to production Reader providers (login startup still off)
rex-pack rexling setup --login off --providers on --dry-run --json
rex-pack rexling setup --login off --providers on --yes --plan-id "PLAN_ID"

# Optional macOS login startup
rex-pack rexling setup --login on --dry-run --json
rex-pack rexling setup --login on --yes --plan-id "PLAN_ID"

rex-pack rexling start
rex-pack rexling stop
```

### Phone-guided setup

Phone-guided setup over authenticated Rex (Tailscale HTTPS or verified SSH) separates installation
preview from device-access approval:

1. Rexling previews the exact host plan (`--dry-run --json` with `--enroll-via rex_guided`,
   `--scope-version 1`, and `--permissions threads.read,threads.act_with_project_trust`).
2. Applying a `rex_guided` enrollment requires the exact reviewed `--plan-id "PLAN_ID"`. Any
   changed option, scope, or runtime fails with `plan_changed` and writes nothing.
3. Before install, cancelling downloads and writes nothing. After install, cancelling phone access
   leaves the verified package installed, grants no phone access, does not start the companion, and
   leaves any existing installation and device access unchanged.

### Updates

Both `rex-pack update --only rex-pack` and `rex-pack rexling update` share the Rexling drain guard.
Updates are allowed when Reader workers are idle or unopened (protocol N / N-1), and blocked
(`upgrade_busy`) whenever a turn is working, a decision is pending, a live companion lacks a
verifiable database, or operation/database state is unknown. `rex-pack update --only rex-pack`
requires Rexling to be stopped first (`rex-pack rexling stop`) and holds the coordinator singleton
lock across the update on configured homes. `rex-pack rexling update` acquires the lifecycle lock,
stops a running companion, re-checks drain after stop, and rolls back installation metadata, login
plist, and service startup on failure without touching Reader history.

Automatic `rex-pack rexling update` requires a verified release manifest. When no manifest is
configured, perform an explicit user-initiated manual versioned update instead:

```sh
rex-pack rexling stop
npm install --prefix ~/.rexling/prefix --no-save --package-lock=false --omit=optional --ignore-scripts --no-fund --no-audit rex-pack@1.2.0
~/.rexling/prefix/node_modules/rex-pack/dist/cli.js rexling setup --dry-run --json
~/.rexling/prefix/node_modules/rex-pack/dist/cli.js rexling setup --yes --plan-id "PLAN_ID"
```

(For a verified global install, run `rex-pack update --only rex-pack --yes` after `rex-pack rexling stop`,
then review with `rex-pack rexling setup --dry-run --json`.)

### Revoking a single device vs uninstalling

Revoke **one** enrolled device while keeping all other enrolled companion devices intact:

```sh
rex-pack rexling setup --revoke-device "DEVICE_ID" --dry-run --json
rex-pack rexling setup --revoke-device "DEVICE_ID" --yes --plan-id "PLAN_ID"
```

Uninstall the companion to remove **all** companion device grants, worker grants, installation
metadata, and startup plists while preserving shared tools (Node, npm, Rex, `rex-pack`), unrelated
files, and Reader history by default:

```sh
rex-pack rexling uninstall --dry-run --json
rex-pack rexling uninstall --yes --plan-id "PLAN_ID"
```

To permanently delete retained Reader history as well, review and apply `--purge-history`
explicitly:

```sh
rex-pack rexling uninstall --purge-history --dry-run --json
rex-pack rexling uninstall --purge-history --yes --plan-id "PLAN_ID"
```

Remove the corresponding route separately on your phone. Running agent panes may continue until
stopped or closed.
