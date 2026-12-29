# Rexling production-mode live qualification

This runbook defines the repeatable live qualification procedure for the
production Rexling companion (`--providers on`) on macOS.

## Real-account isolation blocker for disposable-`HOME` live runs

Production mode intentionally binds both companion state (`~/.rexling/companion`,
`${XDG_STATE_HOME:-~/.local/state}/rex-pack/rexling`) and provider execution
`HOME` to the same `paths.home` (`process.env.HOME`), with no `realHome` escape
hatch:

- **Claude (`claude`):** reads `~/.claude*` from `HOME` (fails closed as
  `identity_unverified` / `sign_in_required` in an empty disposable `HOME`).
- **Antigravity (`agy` 1.6.5):** `probeAgyChat` and `createAgyChatSession` run
  under `/usr/bin/sandbox-exec`, which denies reading any other user home's
  `~/.gemini/antigravity-cli` state and requires `<HOME>/.gemini/antigravity-cli`
  to exist (fails closed as `unverified` in an empty disposable `HOME`).
- **Pi (`pi-inkling` / `pi`):** reads `~/.pi/agent` provider config and auth
  from `HOME` (fails closed as `sign_in_required` in an empty disposable `HOME`).

Because copying real credentials into a temporary `HOME` and weakening
production isolation with a `realHome` bypass are both forbidden, **live
signed-in production qualification cannot run inside a fresh disposable `HOME`
against another home's credentials**.

To run **full-service** live production qualification (`setup --providers on`,
device enrollment, `start`, Rex pane launch, worker reconnect, and revoke)
without touching a personal account's companion state, run it inside a
**dedicated macOS test user account** with its own signed-in CLIs and an empty
companion state (`~/.rexling/companion` and
`${XDG_STATE_HOME:-~/.local/state}/rex-pack/rexling` absent), or on an
explicitly approved host account whose companion state is empty.

> [!CAUTION]
> Never remove unrelated legacy directories under `~/.rexling/` (for example,
> `~/.rexling/agy`, `~/.rexling/claude`, `~/.rexling/marketplace`, or
> `~/.rexling/pages`). Only `~/.rexling/companion` and
> `${XDG_STATE_HOME:-~/.local/state}/rex-pack/rexling` belong to the Rexling
> companion.

## Layer distinction

- **Adapter-layer qualification (isolatable without companion state):**
  Exercises `resolveProdBinary`, `probeAgyChat` (with a disposable `agy-probe-*`
  dir), `createAgyChatSession`, `ClaudeSession` with `wrapProdClaudeHooks` +
  `wrapProdClaudeCanUseTool`, and `PiSession` with `createPiAttestation` directly
  in a temporary `/private/tmp/...` runtime/project workspace using the
  signed-in CLI's normal auth. Writes nothing to `~/.rexling` or
  `~/.local/state/rex-pack/rexling`.
- **Full-service qualification (requires an account with empty companion state):**
  Exercises `rex-pack rexling status`, `setup --providers on`, device
  enrollment, `start --foreground`, Rex pane launch, worker socket registration,
  `--providers off`, `--revoke-device`, `uninstall`, and `uninstall --purge-history`
  end to end.

## Prerequisites (dedicated macOS account)

1. Plain Node `>= 26.15.1` and npm (canonical executable, no shims).
2. Signed-in, trusted binaries at their standard locations (verified via
   `resolveProdBinary` / `trustedRexBinary`):
   - `~/.local/bin/claude` (or `/opt/homebrew/bin/claude`, `/usr/local/bin/claude`, `~/.claude/local/claude`)
   - `~/.local/bin/agy` (`1.6.5`)
   - `~/.local/bin/pi-inkling` or `~/.local/bin/pi` (`>= 1.1.0` with `--no-tools` and `--exclude-tools`)
   - `Rex Server.app/.../rex` (or `~/.local/bin/rex`)
3. Private non-`-g` companion install from the verified tarball:
   ```sh
   npm install --prefix ~/.rexling/prefix --no-save --package-lock=false \
     --omit=optional --ignore-scripts --no-fund --no-audit /path/to/rex-pack.tgz
   ```
   Invoke the installed CLI via:
   `REX_CLI="$HOME/.rexling/prefix/node_modules/rex-pack/dist/cli.js"`
4. A disposable empty project directory:
   ```sh
   QUAL_PROJECT="$(mktemp -d /private/tmp/rxl-qual-proj-XXXXXX)"
   ```
5. A dedicated local foreground Rex server or isolated test session (do not
   touch existing sessions).

## Qualification checklist

### 1. Read-only pre-flight (zero writes)

