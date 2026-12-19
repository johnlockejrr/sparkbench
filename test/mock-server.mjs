// Tiny OpenAI-compatible server for self-testing sparkbench without a GPU.
//   node test/mock-server.mjs [--port 18080] [--key SECRET] [--tps 400] [--cheat]
// --cheat answers quality prompts with the suite's own expected answer, so a quality run
// should score close to 100% on the single-answer categories: that proves scoring works.
import http from "node:http";
import { generateSuite } from "../server/collectors/qualitySuite.js";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const PORT = Number(opt("port", 18080));
const KEY = opt("key", "");
const TPS = Number(opt("tps", 400));          // simulated decode tokens per second per stream
const PREFILL_TPS = Number(opt("prefill-tps", 20000));
const CHEAT = args.includes("--cheat");
const MODEL = opt("model", "mock-model");

const answers = new Map();
if (CHEAT) {
  const suite = generateSuite({ longSizes: [], longItems: 1 });
  for (const it of Array.isArray(suite) ? suite : suite.items) {
    if (typeof it.expected === "number" || typeof it.expected === "string") answers.set(it.prompt, String(it.expected));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (messages) => (messages || []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

const server = http.createServer(async (req, res) => {
  req.socket?.setNoDelay(true); // don't let Nagle/delayed-ACK coalesce the per-token SSE chunks
  if (KEY && req.headers.authorization !== `Bearer ${KEY}`) {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "bad key" } }));
  }
  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "mock", max_model_len: 262144 }] }));
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    let raw = ""; for await (const c of req) raw += c;
    let body;
    try { body = JSON.parse(raw || "{}"); }
    catch { res.writeHead(400, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "bad json" } })); }
    const prompt = textOf(body.messages);
    const promptTokens = Math.ceil(prompt.length / 4);
    const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === "user");
    const userText = typeof lastUser?.content === "string" ? lastUser.content : "";
    const expected = CHEAT ? answers.get(userText) : null;
    const maxTokens = Math.min(Number(body.max_tokens || body.max_completion_tokens || 64), 300);
    const words = expected != null ? `Answer: ${expected}`.split(/(?<= )/) : Array.from({ length: maxTokens }, (_, i) => `${i + 1}, `);
    await sleep((promptTokens / PREFILL_TPS) * 1000);
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "x", model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: words.join("") }, finish_reason: "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: words.length, total_tokens: promptTokens + words.length } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    // Schedule against absolute due times and catch up after an overshot sleep:
    // a naive sleep(1000/TPS) per token drifts far below TPS where timers are coarse (Windows).
    const firstAt = Date.now();
    for (let i = 0; i < words.length; i++) {
      if (res.destroyed) return;
      send({ id: "x", model: MODEL, choices: [{ index: 0, delta: { content: words[i] }, finish_reason: null }] });
      const wait = firstAt + (i + 1) * (1000 / TPS) - Date.now();
      if (wait > 0) await sleep(wait);
    }
    send({ id: "x", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    send({ id: "x", model: MODEL, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: words.length, total_tokens: promptTokens + words.length } });
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "not found" } }));
});
server.listen(PORT, "127.0.0.1", () => console.log(`mock OpenAI server on http://127.0.0.1:${PORT}  model=${MODEL} cheat=${CHEAT} key=${KEY ? "required" : "none"}`));
