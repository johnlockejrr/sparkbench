# Upstream provenance

Vendored from **MiaAI-Lab/sparkDash** (https://github.com/MiaAI-Lab/sparkDash)

| | |
|---|---|
| version | 2.91.0 (package.json) |
| commit | `292bc1bc2c56ea362e0b48fb5f9832ab924f70c5` (2026-12-06) |
| license | Apache-2.0 from 2.0.0 (`LICENSE`, `NOTICE`); code from 1.9.0 and earlier is MIT (`LICENSE-MIT`) |
| bundled data | GSM8K, GSM8K-Platinum, MMLU, MMLU-Pro, MATH-500: MIT, see `server/collectors/data/NOTICE.md` |

## What is vendored

Files under `server/` and `src/` originate from that commit. The following files have local reliability
patches and no longer match upstream byte for byte: `server/collectors/DecodeBench.js`,
`server/collectors/LlmStreaming.js`, `server/collectors/PrefillBench.js`,
`server/collectors/QualityBench.js`, `server/collectors/qualityEngine.js`, `server/collectors/qualityFidelity.js`, `server/util/atomicWrite.js`,
and `src/shared/qualityBench.js`. Their changes are described
in the project assessment and summarized in the README. `UPSTREAM.sha256` records the current checked-in
versions of the vendored files, including those patches.

New, not from upstream (also Apache-2.0): `bin/sparkbench.js`, `src/cli/progress.js`, `run.sh`, `scripts/`, `test/`, `package.json`, `README.md`, this file.

## What is deliberately left out

- the dashboard (Express server, React UI, collectors for hardware metrics, SSH, storage, model launchers)
- **Tool Eval Bench**: it is a wrapper around SeraphimSerapis/tool-eval-bench, which you can run directly
- the Prompt Showcase
- the SSH-tunnel fallback for servers bound to loopback (`resolveTarget`); give sparkbench a URL it can reach
- the debug-trace option of the decode bench (needs the dashboard's hardware sampler)

## Updating

Re-copy the same files from a newer commit (list below), then run `npm run selftest`. The CLI relies on:
`decodeBenchManager`, `prefillBenchManager` and `qualityBenchManager` (`start`, `getJob`, `cancel`, `resumeRun`,
`historyBySpark`), the `*_BENCH_DEFAULTS` constants, `fetchModelInfo`, `closeLlmStreamAgent`, `atomicWrite` (from
`server/util/atomicWrite.js`, for the run archive and `--out`), and from
`src/shared/`: `parseContextSize`, `formatContextSize`, `QUALITY_CATEGORIES`, `QUALITY_CATEGORY_LABELS`,
`QUALITY_DEFAULT_CATEGORIES`, `engineRecordLine`, `compareQualityRuns`, `compareQualityOverall`,
`checkQualityComparable`. If upstream renames or reshapes any of them, the selftest or `node bin/sparkbench.js`
fails at start-up rather than producing wrong numbers.

The history/checkpoint locations are redirected with the environment variables the upstream modules already
read (`BENCH_HISTORY_PATH`, `PREFILL_BENCH_HISTORY_PATH`, `QUALITY_BENCH_HISTORY_PATH`, `QUALITY_FIDELITY_DIR`, ...),
so no upstream file needed editing.

## Files
```
655ca4b437a3e9eabf7d0f72f40096aec014733df498ce4ab5ba468d5298c05b  server/collectors/DecodeBench.js
a209378dc75a224e0c3babfc51cd7d4d8c4507920dd5d0a7754c4b877c004f26  server/collectors/LlmStreaming.js
812a3d02c905079ac5e4df62c892a9486333873d55af065ba0a8554ba868bbda  server/collectors/PrefillBench.js
5b81159cdfdd0d6f4ada88b8e77e41595f8d100e0bee3273f58c0a26c2283a4f  server/collectors/QualityBench.js
bc103ddfdacbf52ac848a010b106367bf6cea711144dc25a64b5727304fb2a17  server/collectors/contextFill.js
85a35a31d860817cfb1294600e41aa50cd415d8c1dc63a90f0f862f76aec69c1  server/collectors/data/NOTICE.md
3e89f2e0a49a0d3e39c4be38ecc1b0fe40dbb8935526dcf36b11ff9102f100fb  server/collectors/data/fidelity-corpus.json
fed9ca1ed44565bd50ada699d9977ad17f45d0e215dbb1868076c5b2a2a4af20  server/collectors/data/gsm8k-200.json
ac94b16afc912e3ca71d498d5620623c7536c77a3422641a1accc3d7cf3a4e12  server/collectors/data/gsm8k-platinum-200.json
fb0af50a1a105c3a74d3da879f29de212ab0325e3e0f2d945d61a8d08ff5b251  server/collectors/data/math500.json
cee559ae99bee9ffc67f697597621ed778f4ecbb2ed1a2affd85979e23794b16  server/collectors/data/mmlu-285.json
1dd29a2dd7c5eefedbe18f4b5c0a42cc5a836f973f1770f2f7b72bfdf3632405  server/collectors/data/mmlu-pro-300.json
0e537d32f613a072f4d01da6a1578511b7731567f47c7c7aa9b3712cc1d48a4d  server/collectors/qualityDivergence.js
b1ab66e806c9155d4f9cc741bc3b7fb5ab6377a414b0be15e1ab09cbfc1725e8  server/collectors/qualityEngine.js
40b2e732d5bb35339400f721bf5a02d3edda85e4cfcef4fcf85f1dbb385c4bfb  server/collectors/qualityFidelity.js
d2dbcda80d1332974fdfb837c77b6ce9ba948b1705d43b25c53907ff14a95ce1  server/collectors/qualitySuite.js
29daea3fb199c184365710eac9e3086a5b87e09a9f7c33149e45338aa5ab1a41  server/util/atomicWrite.js
e62f92a55abfb8595f4da0fd894c3f824d9ba8765dffc1b8f3597b829e56d652  src/shared/contextFit.js
4938e3245d8474f27055bbc66493163e99f1b54885cd5a62a7c7b6507a208bee  src/shared/llmPrompts.js
74913ffd206454f31743d8bba76892f12d1204eae21055173bdde3796c793443  src/shared/llmTarget.js
914d0cbf1f52597ed7080dbd8fdf47815b5b170193c517aabf52dccbac508ff4  src/shared/prefillBench.js
2651ae02067086ddde4b8106411318d4775baad6b22bc9cc44f0e7955d903759  src/shared/qualityBench.js
9fa25cdfe5dd7b696f4f7be650dfb151a7d00e02cdfb0e06d623d13fb12405c2  src/shared/qualityDivergence.js
```
