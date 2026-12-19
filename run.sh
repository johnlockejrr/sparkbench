#!/usr/bin/env bash
# run.sh — a repeatable sparkbench suite with settings pinned for a predictable, fair comparison.
#
#   ./run.sh --model NAME --api http://HOST:PORT (--api-key-file FILE | --no-key) [options]
#
# Order: preflight -> warm-up -> decode (3 prompt types + thinking, repeated) -> prefill -> quality,
# with a cool-down between steps. Everything lands in one results folder with a summary.md.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$HERE" || exit 1

usage() {
  cat <<'USAGE'
usage: ./run.sh --model NAME --api URL (--api-key-file FILE | --api-key KEY | --no-key) [options]

required
  --model NAME            model id to benchmark (must already be loaded on the server)
  --api URL               server base URL, e.g. http://192.168.1.227:8080   (or env API)
  API key, one of:        --api-key-file FILE   (best: 600-permission file)
                          env SPARKBENCH_API_KEY
                          --api-key KEY         (visible in `ps`; avoid)
                          --no-key              the server needs no key

what runs (defaults chosen so runs are comparable between models)
  --repeats N             decode repeats, medians reported            (default 3)
  --concurrency 1,2,4     decode concurrency levels                   (default 1,2,4)
  --temperature X         decode temperature; 0 = deterministic       (default 0)
  --prefill-sizes LIST    prefill context sizes                       (default 4k,16k,64k,128k)
  --quality-concurrency N quality parallel requests, 1-16             (default 4)
  --quality-categories L  replace the quality set                     (default: default preset + math500,tokenizer)
  --no-extras             quality: plain default preset only
  --noise-floor           quality: repeat to measure run-to-run noise (about doubles the time)
  --skip LIST             any of decode,prefill,quality
  --no-thinking-run       skip the thinking-on decode run
  --no-warmup             skip the warm-up request
  --cooldown SEC          pause between steps                         (default 10)
  --quick                 smoke test: 1 repeat, small sweeps, 3 quality categories
  --label TEXT            label stored with the runs                  (default: model name)
  --out-dir DIR           results folder (default runs/<model>/<timestamp>, with runs/<model>/latest -> newest)
  --state-dir DIR         sparkbench history dir (default ~/.sparkbench; needed for `compare`)
  -h, --help
USAGE
}
die_usage() { echo "run.sh: $*" >&2; echo "see ./run.sh --help" >&2; exit 2; }
need() { [ "$2" -ge 2 ] || die_usage "$1 needs a value"; }

MODEL=${MODEL:-}; API=${API:-}; KEYFILE=""; KEY=""; NOKEY=0
REPEATS=3; CONC="1,2,4"; TEMP=0; PSIZES="4k,16k,64k,128k"; QCONC=4; QCATS=""; EXTRAS=1; NOISE=0
SKIP=""; THINKRUN=1; WARMUP=1; COOLDOWN=10; QUICK=0; LABEL=""; OUT=""; STATE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --model) need "$1" $#; MODEL=$2; shift 2;;
    --api) need "$1" $#; API=$2; shift 2;;
    --api-key-file) need "$1" $#; KEYFILE=$2; shift 2;;
    --api-key) need "$1" $#; KEY=$2; shift 2;;
    --no-key) NOKEY=1; shift;;
    --repeats) need "$1" $#; REPEATS=$2; shift 2;;
    --concurrency) need "$1" $#; CONC=$2; shift 2;;
    --temperature) need "$1" $#; TEMP=$2; shift 2;;
    --prefill-sizes) need "$1" $#; PSIZES=$2; shift 2;;
    --quality-concurrency) need "$1" $#; QCONC=$2; shift 2;;
    --quality-categories) need "$1" $#; QCATS=$2; shift 2;;
    --no-extras) EXTRAS=0; shift;;
    --noise-floor) NOISE=1; shift;;
    --skip) need "$1" $#; SKIP=$2; shift 2;;
    --no-thinking-run) THINKRUN=0; shift;;
    --no-warmup) WARMUP=0; shift;;
    --cooldown) need "$1" $#; COOLDOWN=$2; shift 2;;
    --quick) QUICK=1; shift;;
    --label) need "$1" $#; LABEL=$2; shift 2;;
    --out-dir) need "$1" $#; OUT=$2; shift 2;;
    --state-dir) need "$1" $#; STATE=$2; shift 2;;
    -h|--help) usage; exit 0;;
    *) die_usage "unknown argument: $1";;
  esac
