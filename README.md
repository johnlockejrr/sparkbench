# sparkbench

[sparkDash](https://github.com/MiaAI-Lab/sparkDash)'s **Decode**, **Prefill** and **Quality** benchmarks as a
command-line tool, for any OpenAI-compatible API. No dashboard, no database, no Docker: one dependency
(`undici`) and Node 22.19 or newer.

The benchmark code is based on sparkDash's collectors (see `UPSTREAM.md` for provenance and file hashes).
The CLI starts those job managers, follows the run, and prints or saves results. A small set of targeted
collector changes improves stream validation, score handling, persistence reporting, and decode timing.

```bash
git clone https://github.com/johnlockejrr/sparkbench.git && cd sparkbench
npm install
npm run selftest                       # offline check against a built-in mock server
node bin/sparkbench.js --help          # or: npm link, then just `sparkbench`
```

## Quick start

```bash
URL=http://gx10-6100:8080              # the Basalt server (any host on the LAN works)

sparkbench models  --url $URL
sparkbench decode  --url $URL --model Cyber-Frost-35B --concurrency 1,2,4 --thinking off
sparkbench prefill --url $URL --model Cyber-Frost-35B --sizes 4k,16k,64k
sparkbench quality --url $URL --model Cyber-Frost-35B-MLfix --label mlfix-v3
sparkbench quality --url $URL --model Cyber-Frost-35B --add math500,tokenizer   # default preset + extras
sparkbench history
sparkbench compare <id-of-mlfix> <id-of-base>
```

The model must already be loaded on the server. With the lazy Basalt setup, load it first (for example
`POST /api/swap` on basalt-manager) and pass the same alias as `--model`. Without `--model` the first model
that `/v1/models` lists is used.

An API key goes in `--api-key-file FILE` or the `SPARKBENCH_API_KEY` environment variable (`--api-key` also works
but shows up in `ps`). Keys are never written to the history.

## What each benchmark measures

Taken from sparkDash's README and code.

| | |
|---|---|
| **decode** | N concurrent streaming chat completions. Per stream, decode tok/s = (completion tokens − 1) ÷ (last − first token); the wave reports each stream, the mean, and concurrent aggregate throughput (total decode tokens divided by the combined first-to-last window). Also TTFT. Defaults: concurrency 1,2, 400 max tokens, temperature 0.7, thinking on, a count-to-200 prompt (`--type prose\|code\|json` for others). `--context 32k` first prefills every stream to that depth and measures decode from there; it needs prefix caching, and a wave whose context was recomputed is flagged. |
| **prefill** | Prefill tok/s and TTFT at each context size (unique prefix per size; up to three samples, two above 32k, one above 128k; corrected for request overhead). Sizes that do not fit the model's context are skipped with a row saying so. |
| **quality** | A fixed, seeded suite at temperature 0, scored per category with a Wilson 95% interval (the overall score uses a bootstrap interval): QA, reasoning, arithmetic chain, state tracking, GSM8K (Platinum), MMLU-Pro; optionally MATH-500, MMLU, instruction following, long-context recall, tokenizer, fidelity and divergence. `--preset default\|all\|quant-check`. |
| **compare** | Pairs two saved quality runs item by item: per category the paired difference with a bootstrap interval, an exact McNemar test with Holm correction, plus a pooled overall. Replies that errored, were cut off by `max_tokens`, or have a disputed reference are left out of the pairing, never counted as failures. |

## Running a repeatable suite: run.sh

`run.sh` runs decode, prefill and quality with settings pinned for a predictable, comparable result. It will not
start without `--model`, `--api` and an API key source (`--api-key-file FILE`, env `SPARKBENCH_API_KEY`, or
`--no-key` for open servers):

```bash
export SPARKBENCH_API_KEY=...           # or: --api-key-file ~/.sparkbench.key
./run.sh --model Mistral-5-Nano --api http://192.168.1.227:8080
./run.sh --model Mistral-5-Nano --api http://192.168.1.227:8080 --quick    # smoke test, a few minutes
./run.sh --help
```

Defaults and why: a discarded warm-up request first (cold starts skew the first numbers); decode at concurrency
1,2,4 for three prompt types plus a thinking-on run, **repeated 3 times** and reported as medians; decode
temperature 0 (deterministic output, so speculative decoding sees the same text each time); prefill 4k–128k;
quality at concurrency 4 over the default preset plus MATH-500 and Tokenizer; a 10 s cool-down between steps;
the same fixed, seeded prompts every time. Use identical options for every model you compare.

Results go to `runs/<model>/<timestamp>/` (`runs/<model>/latest` points at the newest): one JSON and log per step,
`meta.json` (settings, sparkbench commit, node version), `models.json`, and `summary.md`. `runs/` ignores itself, so
results are never committed. The run ids are also in sparkbench's history, so `sparkbench compare <idA> <idB>`
works on the quality runs of two models. The summary is rebuilt any time with `node scripts/summarize.mjs <folder>`.

## Progress display

On a terminal, runs show a progress bar with elapsed time and an ETA. A quality run on a terminal at least 80
columns wide also shows one row per category (done, running, pending) with its own bar and live completion tok/s.
Narrower terminals, `--quiet`, `--json`, pipes and `--noise-floor` runs fall back to a single line, or (when not a
terminal) a plain status line every 15 seconds that includes the ETA. The ETA uses the rate over the last minute,
because categories differ a lot in cost per item; treat it as a rough guide, especially early in a run.

The finished quality table adds `in tok/s` and `out tok/s` per category: prompt or completion tokens divided by the
time spent in that category at the run's concurrency. They describe server throughput under that load (batching
included), not per-stream speed; use `decode` and `prefill` for that. Runs saved before this feature show `–`.