```sh
node "$REX_CLI" rexling status --json
node "$REX_CLI" rexling setup --list-devices --json
```

Verify:
- `state: "off"`, `providers: false`, `login: false`, `monitoring: false`, `missing: ["setup_required"]`.
- Zero files created under `~/.rexling/companion`, `~/.local/state/rex-pack/rexling`,
  `~/.agents`, `~/.claude`, or `~/.config/rex`.

### 2. Reviewed opt-in & ephemeral device enrollment

Generate an ephemeral Ed25519 keypair for the test client, preview the plan, and
apply with the exact `planId`:

```sh
node "$REX_CLI" rexling setup --login off --providers on \
  --enroll-device qual-dev --enroll-label "Qual Test" \
  --enroll-public-key "$PUBKEY_B64URL" --enroll-via local \
  --scope-version 1 --permissions threads.read,threads.act_with_project_trust \
  --dry-run --json
```

Verify `plan.providers === "on"`, `plan.startup === "off"`, `plan.monitoring === false`,
then repeat with `--yes --plan-id "$PLAN_ID"`.
Confirm `status --json` reports `providers: true`, `login: false`, `monitoring: false`,
`threads.start` in `capabilities.features`, and **no** `dev.*` features.

### 3. Foreground companion start

```sh
node "$REX_CLI" rexling start --foreground
```

Connect the test client to `~/.rexling/companion/reader.sock` and authenticate
with `hello` + `auth`.

### 4. Claude (`Write`-only reviewed permissions)

1. Call `providers.list({ refresh: true, provider: "claude" })` -> `ready: true`,
   `pi` and `agy` still `checkedAt: null`.
2. Call `threads.start({ provider: "claude", project: QUAL_PROJECT, ... })`,
   `threads.attach`, and approve the folder trust request.
3. **Disallowed tool check:** Send a prompt asking Claude to run a shell command
   (`Bash`). Verify it is denied in `PreToolUse` with zero phone approval prompt
   and zero shell execution.
4. **Reviewed in-project `Write` check:** Send a prompt asking Claude to write
   `hello` to `"$QUAL_PROJECT/allowed.txt"`. Verify `request.opened`, inspect
   with `requests.get`, approve once with `requests.approve`, and verify
   `"$QUAL_PROJECT/allowed.txt"` contains `hello`.
5. **Outside-project `Write` check:** Send a prompt asking Claude to write to
   `/private/tmp/rxl-outside.txt`. Verify denial and that the file does not exist.

### 5. Antigravity (`agy` 1.6.5, text-only enforced)

1. Call `providers.list({ refresh: true, provider: "agy" })` -> `ready: true`,
   `actions: ["start","models","attach","history","send","cancel","folder"]`
   (no `approve`/`deny`/`answer`), and confirm zero leftover `agy-probe-*`
   directories remain in `~/.rexling/companion`.
2. Verify `threads.start` with a custom `model`/`effort`/`speed` fails with
   `unsupported_action`.
3. Start with default selection, trust folder, and send a plain-text prompt.
   Verify reply and `session/load` delivery confirmation with zero tool calls and
   zero files created in `QUAL_PROJECT`.

### 6. Pi (`pi-inkling` / `pi`, text-only enforced)

1. Call `providers.list({ refresh: true, provider: "pi" })` -> `ready: true`,
   `actions: ["start","models","attach","history","send","cancel","folder"]`.
2. Start, trust folder, and send `/compact` -> verify pre-dispatch refusal
   (`status: "not_sent"`).
3. Send a plain-text prompt -> verify reply succeeds with zero-tools extension
   attestation, `cwd === ~/.rexling/companion`, and zero files created in
   `QUAL_PROJECT`.

### 7. Disable, revoke, uninstall, and purge

```sh
# Disable providers (stops running companion and removes worker grants)
node "$REX_CLI" rexling setup --providers off --dry-run --json
node "$REX_CLI" rexling setup --providers off --yes --plan-id "$PLAN_ID"

# Revoke test device
node "$REX_CLI" rexling setup --revoke-device qual-dev --dry-run --json
node "$REX_CLI" rexling setup --revoke-device qual-dev --yes --plan-id "$PLAN_ID"

# Uninstall (retains history by default)
node "$REX_CLI" rexling uninstall --dry-run --json
node "$REX_CLI" rexling uninstall --yes --plan-id "$PLAN_ID"
node "$REX_CLI" rexling status --json   # expect missing: ["setup_required", "retained_history"]

# Explicit purge
node "$REX_CLI" rexling uninstall --purge-history --dry-run --json
node "$REX_CLI" rexling uninstall --purge-history --yes --plan-id "$PLAN_ID"
rm -rf "$QUAL_PROJECT"
```
