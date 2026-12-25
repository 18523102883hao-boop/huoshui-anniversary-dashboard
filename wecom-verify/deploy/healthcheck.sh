#!/usr/bin/env bash
# 本机/反代健康检查：只输出布尔式状态，不输出 Location/state/code。
# 用法：
#   deploy/healthcheck.sh                              # 默认检查 http://127.0.0.1:${PORT:-8781}/wecom-verify
#   deploy/healthcheck.sh https://28water.cn/wecom-verify   # 检查公网 HTTPS 入口
set -euo pipefail

PORT="${PORT:-8781}"
BASE_URL="${1:-http://127.0.0.1:${PORT}/wecom-verify}"

echo "[1/3] healthz"
curl --fail --silent --show-error --max-time 5 --noproxy '*' "${BASE_URL}/healthz"
echo

echo "[2/3] start route (expect 302)"
START_CODE="$(curl --silent --show-error --max-time 5 --noproxy '*' -o /dev/null -w '%{http_code}' "${BASE_URL}/start")"
if [ "${START_CODE}" != "302" ]; then
  echo "unexpected /start status: ${START_CODE}" >&2
  exit 1
fi
echo "start_status=${START_CODE}"

echo "[3/3] landing route (expect 200)"
curl --fail --silent --show-error --max-time 5 --noproxy '*' -o /dev/null "${BASE_URL}/"
echo "ok"
