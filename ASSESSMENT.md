# Sparkbench project assessment

## Overall quality

## Fix status

The following changes were applied after the initial review.

- Fixed false success for decode and prefill runs with no usable measurements. `speed` now stops before starting prefill if decode produced no valid result.
- Context length now comes from the requested model’s `/v1/models` record. An unknown explicit alias retains an unknown limit.
- SSE handling now recognizes stream error payloads, joins multiline event data, stops at `[DONE]`, and rejects streams with no terminal marker.
- Comparisons now mark categories with zero scored pairs as unscored, omit them from Holm correction, and avoid declaring equivalence below 20 paired items. JSON and text comparisons both fail when runs are incompatible.
- Incorrect truncated quality replies count when the scorer identified a committed answer. Fidelity log-probabilities must be actual finite numbers.
- Quality resume retries rows recorded as request errors.
- State locks use atomic directory creation, and read-only commands always use isolated active checkpoint paths.
- Atomic writes no longer delete the previous file when replacement fails. Export/archive failures affect exit status, and misleading saved messages are suppressed when archiving failed.
- CLI flags are checked against the selected command, excess positional arguments are rejected, and the CLI entry point is executable.
- README now describes aggregate decode throughput and identifies the remote sweep script as a separately maintained companion.
- `speed` validates both decode and prefill options before contacting the model endpoint or starting either phase.
- Collectors now return history-save success and attach a persistence error to the completed job when history cannot be saved. The CLI treats that job as unsuccessful.
- New archives maintain a compact index for history listings and prefix lookup. The index is rebuilt from legacy run files when first needed, and `show` and `compare` load full archived results only after resolving an ID.
- Regression checks now cover invalid `speed` prefill options, zero-pair comparisons, null fidelity log-probabilities, and archive-index content.

The project’s offline self-test passed after these changes. Syntax checks passed for all modified JavaScript files.

Sparkbench is a compact Node.js CLI around sparkDash’s Decode, Prefill, and Quality collectors. It has a thin runner, pinned dependency, vendored source record, local mock, and saved JSON results. This assessment records the original findings and the corrections applied afterward. The offline self-test and JavaScript syntax checks pass. Real-engine measurements, dependency audits, and independent upstream provenance verification have not been run. A second review attempt using the configured local model timed out, so findings were checked directly against source.

## High-priority findings

### 1. A speed benchmark can exit successfully with no usable measurements

