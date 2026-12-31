# Install rex-pack

You'll need [Rex](https://www.superlogical.com/rex), `jq` and at least one signed-in worker CLI.
Use Node 26.15.1 or newer and put `~/.local/bin` on your PATH. Pick one install.

## Retiring the optional Rexling companion

Skip this step if you never enabled the companion in 1.2.0. Rexling now uses Rex sessions directly.
Updating the npm package leaves any existing service and access grants in place.

Before upgrading, finish any active companion chats. Use the **1.2.0** CLI that configured the
companion. For a private install, substitute `~/.rexling/prefix/node_modules/rex-pack/dist/cli.js`
for `rex-pack` below. Review the dry run and replace `PLAN_ID` with the returned plan ID.

```sh
rex-pack rexling stop
rex-pack rexling uninstall --dry-run --json
rex-pack rexling uninstall --yes --plan-id "PLAN_ID"
```

This removes login startup and companion access grants. It keeps history and the package.
See the [1.2.0 instructions](https://github.com/boundsj/rex-pack/blob/v1.2.0/docs/install.md)
for the original installer and separate history removal.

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
