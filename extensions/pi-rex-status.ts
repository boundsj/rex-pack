// Pi extension: report Pi's state to the terminal with the Program Status Protocol (OSC 7501), so
// Rex (and rex-pack, through Rex) can tell when a Pi worker is working, waiting on a person, or done.
// rex-pack loads it with `--extension` for every pi worker; it does nothing outside the TUI.
// Protocol: https://www.superlogical.com/rex/docs/build/program-status

type Handler = (event: any, ctx: any) => unknown;
interface PiApi {
  on(event: string, handler: Handler): void;
}

const b64 = (s: string) => Buffer.from(s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200)).toString("base64");

export default function (pi: PiApi) {
  let tui = false;
  const report = (state: string, extra = "") => {
    if (tui) process.stdout.write(`\x1b]7501;state=${state}:app=pi${extra}\x1b\\`);
  };

  pi.on("session_start", (_e, ctx) => {
    tui = ctx.mode === "tui";
    report("idle");
  });
  pi.on("agent_start", () => report("working"));
  pi.on("ui_prompt_start", (e) => report("blocked", `:kind=question${e?.title ? `:msg=${b64(String(e.title))}` : ""}`));
  pi.on("ui_prompt_end", () => report("working"));
  // agent_settled is Pi's final-idle signal (agent_end can still be followed by retries).
  pi.on("agent_settled", (e) => report(e?.aborted ? "idle" : "done"));
  pi.on("session_shutdown", () => report("idle"));
}
