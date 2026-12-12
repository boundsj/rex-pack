import { canSubmit, INPUT_API } from "./protocol/terminal.ts";
import { probeTerminal, rexVersions } from "./sys/rex-command.ts";

export async function doctor(env: NodeJS.ProcessEnv = process.env) {
  const opts = { env, timeoutMs: 5000 };
  const { cli, server } = await rexVersions(opts);
  const [format, input] = server
    ? await Promise.all([probeTerminal("format", opts), probeTerminal("input", opts)])
    : [];
  return {
    cli,
    server,
    capabilities: { activeArea: format ?? null, input: input ?? null },
    pane: server
      ? {
          capture: format ? "active" : "scrollback",
          submit: canSubmit(format, input, { cli, server }) ? "atomic" : "type-echo-enter",
        }
      : null,
  };
}

export type DoctorReport = Awaited<ReturnType<typeof doctor>>;

export function formatDoctor({ cli, server, capabilities, pane }: DoctorReport): string {
  const describe = (info: DoctorReport["cli"]) => (info ? `${info.version} (API ${info.apiRevision})` : "unavailable");
  const lines = [`Rex CLI       ${describe(cli)}`, `Rex Server    ${describe(server)}`];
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
  }
  return lines.join("\n");
}
