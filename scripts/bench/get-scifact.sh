#!/bin/bash
# Download BEIR SciFact (public, ~2.7 MB) into <dir>/scifact and check its SHA-256.
# Usage: scripts/bench/get-scifact.sh <dir>
set -euo pipefail
DIR=${1:?usage: get-scifact.sh <dir>}
URL=https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip
SHA=536e14446a0ba56ed1398ab1055f39fe852686ecad24a6306c80c490fa8e0165
mkdir -p "$DIR"
curl -fsSL -o "$DIR/scifact.zip" "$URL"
echo "$SHA  $DIR/scifact.zip" | sha256sum -c -
unzip -q -o "$DIR/scifact.zip" -d "$DIR"
echo "SciFact ready in $DIR/scifact"
