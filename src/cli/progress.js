/**
 * Terminal progress for sparkbench: a bar, a rolling-rate ETA and an optional per-category board.
 * Pure helpers (no I/O except LiveRegion, which writes to the stream it is given) so they can be
 * tested without a terminal. New code, not from sparkDash.
 */

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const stripAnsi = (s) => String(s).replace(ANSI, "");
export const visibleLength = (s) => stripAnsi(s).length;

/** Cut to `max` visible characters, keeping colour codes intact and closing them with a reset. */
export function truncateVisible(s, max) {
  const str = String(s);
  if (max <= 0) return "";
  if (visibleLength(str) <= max) return str;
  let out = "", seen = 0, i = 0, hadAnsi = false;
  while (i < str.length && seen < max - 1) {
    ANSI.lastIndex = i;
    const m = ANSI.exec(str);
    if (m && m.index === i) { out += m[0]; i += m[0].length; hadAnsi = true; continue; }
    out += str[i++]; seen++;
  }
  return `${out}…${hadAnsi ? "\x1b[0m" : ""}`;
}

/** A bar of `width` cells for a fraction 0..1. */
export function renderBar(frac, width, { fill = "█", empty = "░" } = {}) {
  const w = Math.max(1, Math.floor(width));
  const f = Number.isFinite(frac) ? Math.min(1, Math.max(0, frac)) : 0;
  const n = Math.round(f * w);
  return fill.repeat(n) + empty.repeat(w - n);
}

