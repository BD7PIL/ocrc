#!/usr/bin/env bash
#
# remote-node-pty-glibc217.sh — make the remote openchamber terminal work on
# glibc 2.17 hosts.
#
# Background: openchamber's terminal uses the node-pty native module; the
# official prebuild requires GLIBC_2.28 and GLIBCXX_3.4.21+. On RHEL/CentOS 7
# (glibc 2.17, GLIBCXX 3.4.19) dlopen fails and the panel terminal cannot
# start (everything else is unaffected; node-pty is lazy-loaded).
#
# Method (same recipe as scripts/build-pty-legacy-local.sh): on the remote
# host, rebuild node-pty against the host glibc with an installed devtoolset,
# statically linking -static-libstdc++/-static-libgcc, and replace
# <node-pty>/prebuilds/linux-x64/pty.node; the original file is kept as
# .official-glibc228.bak. System libraries are untouched, no RPMs are
# installed, openchamber sources are unchanged; the node-pty version comes
# from the package already deployed on the host, so re-running this script
# after an openchamber upgrade is enough.
#
# Usage:
#   scripts/remote-node-pty-glibc217.sh <ssh-target> [--app-version 2.3.3]
#   scripts/remote-node-pty-glibc217.sh <ssh-target> --verify
#   scripts/remote-node-pty-glibc217.sh <ssh-target> --rollback
#
# <ssh-target> looks like user@192.0.2.10 and must already have key-based
# login configured.
# Prerequisites (remote host): one of devtoolset-9/10/11/12, rh-python38 (or
# python3 >= 3.8), binutils (objdump).
# Note: changing the openchamber version (ocrc remote apply) replaces the
# whole app tree; the patch must be re-applied.
set -euo pipefail

usage() {
  sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

TARGET=""
APP_VERSION=""
MODE="apply"
while [ $# -gt 0 ]; do
  case "$1" in
    --app-version) APP_VERSION="${2:-}"; shift 2 ;;
    --verify) MODE="verify"; shift ;;
    --rollback) MODE="rollback"; shift ;;
    -h|--help) usage 0 ;;
    -*) echo "unknown arg: $1" >&2; usage 1 ;;
    *) TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || usage 1

echo "target: $TARGET  mode: $MODE${APP_VERSION:+  app-version: $APP_VERSION}"

ssh -o BatchMode=yes -o ConnectTimeout=10 "$TARGET" \
  "OCRC_PTY_MODE=$(printf %q "$MODE") OCRC_PTY_APP_VERSION=$(printf %q "$APP_VERSION") bash -s" <<'REMOTE'
set -euo pipefail
MODE="${OCRC_PTY_MODE:-apply}"
APP_VERSION="${OCRC_PTY_APP_VERSION:-}"

REMOTE_ROOT="$HOME/.ocrc/remote"
RUNTIME="$(ls -dt "$REMOTE_ROOT"/runtime/node-* 2>/dev/null | head -1 || true)"
[ -n "$RUNTIME" ] && [ -x "$RUNTIME/bin/node" ] || { echo "remote Node runtime not found ($REMOTE_ROOT/runtime/node-*)" >&2; exit 1; }

if [ -n "$APP_VERSION" ]; then
  APP_DIR="$REMOTE_ROOT/openchamber/$APP_VERSION"
else
  APP_DIR="$(ls -dt "$REMOTE_ROOT"/openchamber/*/ 2>/dev/null | grep -v '\.ocrc-bak' | head -1 || true)"
  APP_DIR="${APP_DIR%/}"
fi
[ -n "$APP_DIR" ] && [ -d "$APP_DIR" ] || { echo "app tree not found ($REMOTE_ROOT/openchamber/<version>)" >&2; exit 1; }

WEB="$APP_DIR/lib/node_modules/@openchamber/web"
# npm's layout is not guaranteed: a global-style install nests deps inside the
# package, `npm ci` hoists them beside it. Look in both places.
MODS=""
for d in "$WEB/node_modules" "$APP_DIR/lib/node_modules"; do
  if [ -d "$d/node-pty" ] && [ -d "$d/node-addon-api" ]; then MODS="$d"; break; fi
done
[ -n "$MODS" ] || { echo "node-pty/node-addon-api not found ($WEB/node_modules or $APP_DIR/lib/node_modules)" >&2; exit 1; }
PKG="$MODS/node-pty"
TARGET_NODE="$PKG/prebuilds/linux-x64/pty.node"
BAK="$TARGET_NODE.official-glibc228.bak"
NPTY_VERSION="$("$RUNTIME/bin/node" -p "require('$PKG/package.json').version")"
echo "  runtime $("$RUNTIME/bin/node" -v)  app $(basename "$APP_DIR")  node-pty $NPTY_VERSION"
echo "  target $TARGET_NODE"

