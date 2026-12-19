// Offline self-test: starts the mock server, runs each bench through the CLI, checks the numbers.
//   npm run selftest
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import http from "node:http";
import * as ui from "../src/cli/progress.js";
import { compareQualityRuns, compareQualityOverall } from "../src/shared/qualityBench.js";
import { parsePromptLogprobs } from "../server/collectors/qualityFidelity.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18900 + Math.floor(Math.random() * 90);
const state = fs.mkdtempSync(path.join(os.tmpdir(), "sparkbench-selftest-"));
const mock = spawn(process.execPath, [path.join(ROOT, "test/mock-server.mjs"), "--port", String(PORT), "--cheat", "--key", "k3y"], { stdio: "ignore" });
// Poll until the mock actually answers instead of sleeping a fixed guess (slow/loaded machines).
{
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/v1/models`, { headers: { Authorization: "Bearer k3y" }, signal: AbortSignal.timeout(1000) });
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) { mock.kill(); fs.rmSync(state, { recursive: true, force: true }); throw new Error(`mock server did not come up on port ${PORT} within 15s`); }
    await new Promise((r) => setTimeout(r, 100));
  }
}

const run = (...args) => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), ...args, "--url", `http://127.0.0.1:${PORT}`, "--api-key", "k3y", "--state-dir", state, "--quiet", "--json"], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 180_000 });
  assert.equal(r.status, 0, `${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
let failed = false;
const step = (name, fn) => { try { fn(); console.log(`ok   ${name}`); } catch (e) { failed = true; console.log(`FAIL ${name}: ${e.message}`); } };

try {
  step("decode: 2 levels, every stream ok, rate in the mock's range", () => {
    const j = run("decode", "--concurrency", "1,2", "--max-tokens", "64", "--thinking", "off");
    assert.equal(j.status, "completed");
    assert.equal(j.results.length, 2);
    // Mock simulates 400 tok/s/stream; client+OS overhead eats some, so assert a wide band, not a point.
    for (const r of j.results) { assert.equal(r.streamsFailed, 0); assert.ok(r.meanDecodeTps > 100 && r.meanDecodeTps < 900, `tok/s ${r.meanDecodeTps}`); }
    assert.ok(j.results[1].aggregateDecodeTps > 1.6 * j.results[0].aggregateDecodeTps, "aggregate should scale with streams");
  });
  step("prefill: measured rate within 25% of the mock's 20 000 tok/s", () => {
    // Larger sizes only: at 1k the bench's fixed-overhead calibration is the same order as the
    // simulated TTFT (~50 ms), so a few ms of timer noise swings the corrected rate by >25%.
    const j = run("prefill", "--sizes", "4k,16k");
    assert.equal(j.status, "completed");
    for (const r of j.results) assert.ok(Math.abs(r.prefillTps - 20000) < 5000, `prefill ${r.prefillTps} at ${r.targetTokens}`);
  });
  step("quality: the cheating mock scores 100% on GSM8K and MMLU-Pro", () => {
    const j = run("quality", "--categories", "gsm8k,mmlupro", "--concurrency", "16");
    assert.equal(j.status, "completed");
    assert.equal(j.results.categories.gsm8k.pct, 100);
    assert.equal(j.results.categories.mmlupro.pct, 100);
  });
  step("wrong key is refused with a clear message", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "decode", "--url", `http://127.0.0.1:${PORT}`, "--api-key", "nope", "--state-dir", state], { encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /needs an API key|HTTP 401/);
  });
  step("speed --json is a single JSON object with decode+prefill", () => {
    const j = run("speed", "--concurrency", "1", "--max-tokens", "64", "--thinking", "off", "--sizes", "1k");
    assert.equal(j.decode.status, "completed");
    assert.equal(j.prefill.status, "completed");
  });
  step("unknown flag is a usage error (exit 2), not silently ignored", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "decode", "--url", `http://127.0.0.1:${PORT}`, "--api-key", "k3y", "--state-dir", state, "--concurency", "1"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 2, `exited ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /unknown flag --concurency/);
  });
  step("speed validates prefill sizes before starting a decode request", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "speed", "--sizes", "bad", "--url", `http://127.0.0.1:${PORT}`, "--api-key", "k3y", "--state-dir", state], { encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--sizes contains an invalid context size/);
  });
  step("quality comparison with zero scored pairs is unscored", () => {
    const run = { config: { suiteVersion: 1, scoringVersion: 1 }, results: { items: [{ id: "x", category: "qa", ok: false, error: "timeout" }] } };
    const rows = compareQualityRuns(run, run);
    assert.equal(rows[0].verdict, "unscored");
    assert.equal(rows[0].p, null);
  });
  step("fidelity rejects null log probabilities", () => {
    assert.match(parsePromptLogprobs([{}, { "7": { logprob: null } }], [7, 7], 5).error, /missing/);
  });
  const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `sparkbench-${name}-`));
  const cli = (args, opts = {}) => spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), ...args], { encoding: "utf8", timeout: 60_000, ...opts });
  const qrun = (id, items) => ({ benchId: id, kind: "quality", sparkId: "x:1", status: "completed", startedAt: 1, config: { modelId: `m-${id[0]}`, suiteVersion: 2, scoringVersion: 2 }, results: { categories: {}, items }, progress: { done: 1, total: 1 } });
  const pairsOf = (cat, n, okA, okB) => Array.from({ length: n }, (_, i) => ({ a: { id: `${cat}${i}`, category: cat, ok: okA(i) }, b: { id: `${cat}${i}`, category: cat, ok: okB(i) } }));

  step("show returns the full record for a run known only from the archive index", () => {
    const dir = tmp("show"); fs.mkdirSync(path.join(dir, "runs"));
    const id = "cccccccc-1111-2222-3333-444444444444";
    const full = { benchId: id, kind: "decode", sparkId: "x:1", status: "completed", startedAt: 1, durationMs: 5, config: { modelId: "m", host: "h", port: 1, promptType: "prose", maxTokens: 64, temperature: 0.7 }, results: [{ concurrency: 1, streamsOk: 1, streamsFailed: 0, aggregateDecodeTps: 99, meanDecodeTps: 99 }] };
    fs.writeFileSync(path.join(dir, "runs", `decode-${id}.json`), JSON.stringify(full));
    fs.writeFileSync(path.join(dir, "runs-index.json"), JSON.stringify([{ benchId: id, kind: "decode", sparkId: "x:1", status: "completed", startedAt: 1, config: full.config, results: [{ concurrency: 1, aggregateDecodeTps: 99 }] }]));
    const r = cli(["show", "cccccccc", "--state-dir", dir, "--json"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).results[0].streamsOk, 1);
    assert.doesNotMatch(cli(["show", "cccccccc", "--state-dir", dir]).stdout, /undefined|NaN/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  step("a lock left by a dead process is reclaimed, a live one still refuses", () => {
    const dir = tmp("lock");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout.trim();
    fs.mkdirSync(path.join(dir, "run.lock")); fs.writeFileSync(path.join(dir, "run.lock", "owner"), `${dead} decode 1-x\n`);
    const args = ["decode", "--url", `http://127.0.0.1:${PORT}`, "--api-key", "k3y", "--state-dir", dir, "--quiet", "--concurrency", "1", "--max-tokens", "64", "--thinking", "off"];
    const ok = cli(args);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /removed a stale lock/);
    assert.ok(!fs.existsSync(path.join(dir, "run.lock")), "lock released after the run");
    fs.mkdirSync(path.join(dir, "run.lock")); fs.writeFileSync(path.join(dir, "run.lock", "owner"), `${process.pid} decode 1-x\n`);
    const busy = cli(args);
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /another sparkbench run/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  step("compare prints 'unscored' for a category without pairs, and a zero-width interval is not equivalence", () => {
    const dir = tmp("cmp"); fs.mkdirSync(path.join(dir, "runs"));
    const a = [{ id: "q0", category: "qa", ok: false, error: "timeout" }], b = [{ id: "q0", category: "qa", ok: false, error: "timeout" }];
    for (const { a: x, b: y } of pairsOf("gsm8k", 30, () => true, () => true)) { a.push(x); b.push(y); }
    for (const [id, items] of [["aaaaaaaa-0000-0000-0000-000000000001", a], ["bbbbbbbb-0000-0000-0000-000000000002", b]]) fs.writeFileSync(path.join(dir, "runs", `quality-${id}.json`), JSON.stringify(qrun(id, items)));
    const r = cli(["compare", "aaaaaaaa", "bbbbbbbb", "--state-dir", dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /unscored \(no pairs\)/);
    assert.match(r.stdout, /identical, too few to show equivalence/);
    assert.doesNotMatch(r.stdout, /NaN|undefined/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  step("equivalence needs enough pairs: 30 identical is not equivalent, 400 identical is", () => {
    const mk = (n) => { const ps = pairsOf("gsm8k", n, () => true, () => true); return [qrun("a", ps.map((p) => p.a)), qrun("b", ps.map((p) => p.b))]; };
    assert.equal(compareQualityRuns(...mk(30))[0].equivalent, false);
    assert.equal(compareQualityOverall(...mk(30)).equivalent, false);
    assert.equal(compareQualityRuns(...mk(400))[0].equivalent, true);
    const ps = pairsOf("gsm8k", 300, () => true, (i) => i >= 40); // 40 only-A: clearly different
    assert.equal(compareQualityRuns(qrun("a", ps.map((p) => p.a)), qrun("b", ps.map((p) => p.b)))[0].equivalent, false);
  });
  await (async () => {
    // A hang-up (closed terminal, dropped SSH) must stop the run and release the state lock.
    const slowPort = PORT + 100, dir = tmp("hup");
    const slow = spawn(process.execPath, [path.join(ROOT, "test/mock-server.mjs"), "--port", String(slowPort), "--tps", "20"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${slowPort}/v1/models`)).ok) break; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 100)); }
      const child = spawn(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "decode", "--url", `http://127.0.0.1:${slowPort}`, "--state-dir", dir, "--quiet", "--concurrency", "1", "--max-tokens", "2048", "--thinking", "off"], { stdio: "ignore" });
      const exited = new Promise((res) => child.on("exit", (code, sig) => res({ code, sig })));
      await new Promise((r) => setTimeout(r, 2000));
      assert.ok(fs.existsSync(path.join(dir, "run.lock")), "lock held while running");
      child.kill("SIGHUP");
      const end = await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 15_000))]);
      assert.notEqual(end, "timeout", "process did not exit after SIGHUP");
      assert.ok(!fs.existsSync(path.join(dir, "run.lock")), "lock released after SIGHUP");
      console.log("ok   SIGHUP stops a run and releases the lock");
    } catch (e) { failed = true; console.log(`FAIL SIGHUP: ${e.message}`); }
    slow.kill(); fs.rmSync(dir, { recursive: true, force: true });
  })();
  await (async () => {
    // fetchModelInfo must use the requested model's entry, never the first model's context length.
    const dir = tmp("info");
    const srv = http.createServer((q, r) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ data: [{ id: "small", max_model_len: 8192 }, { id: "big" }, { id: "huge", max_model_len: 1048576 }] })); });
    await new Promise((res) => srv.listen(0, "127.0.0.1", res));
    const base = `http://127.0.0.1:${srv.address().port}`;
    Object.assign(process.env, { QUALITY_BENCH_HISTORY_PATH: path.join(dir, "q.json"), QUALITY_BENCH_ACTIVE_PATH: path.join(dir, "qa.json"), QUALITY_BENCH_REFERENCES_PATH: path.join(dir, "refs.json"), QUALITY_FIDELITY_DIR: path.join(dir, "fid") });
    try {
      const { fetchModelInfo } = await import("../server/collectors/QualityBench.js");
      assert.equal((await fetchModelInfo(base)).contextLength, 8192);
      assert.equal((await fetchModelInfo(base, { modelId: "huge" })).contextLength, 1048576);
      assert.deepEqual(await fetchModelInfo(base, { modelId: "big" }), { modelId: "big", contextLength: null });
      assert.deepEqual(await fetchModelInfo(base, { modelId: "nope" }), { modelId: null, contextLength: null });
      console.log("ok   fetchModelInfo uses the requested model's own context length");
    } catch (e) { failed = true; console.log(`FAIL fetchModelInfo: ${e.message}`); }
    srv.close(); fs.rmSync(dir, { recursive: true, force: true });
  })();
  step("progress helpers: bar, ETA text, truncation keeps colour, rolling-rate ETA", () => {
    assert.equal(ui.renderBar(0.5, 10), "█████░░░░░");
    assert.equal(ui.renderBar(2, 4), "████");
    assert.equal(ui.renderBar(NaN, 4), "░░░░");
    assert.equal(ui.formatEta(null), "…");
    assert.equal(ui.formatEta(750), "<1s");
    assert.equal(ui.formatEta(12 * 60_000 + 3000), "~12m 03s");
    assert.equal(ui.formatEta(3_900_000), "~1h 05m");
    const cut = ui.truncateVisible("\x1b[31mabcdefghij\x1b[0m", 5);
    assert.equal(ui.stripAnsi(cut), "abcd…");
    assert.ok(cut.startsWith("\x1b[31m") && cut.endsWith("\x1b[0m"));
    assert.equal(ui.truncateVisible("short", 10), "short");
    // 10 items/s for 30 s, then it slows to 2 items/s: the window follows the recent rate, the whole-run average would not.
    const tr = new ui.RateTracker({ windowMs: 20_000, minSpanMs: 5_000 });
    for (let t = 0; t <= 30; t++) tr.add(t * 1000, t * 10);
    assert.ok(Math.abs(tr.rate(30_000) - 10) < 0.01);
    for (let t = 31; t <= 60; t++) tr.add(t * 1000, 300 + (t - 30) * 2);
    assert.ok(Math.abs(tr.rate(60_000) - 2) < 0.01, `rate ${tr.rate(60_000)}`);
    assert.equal(Math.round(tr.etaMs(60_000, 360, 460) / 1000), 50);
    assert.equal(new ui.RateTracker().rate(0), null);
    assert.equal(tr.etaMs(60_000, 460, 460), 0);
  });
  step("progress board follows categories, survives a resume, and LiveRegion redraws in place", () => {
    const order = ["qa", "gsm8k", "tokenizer"];
    const b = new ui.CategoryBoard(order);
    b.update({ currentCategory: "gsm8k", categoryDone: 10, categoryTotal: 188 }); // resumed: qa already finished
    assert.equal(b.cats.qa.state, "done");
    assert.equal(b.cats.gsm8k.state, "running");
    assert.equal(b.cats.tokenizer.state, "pending");
    b.update({ currentCategory: "tokenizer", categoryDone: 1, categoryTotal: 44 });
    assert.equal(b.cats.gsm8k.state, "done");
    assert.equal(b.cats.gsm8k.done, 188);
    const lines = ui.renderQualityBoard({ progress: { done: 200, total: 400, categoryStats: { tokenizer: { activeMs: 2000, segStart: null, completionTokens: 4000 } } }, board: b, labels: { qa: "QA", gsm8k: "GSM8K", tokenizer: "Tokenizer" }, tracker: new ui.RateTracker(), now: 0, elapsedMs: 61_000, width: 100 });
    assert.equal(lines.length, 4);
    assert.match(ui.stripAnsi(lines[0]), /50%\s+200\/400 · 1m 01s elapsed · ETA …/);
    assert.match(ui.stripAnsi(lines[3]), /Tokenizer.*1\/44.*2,000 out tok\/s/);
    assert.ok(lines.every((l) => ui.visibleLength(l) <= 99));
    const chunks = []; const live = new ui.LiveRegion({ write: (x) => chunks.push(x) });
    live.draw(["a", "b", "c"]); live.draw(["a", "b"]); live.clear();
    assert.ok(!chunks[0].includes("A\r")); // first draw does not move the cursor up
    assert.ok(chunks[1].startsWith("\x1b[3A"), "second draw moves up over the 3 lines it drew");
    assert.ok(chunks[1].endsWith("\x1b[1A"), "shrinking clears the leftover line and returns");
    assert.equal(chunks[2], "\x1b[2A\r\x1b[J");
  });
  step("quality --add extends the categories, records per-category stats, and bad use is a usage error", () => {
    const j = run("quality", "--categories", "gsm8k", "--add", "mmlupro", "--concurrency", "16");
    assert.deepEqual(Object.keys(j.results.categories).sort(), ["gsm8k", "mmlupro"]);
    assert.equal(j.progress.categoryStats.gsm8k.items, 188);
    assert.ok(j.progress.categoryStats.mmlupro.activeMs > 0 && j.progress.categoryStats.mmlupro.segStart === null);
    const base = ["quality", "--url", `http://127.0.0.1:${PORT}`, "--api-key", "k3y", "--state-dir", state];
    const bad = cli([...base, "--add", "nope"]);
    assert.equal(bad.status, 2); assert.match(bad.stderr, /--add: unknown categories: nope/);
    const both = cli([...base, "--resume", "deadbeef", "--add", "math500"]);
    assert.equal(both.status, 2); assert.match(both.stderr, /cannot be combined with --resume/);
  });
  step("run.sh: refuses to start without model, api and key; --quick writes a results folder and summary without leaking the key", () => {
    const sh = (args, env = {}) => spawnSync("bash", [path.join(ROOT, "run.sh"), ...args], { encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    assert.equal(sh([]).status, 2);
    assert.match(sh(["--model", "m", "--api", "http://x"]).stderr, /API key is required/);
    assert.match(sh(["--model", "m", "--api", "http://x", "--no-key", "--skip", "nope"]).stderr, /unknown step 'nope'/);
    assert.equal(sh(["--help"]).status, 0);
    const dir = tmp("runsh"), stateDir = tmp("runsh-state");
    const r = sh(["--model", "mock-model", "--api", `http://127.0.0.1:${PORT}`, "--quick", "--skip", "quality", "--no-warmup", "--cooldown", "0", "--out-dir", dir, "--state-dir", stateDir], { SPARKBENCH_API_KEY: "k3y" });
    assert.equal(r.status, 0, r.stdout.slice(-600) + r.stderr);
    for (const f of ["meta.json", "models.json", "decode-structured-r1.json", "decode-prose-thinking-r1.json", "prefill.json", "summary.md"]) assert.ok(fs.existsSync(path.join(dir, f)), `${f} missing`);
    const md = fs.readFileSync(path.join(dir, "summary.md"), "utf8");
    assert.match(md, /## Decode \(median over repeats\)/);
    assert.match(md, /\| structured \| ×2 \|/);
    assert.match(md, /## Prefill/);
    for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes("k3y"), `key leaked into ${f}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")).temperature, 0);
    fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true });
  });
  step("history lists the archived runs (decode, prefill, 2 quality, speed's two)", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "history", "--json", "--state-dir", state], { encoding: "utf8", timeout: 30_000 });
    assert.equal(JSON.parse(r.stdout).length, 6);
    const index = JSON.parse(fs.readFileSync(path.join(state, "runs-index.json"), "utf8"));
    assert.equal(index.length, 6);
    assert.ok(index.every((row) => row.benchId && row.kind && row.config));
  });
} finally {
  mock.kill();
  fs.rmSync(state, { recursive: true, force: true });
}
console.log(failed ? "\nSELFTEST FAILED" : "\nSELFTEST PASSED");
process.exit(failed ? 1 : 0);
