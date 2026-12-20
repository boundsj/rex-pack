// Interactive terminal controller for `rex-pack playbooks`.
import { readFileSync } from "node:fs";
import { emitKeypressEvents, type Interface, type Key } from "node:readline";
import type { Config } from "./config.ts";
import type { PlaybookListing } from "./playbooks.ts";
import {
  createTuiState,
  type RenderedScreen,
  renderPlaybooksScreen,
  type TuiRenderOptions,
  type TuiState,
} from "./playbooks-render.ts";
import { detectRenderOptions, type RenderFlags } from "./ui/format.ts";

export interface TuiStdin extends NodeJS.ReadableStream {
  isTTY?: boolean | undefined;
  isRaw?: boolean | undefined;
  setRawMode?: ((mode: boolean) => void) | undefined;
}

export interface TuiStdout {
  write(chunk: string): unknown;
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  rows?: number | undefined;
  on?: ((event: "resize", listener: () => void) => unknown) | undefined;
  off?: ((event: "resize", listener: () => void) => unknown) | undefined;
}

export interface PlaybooksTuiOptions {
  listing: PlaybookListing;
  config: Config;
  stdin: TuiStdin;
  stdout: TuiStdout;
  env?: NodeJS.ProcessEnv | undefined;
  flags?: RenderFlags | undefined;
  readFile?: ((path: string) => string) | undefined;
}

const ENTER_ALT = "\x1b[?1049h\x1b[?25l";
const LEAVE_ALT = "\x1b[?25h\x1b[?1049l";

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function paintFrame(stdout: TuiStdout, frame: string): void {
  const lines = frame.split("\n").map((line) => `${line}\x1b[K`);
  stdout.write(`\x1b[H${lines.join("\n")}\x1b[J`);
}

function loadMarkdown(state: TuiState, listing: PlaybookListing, readFile: (path: string) => string): void {
  const entry = listing.playbooks[state.selected];
  if (!entry) return;
  state.mdScroll = 0;
  try {
    state.mdText = readFile(entry.path);
    state.mdError = null;
  } catch (error) {
    state.mdText = null;
    state.mdError = error instanceof Error ? error.message : String(error);
  }
  state.screen = "markdown";
}

function handleListKey(
  state: TuiState,
  listing: PlaybookListing,
  rendered: RenderedScreen,
  name: string,
  str: string,
): "quit" | "redraw" | "noop" {
  const total = listing.playbooks.length;
  if (name === "escape") return "quit";
  if (total === 0) return "noop";
  const page = Math.max(1, rendered.listPageSize);
  const move = (next: number) => {
    state.selected = clamp(next, 0, total - 1);
    if (state.selected < state.listOffset) state.listOffset = state.selected;
    else if (state.selected >= state.listOffset + page) state.listOffset = state.selected - page + 1;
    return "redraw" as const;
  };
  if (name === "up" || str === "k") return move(state.selected - 1);
  if (name === "down" || str === "j") return move(state.selected + 1);
  if (name === "pageup" || str === "b" || str === "u") return move(state.selected - page);
  if (name === "pagedown" || name === "space" || str === "d") return move(state.selected + page);
  if (name === "home" || str === "g") return move(0);
  if (name === "end" || str === "G") return move(total - 1);
  if (name === "return" || name === "enter" || name === "right" || str === "l") {
    state.detailScroll = 0;
    state.screen = "detail";
    return "redraw";
  }
  return "noop";
}

function handleDetailKey(
  state: TuiState,
  listing: PlaybookListing,
  rendered: RenderedScreen,
  name: string,
  str: string,
  readFile: (path: string) => string,
): "redraw" | "noop" {
  if (name === "escape" || name === "backspace" || name === "left" || str === "h") {
    state.screen = "list";
    return "redraw";
  }
  if (name === "return" || name === "enter" || name === "right" || str === "l" || str === "r") {
    loadMarkdown(state, listing, readFile);
    return "redraw";
  }
  if (name === "up" || str === "k") {
    state.detailScroll = clamp(state.detailScroll - 1, 0, rendered.maxDetailScroll);
    return "redraw";
  }
  if (name === "down" || str === "j") {
    state.detailScroll = clamp(state.detailScroll + 1, 0, rendered.maxDetailScroll);
    return "redraw";
  }
  if (name === "pageup") {
    state.detailScroll = clamp(state.detailScroll - 10, 0, rendered.maxDetailScroll);
    return "redraw";
  }
  if (name === "pagedown" || name === "space") {
    state.detailScroll = clamp(state.detailScroll + 10, 0, rendered.maxDetailScroll);
    return "redraw";
  }
  return "noop";
}