check_symbols() {
  local f="$1" ceil refs
  [ -f "$f" ] || { echo "  missing file: $f" >&2; return 1; }
  ceil="$(objdump -T "$f" | grep -oE 'GLIBC_2\.[0-9]+(\.[0-9]+)?' | sort -Vu | tail -1)"
  refs="$(objdump -T "$f" | grep -cE 'GLIBCXX_|CXXABI_' || true)"
  echo "  symbol ceiling $ceil; GLIBCXX/CXXABI refs $refs"
  [ "$(printf '%s\n' GLIBC_2.17 "$ceil" | sort -V | tail -1)" = "GLIBC_2.17" ] || { echo "  exceeds the glibc 2.17 ceiling" >&2; return 1; }
  [ "$refs" = "0" ] || { echo "  still references libstdc++ dynamically" >&2; return 1; }
}

functional_test() {
  echo "  functional test: spawn a PTY and run a command"
  ( cd "$PKG" && "$RUNTIME/bin/node" -e '
    const pty = require("node-pty");
    const t = pty.spawn("/bin/bash", ["-lc", "echo PTY_OK; tty"], { name: "xterm-color", cols: 100, rows: 30, cwd: process.env.HOME, env: process.env });
    let out = "";
    t.onData((d) => { out += d; });
    t.onExit((e) => { process.stdout.write(out); process.exit(e.exitCode === 0 && out.includes("PTY_OK") ? 0 : 1); });
    setTimeout(() => { console.error("PTY timeout", JSON.stringify(out)); process.exit(2); }, 8000);
  ' )
}

case "$MODE" in
  verify)
    echo "[verify] checking the installed pty.node"
    check_symbols "$TARGET_NODE"
    functional_test
    echo "OK: terminal usable"
    ;;
  rollback)
    if [ -f "$BAK" ]; then
      install -m 0644 "$BAK" "$TARGET_NODE"
      rm -f "$BAK"
      echo "OK: official prebuild restored (the terminal will break again on glibc 2.17)"
    else
      echo "no backup to restore ($BAK does not exist)"
    fi
    ;;
  apply)
    DEVTOOLSET=""
    for v in 12 11 10 9; do
      if [ -x "/opt/rh/devtoolset-$v/root/usr/bin/g++" ]; then DEVTOOLSET="$v"; break; fi
    done
    [ -n "$DEVTOOLSET" ] || { echo "no devtoolset-9/10/11/12 found" >&2; exit 1; }
    PYTHON="/opt/rh/rh-python38/root/usr/bin/python3"
    [ -x "$PYTHON" ] || PYTHON="$(command -v python3 || true)"
    [ -n "$PYTHON" ] || { echo "no python3 found" >&2; exit 1; }
    NODE_GYP="$RUNTIME/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js"
    [ -f "$NODE_GYP" ] || { echo "node-gyp not found ($NODE_GYP)" >&2; exit 1; }

    WORK="$REMOTE_ROOT/build/node-pty-$NPTY_VERSION-$(date +%Y%m%d%H%M%S)"
    mkdir -p "$WORK/node_modules"
    cp -r "$PKG" "$WORK/node-pty"
    rm -rf "$WORK/node-pty/build" "$WORK/node-pty/prebuilds"
    cp -r "$MODS/node-addon-api" "$WORK/node_modules/node-addon-api"

    echo "[apply] building node-pty@$NPTY_VERSION with devtoolset-$DEVTOOLSET + $(basename "$PYTHON")"
    (
      cd "$WORK/node-pty"
      export PATH="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin:$RUNTIME/bin:$PATH"
      export CC="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin/gcc"
      export CXX="/opt/rh/devtoolset-$DEVTOOLSET/root/usr/bin/g++"
      export CXXFLAGS="-static-libstdc++ -static-libgcc -std=c++17"
      export LDFLAGS="-static-libstdc++ -static-libgcc"
      "$RUNTIME/bin/node" "$NODE_GYP" rebuild --nodedir="$RUNTIME" --python="$PYTHON" > "$WORK/build.log" 2>&1 \
        || { tail -30 "$WORK/build.log" >&2; exit 1; }
    )
    BUILT="$WORK/node-pty/build/Release/pty.node"
    [ -f "$BUILT" ] || { echo "build produced no pty.node" >&2; exit 1; }

    [ -f "$BAK" ] || cp -p "$TARGET_NODE" "$BAK"
    install -m 0755 "$BUILT" "$TARGET_NODE"
    echo "[apply] replaced (original backed up as $(basename "$BAK"))"
    check_symbols "$TARGET_NODE"
    functional_test
    echo "OK: terminal fixed. Re-run with --verify to check; --rollback to restore (re-apply after an openchamber version change)."
    ;;
  *)
    echo "unknown mode: $MODE" >&2; exit 1 ;;
esac
REMOTE
