#!/usr/bin/env bash
# Calends 安装与升级（Debian、Ubuntu + systemd）。重复运行就是升级：先备份，不覆盖数据和配置。
#   curl -fsSL https://calends.date/install.sh | sudo bash
#   sudo bash install.sh [--version 1.28.0] [--uninstall]
# 整个脚本包在 main 里、最后一行才调用：下载中断时不会执行半截。
set -euo pipefail

REPO_URL="${CALENDS_RELEASE_URL:-https://github.com/imetn/calends/releases}"
NODE_URL="${CALENDS_NODE_URL:-https://nodejs.org/dist/latest-v24.x}"
APP=/opt/calends
UPDATER_DIR=/opt/calends-updater
NODE_DIR=/opt/calends-node
ENV_FILE=/etc/calends.env
UNIT=/etc/systemd/system/calends.service
DROPIN=/etc/systemd/system/calends.service.d/node.conf
UPDATER_DROPIN=/etc/systemd/system/calends.service.d/updater.conf
UPDATE_DIR=/var/lib/calends-update
UPDATE_INBOX=/var/lib/calends-update-inbox
LOCK_FILE=/run/lock/calends-update.lock
DATA=/var/lib/private/calends
BACKUP_PREFIX=/var/lib/private/calends-backup-
FAILED_PREFIX=/var/lib/private/calends-failed-
KEEP_BACKUPS=3

# 输出已经没人接（SSH 断开、tee 退出）时，打印失败不能打断升级或恢复
say() { printf '\033[1;34m==>\033[0m %s\n' "$*" || true; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2 || true; }
die() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2 || true
  exit 1
}

check_system() {
  [ "$(id -u)" = 0 ] || die "run as root: curl -fsSL https://calends.date/install.sh | sudo bash"
  [ "$(uname -s)" = Linux ] || die "only Linux is supported; use Docker on other systems"
  [ -d /run/systemd/system ] || die "systemd is required; use Docker on this system"
  [ -r /etc/os-release ] || die "cannot identify this system; use Docker instead"
  local id like
  id="$(. /etc/os-release && printf '%s' "${ID:-}")"
  like="$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")"
  case " $id $like " in
    *" debian "* | *" ubuntu "*) ;;
    *) die "only Debian and Ubuntu are supported (found ${id:-unknown}); use Docker on this system" ;;
  esac
  case "$(uname -m)" in
    x86_64) NODE_ARCH=x64 ;;
    aarch64 | arm64) NODE_ARCH=arm64 ;;
    *) die "unsupported architecture $(uname -m); only x86_64 and arm64 are supported" ;;
  esac
  local tool
  for tool in curl tar sha256sum awk sort; do
    command -v "$tool" >/dev/null || die "$tool is required: apt-get install -y curl tar coreutils gawk"
  done
}

# 与后台更新器共用主机级互斥锁，防止手动重跑与设置页点击并发踩目录
acquire_lock() {
  command -v flock >/dev/null || return 0
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  flock -n 9 || die "another Calends update is already running; wait for it to finish and try again"
}

# 版本号只来自命令行或 GitHub 跳转，进路径前先校验
valid_version() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; }

latest_version() {
  local url
  url="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$REPO_URL/latest")" || die "cannot reach $REPO_URL"
  printf '%s' "${url##*/v}"
}

installed_version() { cat "$APP/.version" 2>/dev/null || true; }

# 没有 .version 的是照文档手动装的，也算已安装
is_installed() { [ -f "$APP/docker/entrypoint.mjs" ]; }

