// Offline self-test: starts the mock server, runs each bench through the CLI, checks the numbers.
//   npm run selftest
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { compareQualityRuns } from "../src/shared/qualityBench.js";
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
    if (Date.now() > deadline) throw new Error(`mock server did not come up on port ${PORT} within 15s`);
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
  step("history lists the archived runs (decode, prefill, quality, speed's two)", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "bin/sparkbench.js"), "history", "--json", "--state-dir", state], { encoding: "utf8", timeout: 30_000 });
    assert.equal(JSON.parse(r.stdout).length, 5);
    const index = JSON.parse(fs.readFileSync(path.join(state, "runs-index.json"), "utf8"));
    assert.equal(index.length, 5);
    assert.ok(index.every((row) => row.benchId && row.kind && row.config));
  });
} finally {
  mock.kill();
  fs.rmSync(state, { recursive: true, force: true });
}
console.log(failed ? "\nSELFTEST FAILED" : "\nSELFTEST PASSED");
process.exit(failed ? 1 : 0);
