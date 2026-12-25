#!/usr/bin/env bash
# 构建最小部署包（只含服务端与部署模板，不含测试与模拟端点），输出到 wecom-verify/.release/
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${ROOT}/.release"
OUT="${1:-${OUT_DIR}/wecom-verify-deploy.tar.gz}"
mkdir -p "$(dirname "${OUT}")"

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE}"' EXIT
mkdir -p "${STAGE}/wecom-verify/deploy"

install -m 644 "${ROOT}/server.py" "${STAGE}/wecom-verify/server.py"
install -m 644 "${ROOT}/README.md" "${STAGE}/wecom-verify/README.md"
for name in wecom-verify.service nginx-wecom-verify.conf wecom-verify.env.example; do
  install -m 644 "${ROOT}/deploy/${name}" "${STAGE}/wecom-verify/deploy/${name}"
done
install -m 755 "${ROOT}/deploy/healthcheck.sh" "${STAGE}/wecom-verify/deploy/healthcheck.sh"

(cd "${STAGE}" && COPYFILE_DISABLE=1 tar -czf "${OUT}" wecom-verify)
echo "${OUT}"
