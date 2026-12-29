import { checkWorker } from "./admin.ts";
import { loadConfig } from "./config.ts";
import {
  checkLauncher,
  installation,
  type PathCheck,
  pathNode,
  ROOT,
  type ServiceCheck,
  skillLinks,
  staleBuild,
} from "./install.ts";
import { canPlace, LAYOUT_API } from "./protocol/layout.ts";
import { canSubmit, INPUT_API } from "./protocol/terminal.ts";
import { canonicalPath } from "./sys/fs.ts";
import { gitRevParse } from "./sys/process.ts";
import { probeTerminal } from "./sys/rex-command.ts";
import { probeBoard, probeBoardSetup, probeLayout } from "./sys/rex-layout.ts";
import { probeTunnel } from "./sys/rexling-tunnel.ts";
import { singleLine } from "./ui/format.ts";
import { resolveWorker } from "./workers.ts";

function inspectInstall(env: NodeJS.ProcessEnv, service: ServiceCheck) {
  try {
    const info = installation(env);
    const { method, version, root, onPath } = info;
    const git = method === "git" || method === "git-worktree" || method === "npm-link";
    const head = git ? gitRevParse(ROOT, ["--short", "HEAD"]).stdout?.trim() : null;
    const commit = head && /^[a-f0-9]{4,64}$/.test(head) ? head : null;
    const node = pathNode(env);
    if (method === "git-worktree") {
      const checks: PathCheck[] = [
        {
          path: root,
          status: "linked worktree (development only)",
          fix: "Run rex-pack doctor from your permanent installation to check its launcher, service and skills.",
        },
      ];
      if (staleBuild()) checks.push({ path: "dist/", status: "stale", fix: "npm run build" });
      return { method, version, root, commit, node, checks };
    }
    const checks: PathCheck[] = [checkLauncher(info, node ?? process.execPath)];
    if (!node)
      checks.push({ path: "node", status: "no supported Node on PATH", fix: "Upgrade Node and check node --version." });
    if (!onPath || canonicalPath(onPath) !== canonicalPath(checks[0]!.path))
      checks.push({
        path: onPath ?? "rex-pack",
        status: onPath ? "shadows installation" : "missing from PATH",
        fix: "Put the launcher directory first on PATH and run rex-pack doctor.",
      });
    if (git && staleBuild()) checks.push({ path: "dist/", status: "stale", fix: "npm run build" });
    checks.push(service(env, node ?? process.execPath, false), ...skillLinks(env));
    return { method, version, root, commit, node, checks };
  } catch {
    return {
      method: "unknown",
      root: ROOT,
      version: null,
      commit: null,
      node: null,
      checks: [{ path: ROOT, status: "inspection failed", fix: "Check permissions and reinstall rex-pack." }],
    };
  }
}

async function inspectClaude(readConfig: typeof loadConfig) {
  try {
    const config = readConfig();
    const names = new Set(["claude", ...Object.keys(config.workers ?? {})]);
    const workers = [...names].flatMap((name) => {
      try {
        const worker = resolveWorker(name, config);
        return worker.adapter.name === "claude" ? [worker] : [];
      } catch {
        return [];
      }
    });
    return await Promise.all(workers.map(async (worker) => ({ name: worker.name, ...(await checkWorker(worker)) })));
  } catch {
    return null;
  }
}

export async function doctor(env: NodeJS.ProcessEnv = process.env, service: ServiceCheck, readConfig = loadConfig) {
  const opts = { env, timeoutMs: 5000 };
  const [discovery, claude] = await Promise.all([probeTunnel(opts), inspectClaude(readConfig)]);
  const { cli, server, tunnel } = discovery;
  const [format, input, layout, board] = server
    ? await Promise.all([
        probeTerminal("format", opts),
        probeTerminal("input", opts),
        probeLayout(opts),
        probeBoard(opts),
      ])
    : [];
  return {
    cli,
    server,
    tunnel,
    tunnelReason: discovery.reason,
    claude,
    install: inspectInstall(env, service),
    boardSetup: canPlace(layout, { cli, server }) && (await probeBoardSetup(opts)),
    nativeBoard: !!board && canPlace(layout, { cli, server }),
    capabilities: { activeArea: format ?? null, input: input ?? null, layout: layout ?? null },
    pane: server
      ? {
          capture: format ? "active" : "scrollback",
          submit: canSubmit(format, input, { cli, server }) ? "atomic" : "type-echo-enter",
          placement: canPlace(layout, { cli, server }) ? ("detached" as const) : ("split" as const),
        }
      : null,
  };
}

export type DoctorReport = Awaited<ReturnType<typeof doctor>>;

function hiddenPanes(layout: boolean | null, placement: "detached" | "split"): string {
  if (placement === "detached") return "Supported";
  if (layout === null) return "Could not check. Workers open in splits";
  if (!layout) return "Not supported by this Rex Server. Workers open in splits";
  return `Need API ${LAYOUT_API} or later on both the CLI and server. Workers open in splits`;
}

export function formatDoctor({
  boardSetup,
  nativeBoard,
  tunnel,
  tunnelReason,
  cli,
  server,
  capabilities,
  pane,
  install,
  claude,
}: DoctorReport): string {
  const describe = (info: DoctorReport["cli"]) => (info ? `${info.version} (API ${info.apiRevision})` : "unavailable");
  const lines = [`Rex CLI       ${describe(cli)}`, `Rex Server    ${describe(server)}`];
  lines.push(singleLine(`Reader tunnel ${tunnel} · ${tunnelReason}`));
  if (!cli) lines.push("Check that rex version --json --autostart=false works on your PATH.");
  if (!server || !pane) lines.push("Check the connection with rex server status --json --autostart=false.");
  else {
    lines.push(
      `Pane capture  ${pane.capture === "active" ? "Active screen" : "Screen and scrollback"}`,
      `Pane submit   ${pane.submit === "atomic" ? "Atomic paste and Enter" : "Type, check echo, then Enter"}`,
    );
    if (capabilities.activeArea === null || capabilities.input === null)
      lines.push("Some capabilities could not be confirmed. Run doctor again after checking the connection.");
    else if (capabilities.activeArea && capabilities.input && pane.submit !== "atomic")
      lines.push(
        `Atomic input requires API ${INPUT_API} or later on both the CLI and server. Using the compatible fallback.`,
      );
    else if (pane.submit !== "atomic")
      lines.push("Compatible fallback. Atomic submission needs both active-screen reads and terminal input.");
    lines.push(`Native board  ${nativeBoard ? "Available" : "Unavailable · consolidated falls back to panes"}`);
    if (boardSetup && !nativeBoard) lines.push("Enable board  rex-pack config set layout consolidated");
    lines.push(`Hidden panes  ${hiddenPanes(capabilities.layout, pane.placement)}`);
  }
  lines.push(
    singleLine(`rex-pack      ${install.method} ${install.version ?? ""} ${install.commit ?? ""} ${install.root}`),
  );
  for (const check of install.checks) lines.push(singleLine(`  ${check.path}  ${check.status} ${check.fix ?? ""}`));
  if (!claude) lines.push("Claude        Could not check workers. Check the rex-pack config.");
  for (const worker of claude ?? []) {
    const sdk = worker.sdkInstalled === undefined ? "" : worker.sdkInstalled ? ", SDK loaded" : ", SDK unavailable";
    lines.push(
      `Claude        ${singleLine(worker.name)}  auth ${worker.status}, ${worker.transport}${sdk}, ${worker.ready ? "ready" : "not ready"}`,
    );
    if (worker.fix) lines.push(`  ${worker.fix}`);
  }
  return lines.join("\n");
}