export function formatDuration(ms) {
  const x = Number(ms);
  if (!Number.isFinite(x) || x < 0) return "–";
  const s = Math.round(x / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`;
}

/** "~12m 03s", "<1m"-style text for an ETA in ms; "…" while it is still unknown. */
export function formatEta(ms) {
  if (ms == null || !Number.isFinite(ms)) return "…";
  if (ms < 1000) return "<1s";
  return `~${formatDuration(ms)}`;
}

/**
 * Rolling-rate ETA. Categories differ a lot in cost per item, so a whole-run average is too
 * optimistic early and too pessimistic late; the rate over the last `windowMs` follows the
 * current category. Falls back to the whole-run rate until the window holds enough history.
 */
export class RateTracker {
  constructor({ windowMs = 60_000, minSpanMs = 5_000 } = {}) {
    this.windowMs = windowMs;
    this.minSpanMs = minSpanMs;
    /** @type {Array<[number, number]>} */
    this.samples = [];
  }
  add(t, done) {
    if (this.samples.length && done < this.samples[this.samples.length - 1][1]) this.samples = []; // counter went backwards: start over
    const last = this.samples[this.samples.length - 1];
    if (last && last[0] === t) last[1] = done; else this.samples.push([t, done]);
    const cutoff = t - this.windowMs * 2; // keep a little more than the window for the fallback
    while (this.samples.length > 2 && this.samples[1][0] < cutoff) this.samples.shift();
  }
  /** Items per second, or null when there is not enough history or nothing moved. */
  rate(now) {
    const s = this.samples;
    if (s.length < 2) return null;
    const [t1, d1] = s[s.length - 1];
    const inWin = s.filter(([t]) => t >= now - this.windowMs);
    const base = inWin.length >= 2 && inWin[inWin.length - 1][0] - inWin[0][0] >= this.minSpanMs ? inWin[0] : s[0];
    const span = t1 - base[0];
    if (span < this.minSpanMs || d1 <= base[1]) return null;
    return ((d1 - base[1]) / span) * 1000;
  }
  etaMs(now, done, total) {
    if (!(total > 0) || done >= total) return done >= total && total > 0 ? 0 : null;
    const r = this.rate(now);
    return r ? ((total - done) / r) * 1000 : null;
  }
}

/** Remembers each category's state as the run moves through them (categories run one at a time). */
export class CategoryBoard {
  /** @param {string[]} order categories in run order */
  constructor(order) {
    this.order = order;
    /** @type {Record<string, { done: number, total: number, state: "pending" | "running" | "done" }>} */
    this.cats = Object.fromEntries(order.map((c) => [c, { done: 0, total: 0, state: "pending" }]));
    this.current = null;
  }
  update(progress) {
    const cur = progress?.currentCategory;
    if (!cur || !this.cats[cur]) return;
    if (this.current && this.current !== cur && this.cats[this.current]) {
      const prev = this.cats[this.current];
      prev.state = "done";
      prev.done = prev.total;
    }
    this.current = cur;
    // Everything before the current category in run order is finished (also after a resume).
    const idx = this.order.indexOf(cur);
    for (let i = 0; i < idx; i++) if (this.cats[this.order[i]].state !== "done") this.cats[this.order[i]].state = "done";
    const c = this.cats[cur];
    c.state = "running";
    c.total = Number(progress.categoryTotal) || c.total;
    c.done = Number(progress.categoryDone) || 0;
  }
}

function plain(s) { return s; }
export const noStyle = { dim: plain, bold: plain, green: plain, yellow: plain, cyan: plain };
export const ansiStyle = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

const rateText = (stat, key, now) => {
  if (!stat) return "";
  const ms = stat.activeMs + (stat.segStart != null ? now - stat.segStart : 0);
  const v = ms > 1000 ? (Number(stat[key]) || 0) / (ms / 1000) : null;
  return v == null || !Number.isFinite(v) ? "" : `${Math.round(v).toLocaleString("en-US")}`;
};

/** One line: bar, percentage, counts, elapsed, ETA and the job's own message, cut to `width`. */
export function renderSingleLine({ done, total, elapsedMs, etaMs, message = "", width, style = noStyle }) {
  const frac = total > 0 ? done / total : 0;
  const head = `${renderBar(frac, 20)} ${String(Math.round(frac * 100)).padStart(3)}% ${done}/${total || "?"} · ${formatDuration(elapsedMs)} · ETA ${formatEta(etaMs)}`;
  return truncateVisible(`${style.cyan(head)}${message ? style.dim(` · ${message}`) : ""}`, Math.max(20, width - 1));
}

/**
 * The quality board: an overall line plus one row per category (done / running / pending), each
 * with its own bar and live token throughput. `width` is the terminal width in columns.
 * @returns {string[]}
 */
export function renderQualityBoard({ progress, board, labels, tracker, now, elapsedMs, width, style = noStyle }) {
  const done = Number(progress?.done) || 0, total = Number(progress?.total) || 0;
  const frac = total > 0 ? done / total : 0;
  const eta = tracker.etaMs(now, done, total);
  const barW = Math.max(10, Math.min(36, width - 62));
  const lines = [truncateVisible(
    `${style.bold("overall")} ${style.cyan(renderBar(frac, barW))} ${String(Math.round(frac * 100)).padStart(3)}%  ${done}/${total || "?"} · ${formatDuration(elapsedMs)} elapsed · ETA ${formatEta(eta)}`,
    width - 1,
  )];
  const labelW = Math.max(...board.order.map((c) => (labels[c] || c).length), 8);
  const stats = progress?.categoryStats || {};
  const catBar = Math.max(8, Math.min(20, width - labelW - 40));
  for (const cat of board.order) {
    const c = board.cats[cat];
    const label = (labels[cat] || cat).padEnd(labelW);
    let line;
    if (c.state === "pending") line = style.dim(`  · ${label}  pending`);
    else {
      const f = c.total > 0 ? c.done / c.total : 0;
      const mark = c.state === "done" ? style.green("✔") : style.yellow("▶");
      const out = rateText(stats[cat], "completionTokens", now);
      const tail = out ? style.dim(`${out} out tok/s`) : "";
      line = `  ${mark} ${label}  ${renderBar(f, catBar)} ${String(c.done).padStart(String(c.total).length)}/${c.total} ${tail}`;
    }
    lines.push(truncateVisible(line, width - 1));
  }
  return lines;
}

/**
 * A block of lines redrawn in place on a terminal stream (cursor-up, clear, rewrite). Clearing
 * removes the block so ordinary output can follow it.
 */
export class LiveRegion {
  constructor(stream) {
    this.stream = stream;
    this.prev = 0;
  }
  draw(lines) {
    let out = this.prev > 0 ? `\x1b[${this.prev}A` : "";
    out += "\r";
    for (const l of lines) out += `\x1b[2K${l}\n`;
    const extra = this.prev - lines.length;
    if (extra > 0) out += "\x1b[2K\n".repeat(extra) + `\x1b[${extra}A`;
    this.prev = lines.length;
    this.stream.write(out);
  }
  clear() {
    if (this.prev > 0) this.stream.write(`\x1b[${this.prev}A\r\x1b[J`);
    this.prev = 0;
  }
}
