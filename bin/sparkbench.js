#!/usr/bin/env node
/**
 * sparkbench — run sparkDash's Decode, Prefill and Quality benchmarks against any
 * OpenAI-compatible API, without the dashboard.
 *
 * This file is the CLI. The benchmark logic is sparkDash's own, vendored under server/ and src/
 * with a few local reliability patches (see UPSTREAM.md); this CLI starts its job managers the
 * same way the dashboard's HTTP routes do, follows the job, and prints the result.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");

// ─────────────────────────────────────────────────────────────── argument parsing

const BOOL_FLAGS = new Set(["json", "quiet", "help", "noise-floor", "no-color", "version", "verbose"]);
// Every flag documented in HELP. Unknown flags are a usage error, not silently ignored:
// a typo like --catagories would otherwise fall back to the (hours-long) default quality preset.
const KNOWN_FLAGS = new Set([...BOOL_FLAGS, "url", "api-key", "api-key-file", "model", "backend", "out", "label", "state-dir", "concurrency", "max-tokens", "type", "temperature", "thinking", "context", "sizes", "preset", "categories", "add", "long-sizes", "long-items", "resume"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") { flags.help = true; continue; }
    if (a.startsWith("-") && !a.startsWith("--")) usage(`unknown option "${a}" (only -h is supported)`);
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(2, eq) : a.slice(2)).trim();
    if (!KNOWN_FLAGS.has(name)) usage(`unknown flag --${name}`);
    if (BOOL_FLAGS.has(name)) { flags[name] = eq > 0 ? a.slice(eq + 1) !== "false" : true; continue; }
    if (eq > 0) { flags[name] = a.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next === undefined || (next.startsWith("--") && next.length > 2)) usage(`--${name} needs a value`);
    flags[name] = next;
    i++;
  }
  return { positional, flags };
}

function usage(msg) {
  if (msg) console.error(`sparkbench: ${msg}\n`);
  console.error(HELP);
  process.exit(msg ? 2 : 0);
}

const HELP = `sparkbench — sparkDash's Decode / Prefill / Quality benchmarks for any OpenAI-compatible API

USAGE
  sparkbench <command> --url http://HOST:PORT [options]

COMMANDS
  models                 list the models the API reports (and its context length)
  decode                 concurrent streaming decode tok/s and time to first token
  prefill                prefill tok/s and TTFT over a context-size sweep
  speed                  decode, then prefill
  quality                scored suite: QA, reasoning, arithmetic, state tracking, GSM8K, MMLU-Pro, ...
  history [kind]         saved runs (kind: decode | prefill | quality; default all)
  show <id>              print a saved run (an id prefix is enough)
  compare <A> <B>        paired comparison of two saved quality runs (A under test, B reference)

CONNECTION (all commands that talk to a server)
  --url URL              server base URL, e.g. http://gx10-6100:8080   (or env SPARKBENCH_URL)
  --api-key KEY          bearer token                                  (or env SPARKBENCH_API_KEY / OPENAI_API_KEY)
  --api-key-file FILE    read the token from a file
  --model ID             model id to send; default is the first one /v1/models lists
  --backend NAME         engine hint passed to the benches (tensorfold | vllm | ...); optional

OUTPUT
  --json                 print the finished job as JSON on stdout (progress goes to stderr)
  --out FILE             also write the finished job JSON to FILE
  --label TEXT           free-text label stored with a quality run
  --quiet                no progress line
  --state-dir DIR        where history lives (default ~/.sparkbench, or env SPARKBENCH_HOME)

DECODE
  --concurrency 1,2,4    streams per wave: 1 2 3 4 5 6 8 10 12 16 24 32      (default 1,2)
  --max-tokens N         64–2048                                              (default 400)
  --type T               structured | prose | code | json                     (default structured)
  --temperature X        0–2                                                  (default 0.7)
  --thinking on|off      send the thinking flags                              (default on)
  --context 32k          prefill every stream to this depth first (needs prefix caching)

PREFILL
  --sizes 4k,8k,16k,32k  context sizes; k = 1024, m = 1048576                 (default 4k,8k,16k,32k)

QUALITY
  --preset NAME          default | all | quant-check                          (default: default)
  --categories a,b,c     qa reason arith track gsm8k mmlupro math500 mmlu follow long tokenizer fidelity divergence
  --add a,b              extra categories on top of the preset (or of --categories), e.g. --add math500,tokenizer
  --concurrency N        parallel requests, 1–16                              (default 4)
  --long-sizes 32k,64k   needle-recall sizes for the 'long' category          (default 32k)
  --long-items N         items per size, 1–5                                  (default 3)
  --noise-floor          repeat every category to measure run-to-run noise
  --resume ID            continue an interrupted quality run from its scored rows
                         (resumes against the run's original target/model; --url then
                          only supplies the API key and may be omitted)

EXAMPLES
  sparkbench models --url http://gx10-6100:8080
  sparkbench decode --url http://gx10-6100:8080 --model Cyber-Frost-35B --concurrency 1,2,4 --thinking off
  sparkbench prefill --url http://gx10-6100:8080 --model Cyber-Frost-35B --sizes 4k,16k,64k
  sparkbench quality --url http://gx10-6100:8080 --model Cyber-Frost-35B-MLfix --label mlfix-v3
  sparkbench quality --url http://gx10-6100:8080 --model Cyber-Frost-35B --add math500,tokenizer
  sparkbench compare <id-of-mlfix> <id-of-base>
`;

// ─────────────────────────────────────────────────────────────── small helpers

const { positional, flags } = parseArgs(process.argv.slice(2));
const cmd = positional[0];
if (flags.version) { console.log(JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version); process.exit(0); }
if (flags.help || !cmd || cmd === "help") usage();
const commandFlags = {
  models: ["url", "api-key", "api-key-file", "json", "no-color"],
  decode: ["url", "api-key", "api-key-file", "model", "backend", "out", "label", "state-dir", "concurrency", "max-tokens", "type", "temperature", "thinking", "context", "json", "quiet", "no-color", "verbose"],
  prefill: ["url", "api-key", "api-key-file", "model", "backend", "out", "label", "state-dir", "sizes", "json", "quiet", "no-color", "verbose"],
  speed: ["url", "api-key", "api-key-file", "model", "backend", "out", "label", "state-dir", "concurrency", "max-tokens", "type", "temperature", "thinking", "context", "sizes", "json", "quiet", "no-color", "verbose"],
  quality: ["url", "api-key", "api-key-file", "model", "backend", "out", "label", "state-dir", "preset", "categories", "add", "concurrency", "long-sizes", "long-items", "noise-floor", "resume", "json", "quiet", "no-color", "verbose"],
  history: ["state-dir", "json", "no-color"], show: ["state-dir", "json", "no-color"], compare: ["state-dir", "json", "no-color"],
};
if (!commandFlags[cmd]) usage(`unknown command "${cmd}"`);
for (const name of Object.keys(flags)) if (!commandFlags[cmd].includes(name)) usage(`--${name} is not valid for ${cmd}`);
const maxPositionals = { models: 1, decode: 1, prefill: 1, speed: 1, quality: 1, history: 2, show: 2, compare: 3 }[cmd];
if (positional.length > maxPositionals) usage(`too many arguments for ${cmd}`);
if ((cmd === "show" && !positional[1]) || (cmd === "compare" && (!positional[1] || !positional[2]))) usage(`${cmd} needs ${cmd === "show" ? "a run id" : "two run ids"}`);

const useColor = process.stdout.isTTY && !flags["no-color"] && !("NO_COLOR" in process.env);
const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = (s) => c(2, s), bold = (s) => c(1, s), red = (s) => c(31, s), green = (s) => c(32, s), yellow = (s) => c(33, s);
const err = (...a) => console.error(...a);
const die = (msg, code = 1) => { err(`sparkbench: ${msg}`); process.exit(code); };

function fmt(n, d = 1) {
  const x = Number(n);
  return n == null || !Number.isFinite(x) ? "–" : x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtMs(ms) {
  const x = Number(ms);
  if (ms == null || !Number.isFinite(x)) return "–";
  return x >= 10_000 ? `${(x / 1000).toFixed(1)} s` : x >= 1000 ? `${(x / 1000).toFixed(2)} s` : `${Math.round(x)} ms`;
}
function fmtDur(ms) {
  const s = Math.round(Number(ms) / 1000);
  if (!Number.isFinite(s)) return "–";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${m}m ${r}s` : m ? `${m}m ${r}s` : `${r}s`;
}
function table(headers, rows, align = []) {
  const all = [headers, ...rows].map((r) => r.map((x) => String(x ?? "")));
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const widths = headers.map((_, i) => Math.max(...all.map((r) => strip(r[i] || "").length)));
  const line = (r) => r.map((cell, i) => {
    const pad = widths[i] - strip(cell).length;
    return align[i] === "l" ? cell + " ".repeat(pad) : " ".repeat(pad) + cell;
  }).join("  ");
  const out = [bold(line(all[0])), dim(widths.map((w) => "─".repeat(w)).join("  "))];
  for (const r of all.slice(1)) out.push(line(r));
  return out.join("\n");
}
const csvNums = (s, what) => String(s).split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
  const n = Number(x);
  if (!Number.isInteger(n)) die(`--${what}: "${x}" is not an integer`, 2);
  return n;
});

// ─────────────────────────────────────────────────────────────── state dir + manager loading

const STATE = path.resolve(String(flags["state-dir"] || process.env.SPARKBENCH_HOME || path.join(os.homedir(), ".sparkbench")));
fs.mkdirSync(STATE, { recursive: true });

// One run at a time per state dir. Each manager reloads the "active job" checkpoint when it is
// created and marks anything it finds there as interrupted, so a second process (even a plain
// `history`) would corrupt a run in progress. A lock file with the owner's pid prevents that.
const LOCK = path.join(STATE, "run.lock");
const READ_ONLY = new Set(["models", "history", "show", "compare"]);
function readOwnerFile(dir) {
  try { return fs.readFileSync(path.join(dir, "owner"), "utf8").trim(); } catch { return null; }
}
// -1: no owner file (a contender may be between mkdir and writing it), 0: owner is dead/unparseable, >0: live pid.
function lockOwner() {
  const text = readOwnerFile(LOCK);
  if (text == null || text === "") return -1;
  const pid = Number(text.split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return 0;
  try { process.kill(pid, 0); return pid; } catch (e) { return e.code === "EPERM" ? pid : 0; }
}
let ownsLock = false;
let following = false; // true while follow() owns SIGINT/SIGTERM/SIGHUP (it cancels the job cleanly)
const LOCK_TOKEN = `${process.pid} ${cmd} ${Date.now()}-${Math.random().toString(36).slice(2)}`;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// A lock whose owner died (SIGKILL, OOM, power loss) is reclaimed: the dead lock directory is renamed
// away (atomic, so only one contender wins) and removed, then the lock is taken normally.
function reclaimStaleLock() {
  const seen = readOwnerFile(LOCK);
  const aside = `${LOCK}.stale-${process.pid}-${Date.now()}`;
  try { fs.renameSync(LOCK, aside); } catch { return; } // someone else reclaimed or released it first
  // If what we moved aside is not the dead lock we inspected, we moved a live lock: put it back.
  if (readOwnerFile(aside) !== seen) {
    try { fs.renameSync(aside, LOCK); } catch { /* best effort */ }
    die(`lost a race for the state lock at ${LOCK}; try again`);
  }
  fs.rmSync(aside, { recursive: true, force: true });
  err(yellow(`note: removed a stale lock left by a sparkbench process that died (${seen ? seen.split(/\s+/)[0] : "unknown pid"})`));
}
function acquireLock() {
  for (let attempt = 0; ; attempt++) {
    try { fs.mkdirSync(LOCK); break; }
    catch (e) {
      if (e.code !== "EEXIST") die(`cannot create ${LOCK}: ${e.message}`);
      let owner = lockOwner();
      // No owner file yet: probably a contender mid-acquire. Give it a moment before judging.
      for (let i = 0; owner === -1 && i < 20; i++) { sleepSync(50); owner = lockOwner(); }
      if (owner > 0) die(`another sparkbench run (pid ${owner}) is using ${STATE}. Wait for it, or give this one its own --state-dir.`);
      if (attempt >= 3) die(`cannot take the lock at ${LOCK}; remove it if no sparkbench process is running`);
      if (owner === -1) { try { fs.rmdirSync(LOCK); } catch { /* not empty or gone */ } continue; } // empty lock dir: crashed mid-acquire
      reclaimStaleLock();
    }
  }
  try { fs.writeFileSync(path.join(LOCK, "owner"), `${LOCK_TOKEN}\n`, { flag: "wx" }); }
  catch (e) { try { fs.rmdirSync(LOCK); } catch { /* ignore */ } die(`cannot write the lock owner file: ${e.message}`); }
  ownsLock = true;
  process.on("exit", () => {
    if (!ownsLock) return;
    try { if (readOwnerFile(LOCK) === LOCK_TOKEN) { fs.unlinkSync(path.join(LOCK, "owner")); fs.rmdirSync(LOCK); } } catch { /* already gone */ }
  });
  // Outside follow(), a hang-up (closed terminal / dropped SSH) or SIGTERM must still release the lock.
  for (const [sig, code] of [["SIGHUP", 129], ["SIGTERM", 143]]) process.on(sig, () => { if (!following) process.exit(code); });
}
const liveRunElsewhere = READ_ONLY.has(cmd);
if (!READ_ONLY.has(cmd)) acquireLock();