`--add a,b` extends the chosen preset (or `--categories` list) with more categories. A default preset plus extras is
not a named preset, so it gets a clearly labelled equal-weight mean instead of a headline overall; compare such runs
with `compare`, and use the same category list for every model.

## Things to know before a long run

- **The default quality preset is 1,238 requests** (150 QA, 200 reasoning, 200 arithmetic, 200 state tracking,
  188 GSM8K, 300 MMLU-Pro), most with thinking on and up to 6k–8k output tokens. On a 35B-A3B model that is
  hours, not minutes. To check one thing quickly use `--categories gsm8k,mmlupro`. A named preset (`default`,
  `all`) is the only thing that produces a headline overall score; a custom category list is a partial run.
  To add categories to the default, use `--add math500,tokenizer` (about 40% more requests with MATH-500).
- **Ctrl-C cancels cleanly and keeps every scored row.** `sparkbench quality --resume <id>` runs only what is left.
  A killed process (even SIGKILL or a dropped SSH session) leaves a stale lock that the next start removes automatically, and its run is recovered the same way. Resume always continues against the original
  run's target and model (from its record), so `--url` then only supplies the API key and may be omitted.
  Note resume searches the manager's history (the last 30 quality runs per target), not the `runs/` archive:
  a run that has aged out of that history can be shown/compared but not resumed, and sparkbench says so.
- **fidelity needs prompt log-probabilities** (vLLM-style `/v1/completions`). Engines without them (the upstream
  README names the llama.cpp server and Ollama) skip that category and say so. Each quality run prints
  "prompt logprobs: yes/no" for your engine; every other category works either way.
- **One run per state dir at a time.** The managers reload an "active job" checkpoint on start and would mark a
  live run as interrupted, so `sparkbench` takes a lock (`run.lock`) and refuses a second run. Use
  `--state-dir` to keep parallel runs separate. `history`, `show` and `compare` are safe while a run is live;
  the live run only appears in `history` once it finishes.
- **A run on a server that errors out stops itself** after eight failed requests in a row.
- State lives in `~/.sparkbench` (`--state-dir` or `SPARKBENCH_HOME` to change it). The dashboard's own history
  keeps only the last 10 decode and prefill runs per target (30 for quality), so sparkbench also writes every
  finished run to `runs/<kind>-<id>.json`; `history`, `show` and `compare` read both, and nothing ages out.
- The URL's path is ignored: the benches always call `<scheme>://host:port/v1/...`.

## Comparing two builds (for example a LoRA-fixed model against the base)

Run the same categories against each, with the same settings, then compare:

```bash
sparkbench quality --url $URL --model Cyber-Frost-35B        --label base  --preset default
sparkbench quality --url $URL --model Cyber-Frost-35B-MLfix  --label mlfix --preset default
sparkbench compare <mlfix-id> <base-id>      # A under test, B reference; positive "A−B" means A is better
```

Both runs must come from the same suite and scoring version. A difference only counts when it clears the Holm-
corrected McNemar test; "about the same" means a conservative interval on the paired difference (Wilson bounds on the discordance rate and on its direction, so sparse data widens it) sits inside ±2 points, with at least 20 pairs; a handful of identical items is never enough. The bootstrap interval shown beside the delta is descriptive. The
suite is English-heavy, so it can tell you a multilingual fix did no harm; it cannot tell you the fix works.

## Looping over several models with basalt-bench-remote.sh

The optional companion script is maintained separately and is not included in this package. The example below requires a checkout containing `basalt-bench-remote.sh`.

```bash
MANAGER=http://gx10-6100:8090 TOKEN=... \
BENCH_CMD='sparkbench decode --url http://gx10-6100:8080 --model {model} --thinking off --label {model} --out results/{model}-decode.json --quiet' \
./basalt-bench-remote.sh
```

(`{model}` is replaced with the alias after each swap. Make `results/` first.)

## Output and exit codes

Human-readable tables on stdout. `--json` prints the finished job as JSON on stdout (progress and notes stay on
stderr); for `speed` it prints one object `{"decode": …, "prefill": …}`. `--out FILE` writes the same JSON to a
file (atomically, mode 0600). Unknown `--flags` are a usage error (exit 2), never silently ignored. Exit code 0 means the run completed, 1 it failed, was
cancelled or the server was unreachable, 2 a usage error.

## Reliability fixes

The standalone runner validates command-specific options before starting a run. In `speed` mode, it checks
both phases before contacting the model endpoint, then skips prefill if decode produced no usable result.
Model-specific context metadata is used when available. Run history is indexed by compact summaries, while
full results remain in individual archive files. Failed exports, archives, or collector history writes are
reported as unsuccessful runs.

Streaming responses must finish cleanly and stream error events are surfaced. Quality comparisons exclude
unscored items, report zero-pair categories as unscored, and require at least 20 paired items before reporting
equivalence. Fidelity scoring rejects missing or nonnumeric token log probabilities. Resume retries items
whose earlier request failed.

## Credits

The benchmark suite and much of the collector implementation come from [MiaAI-Lab's sparkDash project](https://github.com/MiaAI-Lab/sparkDash).
Bundled benchmark datasets retain their original authorship and licenses, documented in
[`server/collectors/data/NOTICE.md`](server/collectors/data/NOTICE.md). See [`UPSTREAM.md`](UPSTREAM.md) for
source revision, file-level provenance, and local changes.

## Licence

Apache-2.0, like upstream. The vendored files carry sparkDash's licence and notices (`LICENSE`, `LICENSE-MIT`,
`NOTICE`, `server/collectors/data/NOTICE.md`); the bundled datasets are MIT-licensed by their authors.
