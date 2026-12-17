#!/usr/bin/env bash
# Calends Docker 容器轻量守护进程（PID 1）：
# - 常驻内存约 2 MB，平时只启动并守护 Node 应用进程、透传 SIGTERM/SIGINT；
# - 启用应用内更新时，把新版纯 JS 发行包解到持久卷 $DATA_DIR/updater/releases/<ver>，
#   避免写入只读/临时容器层，也避免容器重建退回旧版；拉取更新镜像后自动切回镜像内置版；
# - 收到业务进程发来的 SIGUSR1 后，先在不中断服务的前提下完成下载、验签与解压，
#   再优雅停服、备份 SQLite 账本、原子切换软链并三层探活，失败自动成对回滚。
set -uo pipefail

IMAGE_DIR="${CALENDS_IMAGE_DIR:-/app}"
DATA_DIR="${DATA_DIR:-/data}"
UPDATE_DIR="${CALENDS_UPDATE_DIR:-$DATA_DIR/updater}"
UPDATE_INBOX="${CALENDS_UPDATE_INBOX:-$UPDATE_DIR/inbox}"

IN_APP_ENABLED=1
if [ "${CALENDS_IN_APP_UPDATE:-1}" = "0" ]; then
  IN_APP_ENABLED=0
elif [ -n "${BASE_PATH:-}" ] && [ "${BASE_PATH}" != "/" ]; then
  IN_APP_ENABLED=0
fi

# 仅由 supervisor 传给 updater 的测试/自检覆盖参数；从子进程环境移除，避免业务层反向影响下载源
UPDATER_ARGS=(
  --image-dir "$IMAGE_DIR"
  --data-dir "$DATA_DIR"
  --update-dir "$UPDATE_DIR"
  --inbox-file "$UPDATE_INBOX/request.json"
)
if [ -n "${CALENDS_UPDATE_RELEASE_URL:-}" ]; then
  UPDATER_ARGS+=(--release-url "$CALENDS_UPDATE_RELEASE_URL")
  unset CALENDS_UPDATE_RELEASE_URL
fi
if [ -n "${CALENDS_UPDATE_PUBLIC_KEY_FILE:-}" ]; then
  UPDATER_ARGS+=(--public-key-file "$CALENDS_UPDATE_PUBLIC_KEY_FILE")
  unset CALENDS_UPDATE_PUBLIC_KEY_FILE
fi
if [ -n "${CALENDS_UPDATE_HEALTH_TIMEOUT:-}" ]; then
  UPDATER_ARGS+=(--health-timeout "$CALENDS_UPDATE_HEALTH_TIMEOUT")
  unset CALENDS_UPDATE_HEALTH_TIMEOUT
fi

pick_updater() {
  local dir="$1"
  if [ -f "$dir/docker/updater.mjs" ]; then
    printf '%s\n' "$dir/docker/updater.mjs"
  else
    printf '%s\n' "$IMAGE_DIR/docker/updater.mjs"
  fi
}

APP_DIR="$IMAGE_DIR"
if [ "$IN_APP_ENABLED" = "1" ]; then
  BOOT_DIR="$(node "$IMAGE_DIR/docker/updater.mjs" container-boot "${UPDATER_ARGS[@]}")"
  if [ -n "$BOOT_DIR" ] && [ -f "$BOOT_DIR/docker/entrypoint.mjs" ]; then
    APP_DIR="$BOOT_DIR"
  fi
  export CALENDS_SUPERVISED=1
  export CALENDS_SUPERVISOR_PID="$$"
  export CALENDS_UPDATE_DIR="$UPDATE_DIR"
  export CALENDS_UPDATE_INBOX="$UPDATE_INBOX"
else
  unset CALENDS_SUPERVISED CALENDS_SUPERVISOR_PID CALENDS_UPDATE_DIR CALENDS_UPDATE_INBOX
fi

APP_PID=""
STAGE_PID=""
SHUTDOWN=0
UPDATE_REQ=0
UPDATING=0

