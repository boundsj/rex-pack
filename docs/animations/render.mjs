// Renders the README animations: each scene is a function from time to an SVG frame. Frames are
// rasterized with rsvg-convert and assembled into a looping GIF with ffmpeg (palette tuned per GIF).
// Usage: node docs/animations/render.mjs [scene ...]   (needs rsvg-convert and ffmpeg on PATH)
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..");
const W = 1200, H = 640, FPS = 15, SCALE = 1;

const C = {
  bg1: "#15244a", bg2: "#0a1129", panel: "#0f1834", panelHi: "#16224a", edge: "#2a3a6e",
  text: "#e6ecff", dim: "#8a97c4", mint: "#2fd8a0", cyan: "#5fe3ff", orange: "#ff8a1e",
  yellow: "#ffe27a", red: "#ff6b6b", green: "#5ee38b", pink: "#ff8fb0", violet: "#b89bff",
};
const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, monospace";

// ---------- helpers ----------
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const ease = (x) => { x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
/** 0→1 progress of t through [a, b]. */
const prog = (t, a, b) => clamp((t - a) / (b - a));
const lerp = (a, b, x) => a + (b - a) * x;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const spin = (t) => SPIN[Math.floor(t * 12) % SPIN.length];

function text(x, y, s, { size = 18, fill = C.text, weight = 400, anchor = "start", opacity = 1 } = {}) {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}" opacity="${opacity}" font-family="${MONO}">${esc(s)}</text>`;
}
function rect(x, y, w, h, { r = 12, fill = C.panel, stroke = C.edge, sw = 2, opacity = 1 } = {}) {
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" opacity="${opacity}"/>`;
}
/** A terminal pane with a title bar. */
function pane(x, y, w, h, title, accent, { opacity = 1, glow = 0 } = {}) {
  return `<g opacity="${opacity}">
    ${glow ? `<rect x="${x - 6}" y="${y - 6}" width="${w + 12}" height="${h + 12}" rx="18" fill="none" stroke="${accent}" stroke-width="3" opacity="${0.5 * glow}"/>` : ""}
    ${rect(x, y, w, h, { fill: C.panel, stroke: accent })}
    <path d="M${x} ${y + 12} a12 12 0 0 1 12 -12 h${w - 24} a12 12 0 0 1 12 12 v22 h-${w} z" fill="${accent}" opacity=".18"/>
    <circle cx="${x + 18}" cy="${y + 17}" r="5" fill="${C.red}" opacity=".8"/>
    <circle cx="${x + 34}" cy="${y + 17}" r="5" fill="${C.yellow}" opacity=".8"/>
    <circle cx="${x + 50}" cy="${y + 17}" r="5" fill="${C.green}" opacity=".8"/>
    ${text(x + 68, y + 23, title, { size: 16, fill: accent, weight: 700 })}
  </g>`;
}
function pill(x, y, label, color, { opacity = 1, size = 15 } = {}) {
  const w = label.length * size * 0.62 + 22;
  return `<g opacity="${opacity}">${rect(x, y, w, size + 14, { r: (size + 14) / 2, fill: color, stroke: color, sw: 0, opacity: 0.18 })}
    ${rect(x, y, w, size + 14, { r: (size + 14) / 2, fill: "none", stroke: color, sw: 1.5 })}
    ${text(x + 11, y + size + 3, label, { size, fill: color, weight: 700 })}</g>`;
}
/** A dot travelling along a straight line, with a fading trail. */
function packet(x1, y1, x2, y2, p, color, label) {
  if (p <= 0 || p >= 1) return "";
  const e = ease(p), x = lerp(x1, x2, e), y = lerp(y1, y2, e);
  let out = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="2" stroke-dasharray="3 8" opacity=".35"/>`;
  for (let i = 1; i <= 4; i++) {
    const q = ease(clamp(p - i * 0.035));
    out += `<circle cx="${lerp(x1, x2, q)}" cy="${lerp(y1, y2, q)}" r="${7 - i}" fill="${color}" opacity="${0.5 - i * 0.1}"/>`;
  }
  out += `<circle cx="${x}" cy="${y}" r="8" fill="${color}"/>`;
  if (label) out += pill(x - label.length * 4.6 - 11, y - 38, label, color, { size: 14 });
  return out;
}
function frame(body, caption, captionOpacity = 1) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.bg1}"/><stop offset="1" stop-color="${C.bg2}"/></linearGradient></defs>
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    ${body}
    <rect x="0" y="${H - 70}" width="${W}" height="70" fill="#000" opacity=".25"/>
    ${text(W / 2, H - 27, caption, { size: 22, anchor: "middle", weight: 700, fill: C.text, opacity: captionOpacity })}
  </svg>`;
}
/** Pick the caption for time t from [startTime, text] steps, fading between them. */
function captionAt(t, steps) {
  let i = 0;
  for (let k = 0; k < steps.length; k++) if (t >= steps[k][0]) i = k;
  const start = steps[i][0], end = steps[i + 1]?.[0] ?? Infinity;
  return [steps[i][1], Math.min(prog(t, start, start + 0.3), 1 - prog(t, end - 0.3, end))];
}