// The managers read these at import time, so they must be set before the dynamic imports below.
// While another process owns a live run, read-only commands get throwaway checkpoint paths so they
// cannot "recover" (and so fail) that run's checkpoint.
const ACTIVE = (name) => path.join(STATE, liveRunElsewhere ? `.readonly-${process.pid}-${name}` : name);
Object.assign(process.env, {
  BENCH_HISTORY_PATH: path.join(STATE, "decode-history.json"),
  BENCH_ACTIVE_PATH: ACTIVE("decode-active.json"),
  PREFILL_BENCH_HISTORY_PATH: path.join(STATE, "prefill-history.json"),
  PREFILL_BENCH_ACTIVE_PATH: ACTIVE("prefill-active.json"),
  QUALITY_BENCH_HISTORY_PATH: path.join(STATE, "quality-history.json"),
  QUALITY_BENCH_ACTIVE_PATH: ACTIVE("quality-active.json"),
  QUALITY_BENCH_REFERENCES_PATH: path.join(STATE, "quality-references.json"),
  QUALITY_FIDELITY_DIR: path.join(STATE, "quality-fidelity"),
});

const mod = (p) => import(pathToFileURL(path.join(ROOT, p)).href);
const [{ decodeBenchManager, DECODE_BENCH_DEFAULTS }, { prefillBenchManager, PREFILL_BENCH_DEFAULTS }, qb, shared, sharedPrefill, streaming, aw] = await Promise.all([
  mod("server/collectors/DecodeBench.js"),
  mod("server/collectors/PrefillBench.js"),
  mod("server/collectors/QualityBench.js"),
  mod("src/shared/qualityBench.js"),
  mod("src/shared/prefillBench.js"),
  mod("server/collectors/LlmStreaming.js"),
  mod("server/util/atomicWrite.js"),
]);
const { atomicWrite } = aw;
const progressUi = await mod("src/cli/progress.js");
const { qualityBenchManager, QUALITY_BENCH_DEFAULTS } = qb;
const MANAGERS = { decode: decodeBenchManager, prefill: prefillBenchManager, quality: qualityBenchManager };

