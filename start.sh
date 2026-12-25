#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ -f app/bundle.json ]; then cd app; fi
if command -v node >/dev/null && node -e "process.exit(Number(process.versions.node.split('.')[0]) > 22 || (Number(process.versions.node.split('.')[0]) === 22 && Number(process.versions.node.split('.')[1]) >= 13) ? 0 : 1)" 2>/dev/null; then
  exec node scripts/launch.mjs "$@"
fi

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo '请使用 64 位 Windows、macOS 或 Linux。' >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo '需要 64 位 x64 或 ARM64 处理器。' >&2; exit 1 ;;
esac
case "$os-$arch" in
  darwin-x64) expected=e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32 ;;
  darwin-arm64) expected=61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515 ;;
  linux-x64) expected=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd ;;
  linux-arm64) expected=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5 ;;
esac

dist="node-v26.15.1-$os-$arch"
bin=".runtime/$dist/bin/node"
mkdir -p .runtime
if [ ! -x "$bin" ]; then
  lock=.runtime/node-install
  if ! mkdir "$lock" 2>/dev/null; then
    if [ ! -f "$lock/pid" ] || kill -0 "$(cat "$lock/pid")" 2>/dev/null; then
      echo '观赛台已在另一个窗口安装中。'
      exit 0
    fi
    rm "$lock/pid"
    rmdir "$lock"
    mkdir "$lock"
  fi
  echo "$$" > "$lock/pid"
  stage="$(mktemp -d .runtime/node-stage.XXXXXX)"
  cleanup() {
    if [ -f "$lock/pid" ] && [ "$(cat "$lock/pid")" = "$$" ]; then
      rm "$lock/pid"
      rmdir "$lock"
    fi
    if [ -f "$stage/archive" ]; then rm "$stage/archive"; fi
    rmdir "$stage" 2>/dev/null || true
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  echo '首次启动，正在下载 Node.js…'
  curl -fL --proto '=https' --retry 2 --connect-timeout 25 --max-time 600 \
    "https://nodejs.org/dist/v26.15.1/$dist.tar.gz" -o "$stage/archive"
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$stage/archive" | awk '{print $1}')
  else
    actual=$(shasum -a 256 "$stage/archive" | awk '{print $1}')
  fi
  if [ "$expected" != "$actual" ]; then
    echo '下载校验失败，请检查网络后重试。' >&2
    exit 1
  fi
  tar -xzf "$stage/archive" -C "$stage"
  "$stage/$dist/bin/node" --version
  mv "$stage/$dist" ".runtime/$dist"
  cleanup
  trap - EXIT HUP INT TERM
fi
exec "$bin" scripts/launch.mjs "$@"