// ---------- scene 1: the pack ----------
// Your agent opens worker panes with rex split, each worker reports status to Rex, reports come back.
const WORKERS = [
  { name: "claude", color: C.orange, model: "claude-opus-5-5" },
  { name: "codex", color: C.cyan, model: "gpt-6.2-sol" },
  { name: "muse", color: C.pink, model: "muse-wonder-1.0" },
];
function pack(t) {
  let b = "";
  const L = { x: 40, y: 40, w: 470, h: 500 };
  b += pane(L.x, L.y, L.w, L.h, "your agent", C.mint);
  const lines = [
    [0.3, "› write the parser, tests, and docs", C.text],
    [1.0, "  rex-pack launch -w claude …", C.dim],
    [1.3, "  rex-pack launch -w codex …", C.dim],
    [1.6, "  rex-pack launch -w muse …", C.dim],
    [2.0, "  rex-pack wait …", C.dim],
  ];
  lines.forEach(([at, s, fill], i) => {
    const n = Math.floor(s.length * prog(t, at, at + 0.35));
    if (n > 0) b += text(L.x + 22, L.y + 72 + i * 32, s.slice(0, n), { size: 17, fill });
  });
  if (t > 2.3 && t < 6.6) b += text(L.x + 22, L.y + 72 + 5 * 32, `  ${spin(t)} waiting on 3 workers`, { size: 17, fill: C.yellow });
  WORKERS.forEach((w, i) => {
    const at = 6.6 + i * 0.35;
    if (t > at) b += text(L.x + 22, L.y + 72 + (5 + i) * 32, `  ✓ ${w.name} report · Model: ${w.model}`.slice(0, 44), { size: 17, fill: C.green, opacity: prog(t, at, at + 0.3) });
  });

  WORKERS.forEach((w, i) => {
    const open = ease(prog(t, 1.0 + i * 0.3, 1.5 + i * 0.3));
    if (open <= 0) return;
    const x = 590, y = 40 + i * 172, pw = 570, ph = 148;
    const glow = t > 4.6 + i * 0.5 && t < 5.3 + i * 0.5 ? 1 : 0;
    b += `<g transform="translate(${lerp(80, 0, open)} 0)">${pane(x, y, pw, ph, `${w.name} worker`, w.color, { opacity: open, glow })}`;
    const doneAt = 4.6 + i * 0.5;
    const status = t < 2.3 + i * 0.2 ? ["starting", C.dim] : t < doneAt ? [`${spin(t)} working`, C.yellow] : ["✓ done", C.green];
    b += pill(x + pw - 150, y + 48, status[0], status[1]);
    b += text(x + 22, y + 66, `Read brief.md`, { size: 15, fill: C.dim, opacity: open });
    const work = prog(t, 2.4 + i * 0.2, doneAt);
    b += rect(x + 22, y + 92, pw - 44, 10, { r: 5, fill: "#000", stroke: "none", sw: 0, opacity: 0.35 });
    b += rect(x + 22, y + 92, (pw - 44) * work, 10, { r: 5, fill: w.color, stroke: "none", sw: 0 });
    b += text(x + 22, y + 130, t < doneAt ? "writing result.md …" : "result.md saved · pane closes", { size: 15, fill: t < doneAt ? C.dim : C.green });
    b += `</g>`;
    // Rex status flowing back while working, the report flowing back when done.
    const sy = y + ph / 2;
    if (t > 2.6 && t < doneAt) b += packet(x, sy, L.x + L.w, 300, ((t - 2.6 - i * 0.3) % 1.2) / 1.2, C.yellow, "");
    b += packet(x, sy, L.x + L.w, 300, prog(t, doneAt + 1.4 - 0.4 + i * 0.1, doneAt + 2.2 + i * 0.1), w.color, "result.md");
  });
  const [cap, co] = captionAt(t, [
    [0, "Ask your agent. It writes each worker a brief."],
    [1.0, "rex split opens a pane per worker, beside yours"],
    [2.4, "Each worker reports its status to Rex: working → done"],
    [5.9, "Reports come back. Your agent carries on with the task."],
  ]);
  return frame(b, cap, co);
}