Both managers append per-level errors and set the job to `completed` when the loop ends. The CLI then checks only the job status and its top-level error. If model discovery succeeds but every generation request fails, an automated run can receive exit 0 with entirely failed rows. A prefill sweep can also complete with every size skipped. [DecodeBench.js](server/collectors/DecodeBench.js#L1198) · [PrefillBench.js](server/collectors/PrefillBench.js#L804) · [PrefillBench.js](server/collectors/PrefillBench.js#L862) · [sparkbench.js](bin/sparkbench.js#L334)

**Proposed fix.** Preserve all rows and distinguish sweep completion from measurement success. Require at least one usable measurement per requested benchmark for exit 0, surface partial failures and skips explicitly, and document the exit policy for mixed results.

### 2. Selecting a model can apply another model’s context limit

The CLI applies `--model` to the model ID, while `fetchModelInfo` always gets context length from the first `/v1/models` entry. With several models, this can skip valid Prefill and Quality long-context rows or attempt sizes that the selected model cannot support. Quality can repeat the first-entry lookup when context is unknown. The CLI also fetches the model list twice during normal startup. [sparkbench.js](bin/sparkbench.js#L267) · [sparkbench.js](bin/sparkbench.js#L667) · [QualityBench.js](server/collectors/QualityBench.js#L126) · [QualityBench.js](server/collectors/QualityBench.js#L1098)

**Proposed fix.** Resolve selection and metadata from one validated list and match the requested ID. Preserve an unknown limit for an explicit alias the server omits, including in the collector fallback. Use the same context checks throughout the CLI and collectors.

### 3. Successful HTTP responses can become invalid benchmark data

The SSE reader ignores `[DONE]` and keeps reading to EOF. It does not recognize error objects in SSE events or require a completion signal before returning success. A stream that closes after an error event or an incomplete reply can become a wrong answer instead of a request error, or contribute partial timing data. A server that sends `[DONE]` and keeps the response open can leave the request waiting for its timeout. The reader also parses each `data:` line separately, so a valid multiline SSE event can be discarded. [LlmStreaming.js](server/collectors/LlmStreaming.js#L634) · [LlmStreaming.js](server/collectors/LlmStreaming.js#L657) · [LlmStreaming.js](server/collectors/LlmStreaming.js#L724) · [QualityBench.js](server/collectors/QualityBench.js#L234)

**Proposed fix.** Parse SSE events as units, surface stream-level errors, and end on the stream sentinel. Accept a documented set of clean terminal markers for supported engines. Classify premature EOF, non-stream responses, and empty generations before scoring or computing rates, while retaining diagnostic details.

### 4. Quality comparisons can report agreement without evidence

An overlapping category with all pairs excluded still gets a row. With zero discordances it receives the verdict `same`, printed as “identical outcomes,” even if zero items were scored in both runs. The pooled result can likewise report a p-value of 1 over zero pairs. The JSON compare path exits successfully on incompatible suite versions, while the text path fails. Separately, a percentile bootstrap over a single agreeing pair yields a zero-width interval, which can mark that sample equivalent within ±2 percentage points. [qualityBench.js](src/shared/qualityBench.js#L393) · [qualityBench.js](src/shared/qualityBench.js#L427) · [qualityBench.js](src/shared/qualityBench.js#L443) · [sparkbench.js](bin/sparkbench.js#L432) · [sparkbench.js](bin/sparkbench.js#L630)

**Proposed fix.** Report zero-pair categories as unscored and omit them from hypothesis testing and Holm adjustment. Give both output formats the same exit semantics. Keep observed agreement descriptive and use an interval appropriate for sparse paired data before claiming equivalence. Show paired percentages and per-run coverage beside the paired delta. Label the overall delta as category-weighted and the pooled McNemar p-value as item-weighted, since those summarize different quantities.

### 5. Incorrect answers can disappear from accuracy if the reply reaches its token limit

The scoring contract says that an answer committed before truncation still counts. The implementation excludes every incorrect row with `finishReason === "length"`, even when the scorer parsed a definite but wrong answer. Correct rows with the same finish reason count. That asymmetry can inflate scored accuracy and remove corresponding pairs from comparisons. [qualityBench.js](src/shared/qualityBench.js#L51) · [QualityBench.js](server/collectors/QualityBench.js#L242) · [qualitySuite.js](server/collectors/qualitySuite.js#L1484)

**Proposed fix.** Persist an explicit answer-present or answer-complete field from each applicable scorer and use it to classify truncation independently of answer correctness. Bump the scoring version and define how historical rows remain comparable.

### 6. State-directory locking has races

The exclusive file create and PID write are separate operations. A contender can see the file before the PID is written, treat it as stale, and unlink it. Two contenders can also both observe a dead owner and one can unlink a newly acquired lock. Read-only commands decide whether to use throwaway checkpoint paths from a single PID check, then instantiate managers that can recover and rewrite state. A writer that starts in between defeats that protection. [sparkbench.js](bin/sparkbench.js#L164) · [sparkbench.js](bin/sparkbench.js#L199) · [QualityBench.js](server/collectors/QualityBench.js#L600)

**Proposed fix.** Use a process-owned lock whose exclusion covers recovery and whose release is handled on process exit. Make history, show, compare, and model listing use side-effect-free readers. Keep recovery exclusive to the writer.

## Other actionable findings

| Priority | Finding | Proposed fix |
| --- | --- | --- |
| Medium | `speed` starts Prefill after Decode returns, even if Decode was cancelled by Ctrl-C. It can also discover bad Prefill options after paying for Decode. [sparkbench.js](bin/sparkbench.js#L277) · [sparkbench.js](bin/sparkbench.js#L675) | Validate both command phases up front. Carry cancellation across phases and emit the available result without launching another benchmark. |
| Medium | The CLI warns when `--out` or archive writing fails, still prints a saved message in text mode, and can exit 0. Managers can also clear active state after a history save failed. This makes successful exit a poor guarantee that a result was persisted. [sparkbench.js](bin/sparkbench.js#L311) · [QualityBench.js](server/collectors/QualityBench.js#L743) · [QualityBench.js](server/collectors/QualityBench.js#L1333) | Check write outcomes, report each failed destination accurately, return a documented failure for an explicitly requested export, and retain recoverable state until final persistence succeeds. |
| Medium | The atomic writer falls back to changing permissions and unlinking the destination on any rename error. If the second rename fails, the previous copy can be lost. This affects checkpoints and `--out`. [atomicWrite.js](server/util/atomicWrite.js#L44) · [atomicWrite.js](server/util/atomicWrite.js#L106) | Use an exclusive same-directory temporary file and atomic replacement. Surface replacement errors while preserving the previous result. |
| Medium | Resume keeps request-error rows and skips them by ID, including rows from the consecutive-error streak that stopped the original run. Fidelity rows are always redone, and a hard kill can lose the latest throttled checkpoint interval. [QualityBench.js](server/collectors/QualityBench.js#L656) · [QualityBench.js](server/collectors/QualityBench.js#L904) · [QualityBench.js](server/collectors/QualityBench.js#L1182) · [README.md](README.md#L55) | Retry failed fetches on resume while retaining scored rows and attempt diagnostics. Document fidelity reruns and checkpoint replay after abrupt termination. |
| Medium | Decode can count a stream as successful with a zero-length timing window. It tests for a first timestamp and more than one output token, so a single SSE delta containing a batched completion can pass with zero tok/s. Without usage, event counts substitute for decode tokens. The README calls aggregate decode the sum of rates, while the implementation uses total tokens over the wave’s first-to-last window. [DecodeBench.js](server/collectors/DecodeBench.js#L563) · [LlmStreaming.js](server/collectors/LlmStreaming.js#L771) · [README.md](README.md#L44) | Require a positive measurement window and make token-count provenance visible. Document aggregate throughput and the effect of chunk batching on timing. |
| Medium | The archive fallback parses whole run files for every lookup and trusts the parsed shape. A JSON-valid malformed entry can break `history`, `show`, or `compare`. The cost of listing history grows with the total volume of archived responses. [sparkbench.js](bin/sparkbench.js#L530) · [sparkbench.js](bin/sparkbench.js#L607) | Validate record shape and ID, warn and skip malformed entries, and list compact summaries. Load full payloads only after resolving an ID. |
| Medium | Fidelity coerces JSON `null` log-probabilities to zero through `Number()`. A missing value expressed as null can therefore contribute zero loss or rank as an especially likely alternative. [qualityFidelity.js](server/collectors/qualityFidelity.js#L95) | Require actual finite numeric log-probabilities and declared token IDs. Reject missing values before scoring. |
| Low | Flags are validated globally rather than by subcommand. A recognized but irrelevant option can be silently ignored, and several options treat an explicitly empty value as absence. [sparkbench.js](bin/sparkbench.js#L21) · [sparkbench.js](bin/sparkbench.js#L574) | Validate command-specific options, values and positional arity before doing any endpoint or state work. |
| Low | The README refers to `basalt-bench-remote.sh`, which is absent from the supplied directory. The raw `bin/sparkbench.js` file also lacks execute bits in this snapshot. [README.md](README.md#L87) · [package.json](package.json#L7) | Link to the maintained companion script or remove the bundled-script implication. Preserve and check the executable mode in release artifacts, and document the Node invocation for unpacked copies. |

## Maintenance and verification priorities

- **CLI and persistence.** The CLI combines argument parsing, network discovery, state initialization, lifecycle control, exporting and formatting in one entry point. Keep the upstream collectors pinned, and establish small boundaries around parsing, model discovery, and history access as those areas are fixed. Preserve the existing JSON fields or explicitly version changes to their meaning.
- **Benchmark interpretation.** TTFT includes network and queueing, prompt sizes are nominal, and fallback token estimates can vary by tokenizer and streaming format. Expose measured, estimated, and unavailable values in both formats. Treat a named quality preset’s headline score as coverage-dependent and show when it rests on only a subset of its categories. [contextFit.js](src/shared/contextFit.js#L1) · [PrefillBench.js](server/collectors/PrefillBench.js#L91) · [QualityBench.js](server/collectors/QualityBench.js#L1043)
- **Tests.** The existing self-test exercises the CLI with authenticated mock traffic, timing bands, two quality categories, combined JSON, argument errors, and history. It derives mock answers from the same suite, uses a single model and one stream shape, and checks history while all runs are still inside the managers’ retention window. That history assertion cannot establish that the archive fallback worked. Startup polling also sits outside the cleanup block. Future coverage should use independent expected answers, multiple models, failed and interrupted streams, zero-pair comparisons, and state recovery and retention. Use ephemeral ports and put mock startup inside the cleanup scope. [selftest.mjs](test/selftest.mjs#L10) · [selftest.mjs](test/selftest.mjs#L35) · [mock-server.mjs](test/mock-server.mjs#L17)
- **Release.** The lockfile and package declare the same Node minimum and dependency version. The provenance manifest and data notices give a useful baseline. An upgrade process should verify vendor integrity, treat local collector changes as explicit patches or upstream fixes, and check a clean packaged install on the minimum supported Node release. The supplied snapshot contains no CI configuration. [package.json](package.json) · [package-lock.json](package-lock.json) · [UPSTREAM.md](UPSTREAM.md) · [Dataset notices](server/collectors/data/NOTICE.md)

Fix measurement success, model selection, streaming response handling, and comparison semantics first. Make state recovery and output persistence reliable before depending on unattended multi-hour runs.