# 读取配置值：优先 /etc/calends.env（去引号与行内注释），缺失时回退到 systemd 生效环境
env_value() {
  local key="$1" raw=""
  if [ -r "$ENV_FILE" ]; then
    raw="$(awk -v k="$key" '
      /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
      {
        line = $0
        sub(/^[[:space:]]+/, "", line)
        idx = index(line, "=")
        if (idx <= 1) next
        name = substr(line, 1, idx - 1)
        sub(/[[:space:]]+$/, "", name)
        if (name != k) next
        val = substr(line, idx + 1)
        sub(/^[[:space:]]+/, "", val)
        sub(/[[:space:]]+$/, "", val)
        if ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") || (substr(val, 1, 1) == "'"'"'" && substr(val, length(val), 1) == "'"'"'")) {
          val = substr(val, 2, length(val) - 2)
        } else {
          sub(/[[:space:]]+#.*$/, "", val)
          sub(/[[:space:]]+$/, "", val)
        }
        res = val
      }
      END { printf "%s", res }
    ' "$ENV_FILE" 2>/dev/null || true)"
  fi
  if [ -z "$raw" ] && systemctl cat calends.service >/dev/null 2>&1; then
    raw="$(systemctl show -p Environment --value calends.service 2>/dev/null | tr ' ' '\n' | sed -n "s/^$key=//p" | tail -1 | tr -d "\"'" || true)"
  fi
  printf '%s' "$raw"
}

app_port() {
  local port
  port="$(env_value PORT)"
  printf '%s' "${port:-8787}"
}

port_busy() { command -v ss >/dev/null && [ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]; }

download_app() {
  local file="calends-$VERSION.tar.gz"
  say "Downloading Calends $VERSION"
  curl -fsSL --retry 3 -o "$WORK/$file" "$REPO_URL/download/v$VERSION/$file" || die "cannot download Calends $VERSION; check the version number"
  curl -fsSL --retry 3 -o "$WORK/$file.sha256" "$REPO_URL/download/v$VERSION/$file.sha256" || die "cannot download the checksum for Calends $VERSION"
  (cd "$WORK" && sha256sum -c --quiet "$file.sha256") || die "checksum mismatch for $file; nothing was changed"
  mkdir -p "$WORK/app"
  tar -xzf "$WORK/$file" -C "$WORK/app" --strip-components=1 --no-same-owner
  [ -f "$WORK/app/docker/entrypoint.mjs" ] || die "unexpected package layout; nothing was changed"
  printf '%s\n' "$VERSION" >"$WORK/app/.version"
}

# Node 单独放一份，不碰系统上已有的 Node；每次运行都跟到 24 的最新补丁
download_node() {
  curl -fsSL --retry 3 -o "$WORK/SHASUMS256.txt" "$NODE_URL/SHASUMS256.txt" || die "cannot reach $NODE_URL"
  local line file latest current=""
  line="$(grep -E "  node-v[0-9.]+-linux-$NODE_ARCH\.tar\.gz$" "$WORK/SHASUMS256.txt" | head -1 || true)"
  [ -n "$line" ] || die "no Node 24 build for linux-$NODE_ARCH"
  file="${line##* }"
  latest="${file#node-}"
  latest="${latest%%-*}"
  [ -x "$NODE_DIR/bin/node" ] && current="$("$NODE_DIR/bin/node" -v 2>/dev/null || true)"
  if [ "$current" = "$latest" ]; then
    NEW_NODE=""
    return
  fi
  say "Downloading Node $latest"
  curl -fsSL --retry 3 -o "$WORK/$file" "$NODE_URL/$file" || die "cannot download Node $latest"
  (cd "$WORK" && printf '%s\n' "$line" | sha256sum -c --quiet -) || die "checksum mismatch for $file; nothing was changed"
  mkdir -p "$WORK/node"
  tar -xzf "$WORK/$file" -C "$WORK/node" --strip-components=1 --no-same-owner --wildcards '*/bin/node' '*/LICENSE'
  "$WORK/node/bin/node" -v >/dev/null || die "the downloaded Node cannot run on this system; nothing was changed"
  NEW_NODE="$WORK/node"
}

install_node() {
  [ -n "${NEW_NODE:-}" ] || return 0
  rm -rf "$NODE_DIR.new" "$NODE_DIR.previous"
  cp -a "$NEW_NODE" "$NODE_DIR.new"
  if [ -e "$NODE_DIR" ]; then mv "$NODE_DIR" "$NODE_DIR.previous"; fi
  mv "$NODE_DIR.new" "$NODE_DIR"
}