// ---------- scene 2: how rex-pack talks to each agent ----------
const PROTOCOLS = [
  { name: "Claude", proto: "Claude Agent SDK", color: C.orange },
  { name: "Codex", proto: "codex app-server", color: C.cyan },
  { name: "Muse", proto: "MSP · muse serve", color: C.pink },
  { name: "Grok", proto: "ACP · grok agent stdio", color: C.violet },
];
function transports(t) {
  let b = "";
  b += text(40, 52, "Structured: rex-pack speaks each agent's protocol", { size: 22, weight: 700, fill: C.mint });
  const hx = 60, hy = 80, hw = 300, hh = 300;
  b += pane(hx, hy, hw, hh, "worker pane", C.mint);
  b += text(hx + 24, hy + 72, "rex-pack host", { size: 20, weight: 700 });
  b += text(hx + 24, hy + 102, "one per job", { size: 15, fill: C.dim });
  const feed = [["▶ turn started", C.text], ["✓ Read src/parser.ts", C.green], ["✓ Ran npm test", C.green], ["✋ approval? y / n", C.yellow], ["🎉 done · report saved", C.green]];
  const shown = Math.floor(((t % 8) / 8) * (feed.length + 1));
  feed.slice(0, shown).forEach(([s, fill], i) => { b += text(hx + 24, hy + 150 + i * 28, s, { size: 15, fill }); });

  const active = Math.floor(t / 2) % PROTOCOLS.length;
  PROTOCOLS.forEach((p, i) => {
    const x = 760, y = 80 + i * 76, w = 400, h = 60, on = i === active;
    b += rect(x, y, w, h, { fill: on ? C.panelHi : C.panel, stroke: p.color, sw: on ? 3 : 1.5, opacity: on ? 1 : 0.55 });
    b += text(x + 20, y + 26, p.name, { size: 19, weight: 700, fill: p.color, opacity: on ? 1 : 0.7 });
    b += text(x + 20, y + 49, p.proto, { size: 15, fill: C.dim, opacity: on ? 1 : 0.7 });
    if (on) {
      const local = (t % 2) / 2, ay = y + h / 2;
      const msgs = [["start turn", 0.0, true], ["events", 0.35, false], ["turn done", 0.65, false]];
      for (const [label, at, out] of msgs) {
        const p2 = prog(local, at, at + 0.33);
        b += out ? packet(hx + hw, 230, x, ay, p2, p.color, label) : packet(x, ay, hx + hw, 230, p2, p.color, label);
      }
    }
  });
  // Pane path for the rest.
  const py = 420;
  b += text(40, py, "Pane: for agents without a structured mode (agy, Pi)", { size: 20, weight: 700, fill: C.yellow });
  b += pane(60, py + 20, 300, 120, "agy worker", C.yellow);
  const typed = "Read brief.md and do it";
  const n = Math.floor(typed.length * prog(t % 4, 0.3, 1.6));
  b += text(84, py + 78, `› ${typed.slice(0, n)}${Math.floor(t * 3) % 2 ? "▌" : ""}`, { size: 15 });
  b += text(84, py + 110, (t % 4) < 2.4 ? `${spin(t)} working` : "✓ done", { size: 15, fill: (t % 4) < 2.4 ? C.yellow : C.green });
  b += packet(760, py + 60, 360, py + 60, prog(t % 4, 0.2, 1.0), C.yellow, "rex send");
  b += packet(360, py + 100, 760, py + 100, prog(t % 4, 1.6, 2.4), C.yellow, "rex status");
  b += rect(760, py + 34, 400, 90, { fill: C.panel, stroke: C.yellow, sw: 1.5 });
  b += text(780, py + 70, "rex-pack types the brief", { size: 16 });
  b += text(780, py + 98, "and follows Rex's program status", { size: 16, fill: C.dim });
  const [cap, co] = captionAt(t, [[0, "Approvals, models, and errors arrive as data, not screen text"]]);
  return frame(b, cap, co);
}

