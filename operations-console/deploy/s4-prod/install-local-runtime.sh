#!/usr/bin/env bash
# 本机（Mac）安装/更新 Sales 28 自动化与参谋 Worker 运行时（幂等；不打印任何密钥）
# 用法：bash install-local-runtime.sh [--load-launchd]
# 说明：
# - 从上线包 local/ 拷贝 advisor runtime 到 ~/.local/share/sales28-advisor/；
# - 备份并更新 ~/.local/share/huoshui-sync/ 的 refresh/facts/manager/ingest 脚本；
# - 更新 sync_workload.py（最小权限 RPC 版本）并保留原文件备份；
# - 用 Python plistlib 渲染 launchd plist 模板（__HOME__ → 实际 HOME）、校验后原子替换 ~/Library/LaunchAgents/；仅当 --load-launchd 且 advisor.env 已配置时加载/重启；
# - 未配置 advisor.env 时不启动 Worker（日志会提示 not_configured）。
set -Eeuo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_local="$script_dir/local"
load_launchd=0
[ "${1:-}" = "--load-launchd" ] && load_launchd=1
say() { printf '%s\n' "$*"; }
die() { printf '\n[中止] %s\n' "$*" >&2; exit 1; }

# HOME 必须是以 / 开头的绝对路径（launchd 与后续脚本均依赖绝对路径，不接受相对路径或空值）
case "${HOME:-}" in
  /*) ;;
  *) die "HOME 必须是以 / 开头的绝对路径" ;;
esac

[ -d "$src_local/sales28-advisor" ] || die "上线包缺少 local/sales28-advisor（请用 build-s4-prod-package.sh 构建完整包）"
stamp="$(date +%Y%m%d-%H%M%S)"
runtime="$HOME/.local/share/sales28-advisor"
sync_dir="$HOME/.local/share/huoshui-sync"
mkdir -p "$runtime/scripts" "$runtime/src" "$sync_dir" "$runtime/backups"
chmod 700 "$runtime" "$runtime/backups"

# 1) advisor runtime
cp -p "$src_local/sales28-advisor/scripts/advisor-bridge.mjs" "$runtime/scripts/advisor-bridge.mjs"
cp -p "$src_local/sales28-advisor/scripts/advisor-orca-responder.mjs" "$runtime/scripts/advisor-orca-responder.mjs"
cp -p "$src_local/sales28-advisor/src/advisor-core.mjs" "$runtime/src/advisor-core.mjs"
cp -p "$src_local/sales28-advisor/src/store-utils.mjs" "$runtime/src/store-utils.mjs"
cp -p "$src_local/run-local-advisor-bridge.sh" "$runtime/run-local-advisor-bridge.sh"
chmod 755 "$runtime/run-local-advisor-bridge.sh"
chmod 644 "$runtime/scripts"/*.mjs "$runtime/src"/*.mjs
say "已更新 advisor runtime：$runtime"

# 2) huoshui-sync scripts（先备份）
for name in build_sales28_daily_facts.py sync_manager_reports.py run_sales28_refresh.py run_sales28_refresh_and_ingest.py sync_workload.py sync_deals.py; do
  [ -f "$src_local/huoshui-sync/$name" ] || die "上线包缺少 local/huoshui-sync/$name"
  if [ -f "$sync_dir/$name" ]; then cp -p "$sync_dir/$name" "$sync_dir/$name.bak-$stamp"; fi
  cp -p "$src_local/huoshui-sync/$name" "$sync_dir/$name"
  chmod 644 "$sync_dir/$name"
done
say "已更新同步/刷新脚本：${sync_dir}（旧文件已备份 *.bak-${stamp}）"

# 3) launchd plist
# 模板使用 __HOME__ 占位；必须经 Python plistlib 解析/转义/写回，禁止 sed 或直接重定向覆盖（HOME 可含 & < 空格等字符）。
# 顺序：同级临时文件 → plutil -lint → plistlib 读回校验三个路径及程序文件 → 备份旧配置 → 原子 mv 替换。
plist_src="$script_dir/launchd/com.hao.sales28-advisor-bridge.plist"
plist_dst="$HOME/Library/LaunchAgents/com.hao.sales28-advisor-bridge.plist"
plist_tmp=""
plist_installed=0
cleanup_plist_tmp() { if [ -n "$plist_tmp" ]; then rm -f "$plist_tmp"; fi; return 0; }
trap cleanup_plist_tmp EXIT
if [ -f "$plist_src" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  command -v python3 >/dev/null 2>&1 || die "缺少 python3，无法安全渲染 launchd plist"
  plist_tmp="$(mktemp "$HOME/Library/LaunchAgents/.com.hao.sales28-advisor-bridge.plist.tmp.XXXXXX")"
  python3 - "$plist_src" "$plist_tmp" "$HOME" <<'PY' || die "渲染 launchd plist 失败，已保留原配置"
import plistlib, sys
src, dst, home = sys.argv[1], sys.argv[2], sys.argv[3]
with open(src, 'rb') as fh:
    template = plistlib.load(fh)
def replace(node):
    if isinstance(node, str):
        return node.replace('__HOME__', home)
    if isinstance(node, list):
        return [replace(item) for item in node]
    if isinstance(node, dict):
        return {key: replace(value) for key, value in node.items()}
    return node
with open(dst, 'wb') as fh:
    plistlib.dump(replace(template), fh, fmt=plistlib.FMT_XML, sort_keys=False)
PY
  # plutil 校验为 fail-closed 硬门禁：支持 PLUTIL_BIN 覆盖；未指定时按 command -v plutil -> /usr/bin/plutil 查找；
  # 找不到可执行 plutil 或 lint 失败都必须立即中止，绝不替换旧 plist、绝不调用 launchctl。
  plutil_bin="${PLUTIL_BIN:-}"
  if [ -z "$plutil_bin" ]; then
    plutil_bin="$(command -v plutil 2>/dev/null || true)"
  fi
  if [ -z "$plutil_bin" ] && [ -x /usr/bin/plutil ]; then
    plutil_bin=/usr/bin/plutil
  fi
  if [ -z "$plutil_bin" ] || [ ! -x "$plutil_bin" ]; then
    die "缺少可执行的 plutil（可用 PLUTIL_BIN 指定），已保留原配置"
  fi
  "$plutil_bin" -lint "$plist_tmp" >/dev/null || die "launchd plist 未通过 plutil -lint 校验，已保留原配置"
  python3 - "$plist_tmp" "$HOME" <<'PY' || die "launchd plist 读回校验失败，已保留原配置"
import os, plistlib, sys
path, home = sys.argv[1], sys.argv[2]
with open(path, 'rb') as fh:
    data = plistlib.load(fh)
expected_bridge = f'{home}/.local/share/sales28-advisor/run-local-advisor-bridge.sh'
expected_log = f'{home}/Library/Logs/sales28-advisor-bridge.log'
args = data.get('ProgramArguments')
if not isinstance(args, list) or len(args) < 2 or args[1] != expected_bridge:
    raise SystemExit('ProgramArguments bridge path mismatch')
if data.get('StandardOutPath') != expected_log or data.get('StandardErrorPath') != expected_log:
    raise SystemExit('log path mismatch')
if not os.path.isfile(expected_bridge):
    raise SystemExit('bridge script missing at rendered path')
def has_placeholder(node):
    if isinstance(node, str):
        return '__HOME__' in node
    if isinstance(node, list):
        return any(has_placeholder(item) for item in node)
    if isinstance(node, dict):
        return any(has_placeholder(key) or has_placeholder(value) for key, value in node.items())
    return False
if has_placeholder(data):
    raise SystemExit('unreplaced __HOME__ placeholder remains')
PY
  chmod 644 "$plist_tmp"
  if [ -f "$plist_dst" ]; then
    # 备份到同级非 .plist 文件（launchd 只扫描 *.plist），避免污染扫描
    cp -p "$plist_dst" "$plist_dst.prev-$stamp"
  fi
  mv -f "$plist_tmp" "$plist_dst"
  plist_tmp=""
  plist_installed=1
  say "已安装 launchd 配置：${plist_dst}（未自动加载）"
fi

advisor_env="$HOME/.config/sales28-advisor/advisor.env"
if [ "$load_launchd" = 1 ]; then
  [ "$plist_installed" = 1 ] || die "launchd plist 未成功替换，拒绝加载服务"
  if [ -f "$advisor_env" ] && grep -qE '^ADVISOR_BRIDGE_HMAC_SECRET=.+' "$advisor_env" && grep -qE '^ADVISOR_BRIDGE_BASE=.+' "$advisor_env"; then
    launchctl bootout "gui/$(id -u)/com.hao.sales28-advisor-bridge" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$plist_dst"
    launchctl enable "gui/$(id -u)/com.hao.sales28-advisor-bridge" >/dev/null 2>&1 || true
    say "已加载并启动 com.hao.sales28-advisor-bridge（真实 Orca responder，出站 HMAC 拉取）"
  else
    say "未找到已配置的 ${advisor_env}：跳过加载 Worker（先用 mint-advisor-bridge-token.mjs 生成并配置生产 ADVISOR_*）"
  fi
fi
say "LOCAL_RUNTIME_INSTALL_OK"