// ─────────────────────────────────────────────────────────────── connection

function buildBaseUrl(host, port, tls) {
  return `${tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}${(tls && port === 443) || (!tls && port === 80) ? "" : `:${port}`}`;
}

function getApiKey() {
  let apiKey = flags["api-key"] ?? process.env.SPARKBENCH_API_KEY ?? process.env.OPENAI_API_KEY ?? null;
  if (flags["api-key-file"]) {
    try { apiKey = fs.readFileSync(String(flags["api-key-file"]), "utf8").trim(); } catch (e) { die(`cannot read --api-key-file: ${e.message}`, 2); }
  }
  return apiKey != null && String(apiKey).trim() ? String(apiKey) : null;
}

function resolveTarget() {
  const raw = String(flags.url || process.env.SPARKBENCH_URL || "").trim();
  if (!raw) die("--url is required, e.g. --url http://gx10-6100:8080", 2);
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`); } catch { die(`cannot parse --url "${raw}"`, 2); }
  if (u.pathname.replace(/\/+$/, "") && u.pathname.replace(/\/+$/, "") !== "/v1") {
    err(yellow(`note: path "${u.pathname}" ignored; the benches always call <scheme>://host:port/v1/...`));
  }
  const tls = u.protocol === "https:";
  const port = u.port ? Number(u.port) : tls ? 443 : 80;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const apiKey = getApiKey();
  const baseUrl = buildBaseUrl(host, port, tls);
  return { host, port, tls, apiKey, baseUrl, sparkId: `${host}:${port}` };
}

