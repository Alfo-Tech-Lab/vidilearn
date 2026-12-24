#!/bin/bash
# Clean-install proof: npm ci in a copy of the repo, and the packed tarball installed locally and
# globally, each followed by a real ingest and search. Every case uses a new folder and an empty
# npm cache.
#   scripts/audit/install-proof.sh <node bin dir> <empty work dir> [--suite]
# --suite also runs the full test suite in the npm ci copy.
# Models are read from VIDILEARN_MODEL_CACHE (not part of the npm install).
set -u
NODEBIN=$(cd "$1" && pwd); W=$(mkdir -p "$2" && cd "$2" && pwd); SUITE=${3:-}
REPO=$(cd "$(dirname "$0")/../.." && pwd)
export PATH=$NODEBIN:$PATH NO_COLOR=1 FORCE_COLOR=0 VIDILEARN_TELEMETRY=0
NPM_MAJOR=$(npm -v | cut -d. -f1)
FX=$W/fixtures; mkdir -p $FX && cp $REPO/docs/audit/phase0/fixtures/*.md $FX/
SUMMARY=$W/summary.tsv; : > $SUMMARY
echo "node $(node -v) | npm $(npm -v) | commit $(git -C $REPO rev-parse --short HEAD)" | tee $W/versions.txt

step(){ # name, command...
  local name=$1; shift
  echo "### $name: $*" >> $W/log.txt
  ( "$@" ) >> $W/log.txt 2>&1; local ec=$?
  printf "%s\t%s\n" "$name" "$ec" | tee -a $SUMMARY
  return $ec
}
realuse(){ # label, vidilearn command...
  local label=$1; shift
  local home=$W/home_$label
  step "$label: ingest" env VIDILEARN_HOME=$home VIDILEARN_ALLOWED_ROOTS=$FX "$@" ingest $FX
  ( env VIDILEARN_HOME=$home "$@" search "how does reciprocal rank fusion work" --limit 3 ) > $W/search_$label.txt 2>&1
  local ec=$?
  if [ $ec -eq 0 ] && grep -q "rrf" $W/search_$label.txt; then ec=0; else ec=1; fi
  printf "%s\t%s\n" "$label: search (top results include rrf.md)" "$ec" | tee -a $SUMMARY
}

# --- A. npm ci in a clean copy of the repo (committed HEAD) ---
A=$W/A_repo; mkdir -p $A && git -C $REPO archive HEAD | tar -x -C $A
step "A: npm ci" env npm_config_cache=$W/cache_A npm ci --prefix $A --no-audit --no-fund
realuse A node $A/bin/vidilearn.js
if [ "$SUITE" = "--suite" ]; then
  ( cd $A && env npm_config_cache=$W/cache_A npm test ) > $W/suite.txt 2>&1
  printf "%s\t%s\n" "A: full test suite" "$?" | tee -a $SUMMARY
fi

# --- packed tarball (from the clean copy) ---
( cd $A && env npm_config_cache=$W/cache_pack npm pack --pack-destination $W ) >> $W/log.txt 2>&1
TGZ=$(ls $W/vidilearn-*.tgz)

# --- B. local install in a new project, as the README says for this npm ---
B=$W/B_local; mkdir -p $B
step "B: npm init" sh -c "cd $B && npm init -y"
step "B: npm install <tgz>" sh -c "cd $B && npm_config_cache=$W/cache_B npm install $TGZ --no-audit --no-fund"
if [ "$NPM_MAJOR" -ge 11 ]; then
  step "B: approve + rebuild better-sqlite3 (README)" sh -c "cd $B && npm_config_cache=$W/cache_B npm install-scripts approve better-sqlite3 && npm_config_cache=$W/cache_B npm rebuild better-sqlite3"
fi
realuse B $B/node_modules/.bin/vidilearn

# --- C. global install into a scratch prefix, with the README command ---
C=$W/C_global
step "C: npm install -g --allow-scripts=better-sqlite3 <tgz>" env npm_config_cache=$W/cache_C npm install -g --prefix $C --allow-scripts=better-sqlite3 $TGZ --no-audit --no-fund
realuse C $C/bin/vidilearn

echo "--- summary ($W/summary.tsv)"; cat $SUMMARY
