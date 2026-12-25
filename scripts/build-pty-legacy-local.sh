#!/usr/bin/env bash
#
# build-pty-legacy-local.sh — rebuild node-pty against the host's glibc on a
# Linux build host (CI container / EL7 target). This is the local counterpart of
# `remote-node-pty-glibc217.sh`: same recipe, no ssh.
#
# Usage:
#   scripts/build-pty-legacy-local.sh --tree <app-tree> --node-dir <node-prefix> --out <pty.node>
#
# <app-tree>   the npm prefix that contains lib/node_modules/@openchamber/web
# <node-prefix> a Node install with include/node + npm's bundled node-gyp
#              (e.g. the glibc-217 runtime we ship)
#
# --work <dir>  build scratch dir (default: mktemp -d). Pass a fixed path when
#               the result must be byte-reproducible: the compiler bakes the
#               build path into the binary, so a random temp dir yields a
#               different pty.node for the same source.
#
# Requires: devtoolset-9/10/11/12 (or a C++17 compiler), python3 >= 3.8,
# make, binutils. Does not touch system libraries; the output links
# libstdc++/libgcc statically and stays within glibc 2.17 symbols.
set -euo pipefail

TREE=""; NODE_DIR=""; OUT=""; WORK_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tree) TREE="${2:-}"; shift 2 ;;
    --node-dir) NODE_DIR="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --work) WORK_ARG="${2:-}"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done
[ -n "$TREE" ] && [ -n "$NODE_DIR" ] && [ -n "$OUT" ] || { echo "usage: $0 --tree TREE --node-dir NODE --out FILE" >&2; exit 1; }
[ -x "$NODE_DIR/bin/node" ] || { echo "node not found: $NODE_DIR/bin/node" >&2; exit 1; }

APP="$TREE/lib/node_modules/@openchamber/web"
# npm's layout is not guaranteed. Two published shapes so far:
#   2.11.x  node-pty was a plain dep → hoisted beside the app
#           ($TREE/lib/node_modules/{node-pty,node-addon-api}).
#   2.12.0  node-pty moved into the app's bundleDependencies → the published
#           tarball ships it INSIDE @openchamber/web/node_modules, and the
#           bundle packs transitive deps nested per-package, so its
#           node-addon-api lives at node-pty/node_modules/node-addon-api
#           (the 2.12.0 pack-legacy CI failure run 51779096953: the old
#           same-dir search saw neither location).
# Find them independently — node-pty wherever it lives, node-addon-api beside
# it OR nested under the bundled node-pty. Both resolve for require() from the
# app either way; the legacy rebuild only needs the headers on its module path.
PKG=""
for d in "$APP/node_modules/node-pty" "$TREE/lib/node_modules/node-pty"; do
  if [ -d "$d" ]; then PKG="$d"; break; fi
done
[ -n "$PKG" ] || { echo "node-pty not found under $APP/node_modules or $TREE/lib/node_modules" >&2; exit 1; }
ADDON=""
for d in "$APP/node_modules/node-addon-api" "$TREE/lib/node_modules/node-addon-api" "$PKG/node_modules/node-addon-api"; do
  if [ -d "$d" ]; then ADDON="$d"; break; fi
done
[ -n "$ADDON" ] || { echo "node-addon-api not found under $APP/node_modules, $TREE/lib/node_modules or $PKG/node_modules" >&2; exit 1; }

DEVTOOLSET=""
for v in 12 11 10 9; do
  if [ -x "/opt/rh/devtoolset-$v/root/usr/bin/g++" ]; then DEVTOOLSET="$v"; break; fi
done
[ -n "$DEVTOOLSET" ] || { echo "no devtoolset found (need C++17)" >&2; exit 1; }
PYTHON=""
for p in /opt/rh/rh-python38/root/usr/bin/python3 /opt/rh/rh-python38/root/usr/bin/python3.8 /opt/python/cp38-cp38/bin/python3; do
  [ -x "$p" ] && { PYTHON="$p"; break; }
done
[ -n "$PYTHON" ] || PYTHON="$(command -v python3 || true)"
[ -n "$PYTHON" ] || { echo "no python3" >&2; exit 1; }

WORK=""
if [ -n "$WORK_ARG" ]; then
  WORK="$WORK_ARG"
  rm -rf "$WORK"
  mkdir -p "$WORK"
  trap 'rm -rf "$WORK"' EXIT
else
  WORK="$(mktemp -d)"
  trap 'rm -rf "$WORK"' EXIT
fi
mkdir -p "$WORK/node_modules"
cp -r "$PKG" "$WORK/node-pty"
rm -rf "$WORK/node-pty/build" "$WORK/node-pty/prebuilds"
cp -r "$ADDON" "$WORK/node_modules/node-addon-api"

echo "[pty] devtoolset-$DEVTOOLSET + $("$PYTHON" -V 2>&1) + $("$NODE_DIR/bin/node" -v)"
cd "$WORK/node-pty"
export PATH="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin:$NODE_DIR/bin:$PATH"
export CC="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin/gcc"
export CXX="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin/g++"
export CXXFLAGS="-static-libstdc++ -static-libgcc -std=c++17"
export LDFLAGS="-static-libstdc++ -static-libgcc"
"$NODE_DIR/bin/node" "$NODE_DIR/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild \
  --nodedir="$NODE_DIR" --python="$PYTHON" > "$WORK/build.log" 2>&1 \
  || { tail -40 "$WORK/build.log" >&2; exit 1; }

BUILT="$WORK/node-pty/build/Release/pty.node"
[ -f "$BUILT" ] || { echo "node-gyp produced no pty.node" >&2; exit 1; }
install -m 0755 "$BUILT" "$OUT"

CEIL="$(objdump -T "$OUT" | grep -oE 'GLIBC_2\.[0-9]+(\.[0-9]+)?' | sort -Vu | tail -1)"
REFS="$(objdump -T "$OUT" | grep -cE 'GLIBCXX_|CXXABI_' || true)"
echo "[pty] GLIBC ceiling $CEIL; GLIBCXX/CXXABI refs $REFS"
[ "$(printf '%s\n' GLIBC_2.17 "$CEIL" | sort -V | tail -1)" = "GLIBC_2.17" ] || { echo "exceeds glibc 2.17" >&2; exit 1; }
[ "$REFS" = "0" ] || { echo "still references libstdc++ dynamically" >&2; exit 1; }
"$NODE_DIR/bin/node" -e "require(process.argv[1]); console.log('[pty] loads OK')" "$OUT"
echo "$OUT"