async function listModels(t) {
  const headers = { Accept: "application/json", ...(t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}) };
  let res;
  try { res = await fetch(`${t.baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(15_000) }); }
  catch (e) { die(`cannot reach ${t.baseUrl}/v1/models: ${e.cause?.code || e.message}`); }
  if (res.status === 401 || res.status === 403) die(`${t.baseUrl} answered HTTP ${res.status}: it needs an API key (--api-key / --api-key-file)`);
  if (!res.ok) die(`${t.baseUrl}/v1/models answered HTTP ${res.status}`);
  const body = await res.json().catch(() => null);
  return Array.isArray(body?.data) ? body.data : [];
}

async function resolveModel(t) {
  const models = await listModels(t);
  const requested = flags.model ? String(flags.model) : null;
  const selected = requested ? models.find((entry) => entry?.id === requested) : models[0];
  let modelId = requested || selected?.id;
  if (!modelId) die(`could not read a model id from ${t.baseUrl}/v1/models; pass --model`, 2);
  const contextLength = Number(selected?.max_model_len ?? selected?.context_length ?? selected?.meta?.n_ctx_train);
  return { modelId, contextLength: Number.isFinite(contextLength) && contextLength > 0 ? Math.round(contextLength) : null };
}

// ─────────────────────────────────────────────────────────────── following a job

const tty = process.stderr.isTTY && !flags.quiet && !flags.json;
const errStyle = process.stderr.isTTY && !flags["no-color"] && !("NO_COLOR" in process.env) ? progressUi.ansiStyle : progressUi.noStyle;
// measure(job) -> { done, total } drives the bar and ETA; describe(job) is the job's own status text.
async function follow(kind, job, sparkId, describe, measure = null) {
  const mgr = MANAGERS[kind];
  const benchId = job.benchId;
  const live = new progressUi.LiveRegion(process.stderr);
  let interrupted = false;
  const onSigint = () => {
    live.clear(); // the notice below must not be overwritten by the next redraw
    if (interrupted) { err("\nsparkbench: second interrupt, leaving now."); process.exit(130); }
    interrupted = true;
    err(`\nsparkbench: cancelling ${kind} run ${benchId.slice(0, 8)}… (Ctrl-C again to quit at once)`);
    mgr.cancel(sparkId, benchId);
  };
  following = true;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, onSigint);
  let lastPrint = 0, lastMsg = "";
  let cur = job;
  const t0 = Date.now();
  const tracker = new progressUi.RateTracker();
  let board = null;
  for (;;) {
    cur = mgr.getJob(benchId) || cur;
    if (cur.status !== "running") break;
    const now = Date.now();
    const m = measure ? measure(cur) : null;
    if (m) tracker.add(now, m.done);
    if (!flags.quiet) {
      const line = describe(cur);
      if (tty) {
        const width = process.stderr.columns || 100, rows = process.stderr.rows || 24;
        if (kind === "quality" && cur.config?.categories && !cur.config.noiseFloor && width >= 80) {
          board ||= new progressUi.CategoryBoard(shared.QUALITY_CATEGORIES.filter((k) => cur.config.categories.includes(k)));
          board.update(cur.progress);
          if (board.order.length + 1 < rows) {
            live.draw(progressUi.renderQualityBoard({ progress: cur.progress, board, labels: shared.QUALITY_CATEGORY_LABELS, tracker, now, elapsedMs: now - t0, width, style: errStyle }));
          } else board = null;
        }
        if (!board || kind !== "quality") {
          live.draw([m
            ? progressUi.renderSingleLine({ done: m.done, total: m.total, elapsedMs: now - t0, etaMs: tracker.etaMs(now, m.done, m.total), message: line, width, style: errStyle })
            : progressUi.truncateVisible(dim(line), width - 1)]);
        }
      } else if (line !== lastMsg && now - lastPrint > 15_000) {
        const eta = m ? ` · ETA ${progressUi.formatEta(tracker.etaMs(now, m.done, m.total))}` : "";
        err(`${line}${eta}`); lastPrint = now; lastMsg = line;
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(sig, onSigint);
  following = false;
  live.clear();
  return mgr.getJob(benchId, { full: true }) || cur;
}

// Decode and prefill history keeps only the last 10 runs per target (quality 30), so every finished run is
// also archived as its own file; `history`, `show` and `compare` read both.
const ARCHIVE = path.join(STATE, "runs");
const ARCHIVE_INDEX = path.join(STATE, "runs-index.json");
function archiveSummary(kind, job) {
  return {
    benchId: job.benchId, kind, sparkId: job.sparkId, status: job.status,
    startedAt: job.startedAt, config: job.config,
    results: kind === "quality" ? { overallPct: job.results?.overallPct, categories: job.results?.categories } :
      (job.results || []).map((r) => kind === "decode"
        ? { concurrency: r.concurrency, aggregateDecodeTps: r.aggregateDecodeTps }
        : { targetTokens: r.targetTokens, prefillTps: r.prefillTps }),
    progress: job.progress ? { done: job.progress.done, total: job.progress.total } : null,
  };
}
function archive(kind, job) {
  try {
    // Atomic (temp-file + rename via upstream's writer): a crash mid-write must not corrupt the archive.
    atomicWrite(path.join(ARCHIVE, `${kind}-${job.benchId}.json`), JSON.stringify(job), 0o600);
    let rows = [];
    try { rows = JSON.parse(fs.readFileSync(ARCHIVE_INDEX, "utf8")); }
    catch {
      try {
        for (const file of fs.readdirSync(ARCHIVE)) {
          const match = /^(decode|prefill|quality)-([0-9a-f-]{36})\.json$/.exec(file);
          if (!match) continue;
          const oldRun = JSON.parse(fs.readFileSync(path.join(ARCHIVE, file), "utf8"));
          if (oldRun?.benchId === match[2] && oldRun.config) rows.push(archiveSummary(match[1], oldRun));
        }
      } catch { /* an unavailable legacy archive does not prevent writing this run */ }
    }
    if (!Array.isArray(rows)) rows = [];
    const summary = archiveSummary(kind, job);
    rows = rows.filter((row) => row?.benchId !== job.benchId);
    rows.unshift(summary);
    atomicWrite(ARCHIVE_INDEX, JSON.stringify(rows), 0o600);
  } catch (e) { err(yellow(`could not archive the run: ${e.message}`)); return false; }
  return true;
}

function writeOut(payload) {
  if (!flags.out) return true;
  try {
    atomicWrite(String(flags.out), JSON.stringify(payload, null, 2), 0o600);
    if (!flags.json) err(dim(`saved ${flags.out}`));
  } catch (e) {
    err(yellow(`could not write --out ${flags.out}: ${e.message}`));
    return false;
  }
  return true;
}

// With `collect` (the `speed` command) the job is archived but not printed/written yet:
// speed emits one combined JSON object / one --out file instead of two concatenated documents.
function finish(kind, job, printer, collect = null) {
  const archived = archive(kind, job);
  if (collect) { collect.push({ kind, job, printer, archived }); return archived && usableRun(kind, job); }
  const exported = writeOut(job);
  if (flags.json) console.log(JSON.stringify(job, null, 2));
  else printer(job);
  if (!flags.json && archived) err(dim(`saved in ${STATE} as ${kind} run ${job.benchId}`));
  return archived && exported && usableRun(kind, job);
}

function usableRun(kind, job) {
  if (job.status !== "completed" || job.error || job.persistenceError) return false;
  if (kind === "decode") return (job.results || []).some((row) => row.streamsOk > 0 && row.aggregateDecodeTps > 0);
  if (kind === "prefill") return (job.results || []).some((row) => row.prefillTps > 0);
  return true;
}

function finishSpeed(collected) {
  const byKind = Object.fromEntries(collected.map(({ kind, job }) => [kind, job]));
  const exported = writeOut(byKind);
  if (flags.json) { console.log(JSON.stringify(byKind, null, 2)); return exported && collected.every(({ kind, job, archived }) => archived && usableRun(kind, job)); }
  for (const { kind, job, printer } of collected) {
    printer(job);
    err(dim(`saved in ${STATE} as ${kind} run ${job.benchId}`));
  }
  return exported && collected.every(({ kind, job, archived }) => archived && usableRun(kind, job));
}

function head(job, extra = []) {
  const cfg = job.config || {};
  const where = `${cfg.tls ? "https" : "http"}://${cfg.host}:${cfg.port}`;
  return [
    `${bold(job.status === "completed" ? green("●") : red("●"))} ${bold(cfg.modelId || "(model unknown)")}  ${dim(where)}`,
    dim(`run ${job.benchId}  ·  ${fmtDur(job.durationMs)}  ·  ${job.status}${job.error ? `  ·  ${job.error}` : ""}`),
    ...extra,
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────── printers

function printDecode(job) {
  const cfg = job.config;
  console.log(head(job, [dim(`type ${cfg.promptType} · max ${cfg.maxTokens} tokens · T=${cfg.temperature} · thinking ${cfg.thinking ? "on" : "off"}${cfg.contextTokens ? ` · start context ${sharedPrefill.formatContextSize(cfg.contextTokens)}` : ""}`)]));
  console.log();
  const rows = (job.results || []).map((r) => [
    `×${r.concurrency}`,
    r.error ? red(r.error.slice(0, 40)) : `${r.streamsOk}/${r.streamsOk + r.streamsFailed}`,
    fmt(r.aggregateDecodeTps),
    fmt(r.meanDecodeTps),
    `${fmt(r.minDecodeTps)}–${fmt(r.maxDecodeTps)}`,
    fmtMs(r.meanTtftMs),
    fmt(r.aggregatePrefillTps, 0),
  ]);
  console.log(table(["conc", "streams ok", "agg tok/s", "per-stream", "min–max", "TTFT", "prefill tok/s"], rows, ["l"]));
  console.log(dim("\ndecode tok/s = (completion tokens − 1) ÷ (last − first token), per stream; agg = total decode tokens ÷ the wave's first-to-last window."));
}

function printPrefill(job) {
  const cfg = job.config;
  console.log(head(job, [dim(`sizes ${(cfg.contextSizes || []).map(sharedPrefill.formatContextSize).join(", ")}${cfg.contextLength ? ` · model context ${cfg.contextLength.toLocaleString("en-US")}` : ""}`)]));
  console.log();
  const rows = (job.results || []).map((r) => [
    sharedPrefill.formatContextSize(r.targetTokens),
    r.promptTokens != null ? r.promptTokens.toLocaleString("en-US") : "–",
    r.error ? red(String(r.error).slice(0, 48)) : fmt(r.prefillTps, 0),
    fmtMs(r.ttftMs),
    r.samples != null ? `${r.samples}/${r.samplesRequested ?? r.samples}` : "–",
    r.method || "–",
    r.lowConfidence ? yellow("low confidence") : r.cachedTokens ? yellow(`${r.cachedTokens} cached`) : "",
  ]);
  console.log(table(["context", "prompt tokens", "prefill tok/s", "TTFT", "samples", "method", "note"], rows, ["l", "r", "r", "r", "r", "l", "l"]));
}

function printQuality(job) {
  const cfg = job.config, res = job.results || {};
  const eng = shared.engineRecordLine(job.engine?.record);
  console.log(head(job, [
    dim(`profile ${cfg.profile || "custom"} · concurrency ${cfg.concurrency}${cfg.label ? ` · label "${cfg.label}"` : ""}${cfg.noiseFloor ? " · noise floor" : ""}`),
    ...(eng ? [dim(eng)] : []),
    dim(`prompt logprobs: ${job.engine?.capabilities?.promptLogprobs ? "yes" : "no"}`),
  ]));
  console.log();
  const cats = res.categories || {};
  const keys = shared.QUALITY_CATEGORIES.filter((k) => cats[k]);
  const rows = keys.map((k) => {
    const s = cats[k];
    if (k === "divergence") {
      const d = s.divergence || {};
      return [shared.QUALITY_CATEGORY_LABELS[k], "–", "–", "–", s.errors || "", "", dim(`${s.total} replies · ${fmt(d.terminatedPct, 0)}% ended on their own · ${d.loops ?? 0} loops · mean ${fmt(d.meanChars, 0)} chars (graded, no pass rate)`)];
    }
    if (k === "fidelity") return [shared.QUALITY_CATEGORY_LABELS[k], "–", "–", "–", s.errors || "", "", dim("graded, no pass rate: per-token loss is in `show --json`")];
    const ci = Array.isArray(s.ci) ? `${fmt(s.ci[0])}–${fmt(s.ci[1])}` : "–";
    const notes = [
      s.gradeTotal ? `${fmt(s.gradePct)}% of ${s.gradeTotal} steps` : "",
      s.disputed ? `${s.disputed} disputed` : "",
      s.budgetLimited ? yellow("budget-limited") : "",
    ].filter(Boolean).join(" · ");
    return [shared.QUALITY_CATEGORY_LABELS[k] || k, `${s.passed}/${s.scored ?? s.total}`, `${fmt(s.pct)}%`, ci, s.errors || "", s.truncated || "", notes];
  });
  // Throughput per category: tokens ÷ the wall-clock time spent in the category, at this run's concurrency.
  const stats = job.progress?.categoryStats || {};
  const tps = (k, key) => {
    const st = stats[k];
    return st && st.activeMs > 1000 && st[key] > 0 ? Math.round(st[key] / (st.activeMs / 1000)).toLocaleString("en-US") : "–";
  };
  const withTps = Object.keys(stats).length > 0;
  if (withTps) {
    console.log(table(["category", "passed", "score", "95% CI", "errors", "truncated", "in tok/s", "out tok/s", "notes"],
      rows.map((r, i) => [...r.slice(0, 6), tps(keys[i], "promptTokens"), tps(keys[i], "completionTokens"), r[6]]), ["l", "r", "r", "r", "r", "r", "r", "r", "l"]));
  } else {
    console.log(table(["category", "passed", "score", "95% CI", "errors", "truncated", "notes"], rows, ["l", "r", "r", "r", "r", "r", "l"]));
  }
  console.log();
  if (res.fidelityUnsupported) console.log(yellow(`fidelity skipped: ${res.fidelityUnsupported} (the engine does not return prompt log-probabilities, so token-level loss cannot be measured)`));
  if ((res.skippedLongSizes || []).length) console.log(yellow(`long-context sizes skipped (do not fit the model context): ${res.skippedLongSizes.map(sharedPrefill.formatContextSize).join(", ")}`));
  if (res.overallPct != null) console.log(`${bold("overall")} ${bold(fmt(res.overallPct) + "%")}${res.overallCi ? dim(`  (95% CI ${fmt(res.overallCi[0])}–${fmt(res.overallCi[1])})`) : ""}`);
  else {
    // A custom set that still contains every default category (e.g. the default preset with --add) gets a
    // clearly labelled mean; any other custom set stays a partial run without one.
    const pcts = keys.filter((k) => cats[k].pct != null).map((k) => cats[k].pct);
    const hasDefaults = shared.QUALITY_DEFAULT_CATEGORIES.every((k) => cats[k]);
    if (hasDefaults && pcts.length) console.log(`${bold("mean")} ${bold(fmt(pcts.reduce((a, b) => a + b, 0) / pcts.length) + "%")} ${dim(`of ${pcts.length} categories, equal weight each (default + extras: not comparable with a preset overall)`)}`);
    else console.log(dim("no overall: a custom category set is a partial run (--preset default|all gives a headline score)"));
  }
  if (withTps) console.log(dim("tok/s = tokens ÷ time in the category at this concurrency (load-dependent, not per-stream speed)"));
  for (const w of res.warnings || []) console.log(yellow(`warning: ${typeof w === "string" ? w : w.message || JSON.stringify(w)}`));
  if (job.status !== "completed" && job.progress) console.log(yellow(`stopped at ${job.progress.done}/${job.progress.total} items — \`sparkbench quality --resume ${job.benchId.slice(0, 8)}\` continues it`));
}

function printCompare(a, b) {
  const ok = shared.checkQualityComparable(a, b);
  console.log(`${bold("A")} ${a.config?.modelId || "?"}${a.config?.label ? ` “${a.config.label}”` : ""}  ${dim(a.benchId.slice(0, 8))}`);
  console.log(`${bold("B")} ${b.config?.modelId || "?"}${b.config?.label ? ` “${b.config.label}”` : ""}  ${dim(b.benchId.slice(0, 8))}`);
  console.log();
  if (!ok.ok) { console.log(red(ok.reason)); return false; }
  const rows = shared.compareQualityRuns(a, b);
  if (!rows.length) { console.log(yellow("The two runs share no scored categories.")); return false; }
  const out = rows.map((r) => {
    const verdict = r.verdict === "unscored" ? dim("unscored (no pairs)") : r.verdict === "different" ? (r.deltaPts > 0 ? green("A better") : red("B better")) : r.verdict === "same" ? (r.equivalent ? "identical outcomes" : "identical, too few to show equivalence") : r.equivalent ? "about the same" : "not enough evidence";
    return [
      shared.QUALITY_CATEGORY_LABELS[r.category] || r.category,
      r.pctA == null ? "–" : `${fmt(r.pctA)}%`, r.pctB == null ? "–" : `${fmt(r.pctB)}%`,
      `${r.paired}${r.excluded ? ` (+${r.excluded} unscored)` : ""}`,
      r.onlyA, r.onlyB,
      `${r.deltaPts > 0 ? "+" : ""}${fmt(r.deltaPts)}${r.deltaCi ? ` [${fmt(r.deltaCi[0])}, ${fmt(r.deltaCi[1])}]` : ""}`,
      r.pAdj == null ? "–" : r.pAdj < 0.001 ? "<0.001" : fmt(r.pAdj, 3),
      verdict,
    ];
  });
  console.log(table(["category", "A", "B", "paired", "only A ok", "only B ok", "A−B pts [95% CI]", "p (Holm)", "verdict"], out, ["l", "r", "r", "r", "r", "r", "r", "r", "l"]));
  const o = shared.compareQualityOverall(a, b);
  if (o) {
    console.log(`\n${bold("pooled")} ${o.paired} paired items · A−B ${o.deltaPts > 0 ? "+" : ""}${fmt(o.deltaPts)} pts${o.deltaCi ? ` [${fmt(o.deltaCi[0])}, ${fmt(o.deltaCi[1])}]` : ""} · McNemar p ${o.p < 0.001 ? "<0.001" : fmt(o.p, 3)} · ${o.equivalent ? green(`equivalent within ±${o.margin} pts`) : "not shown equivalent"}`);
  }
  console.log(dim("\nOnly rows both runs scored are paired. 'identical' means the two runs agreed on every paired item of that category."));
  console.log(dim("'about the same' needs a conservative interval on the paired difference inside ±" + (o?.margin ?? 2) + " pts and at least 20 pairs. Pooled: the delta is the mean of the category deltas; the p-value is one exact McNemar test over all pooled items."));
  return true;
}

// ─────────────────────────────────────────────────────────────── commands

async function cmdModels() {
  const t = resolveTarget();
  const models = await listModels(t);
  if (flags.json) return console.log(JSON.stringify(models, null, 2));
  if (!models.length) return console.log("no models listed");
  console.log(table(["id", "owned_by", "context"], models.map((m) => [m.id, m.owned_by || "", m.max_model_len ?? m.context_length ?? m.meta?.n_ctx_train ?? ""]), ["l", "l", "r"]));
}

async function cmdDecode(t, m, collect = null) {
  const d = DECODE_BENCH_DEFAULTS;
  const conc = flags.concurrency ? csvNums(flags.concurrency, "concurrency") : [1, 2];
  const bad = conc.filter((n) => !d.allowedConcurrencies.includes(n));
  if (bad.length) die(`--concurrency: ${bad.join(",")} not allowed (use ${d.allowedConcurrencies.join(" ")})`, 2);
  const maxTokens = flags["max-tokens"] != null ? Number(flags["max-tokens"]) : d.defaultMaxTokens;
  if (!Number.isInteger(maxTokens) || maxTokens < d.minMaxTokens || maxTokens > d.maxMaxTokens) die(`--max-tokens must be an integer ${d.minMaxTokens}–${d.maxMaxTokens}`, 2);
  const temperature = flags.temperature != null ? Number(flags.temperature) : undefined;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < d.minTemperature || temperature > d.maxTemperature)) die(`--temperature must be ${d.minTemperature}–${d.maxTemperature}`, 2);
  if (flags.type && !d.promptTypes.includes(flags.type)) die(`--type must be one of ${d.promptTypes.join(" | ")}`, 2);
  let thinking = d.defaultThinking;
  if (flags.thinking != null) {
    if (!["on", "off", "true", "false"].includes(String(flags.thinking))) die("--thinking must be on or off", 2);
    thinking = ["on", "true"].includes(String(flags.thinking));
  }
  let contextTokens = 0;
  if (flags.context && Number(flags.context) !== 0) {
    contextTokens = sharedPrefill.parseContextSize(flags.context, m.contextLength || undefined);
    if (!contextTokens) die(`--context "${flags.context}" is out of range (${d.minContextTokens}–${m.contextLength || d.maxContextTokens} tokens)`, 2);
  }
  let job;
  try {
    job = decodeBenchManager.start({
      sparkId: t.sparkId, lanIp: t.host, port: t.port, host: t.host, tls: t.tls, modelId: m.modelId, apiKey: t.apiKey,
      backend: flags.backend || null, concurrencies: conc, maxTokens,
      promptType: flags.type, temperature, thinking, contextTokens,
    });
  } catch (e) { die(e.message, e.status === 400 ? 2 : 1); }
  const done = await follow("decode", job, t.sparkId, (j) => `decode · ${j.progress.message} · ${j.progress.completedLevels}/${j.progress.totalLevels} levels${j.progress.liveTps ? ` · live ${fmt(j.progress.liveTps, 0)} tok/s` : ""}`, (j) => ({ done: j.progress.completedLevels, total: j.progress.totalLevels }));
  return finish("decode", done, printDecode, collect);
}

async function cmdPrefill(t, m, collect = null) {
  const d = PREFILL_BENCH_DEFAULTS;
  const sizes = flags.sizes
    ? String(flags.sizes).split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        const n = sharedPrefill.parseContextSize(s, 100_000_000);
        if (!n) die(`--sizes: "${s}" is not a size (min ${d.minContextSize} tokens; k=1024, m=1048576)`, 2);
        return n;
      })
    : d.defaultContextSizes;
  let job;
  try {
    job = prefillBenchManager.start({
      sparkId: t.sparkId, lanIp: t.host, port: t.port, host: t.host, tls: t.tls, modelId: m.modelId, apiKey: t.apiKey,
      contextSizes: sizes, contextLength: m.contextLength,
    });
  } catch (e) { die(e.message, e.status === 400 ? 2 : 1); }
  const done = await follow("prefill", job, t.sparkId, (j) => `prefill · ${j.progress.message} · ${j.progress.completedLevels}/${j.progress.totalLevels} sizes${j.progress.currentContext ? ` · now ${sharedPrefill.formatContextSize(j.progress.currentContext)}` : ""}`, (j) => ({ done: j.progress.completedLevels, total: j.progress.totalLevels }));
  return finish("prefill", done, printPrefill, collect);
}

