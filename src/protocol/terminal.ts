import { z } from "zod";

export const activeArea = JSON.stringify({
  format: "text",
  trim: true,
  unwrap: true,
  area: { from: { tag: "active", x: 0, y: 0 } },
});
const properties = (shape: z.ZodRawShape) => z.object({ properties: z.object(shape) });
const terminalArgs = {
  format: properties({ area: properties({ from: z.object({}) }) }),
  input: properties({ parts: z.object({ items: properties({ paste: z.object({}), key: z.object({}) }) }) }),
};

export type TerminalMethod = keyof typeof terminalArgs;

export const methodName = (method: TerminalMethod) => `com.superlogical.terminal.${method}`;

export function supports(method: TerminalMethod, value: unknown): boolean | undefined {
  const schema = z.object({
    invoke: z.object({ method: z.literal(methodName(method)) }),
    args_schema: z.object({ properties: z.looseObject({}) }),
  });
  const reply = schema.safeParse(value);
  if (!reply.success) return undefined;
  return terminalArgs[method].safeParse(reply.data.args_schema).success;
}

const completeScreen = z.object({ content: z.string(), id: z.never().optional(), eof: z.literal(true).optional() });
const submitted = z.object({ bytes_written: z.int().positive() });

export const pasteAndEnter = (text: string) => JSON.stringify({ parts: [{ paste: text }, { key: "enter" }] });

export function checkSubmission(code: number, reply: unknown): void {
  if (code !== 0 || !submitted.safeParse(reply).success) {
    throw new Error("Rex did not confirm submission. The prompt may have been sent. Check the pane before retrying.");
  }
}

export function screenContent(value: unknown): string {
  const reply = completeScreen.safeParse(value);
  if (!reply.success) throw new Error("Rex returned invalid or incomplete screen content");
  return reply.data.content;
}

// Rex can advertise input even when block.method rejects it on an older connection.
export const INPUT_API = 35;
type Revision = { apiRevision: number } | null;

export function canSubmit(
  activeArea: boolean | undefined,
  input: boolean | undefined,
  { cli, server }: { cli: Revision; server: Revision },
): boolean {
  return !!activeArea && !!input && (cli?.apiRevision ?? 0) >= INPUT_API && (server?.apiRevision ?? 0) >= INPUT_API;
}