// ---------- scene 3: approvals ----------
function approvals(t) {
  let b = "";
  const x = 120, y = 40, w = 960, h = 500;
  b += pane(x, y, w, h, "codex worker · auto approvals", C.cyan);
  const rows = [
    [0.4, "✓ ⚡ Ran npm run typecheck", C.green, "auto"],
    [1.1, "✓ ✏️  Edited src/parser.ts  +42 −7", C.green, "auto"],
    [1.8, "✓ 🧪 Ran tests · 14 passed", C.green, "auto"],
  ];
  rows.forEach(([at, s, fill, tag], i) => {
    const o = prog(t, at, at + 0.3);
    if (o <= 0) return;
    b += text(x + 40, y + 80 + i * 40, s, { size: 19, fill, opacity: o });
    b += pill(x + w - 300, y + 58 + i * 40, "agent's reviewer ✓", C.mint, { opacity: o, size: 14 });
  });
  const boxIn = ease(prog(t, 2.8, 3.2));
  if (boxIn > 0) {
    const by = y + 210, approved = t > 5.4;
    const col = approved ? C.green : C.yellow;
    b += `<g opacity="${boxIn}">${rect(x + 40, by, w - 80, 170, { fill: "#2a2208", stroke: col, sw: 3, opacity: approved ? 0.6 : 1 })}
      ${text(x + 64, by + 40, approved ? "✓ approved by you · r1" : "✋ Approval needed · r1", { size: 20, weight: 700, fill: col })}
      ${text(x + 64, by + 78, "⚡ npm publish --dry-run   (needs network)", { size: 18 })}
      ${text(x + 64, by + 110, "💡 escalated: outside the sandbox", { size: 16, fill: C.dim })}
      ${text(x + 64, by + 146, "⌨️  y approve  ·  n decline", { size: 17, fill: C.yellow })}</g>`;
    if (t > 4.4 && t < 5.4) b += text(x + 520, by + 146, `› y${Math.floor(t * 4) % 2 ? "▌" : ""}`, { size: 18, fill: C.text });
  }
  if (t > 5.8) b += text(x + 40, y + 440, "✓ ⚡ Ran npm publish --dry-run", { size: 19, fill: C.green, opacity: prog(t, 5.8, 6.1) });
  const [cap, co] = captionAt(t, [
    [0, "Routine actions: the agent's own auto reviewer decides"],
    [2.8, "Anything it escalates comes to you, in the worker's pane"],
    [5.4, "You answer y or n. Never \"always allow\"."],
  ]);
  return frame(b, cap, co);
}