function validateSpeedOptions(m) {
  const d = DECODE_BENCH_DEFAULTS;
  const conc = flags.concurrency ? csvNums(flags.concurrency, "concurrency") : [1, 2];
  if (conc.some((n) => !d.allowedConcurrencies.includes(n))) die(`--concurrency must use ${d.allowedConcurrencies.join(", ")}`, 2);
  const maxTokens = flags["max-tokens"] == null ? d.defaultMaxTokens : Number(flags["max-tokens"]);
  if (!Number.isInteger(maxTokens) || maxTokens < d.minMaxTokens || maxTokens > d.maxMaxTokens) die(`--max-tokens must be an integer ${d.minMaxTokens}–${d.maxMaxTokens}`, 2);
  const temperature = flags.temperature == null ? undefined : Number(flags.temperature);
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < d.minTemperature || temperature > d.maxTemperature)) die(`--temperature must be ${d.minTemperature}–${d.maxTemperature}`, 2);
  if (flags.type && !d.promptTypes.includes(flags.type)) die(`--type must be one of ${d.promptTypes.join(" | ")}`, 2);
  if (flags.thinking != null && !["on", "off", "true", "false"].includes(String(flags.thinking))) die("--thinking must be on or off", 2);
  if (flags.context && Number(flags.context) !== 0 && !sharedPrefill.parseContextSize(flags.context, m.contextLength || undefined)) die(`--context "${flags.context}" is invalid for this model`, 2);
  const prefillDefaults = PREFILL_BENCH_DEFAULTS;
  if (flags.sizes) {
    const sizes = String(flags.sizes).split(",").map((part) => part.trim()).filter(Boolean);
    if (!sizes.length || sizes.some((size) => !sharedPrefill.parseContextSize(size, 100_000_000))) die("--sizes contains an invalid context size", 2);
  } else if (!prefillDefaults.defaultContextSizes.length) {
    die("no default prefill sizes are configured", 2);
  }
}