install_updater() {
  [ -f "$APP/docker/updater.mjs" ] || return 0
  mkdir -p "$UPDATER_DIR" "$UPDATE_DIR"
  chmod 755 "$UPDATER_DIR" "$UPDATE_DIR"
  cp "$APP/docker/updater.mjs" "$UPDATER_DIR/updater.mjs.new"
  chmod 755 "$UPDATER_DIR/updater.mjs.new"
  mv "$UPDATER_DIR/updater.mjs.new" "$UPDATER_DIR/updater.mjs"
  local u
  for u in calends-update.path calends-update.service calends-update.timer calends-auto-update.service; do
    if [ -f "$APP/$u" ]; then
      cp "$APP/$u" "/etc/systemd/system/$u"
      chmod 644 "/etc/systemd/system/$u"
    fi
  done
  mkdir -p "$(dirname "$UPDATER_DROPIN")"
  printf '# Written by install.sh: allow in-app update requests without granting root\n[Service]\nStateDirectory=calends calends-update-inbox\nEnvironment=CALENDS_UPDATE_DIR=%s\nEnvironment=CALENDS_UPDATE_INBOX=%s\n' "$UPDATE_DIR" "$UPDATE_INBOX" >"$UPDATER_DROPIN"
  systemctl daemon-reload
  systemctl enable --now calends-update.path >/dev/null 2>&1 || true
  "$NODE_DIR/bin/node" "$UPDATER_DIR/updater.mjs" init >/dev/null 2>&1 || true
}

install_unit() {
  cp "$APP/calends.service" "$UNIT"
  chmod 644 "$UNIT"
  mkdir -p "$(dirname "$DROPIN")"
  printf '# Written by install.sh: use the Node in %s\n[Service]\nEnvironment=PATH=%s/bin:/usr/bin:/bin\nEnvironment=CALENDS_RUNTIME=installer\n' "$NODE_DIR" "$NODE_DIR" >"$DROPIN"
  install_updater
  systemctl daemon-reload
}

# 服务只监听某个具体地址时，探活也要连那个地址
app_url() {
  local host
  host="$(env_value HOST)"
  case "$host" in
    "" | 0.0.0.0 | "::") host=127.0.0.1 ;;
    *:*) host="[$host]" ;;
  esac
  printf 'http://%s:%s' "$host" "$(app_port)"
}

# 严格停服：绝不吞掉停服失败，确认进程已退出后才允许备份与替换
stop_service_strict() {
  systemctl list-unit-files calends.service >/dev/null 2>&1 || return 0
  if ! systemctl stop calends; then
    die "failed to stop calends.service; refusing to touch database or application files"
  fi
  local i st
  for i in $(seq 1 20); do
    st="$(systemctl is-active calends 2>/dev/null || true)"
    case "$st" in
      inactive | failed | "") return 0 ;;
    esac
    sleep 0.5
  done
  die "calends.service is still running ($st); refusing to continue"
}

