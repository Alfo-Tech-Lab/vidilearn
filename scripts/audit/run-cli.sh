#!/bin/bash
# Usage: scripts/audit/run-cli.sh <empty work dir>
# Runs every vidilearn CLI command with a timeout against an isolated VIDILEARN_HOME and records
# exit code and wall time in <dir>/results.tsv and each output in <dir>/out/<name>.txt.
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd); P=$(mkdir -p "$1" && cd "$1" && pwd); BIN=$REPO/bin/vidilearn.js
mkdir -p $P/fx && cp $REPO/docs/audit/phase0/fixtures/*.md $P/fx/
export VIDILEARN_HOME=$P/vh VIDILEARN_MODEL_CACHE=${VIDILEARN_MODEL_CACHE:-$HOME/.cache/vidilearn/models} VIDILEARN_TELEMETRY=0 NO_COLOR=1 FORCE_COLOR=0 VIDILEARN_ALLOWED_ROOTS=$P
mkdir -p $P/out $P/work; cd $P/work
YT=https://www.youtube.com/watch?v=jNQXAC9IVRw
WEB=https://example.com/
run(){ name=$1; shift; t0=$(date +%s.%N); timeout ${TO:-90} node $BIN "$@" </dev/null > $P/out/$name.txt 2>&1; ec=$?; t1=$(date +%s.%N); printf "%s\t%s\t%.1f\n" "$name" "$ec" "$(echo "$t1-$t0"|bc)" >> $P/results.tsv; }
: > $P/results.tsv
run ingest_dir ingest $P/fx
run ingest_web ingest $WEB
run ingest_yt ingest $YT
run search search "how does reciprocal rank fusion work" --limit 3
run search_hybrid search "cross encoder relevance" --hybrid --limit 3
run search_json search "BM25" --json --limit 2
run ask ask "What is k in reciprocal rank fusion?"
run graph graph
run template template rag
run clips clips $YT
run summarize summarize $P/fx/rrf.md
run study study $P/fx/rerank.md
run fuse fuse "ranking"
run metrics metrics
run doctor doctor
run audit audit
run validate validate
run evaluate evaluate
run inspect inspect
run trace trace 1
run extract extract $WEB
run article article $WEB
run metadata metadata $WEB
run transcript transcript $YT
run subtitles subtitles $YT
run rag_test rag-test
run benchmark benchmark --ci
TO=40 run live_test live-test $YT
TO=40 run live live $YT
TO=60 run research research "sqlite fts5" 
TO=30 run watch watch https://www.youtube.com/@YouTube
TO=60 run dataset dataset https://www.youtube.com/@YouTube
TO=60 run stress stress
TO=15 run tui tui
mkdir -p $P/cases; echo '[]' > $P/cases/empty.json
run test_suite test-suite $P/cases