const PRESETS = {
  default: { categories: shared.QUALITY_DEFAULT_CATEGORIES },
  all: { categories: shared.QUALITY_CATEGORIES },
  // The dashboard's "Quant check" button: the categories that see a quantisation, serially.
  "quant-check": { categories: ["arith", "track", "long", "fidelity", "divergence"], concurrency: 1, label: "quant check" },
};

const warnedArchiveFiles = new Set();
function allRuns() {
  const out = new Map();
  for (const [kind, mgr] of Object.entries(MANAGERS)) {
    for (const [sparkId, list] of mgr.historyBySpark.entries()) for (const job of list) out.set(job.benchId, { kind, sparkId, job });
  }
  let files = [];
  try { files = fs.readdirSync(ARCHIVE); } catch { /* no archive yet */ }
  for (const f of files) {
    const m = /^(decode|prefill|quality)-([0-9a-f-]{36})\.json$/.exec(f);
    if (!m || out.has(m[2])) continue;
    try {
      const job = JSON.parse(fs.readFileSync(path.join(ARCHIVE, f), "utf8"));
      if (!job || job.benchId !== m[2] || !job.config || !Array.isArray(job.results) && m[1] !== "quality") throw new Error("invalid run record shape");
      if (m[1] === "quality" && (!job.results || typeof job.results !== "object")) throw new Error("invalid quality result shape");
      out.set(m[2], { kind: m[1], sparkId: job.sparkId, job });
    } catch (e) {
      if (!warnedArchiveFiles.has(f)) { warnedArchiveFiles.add(f); err(yellow(`warning: skipping unreadable archive file ${f}: ${e.message}`)); }
    }
  }
  return [...out.values()];
}