# 探活：除 /healthz 返回 200 外，新版 JSON 必须核对运行版本号与首页内容
wait_healthy() {
  local expected="${1:-$VERSION}" allow_legacy="${2:-0}" url body
  url="$(app_url)"
  for _ in $(seq 1 45); do
    body="$(curl -fsS -m 2 "$url/healthz" 2>/dev/null || true)"
    if [ -n "$body" ]; then
      if printf '%s' "$body" | grep -q "\"version\":\"$expected\""; then
        if curl -fsS -m 2 "$url/" 2>/dev/null | grep -q '<div id="app"'; then
          return 0
        fi
      elif [ "$allow_legacy" = 1 ] && [ "$body" = "ok" ]; then
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

# 备份前先确认磁盘余量（排除不可变 files/ 后至少 2 倍 DB 体积 + 16 MiB）
check_disk_space() {
  [ -d "$DATA" ] || return 0
  local db_kb avail_kb need_kb
  db_kb="$(du -sk --exclude=files "$DATA" 2>/dev/null | awk '{print $1}' || printf '0')"
  avail_kb="$(df -Pk "$DATA" 2>/dev/null | awk 'NR==2 {print $4}' || printf '0')"
  need_kb=$((db_kb * 2 + 16384))
  [ "$need_kb" -ge 32768 ] || need_kb=32768
  if [ "${avail_kb:-0}" -lt "$need_kb" ]; then
    die "insufficient disk space for backup (need $((need_kb / 1024)) MB, available $((avail_kb / 1024)) MB); nothing was changed"
  fi
}

# 服务已停，账本不会再变；分层备份 SQLite 与 setup-token，files/ 原地保留避免撑爆磁盘
backup_data() {
  [ -d "$DATA" ] || return 0
  local target entry
  target="$BACKUP_PREFIX${OLD_VERSION:-unknown}-$(date -u +%Y%m%d%H%M%S)"
  say "Backing up ledger data to $target"
  if ! (
    umask 077
    mkdir -p "$target" || exit 1
    for entry in "$DATA"/* "$DATA"/.[!.]* "$DATA"/..?*; do
      [ -e "$entry" ] || continue
      [ "$(basename "$entry")" = "files" ] && continue
      cp -a "$entry" "$target/" || exit 1
    done
  ); then
    rm -rf -- "$target"
    die "backup failed, likely out of disk space; the previous version is being restarted"
  fi
  # cp -a 保留目录时间，几份备份会并列；按这次备份的时间排，才不会把它当成最旧的
  touch "$target"
  BACKUP="$target"
  local old
  ls -1dt "$BACKUP_PREFIX"* 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while IFS= read -r old; do
    [ "$old" = "$BACKUP" ] || rm -rf -- "$old"
  done
}

# 换回升级前的程序。新版本启动过才可能迁移过账本，这时仅恢复非 files/ 数据，出问题的那份留着不删
restore_previous() {
  systemctl stop calends || true
  if [ -d "$APP.previous" ]; then
    rm -rf "$APP"
    mv "$APP.previous" "$APP"
  fi
  if [ -d "$NODE_DIR.previous" ]; then
    rm -rf "$NODE_DIR"
    mv "$NODE_DIR.previous" "$NODE_DIR"
  fi
  if [ "$STARTED" = 1 ] && [ -n "$BACKUP" ] && [ -d "$DATA" ]; then
    local failed entry
    failed="$FAILED_PREFIX$(date -u +%Y%m%d%H%M%S)"
    mkdir -p -m 700 "$failed"
    for entry in "$DATA"/* "$DATA"/.[!.]* "$DATA"/..?*; do
      [ -e "$entry" ] || continue
      [ "$(basename "$entry")" = "files" ] && continue
      mv "$entry" "$failed/"
    done
    if (
      for entry in "$BACKUP"/* "$BACKUP"/.[!.]* "$BACKUP"/..?*; do
        [ -e "$entry" ] || continue
        [ "$(basename "$entry")" = "files" ] && continue
        cp -a "$entry" "$DATA/" || exit 1
        chown -R --reference="$DATA" "$DATA/$(basename "$entry")" 2>/dev/null || true
      done
    ); then
      warn "the data from the failed start was kept in $failed"
    else
      for entry in "$failed"/* "$failed"/.[!.]* "$failed"/..?*; do
        [ -e "$entry" ] || continue
        [ -e "$DATA/$(basename "$entry")" ] || mv "$entry" "$DATA/"
      done
      warn "cannot restore $BACKUP, likely out of disk space; the data was left as the failed start wrote it"
    fi
  fi
  install_unit || true
  systemctl start calends
}

roll_back() {
  trap '' INT TERM HUP
  IN_UPGRADE=0
  warn "Calends $VERSION did not become healthy; restoring the previous version"
  journalctl -u calends -n 20 --no-pager >&2 || true
  restore_previous || true
  wait_healthy "${OLD_VERSION:-$VERSION}" 1 || die "the previous version did not become healthy either; see: journalctl -u calends. Your data backup is in ${BACKUP:-(none)}"
  die "rolled back to the previous version; nothing was lost"
}

# 升级中途出错、被 Ctrl-C 或 SSH 断开：不留下停着的服务
on_exit() {
  local rc=$?
  # 恢复进行到一半不能再被打断
  trap '' INT TERM HUP
  if [ "$IN_UPGRADE" = 1 ]; then
    IN_UPGRADE=0
    set +e
    warn "the upgrade did not finish; restoring the previous version"
    restore_previous
    wait_healthy "${OLD_VERSION:-$VERSION}" 1 || warn "the previous version did not become healthy; see: journalctl -u calends"
  fi
  rm -rf "${WORK:-}"
  exit "$rc"
}

# 上次被强行中断（断电、kill -9）后，程序目录可能还停在交换的半路
recover_interrupted() {
  if [ ! -f "$APP/docker/entrypoint.mjs" ] && [ -f "$APP.previous/docker/entrypoint.mjs" ]; then
    rm -rf "$APP"
    mv "$APP.previous" "$APP"
  fi
  if [ ! -x "$NODE_DIR/bin/node" ] && [ -x "$NODE_DIR.previous/bin/node" ]; then
    rm -rf "$NODE_DIR"
    mv "$NODE_DIR.previous" "$NODE_DIR"
  fi
  # 数据目录不见了只可能停在旧版交换的两步之间，此时 .restore 是完整的备份
  if [ ! -e "$DATA" ] && [ -d "$DATA.restore" ]; then mv "$DATA.restore" "$DATA"; fi
  rm -rf "$APP.new" "$NODE_DIR.new" "$DATA.restore"
}

upgrade() {
  OLD_VERSION="$(installed_version)"
  if [ -n "$OLD_VERSION" ] && [ "$OLD_VERSION" != "$VERSION" ] && [ "$(printf '%s\n%s\n' "$OLD_VERSION" "$VERSION" | sort -V | tail -1)" = "$OLD_VERSION" ] && [ "$FORCE_VERSION" != 1 ]; then
    die "installed version $OLD_VERSION is newer than $VERSION"
  fi
  download_node
  if [ "$OLD_VERSION" = "$VERSION" ] && [ -z "$NEW_NODE" ]; then
    # 版本相同也补装更新器并重启以加载新的 drop-in（便于存量用户重跑一次脚本即接入设置页更新）
    local had_updater=0
    [ -f "$UPDATER_DROPIN" ] && had_updater=1
    install_unit
    if [ "$had_updater" = 0 ] && systemctl is-active --quiet calends 2>/dev/null; then
      systemctl restart calends
    else
      systemctl start calends
    fi
    wait_healthy "$VERSION" 1 || die "Calends $VERSION is installed but not healthy; see: journalctl -u calends"
    rm -rf "$APP.previous" "$NODE_DIR.previous"
    say "Calends $VERSION is already installed"
    return
  fi
  [ -z "$(env_value BASE_PATH)" ] || die "BASE_PATH is set in $ENV_FILE; the package only serves the root path, so upgrade this deployment with Docker"
  download_app
  check_disk_space
  rm -rf "$APP.new"
  cp -a "$WORK/app" "$APP.new"
  chmod 755 "$APP.new"
  say "Upgrading Calends ${OLD_VERSION:-(unknown version)} to $VERSION"
  IN_UPGRADE=1
  stop_service_strict
  backup_data
  install_node
  rm -rf "$APP.previous"
  mv "$APP" "$APP.previous"
  mv "$APP.new" "$APP"
  install_unit
  STARTED=1
  systemctl start calends || true
  wait_healthy "$VERSION" "$FORCE_VERSION" || roll_back
  IN_UPGRADE=0
  rm -rf "$APP.previous" "$NODE_DIR.previous"
  say "Calends $VERSION is running. Backup: ${BACKUP:-none}"
}

fresh_install() {
  local port
  [ -d "$DATA" ] && say "Found existing data in $DATA; it will be kept"
  if [ ! -e "$ENV_FILE" ]; then
    port=8787
  else
    port="$(app_port)"
  fi
  port_busy "$port" && die "port $port is already in use. If Calends runs in Docker here, see the migration steps: https://github.com/imetn/calends/blob/main/docs/self-hosting.md#without-docker-systemd"
  download_app
  download_node
  install_node
  rm -rf "$APP" "$NODE_DIR.previous"
  cp -a "$WORK/app" "$APP"
  chmod 755 "$APP"
  # 配置文件已存在就不碰
  if [ ! -e "$ENV_FILE" ]; then
    (
      umask 077
      printf 'HOST=127.0.0.1\n' >"$ENV_FILE"
    )
  fi
  install_unit
  say "Starting Calends"
  systemctl enable --now calends >/dev/null 2>&1 || die "cannot start Calends; see: journalctl -u calends"
  wait_healthy "$VERSION" "$FORCE_VERSION" || die "Calends did not become healthy; see: journalctl -u calends"
  print_next_steps
}

print_next_steps() {
  local port token=""
  port="$(app_port)"
  if curl -fsS -m 5 "$(app_url)/api/auth/status" 2>/dev/null | grep -q '"needsSetup":true'; then
    token="$(cat "$DATA/setup-token" 2>/dev/null || true)"
    [ -z "$(env_value SETUP_TOKEN)" ] || token="(the SETUP_TOKEN in $ENV_FILE)"
  fi
  printf '\nCalends %s is running on %s\n' "$VERSION" "$(app_url)"
  printf 'Point your reverse proxy there, and in Nginx also set:\n  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
  printf 'Then set SITE_URL in %s to your public address and run: systemctl restart calends\n' "$ENV_FILE"
  printf 'To open it before that: ssh -L %s:localhost:%s user@this-server, then visit http://localhost:%s/\n' "$port" "$port" "$port"
  [ -z "$token" ] || printf 'Setup token: %s\n' "$token"
  printf 'Upgrade: use Settings -> General or run this script again. Settings: %s\n' "$ENV_FILE"
}

uninstall() {
  is_installed || [ -f "$UNIT" ] || die "Calends is not installed"
  say "Removing the Calends service and program files"
  systemctl disable --now calends calends-update.path calends-update.timer >/dev/null 2>&1 || true
  systemctl stop calends-update.service calends-auto-update.service >/dev/null 2>&1 || true
  rm -f "$UNIT" "$DROPIN" "$UPDATER_DROPIN" \
    /etc/systemd/system/calends-update.path \
    /etc/systemd/system/calends-update.service \
    /etc/systemd/system/calends-update.timer \
    /etc/systemd/system/calends-auto-update.service
  rmdir "$(dirname "$DROPIN")" 2>/dev/null || true
  systemctl daemon-reload
  rm -rf "$APP" "$APP.previous" "$APP.new" "$UPDATER_DIR" "$UPDATE_DIR" /var/lib/private/calends-update-inbox "$NODE_DIR" "$NODE_DIR.previous" "$NODE_DIR.new"
  printf 'Removed. Your data and settings were kept: %s, %s\nDelete them yourself if you no longer need them.\n' "$DATA" "$ENV_FILE"
}

main() {
  VERSION=""
  FORCE_VERSION=0
  NEW_NODE=""
  BACKUP=""
  OLD_VERSION=""
  IN_UPGRADE=0
  STARTED=0
  WORK=""
  # root 的 umask 可能很严，DynamicUser 要能读程序和执行 Node
  umask 022
  local action=install
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        [ $# -ge 2 ] || die "--version needs a value"
        VERSION="${2#v}"
        FORCE_VERSION=1
        shift 2
        ;;
      --uninstall)
        action=uninstall
        shift
        ;;
      *) die "unknown option: $1" ;;
    esac
  done
  check_system
  acquire_lock
  if [ "$action" = uninstall ]; then
    uninstall
    return
  fi
  [ -n "$VERSION" ] || VERSION="$(latest_version)"
  valid_version "$VERSION" || die "not a version number: $VERSION"
  WORK="$(mktemp -d)"
  trap on_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  trap '' PIPE
  recover_interrupted
  if is_installed; then
    upgrade
  else
    fresh_install
  fi
}

main "$@"
