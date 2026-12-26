#!/usr/bin/env bash
# 本机（Mac）安装/更新 Sales 28 自动化与参谋 Worker 运行时（幂等；不打印任何密钥）
# 用法：bash install-local-runtime.sh [--load-launchd]
# 说明：
# - 从上线包 local/ 拷贝 advisor runtime 到 ~/.local/share/sales28-advisor/；
# - 备份并更新 ~/.local/share/huoshui-sync/ 的 refresh/facts/manager/ingest 脚本；
# - 更新 sync_workload.py（最小权限 RPC 版本）并保留原文件备份；
# - 复制 launchd plist 到 ~/Library/LaunchAgents/；仅当 --load-launchd 且 advisor.env 已配置时加载/重启；
# - 未配置 advisor.env 时不启动 Worker（日志会提示 not_configured）。
set -Eeuo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src_local="$script_dir/local"
load_launchd=0
[ "${1:-}" = "--load-launchd" ] && load_launchd=1
say() { printf '%s\n' "$*"; }
die() { printf '\n[中止] %s\n' "$*" >&2; exit 1; }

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
plist_src="$script_dir/launchd/com.hao.sales28-advisor-bridge.plist"
plist_dst="$HOME/Library/LaunchAgents/com.hao.sales28-advisor-bridge.plist"
if [ -f "$plist_src" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  # 模板使用 __HOME__ 占位，安装时替换为当前用户主目录，避免公开仓库出现本机用户名
  sed "s|__HOME__|$HOME|g" "$plist_src" > "$plist_dst"
  chmod 644 "$plist_dst"
  say "已安装 launchd 配置：${plist_dst}（未自动加载）"
fi

advisor_env="$HOME/.config/sales28-advisor/advisor.env"
if [ "$load_launchd" = 1 ]; then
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
