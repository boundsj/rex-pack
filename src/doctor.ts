import { z } from "zod";
import { canSubmit } from "./protocol/terminal.ts";
import { probeTerminal, type RunOptions, run } from "./sys/rex-command.ts";

const version = z.object({
  rex_version: z
    .string()
    .max(80)
    .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/),
  api_revision: z.int().nonnegative(),
});

async function identify(args: string[], opts: RunOptions) {
  const reply = await run([...args, "--json", "--autostart=false"], undefined, opts);
  if (reply.code !== 0) return null;
  try {
    const parsed = version.safeParse(JSON.parse(reply.stdout));
    return parsed.success ? { version: parsed.data.rex_version, apiRevision: parsed.data.api_revision } : null;
  } catch {
    return null;
  }
}

export async function doctor(env: NodeJS.ProcessEnv = process.env) {
  const opts = { env, timeoutMs: 5000 };
  const [cli, server] = await Promise.all([identify(["version"], opts), identify(["server", "status"], opts)]);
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
          submit: canSubmit(format, input) ? "atomic" : "type-echo-enter",
        }
      : null,
  };
}

export type DoctorReport = Awaited<ReturnType<typeof doctor>>;

export function formatDoctor({ cli, server, capabilities, pane }: DoctorReport): string {
  const describe = (info: DoctorReport["cli"]) => (info ? `${info.version} (API ${info.apiRevision})` : "unavailable");
  const lines = [`Rex CLI       ${describe(cli)}`, `Rex Server    ${describe(server)}`];
  if (!cli) lines.push("Check that rex version --json works on your PATH.");
  if (!server || !pane) lines.push("Check the connection with rex server status --json --autostart=false.");
  else {
    lines.push(
      `Pane capture  ${pane.capture === "active" ? "Active screen" : "Screen and scrollback"}`,
      `Pane submit   ${pane.submit === "atomic" ? "Atomic paste and Enter" : "Type, check echo, then Enter"}`,
    );
    if (capabilities.activeArea === null || capabilities.input === null)
      lines.push("Some capabilities could not be confirmed. Run doctor again after checking the connection.");
    else if (pane.submit !== "atomic")
      lines.push("Compatible fallback. Atomic submission needs both active-screen reads and terminal input.");
  }
  return lines.join("\n");
}
