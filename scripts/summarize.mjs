#!/usr/bin/env node
// Summarise a run.sh results folder into summary.md: medians over repeated decode runs, the prefill
// sweep and the quality table. Usage: node scripts/summarize.mjs <results-dir>
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir || !fs.existsSync(dir)) { console.error("usage: node scripts/summarize.mjs <results-dir>"); process.exit(2); }

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; } };
const nums = (a) => a.filter((x) => Number.isFinite(x));
const median = (a) => { const s = nums(a).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const f = (x, d = 1) => (x == null || !Number.isFinite(Number(x)) ? "–" : Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const range = (a, d = 1) => { const s = nums(a); return s.length > 1 ? `${f(Math.min(...s), d)}–${f(Math.max(...s), d)}` : "–"; };
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

const files = fs.readdirSync(dir).sort();
const out = [];
const meta = readJson("meta.json");
out.push(`# ${meta?.model || path.basename(path.resolve(dir))}`);
if (meta) out.push(`\n${meta.api} · ${meta.startedAt} · sparkbench ${meta.sparkbenchCommit || "?"} · temperature ${meta.temperature} · repeats ${meta.repeats}`);

// decode: decode-<type>-r<N>.json, plus decode-prose-thinking-r<N>.json
const groups = new Map();
for (const file of files) {
  const m = /^decode-(.+)-r(\d+)\.json$/.exec(file);
  if (!m) continue;
  const job = readJson(file);
  if (!job || !Array.isArray(job.results)) continue;
  for (const r of job.results) {
    if (!(r.streamsOk > 0)) continue;
    const key = `${m[1]}|${r.concurrency}`;
    const g = groups.get(key) || { type: m[1], conc: r.concurrency, agg: [], mean: [], ttft: [], failed: 0, runs: 0 };
    g.agg.push(r.aggregateDecodeTps); g.mean.push(r.meanDecodeTps); g.ttft.push(r.meanTtftMs); g.failed += r.streamsFailed || 0; g.runs += 1;
    groups.set(key, g);
  }
}
if (groups.size) {
  out.push("\n## Decode (median over repeats)\n");
  out.push(table(["run", "conc", "aggregate tok/s", "range", "per-stream tok/s", "TTFT ms", "failed streams", "repeats"],
    [...groups.values()].sort((a, b) => a.type.localeCompare(b.type) || a.conc - b.conc)
      .map((g) => [g.type, `×${g.conc}`, f(median(g.agg)), range(g.agg), f(median(g.mean)), f(median(g.ttft), 0), String(g.failed), String(g.runs)])));
}

const prefill = readJson("prefill.json");
if (prefill?.results?.length) {
  out.push("\n## Prefill\n");
  out.push(table(["context", "prompt tokens", "prefill tok/s", "TTFT ms", "note"],
    prefill.results.map((r) => [String(r.targetTokens), f(r.promptTokens, 0), r.error ? "–" : f(r.prefillTps, 0), r.error ? "–" : f(r.ttftMs, 0), r.error ? String(r.error).slice(0, 60) : r.lowConfidence ? "low confidence" : r.cachedTokens ? `${r.cachedTokens} cached` : ""])));
}

const q = readJson("quality.json");
if (q?.results?.categories) {
  out.push(`\n## Quality (${q.status}, profile ${q.config?.profile || "custom"}, concurrency ${q.config?.concurrency})\n`);
  const cats = q.results.categories;
  const rows = Object.entries(cats).filter(([, c]) => c.pct != null).map(([k, c]) =>
    [k, f(c.pct), c.ci ? `${f(c.ci[0])}–${f(c.ci[1])}` : "–", `${c.passed}/${c.scored}`, String(c.errors || 0), String(c.truncated || 0), f(c.coveragePct)]);
  out.push(table(["category", "score %", "95% CI", "passed", "errors", "truncated", "coverage %"], rows));
  const pcts = Object.values(cats).map((c) => c.pct).filter((x) => x != null);
  if (q.results.overallPct != null) out.push(`\nOverall: **${f(q.results.overallPct)}%**`);
  else if (pcts.length) out.push(`\nEqual-weight mean of ${pcts.length} categories: **${f(pcts.reduce((a, b) => a + b, 0) / pcts.length)}%** (custom set, not a preset overall)`);
  out.push(`\nRun id \`${q.benchId}\` (use \`sparkbench compare\` against another model's run).`);
}

const failures = fs.existsSync(path.join(dir, "failures.txt")) ? fs.readFileSync(path.join(dir, "failures.txt"), "utf8").trim() : "";
if (failures) out.push(`\n## Failed steps\n\n\`\`\`\n${failures}\n\`\`\``);
if (out.length <= 2) out.push("\nNo results found in this folder.");

const text = out.join("\n") + "\n";
fs.writeFileSync(path.join(dir, "summary.md"), text);
process.stdout.write(text);