function findRun(prefix) {
  const hits = historyRuns().filter((r) => r.job.benchId.startsWith(prefix));
  if (!hits.length) die(`no saved run starts with "${prefix}" in ${STATE}`);
  if (hits.length > 1) die(`"${prefix}" matches ${hits.length} runs; use more characters`);
  const hit = hits[0];
  // Index rows are compact summaries; a quality run from history may also lack its items. Load the full record.
  const needFull = hit.summary || (hit.kind === "quality" && !hit.job.results?.items);
  if (!needFull) return hit;
  try {
    const full = JSON.parse(fs.readFileSync(path.join(ARCHIVE, `${hit.kind}-${hit.job.benchId}.json`), "utf8"));
    if (full?.benchId !== hit.job.benchId || !full.results) throw new Error("invalid archived run");
    return { ...hit, job: full, summary: false };
  } catch (e) {
    if (!hit.summary) return hit;
    die(`cannot load archived run ${hit.job.benchId}: ${e.message}`);
  }
}

async function cmdQuality(t, m) {
  const q = QUALITY_BENCH_DEFAULTS;
  if (flags.resume) {
    const { kind, sparkId, job: rec } = findRun(String(flags.resume));
    if (kind !== "quality") die("--resume needs a quality run id", 2);
    // resumeRun only searches the manager's in-memory history (last 30 quality runs per target),
    // while findRun also finds the runs/ archive. Say so plainly instead of upstream's bare 404.
    if (!qualityBenchManager.getHistory(sparkId).some((j) => j.benchId === rec.benchId)) {
      die(`run ${rec.benchId.slice(0, 8)} is in the archive but has aged out of resumable history (last 30 quality runs per target are kept); it can be shown or compared, but not resumed`, 2);
    }
    let job;
    try { job = qualityBenchManager.resumeRun(sparkId, rec.benchId, { lanIp: rec.config.host || t.host, apiKey: t.apiKey, backend: flags.backend || null }); }
    catch (e) { die(e.message); }
    const done = await follow("quality", job, sparkId, qDescribe, qMeasure);
    return finish("quality", done, printQuality);
  }
  const preset = flags.preset ? PRESETS[String(flags.preset)] : PRESETS.default;
  if (!preset) die(`--preset must be one of ${Object.keys(PRESETS).join(" | ")}`, 2);
  let categories = preset.categories;
  if (flags.categories) {
    categories = String(flags.categories).split(",").map((s) => s.trim()).filter(Boolean);
    const bad = categories.filter((k) => !q.categories.includes(k));
    if (bad.length) die(`unknown categories: ${bad.join(", ")} (use ${q.categories.join(" ")})`, 2);
  }
  if (flags.add) {
    const extra = String(flags.add).split(",").map((s) => s.trim()).filter(Boolean);
    const bad = extra.filter((k) => !q.categories.includes(k));
    if (bad.length || !extra.length) die(`--add: unknown categories: ${bad.join(", ") || "(none given)"} (use ${q.categories.join(" ")})`, 2);
    categories = [...new Set([...categories, ...extra])];
  }
  const opts = {
    categories,
    concurrency: flags.concurrency != null ? Number(flags.concurrency) : preset.concurrency ?? q.defaultConcurrency,
    longSizes: flags["long-sizes"] ? String(flags["long-sizes"]).split(",").map((s) => sharedPrefill.parseContextSize(s.trim(), 100_000_000)) : undefined,
    longItems: flags["long-items"] != null ? Number(flags["long-items"]) : undefined,
    label: flags.label ? String(flags.label) : preset.label || "",
    noiseFloor: Boolean(flags["noise-floor"]),
  };
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > q.maxConcurrency) die(`--concurrency must be 1–${q.maxConcurrency}`, 2);
  if (opts.longItems != null && (!Number.isInteger(opts.longItems) || opts.longItems < 1 || opts.longItems > q.maxLongItems)) die(`--long-items must be 1–${q.maxLongItems}`, 2);
  if (opts.longSizes && opts.longSizes.some((n) => !q.longSizes.includes(n))) die(`--long-sizes must be among ${q.longSizes.map(sharedPrefill.formatContextSize).join(", ")}`, 2);
  let job;
  try {
    job = qualityBenchManager.start({
      sparkId: t.sparkId, lanIp: t.host, port: t.port, host: t.host, tls: t.tls, modelId: m.modelId, apiKey: t.apiKey,
      contextLength: m.contextLength, backend: flags.backend || null, unit: { id: t.sparkId, name: t.sparkId }, ...opts,
    });
  } catch (e) { die(e.message, e.status === 400 ? 2 : 1); }
  const total = job.progress?.total;
  if (!flags.quiet && !flags.json) err(dim(`quality · ${categories.join(", ")} · concurrency ${opts.concurrency}${total ? ` · ${total} requests` : ""}`));
  const done = await follow("quality", job, t.sparkId, qDescribe, qMeasure);
  return finish("quality", done, printQuality);
}
const qDescribe = (j) => `quality · ${j.progress.message} · ${j.progress.done}/${j.progress.total} items`;
const qMeasure = (j) => ({ done: j.progress.done, total: j.progress.total });