function handleMarkdownKey(
  state: TuiState,
  rendered: RenderedScreen,
  pageStep: number,
  name: string,
  str: string,
): "redraw" | "noop" {
  if (name === "escape" || name === "backspace" || name === "left" || str === "h") {
    state.screen = "detail";
    return "redraw";
  }
  if (name === "up" || str === "k") {
    state.mdScroll = clamp(state.mdScroll - 1, 0, rendered.maxMdScroll);
    return "redraw";
  }
  if (name === "down" || str === "j") {
    state.mdScroll = clamp(state.mdScroll + 1, 0, rendered.maxMdScroll);
    return "redraw";
  }
  if (name === "pageup" || str === "b" || str === "u") {
    state.mdScroll = clamp(state.mdScroll - pageStep, 0, rendered.maxMdScroll);
    return "redraw";
  }
  if (name === "pagedown" || name === "space" || str === "d") {
    state.mdScroll = clamp(state.mdScroll + pageStep, 0, rendered.maxMdScroll);
    return "redraw";
  }
  if (name === "home" || str === "g") {
    state.mdScroll = 0;
    return "redraw";
  }
  if (name === "end" || str === "G") {
    state.mdScroll = rendered.maxMdScroll;
    return "redraw";
  }
  return "noop";
}

export async function runPlaybooksTui(opts: PlaybooksTuiOptions): Promise<number> {
  const { listing, config, stdin, stdout } = opts;
  const readFile = opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const env = opts.env ?? process.env;
  const baseRender = detectRenderOptions(env, stdout, undefined, opts.flags);
  const state = createTuiState(listing);

  const renderOpts = (): TuiRenderOptions => ({
    width: Math.max(24, stdout.columns ?? 80),
    height: Math.max(10, stdout.rows ?? 24),
    color: baseRender.color,
    utf8: baseRender.utf8,
    home: baseRender.home,
  });

  let last = renderPlaybooksScreen(listing, config, state, renderOpts());
  const draw = () => {
    last = renderPlaybooksScreen(listing, config, state, renderOpts());
    paintFrame(stdout, last.frame);
  };

  const prevRaw = stdin.isRaw;
  emitKeypressEvents(stdin, { escapeCodeTimeout: 50 } as unknown as Interface);
  if (stdin.isTTY) stdin.setRawMode?.(true);
  stdin.resume();
  stdout.write(ENTER_ALT);
  draw();

  return await new Promise<number>((resolve) => {
    let finished = false;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      stdin.off("keypress", onKeypress);
      stdin.off("end", onEnd);
      stdout.off?.("resize", draw);
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
      stdout.write(LEAVE_ALT);
      if (stdin.isTTY) stdin.setRawMode?.(Boolean(prevRaw));
      stdin.pause();
      resolve(code);
    };
    const onEnd = () => done(0);
    const onSigint = () => done(130);
    const onSigterm = () => done(143);
    const onKeypress = (str: string | undefined, key: Key | undefined) => {
      const name = key?.name ?? "";
      const text = str ?? "";
      if ((key?.ctrl && name === "c") || text === "q") {
        done(key?.ctrl && name === "c" ? 130 : 0);
        return;
      }
      if (state.screen === "list") {
        const action = handleListKey(state, listing, last, name, text);
        if (action === "quit") done(0);
        else if (action === "redraw") draw();
        return;
      }
      if (state.screen === "detail") {
        if (handleDetailKey(state, listing, last, name, text, readFile) === "redraw") draw();
        return;
      }
      const pageStep = Math.max(1, Math.floor(Math.max(10, stdout.rows ?? 24) - 6));
      if (handleMarkdownKey(state, last, pageStep, name, text) === "redraw") draw();
    };
    stdin.on("keypress", onKeypress);
    stdin.on("end", onEnd);
    stdout.on?.("resize", draw);
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  });
}
