#!/usr/bin/env bash
# 本机 Sales 28 参谋 Pull Worker 启动器（无入站监听，仅主动出站 HMAC 拉取）
# - 读取受控 env 文件（默认 ~/.config/sales28-advisor/advisor.env，权限 600）：
#     ADVISOR_BRIDGE_BASE=https://www.cqbuddy.com/assessment
#     ADVISOR_BRIDGE_HMAC_SECRET=<与生产 BFF 相同的 >=32 字节随机值>
#     可选：ADVISOR_BRIDGE_INTERVAL_MS=500  ADVISOR_BRIDGE_WORKER_ID=<host>-advisor-bridge
#           ADVISOR_RESPONDER=orca  ADVISOR_RESPONDER_TIMEOUT_MS=120000
# - 未配置或密钥缺失时只输出脱敏 not_configured 日志并以 0 退出（不阻塞 launchd，不启动 Worker）；
# - 密钥只经环境变量传入 advisor-bridge.mjs，不出现在命令行参数与日志中。
set -Eeuo pipefail
umask 077

runtime="${SALES28_ADVISOR_RUNTIME:-$HOME/.local/share/sales28-advisor}"
env_file="${SALES28_ADVISOR_ENV:-$HOME/.config/sales28-advisor/advisor.env}"
if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; elif [ -x "$HOME/.local/bin/node" ]; then NODE_BIN="$HOME/.local/bin/node"; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi

log() { printf '{"event":"advisor.local_bridge","ts":"%s","message":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"; }

if [ ! -f "$env_file" ]; then
  log "not_configured: missing $env_file"
  exit 0
fi
# shellcheck disable=SC1090
set -a
. "$env_file"
set +a
if [ -z "${ADVISOR_BRIDGE_HMAC_SECRET:-}" ] || [ -z "${ADVISOR_BRIDGE_BASE:-}" ]; then
  log "not_configured: ADVISOR_BRIDGE_BASE/ADVISOR_BRIDGE_HMAC_SECRET required"
  exit 0
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  log "failed: node executable not found"
  exit 1
fi
bridge="$runtime/scripts/advisor-bridge.mjs"
if [ ! -f "$bridge" ]; then
  log "failed: missing $bridge (run install-local-advisor-runtime)"
  exit 1
fi
export ADVISOR_BRIDGE_BASE ADVISOR_BRIDGE_HMAC_SECRET
export ADVISOR_RESPONDER="${ADVISOR_RESPONDER:-orca}"
export ADVISOR_RESPONDER_TIMEOUT_MS="${ADVISOR_RESPONDER_TIMEOUT_MS:-120000}"
export ADVISOR_RESPONDER_MAX_BUDGET_USD="${ADVISOR_RESPONDER_MAX_BUDGET_USD:-0.25}"
worker_id="${ADVISOR_BRIDGE_WORKER_ID:-$(hostname -s 2>/dev/null || echo local)-advisor-bridge}"
interval="${ADVISOR_BRIDGE_INTERVAL_MS:-500}"
exec "$NODE_BIN" "$bridge" --interval "$interval" --worker-id "$worker_id" --responder orca