function cmdHistory() {
  const kinds = positional[1] ? [positional[1]] : ["decode", "prefill", "quality"];
  for (const kind of kinds) if (!MANAGERS[kind]) die(`unknown kind "${kind}"`, 2);
  const rows = historyRuns().filter((r) => kinds.includes(r.kind)).map((r) => ({ kind: r.kind, j: r.job }));
  rows.sort((a, b) => (b.j.startedAt || 0) - (a.j.startedAt || 0));
  if (flags.json) return console.log(JSON.stringify(rows.map(({ kind, j }) => ({ kind, benchId: j.benchId, status: j.status, startedAt: j.startedAt, config: j.config })), null, 2));
  if (!rows.length) return console.log(`no saved runs in ${STATE}`);
  console.log(table(["id", "kind", "when", "model", "status", "summary"], rows.map(({ kind, j }) => {
    let summary = "";
    if (kind === "decode") summary = (j.results || []).map((r) => `×${r.concurrency} ${fmt(r.aggregateDecodeTps, 0)}`).join("  ") + " agg tok/s";
    if (kind === "prefill") summary = (j.results || []).map((r) => `${sharedPrefill.formatContextSize(r.targetTokens)} ${fmt(r.prefillTps, 0)}`).join("  ") + " tok/s";
    if (kind === "quality") summary = `${j.config?.profile || "custom"}${j.results?.overallPct != null ? ` ${fmt(j.results.overallPct)}%` : ""}${j.config?.label ? ` “${j.config.label}”` : ""}${j.progress?.total ? ` ${j.progress.done}/${j.progress.total}` : ""}`;
    return [j.benchId.slice(0, 8), kind, new Date(j.startedAt).toISOString().slice(0, 16).replace("T", " "), j.config?.modelId || "", j.status, summary];
  }), ["l", "l", "l", "l", "l", "l"]));
}

function historyRuns() {
  const out = new Map();
  for (const [kind, mgr] of Object.entries(MANAGERS)) {
    for (const [sparkId, list] of mgr.historyBySpark.entries()) for (const job of list) out.set(job.benchId, { kind, sparkId, job });
  }
  try {
    const summaries = JSON.parse(fs.readFileSync(ARCHIVE_INDEX, "utf8"));
    if (!Array.isArray(summaries)) throw new Error("invalid archive index");
    for (const row of summaries) {
      if (!row || typeof row.benchId !== "string" || !MANAGERS[row.kind] || !row.config) continue;
      if (!out.has(row.benchId)) out.set(row.benchId, { kind: row.kind, sparkId: row.sparkId, job: row, summary: true });
    }
    return [...out.values()];
  } catch {
    return allRuns();
  }
}

function cmdShow() {
  if (!positional[1]) die("show needs a run id", 2);
  const { kind, job } = findRun(positional[1]);
  if (flags.json) return console.log(JSON.stringify(job, null, 2));
  ({ decode: printDecode, prefill: printPrefill, quality: printQuality })[kind](job);
}

function cmdCompare() {
  if (!positional[1] || !positional[2]) die("compare needs two quality run ids: compare <A> <B>", 2);
  const A = findRun(positional[1]), B = findRun(positional[2]);
  if (A.kind !== "quality" || B.kind !== "quality") die("compare works on quality runs only", 2);
  if (flags.json) {
    const comparable = shared.checkQualityComparable(A.job, B.job);
    if (!comparable.ok) { err(comparable.reason); return false; }
    return console.log(JSON.stringify({ comparable, categories: shared.compareQualityRuns(A.job, B.job), overall: shared.compareQualityOverall(A.job, B.job) }, null, 2));
  }
  return printCompare(A.job, B.job);
}

// ─────────────────────────────────────────────────────────────── main

let ok = true;
try {
  switch (cmd) {
    case "models": await cmdModels(); break;
    case "decode": case "prefill": case "speed": case "quality": {
      if (cmd === "quality" && flags.resume) {
        for (const f of ["preset", "categories", "add"]) if (flags[f] != null) die(`--${f} cannot be combined with --resume (a resumed run keeps its original categories)`, 2);
        // Resume keeps the original run's target/model (its config is retained upstream), so
        // preflight *that* endpoint — not --url, which here only supplies the API key. --url
        // may therefore be omitted entirely when the key comes from env/--api-key-file.
        const t0 = (flags.url || process.env.SPARKBENCH_URL)
          ? resolveTarget()
          : { apiKey: getApiKey(), host: "", port: 0, tls: false, baseUrl: "", sparkId: "" };
        const { kind: rk, sparkId: rsparkId, job: rec } = findRun(String(flags.resume));
        if (rk !== "quality") die("--resume needs a quality run id", 2);
        if (!qualityBenchManager.getHistory(rsparkId).some((j) => j.benchId === rec.benchId)) {
          die(`run ${rec.benchId.slice(0, 8)} is in the archive but has aged out of resumable history (last 30 quality runs per target are kept); it can be shown or compared, but not resumed`, 2);
        }
        const host = rec.config?.host || t0.host, port = rec.config?.port || t0.port, tls = rec.config?.tls != null ? rec.config.tls : t0.tls;
        if (!host || !port) die("the resumed run's record has no target host/port; pass --url", 2);
        const t = { host, port, tls, apiKey: t0.apiKey, baseUrl: buildBaseUrl(host, port, tls), sparkId: `${host}:${port}` };
        await listModels(t);
        if (!flags.quiet && !flags.json) err(dim(`resuming against the run's original target ${t.baseUrl} · model ${rec.config?.modelId || "(from record)"} · history ${STATE}`));
        ok = await cmdQuality(t, { modelId: rec.config?.modelId, contextLength: rec.config?.contextLength });
        break;
      }
      const t = resolveTarget();
      if (cmd === "speed") validateSpeedOptions({ modelId: flags.model, contextLength: null });
      // Fail early and clearly when the server is unreachable or wants a key.
      const m = await resolveModel(t);
      if (cmd === "speed") validateSpeedOptions(m);
      if (!flags.quiet && !flags.json) err(dim(`target ${t.baseUrl} · model ${m.modelId}${m.contextLength ? ` · context ${m.contextLength.toLocaleString("en-US")}` : ""} · history ${STATE}`));
      if (cmd === "decode") ok = await cmdDecode(t, m);
      else if (cmd === "prefill") ok = await cmdPrefill(t, m);
      else if (cmd === "quality") ok = await cmdQuality(t, m);
      else {
        const collected = [];
        const okDecode = await cmdDecode(t, m, collected);
        if (!okDecode) {
          ok = finishSpeed(collected); // decode was already archived by finish()
        } else {
          await cmdPrefill(t, m, collected);
          ok = finishSpeed(collected);
        }
      }
      break;
    }
    case "history": cmdHistory(); break;
    case "show": cmdShow(); break;
    case "compare": ok = cmdCompare() !== false; break;
    default: usage(`unknown command "${cmd}"`);
  }
} catch (e) {
  err(`sparkbench: ${e?.message || e}`);
  ok = false;
}
await streaming.closeLlmStreamAgent?.(500)?.catch?.(() => {});
// process.exit() would cut off a large JSON document still queued on a pipe: flush both streams first.
await Promise.all([process.stdout, process.stderr].map((s) => new Promise((resolve) => s.write("", resolve))));
process.exit(ok ? 0 : 1);