// ---------- scene 4: worktrees & stacked PRs ----------
function worktrees(t) {
  let b = "";
  const L = { x: 40, y: 40, w: 480, h: 500 };
  b += pane(L.x, L.y, L.w, L.h, "your agent · main", C.mint);
  b += pill(L.x + L.w - 156, L.y + 48, "main untouched", C.mint, { size: 13 });
  const lines = [
    [0.3, "› build a 2-PR stack for webhooks", C.text],
    [1.0, "  rex-pack stack add feat/schema", C.dim],
    [1.7, "  rex-pack stack add feat/handler", C.dim],
    [2.5, "  rex-pack launch -w claude …", C.dim],
    [5.0, "  rex-pack stack diff 2", C.cyan],
    [6.6, "  rex-pack stack restack && submit", C.dim],
  ];
  lines.forEach(([at, s, fill], i) => {
    const n = Math.floor(s.length * prog(t, at, at + 0.38));
    if (n > 0) b += text(L.x + 22, L.y + 104 + i * 34, s.slice(0, n), { size: 16, fill });
  });
  if (t > 2.9 && t < 4.9) {
    b += text(L.x + 22, L.y + 324, `  ${spin(t)} workers editing isolated worktrees`, { size: 15, fill: C.yellow });
  }
  if (t > 5.3 && t < 6.6) {
    b += text(L.x + 22, L.y + 324, "  ◫ rexdiff opened beside this pane", { size: 15, fill: C.cyan, opacity: prog(t, 5.3, 5.6) });
  }
  if (t > 7.4) {
    const o = prog(t, 7.4, 7.8);
    b += text(L.x + 22, L.y + 358, "  ✓ PR #101 draft  (base: main)", { size: 16, fill: C.green, opacity: o });
    b += text(L.x + 22, L.y + 390, "  ✓ PR #102 draft  (base: feat/schema)", { size: 16, fill: C.green, opacity: prog(t, 7.6, 8.0) });
  }

  // Right side: shared worktrees root container.
  const R = { x: 560, y: 40, w: 600, h: 500 };
  b += rect(R.x, R.y, R.w, R.h, { r: 14, fill: C.panel, stroke: C.edge, sw: 2 });
  b += text(R.x + 22, R.y + 34, "~/.rex-pack/worktrees/my-app/", { size: 18, weight: 700, fill: C.text });
  b += text(R.x + 22, R.y + 56, "customizable via REX_PACK_WORKTREES_DIR · WT_HOME", { size: 13, fill: C.dim });

  // Card 1: s1 feat--schema
  const s1In = ease(prog(t, 1.0, 1.5));
  if (s1In > 0) {
    const x = R.x + 22, y = R.y + 78, w = R.w - 44, h = 118;
    const done = t >= 4.2, submitted = t >= 7.2;
    b += `<g transform="translate(${lerp(40, 0, s1In)} 0)" opacity="${s1In}">`;
    b += rect(x, y, w, h, { r: 12, fill: C.panelHi, stroke: C.orange, sw: 2 });
    b += text(x + 18, y + 30, "feat--schema", { size: 17, weight: 700, fill: C.orange });
    b += text(x + 18, y + 54, "s1 · base: main", { size: 14, fill: C.dim });
    const p1 = submitted ? ["PR #101 draft", C.green] : done ? ["✓ committed", C.green] : t > 2.5 ? [`${spin(t)} claude`, C.yellow] : ["ready", C.dim];
    b += pill(x + w - 154, y + 14, p1[0], p1[1], { size: 13 });
    const w1 = prog(t, 2.5, 4.2);
    b += rect(x + 18, y + 78, w - 36, 8, { r: 4, fill: "#000", stroke: "none", sw: 0, opacity: 0.35 });
    b += rect(x + 18, y + 78, (w - 36) * w1, 8, { r: 4, fill: C.orange, stroke: "none", sw: 0 });
    b += text(x + 18, y + 106, submitted ? "pushed --force-with-lease · main untouched" : done ? "schema.ts committed on feat/schema" : t > 2.5 ? "writing schema.ts …" : "waiting for worker …", { size: 13, fill: submitted ? C.green : C.dim });
    b += "</g>";
  }

  // Chain link arrow between s1 and s2
  const s2In = ease(prog(t, 1.7, 2.2));
  if (s2In > 0) {
    const cx = R.x + 74;
    b += `<line x1="${cx}" y1="${R.y + 196}" x2="${cx}" y2="${R.y + 226}" stroke="${C.cyan}" stroke-width="2.5" opacity="${s2In}"/>`;
    b += `<polygon points="${cx - 5},${R.y + 220} ${cx + 5},${R.y + 220} ${cx},${R.y + 229}" fill="${C.cyan}" opacity="${s2In}"/>`;
    b += text(cx + 14, R.y + 217, "stacked on feat/schema", { size: 13, fill: C.cyan, opacity: s2In });
  }

  // Card 2: s2 feat--handler
  if (s2In > 0) {
    const x = R.x + 22, y = R.y + 230, w = R.w - 44, h = 132;
    const done = t >= 4.7, diffing = t >= 5.0 && t < 6.6, submitted = t >= 7.5;
    const glow = diffing ? 1 : 0;
    b += `<g transform="translate(${lerp(40, 0, s2In)} 0)" opacity="${s2In}">`;
    if (glow) b += `<rect x="${x - 5}" y="${y - 5}" width="${w + 10}" height="${h + 10}" rx="16" fill="none" stroke="${C.cyan}" stroke-width="3" opacity="0.55"/>`;
    b += rect(x, y, w, h, { r: 12, fill: C.panelHi, stroke: C.cyan, sw: 2 });
    b += text(x + 18, y + 30, "feat--handler", { size: 17, weight: 700, fill: C.cyan });
    b += text(x + 18, y + 54, "s2 · base: feat/schema", { size: 14, fill: C.dim });
    const p2 = submitted ? ["PR #102 draft", C.green] : diffing ? ["◫ rexdiff", C.cyan] : done ? ["✓ committed", C.green] : t > 2.8 ? [`${spin(t)} claude`, C.yellow] : ["ready", C.dim];
    b += pill(x + w - 154, y + 14, p2[0], p2[1], { size: 13 });
    const w2 = prog(t, 2.8, 4.7);
    b += rect(x + 18, y + 78, w - 36, 8, { r: 4, fill: "#000", stroke: "none", sw: 0, opacity: 0.35 });
    b += rect(x + 18, y + 78, (w - 36) * w2, 8, { r: 4, fill: C.cyan, stroke: "none", sw: 0 });
    const msg2 = submitted ? "rebased onto s1 · PR base chained" : diffing ? "rexdiff -scope branch -base feat/schema" : done ? "handler.ts committed on feat/handler" : t > 2.8 ? "writing handler.ts …" : "waiting for worker …";
    b += text(x + 18, y + 108, msg2, { size: 13, fill: diffing ? C.cyan : submitted ? C.green : C.dim });
    b += "</g>";
  }

  // Card 3: your own wt worktree side by side
  const x3 = R.x + 22, y3 = R.y + 382, w3 = R.w - 44, h3 = 96;
  b += rect(x3, y3, w3, h3, { r: 12, fill: C.panelHi, stroke: C.violet, sw: 1.5, opacity: 0.9 });
  b += text(x3 + 18, y3 + 30, "feat--parser", { size: 17, weight: 700, fill: C.violet });
  b += text(x3 + 18, y3 + 54, "wt feat/parser · your shell", { size: 14, fill: C.dim });
  b += pill(x3 + w3 - 134, y3 + 14, "clean · wt", C.violet, { size: 13 });
  b += text(x3 + 18, y3 + 80, "wt list shows your worktrees, workers, and stacks together", { size: 13, fill: C.dim });

  // Flow packets between orchestrator and worktrees
  b += packet(L.x + L.w, 160, R.x + 22, R.y + 136, prog(t, 1.0, 1.8), C.orange, "wt");
  b += packet(L.x + L.w, 220, R.x + 22, R.y + 296, prog(t, 1.7, 2.5), C.cyan, "wt");
  b += packet(R.x + 22, R.y + 296, L.x + L.w, 280, prog(t, 5.0, 5.8), C.cyan, "rexdiff");
  b += packet(R.x + 22, R.y + 200, L.x + L.w, 370, prog(t, 6.8, 7.6), C.green, "draft PRs");

  const [cap, co] = captionAt(t, [
    [0, "One worktree folder for you, workers, and stacked PRs"],
    [1.8, "Each step gets its own worktree — main stays untouched"],
    [4.9, "Review any PR step in rexdiff beside your agent pane"],
    [6.8, "Restack bottom to top and submit chained draft PRs"],
  ]);
  return frame(b, cap, co);
}

const SCENES = { pack: [pack, 9], transports: [transports, 8], approvals: [approvals, 8], worktrees: [worktrees, 9] };

for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENES)) {
  const [scene, seconds] = SCENES[name];
  const dir = mkdtempSync(join(tmpdir(), `rexpack-${name}-`));
  const frames = Math.round(seconds * FPS);
  for (let i = 0; i < frames; i++) {
    const svg = join(dir, `f${String(i).padStart(4, "0")}.svg`);
    writeFileSync(svg, scene(i / FPS));
    execFileSync("rsvg-convert", ["-z", String(SCALE), "-o", svg.replace(/svg$/, "png"), svg]);
  }
  const out = join(OUT, `${name}.gif`);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "f%04d.png"),
    "-vf", "split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
    "-loop", "0", out]);
  rmSync(dir, { recursive: true, force: true });
  console.log(`${out} (${frames} frames)`);
}