done

# ---- required arguments -------------------------------------------------------------------
[ -n "$MODEL" ] || die_usage "--model is required"
[ -n "$API" ] || die_usage "--api is required"
KEYARGS=()
if [ -n "$KEYFILE" ]; then
  [ -r "$KEYFILE" ] || die_usage "cannot read --api-key-file $KEYFILE"
  KEYARGS=(--api-key-file "$KEYFILE")
elif [ -n "$KEY" ]; then
  echo "run.sh: warning: --api-key is visible in the process list; prefer --api-key-file or SPARKBENCH_API_KEY" >&2
  export SPARKBENCH_API_KEY=$KEY
elif [ -n "${SPARKBENCH_API_KEY:-}" ]; then
  export SPARKBENCH_API_KEY
elif [ "$NOKEY" -eq 1 ]; then
  :
else
  die_usage "an API key is required: --api-key-file FILE, env SPARKBENCH_API_KEY, or --no-key if the server has none"
fi
[[ "$REPEATS" =~ ^[1-9][0-9]*$ ]] || die_usage "--repeats must be a positive integer"
[[ "$CONC" =~ ^[0-9]+(,[0-9]+)*$ ]] || die_usage "--concurrency must look like 1,2,4"
[[ "$TEMP" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die_usage "--temperature must be a number"
[[ "$QCONC" =~ ^[0-9]+$ ]] || die_usage "--quality-concurrency must be an integer"
[[ "$COOLDOWN" =~ ^[0-9]+$ ]] || die_usage "--cooldown must be whole seconds"
for s in ${SKIP//,/ }; do case "$s" in decode|prefill|quality) ;; *) die_usage "--skip: unknown step '$s'";; esac; done
skipped() { case ",$SKIP," in *",$1,"*) return 0;; esac; return 1; }
command -v node >/dev/null || die_usage "node is not installed"

if [ "$QUICK" -eq 1 ]; then
  REPEATS=1; CONC="1,2"; PSIZES="4k,16k"; COOLDOWN=2
  [ -n "$QCATS" ] || QCATS="gsm8k,mmlupro,tokenizer"
fi
[ -n "$LABEL" ] || LABEL=$MODEL
STAMP=$(date +%Y%m%d-%H%M%S)
MODELDIR=$(printf '%s' "$MODEL" | tr -c 'A-Za-z0-9._-' '_')
if [ -z "$OUT" ]; then
  mkdir -p "$HERE/runs" || exit 1
  # Results never reach git: runs/ ignores itself (no edit to the project's .gitignore needed).
  [ -e "$HERE/runs/.gitignore" ] || printf '*\n' > "$HERE/runs/.gitignore"
  OUT="$HERE/runs/$MODELDIR/$STAMP"
fi
mkdir -p "$OUT" || exit 1

SB=(node "$HERE/bin/sparkbench.js")
COMMON=(--url "$API" --model "$MODEL")
[ ${#KEYARGS[@]} -gt 0 ] && COMMON+=("${KEYARGS[@]}")
[ -n "$STATE" ] && COMMON+=(--state-dir "$STATE")

# ---- preflight: server reachable, key accepted, model listed -------------------------------
echo "== preflight"
if ! "${SB[@]}" models --url "$API" ${KEYARGS[@]+"${KEYARGS[@]}"} --json > "$OUT/models.json" 2> "$OUT/preflight.err"; then
  cat "$OUT/preflight.err" >&2; echo "run.sh: preflight failed (see above)" >&2; exit 1
fi
if ! node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1]));process.exit(d.some(m=>m.id===process.argv[2])?0:1)' "$OUT/models.json" "$MODEL"; then
  echo "run.sh: warning: '$MODEL' is not in /v1/models (lazy-loading servers may still serve it); listed: $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).map(m=>m.id).join(", "))' "$OUT/models.json")" >&2
fi

COMMIT=$(git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo unknown)
git -C "$HERE" diff --quiet 2>/dev/null || COMMIT="$COMMIT+dirty"
node -e 'const [out,model,api,commit,temp,repeats,conc,psizes,qconc]=process.argv.slice(1);require("fs").writeFileSync(out+"/meta.json",JSON.stringify({model,api,sparkbenchCommit:commit,temperature:Number(temp),repeats:Number(repeats),decodeConcurrency:conc,prefillSizes:psizes,qualityConcurrency:Number(qconc),node:process.version,platform:process.platform+" "+require("os").release(),startedAt:new Date().toISOString()},null,2))' \
  "$OUT" "$MODEL" "$API" "$COMMIT" "$TEMP" "$REPEATS" "$CONC" "$PSIZES" "$QCONC"

# ---- running steps ---------------------------------------------------------------------------
aborted=0; fail=0
trap 'aborted=1; echo; echo "run.sh: interrupt received, stopping after the current step cancels"' INT TERM
step() {   # step <name> <sparkbench args...>
  [ "$aborted" -eq 1 ] && return
  local name=$1; shift
  echo; echo "== $name  ($(date +%H:%M:%S))"
  local rc
  if [ -t 2 ]; then
    # keep stderr on the terminal so the live progress board/bar works (it needs a TTY);
    # only the result tables (stdout) go to the log. The JSON in --out is complete either way.
    "${SB[@]}" "$@" "${COMMON[@]}" --out "$OUT/$name.json" > >(tee "$OUT/$name.log")
    rc=$?
    wait 2>/dev/null || true
  else
    "${SB[@]}" "$@" "${COMMON[@]}" --out "$OUT/$name.json" 2>&1 | tee "$OUT/$name.log"
    rc=${PIPESTATUS[0]}
  fi
  if [ "$rc" -ne 0 ] && [ "$aborted" -eq 0 ]; then echo "FAILED($rc): $name" | tee -a "$OUT/failures.txt"; fail=1; fi
  [ "$aborted" -eq 0 ] && [ "$COOLDOWN" -gt 0 ] && sleep "$COOLDOWN"
  return 0
}

if [ "$WARMUP" -eq 1 ]; then
  # Discarded: the first request after a load often pays for graph capture, kernel compilation or caches.
  # It is archived in the history under the label 'warmup'.
  step warmup decode --concurrency 1 --max-tokens 64 --thinking off --temperature "$TEMP" --label warmup --quiet
  rm -f "$OUT/warmup.json" "$OUT/warmup.log"
fi

if ! skipped decode; then
  for r in $(seq 1 "$REPEATS"); do
    for ty in structured prose code; do
      step "decode-$ty-r$r" decode --concurrency "$CONC" --type "$ty" --thinking off --max-tokens 400 --temperature "$TEMP" --label "$LABEL"
    done
    [ "$THINKRUN" -eq 1 ] && step "decode-prose-thinking-r$r" decode --concurrency "$CONC" --type prose --thinking on --max-tokens 1024 --temperature "$TEMP" --label "$LABEL"
  done
fi

skipped prefill || step prefill prefill --sizes "$PSIZES"

if ! skipped quality; then
  QARGS=(quality --label "$LABEL" --concurrency "$QCONC")
  if [ -n "$QCATS" ]; then QARGS+=(--categories "$QCATS")
  elif [ "$EXTRAS" -eq 1 ]; then QARGS+=(--preset default --add math500,tokenizer)
  else QARGS+=(--preset default); fi
  [ "$NOISE" -eq 1 ] && QARGS+=(--noise-floor)
  step quality "${QARGS[@]}"
fi

# runs/<model>/latest -> the newest run of this model (only for the default layout)
if [ "$OUT" = "$HERE/runs/$MODELDIR/$STAMP" ]; then ln -sfn "$STAMP" "$HERE/runs/$MODELDIR/latest" 2>/dev/null || true; fi

echo; echo "== summary"
node "$HERE/scripts/summarize.mjs" "$OUT"
echo
echo "results: $OUT$([ "$fail" -ne 0 ] && echo '   (some steps FAILED, see failures.txt)')$([ "$aborted" -eq 1 ] && echo '   (interrupted)')"
[ "$aborted" -eq 1 ] && exit 130
exit "$fail"