stop_pid() {
  local pid="${1:-}"
  local timeout="${2:-25}"
  [ -n "$pid" ] || return 0
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" 2>/dev/null || true
    return 0
  fi
  kill -TERM "$pid" 2>/dev/null || true
  local ticks=$((timeout * 5))
  local i=0
  while [ "$i" -lt "$ticks" ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      return 0
    fi
    sleep 0.2
    i=$((i + 1))
  done
  kill -KILL "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

start_app() {
  node "$APP_DIR/docker/entrypoint.mjs" &
  APP_PID=$!
}

on_term() {
  SHUTDOWN=1
  if [ -n "$STAGE_PID" ]; then
    kill -TERM "$STAGE_PID" 2>/dev/null || true
  fi
  if [ -n "$APP_PID" ]; then
    kill -TERM "$APP_PID" 2>/dev/null || true
  fi
}

on_update_signal() {
  if [ "$UPDATING" = "0" ]; then
    UPDATE_REQ=1
  fi
}

trap on_term TERM INT
trap on_update_signal USR1

start_app

while true; do
  rc=0
  if [ "$UPDATE_REQ" = "0" ] && [ "$SHUTDOWN" = "0" ]; then
    wait "$APP_PID"
    rc=$?
  fi

  if [ "$SHUTDOWN" = "1" ]; then
    stop_pid "$APP_PID" 25
    exit 0
  fi

  if [ "$UPDATE_REQ" = "1" ] && [ "$IN_APP_ENABLED" = "1" ]; then
    UPDATE_REQ=0
    UPDATING=1
    UPDATER_JS="$(pick_updater "$APP_DIR")"

    # 阶段 1：业务进程保持运行，后台校验发布清单、验签并下载解压
    node "$UPDATER_JS" container-stage --app-dir "$APP_DIR" "${UPDATER_ARGS[@]}" &
    STAGE_PID=$!
    wait "$STAGE_PID"
    stage_rc=$?
    STAGE_PID=""

    if [ "$SHUTDOWN" = "1" ]; then
      stop_pid "$APP_PID" 25
      exit 0
    fi

    if [ "$stage_rc" = "0" ]; then
      # 阶段 2：优雅停服（等待请求排空和 SQLite WAL checkpoint）
      stop_pid "$APP_PID" 25
      APP_PID=""

      # 阶段 3：备份 SQLite 并原子切换软链
      NEW_DIR="$(node "$UPDATER_JS" container-apply "${UPDATER_ARGS[@]}")"
      apply_rc=$?

      if [ "$apply_rc" = "0" ] && [ -n "$NEW_DIR" ] && [ -f "$NEW_DIR/docker/entrypoint.mjs" ]; then
        APP_DIR="$NEW_DIR"
        start_app
        # 阶段 4：启动新版并做三层探活（/healthz 版本、/api/auth/status、首页 HTML）
        if node "$UPDATER_JS" container-verify --pid "$APP_PID" "${UPDATER_ARGS[@]}"; then
          UPDATING=0
          continue
        fi
      fi

      # 阶段 5：启动或探活失败，停止坏版本并成对回滚代码与账本
      stop_pid "$APP_PID" 10
      APP_PID=""
      PREV_DIR="$(node "$UPDATER_JS" container-rollback "${UPDATER_ARGS[@]}")"
      if [ -n "$PREV_DIR" ] && [ -f "$PREV_DIR/docker/entrypoint.mjs" ]; then
        APP_DIR="$PREV_DIR"
      else
        APP_DIR="$IMAGE_DIR"
      fi
      start_app
      node "$UPDATER_JS" container-verify-rollback --pid "$APP_PID" "${UPDATER_ARGS[@]}" || true
    fi

    UPDATING=0
    if ! kill -0 "$APP_PID" 2>/dev/null; then
      wait "$APP_PID"
      exit $?
    fi
    continue
  fi

  # 业务进程正常退出或异常崩溃：原样返回退出码交给 Docker 重启策略
  exit "$rc"
done
