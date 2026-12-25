#!/usr/bin/env bash
# 生成 S4 生产上线包（幂等）：
#   - 由仓库源 SQL 生成单事务包装版 db/02-migrate.sql 与 db/04-rollback-l3.sql；
#   - 汇总 deploy-s4-prod.sh / verify-s4-session.sh / RUNBOOK.md / db/*.sql / 应用制品 tar.gz；
#   - 输出到 operations-console/.release/s4-prod-<rev12>/ 并生成 MANIFEST.sha256 与压缩包。
# 不触碰生产、不打印任何密钥。
set -Eeuo pipefail
umask 022

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ops_dir="$(cd "$script_dir/../.." && pwd)"
repo_root="$(cd "$ops_dir/.." && pwd)"
rev="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || true)"
if ! [[ "$rev" =~ ^[0-9a-f]{40}$ ]]; then
  printf '[中止] 无法解析当前 HEAD 提交（%s）；请在已提交的工作树构建\n' "${rev:-unknown}" >&2
  exit 1
fi
short="${rev:0:12}"
artifact="$ops_dir/.release/coachmate-operations-${short}.tar.gz"
if [ ! -f "$artifact" ]; then
  printf '[中止] 未找到应用制品 %s；请先执行 npm ci && npm test && npm run typecheck && npm run package\n' "$artifact" >&2
  exit 1
fi
if [ -f "$artifact.sha256" ]; then
  (cd "$(dirname "$artifact")" && shasum -a 256 -c "$(basename "$artifact").sha256")
fi

migration_src="$ops_dir/sql/20261222_advisor_bridge_and_task_idempotency.sql"
rollback_src="$ops_dir/deploy/s4-advisor-rollback.sql"
[ -s "$migration_src" ] || { printf '[中止] 缺少 %s\n' "$migration_src" >&2; exit 1; }
[ -s "$rollback_src" ] || { printf '[中止] 缺少 %s\n' "$rollback_src" >&2; exit 1; }
if grep -qE '^(BEGIN|COMMIT|ROLLBACK);' "$migration_src" "$rollback_src"; then
  printf '[中止] 源 SQL 已包含顶层事务语句，拒绝重复包装\n' >&2
  exit 1
fi

# 新增同步最小权限/匿名收权 SQL 源文件自带 BEGIN/COMMIT，构建时直接拷贝并校验事务包裹
sync_sql_src="$ops_dir/sql/20261223_sync_least_privilege.sql"
revoke_sql_src="$ops_dir/sql/20261224_revoke_anon_public_reads.sql"
deals_sql_src="$ops_dir/sql/20261225_sync_deals_upsert.sql"
for f in "$sync_sql_src" "$revoke_sql_src" "$deals_sql_src"; do
  [ -s "$f" ] || { printf '[中止] 缺少 %s\n' "$f" >&2; exit 1; }
  grep -qE '^BEGIN;' "$f" || { printf '[中止] %s 缺少 BEGIN;\n' "$f" >&2; exit 1; }
  grep -qE '^COMMIT;' "$f" || { printf '[中止] %s 缺少 COMMIT;\n' "$f" >&2; exit 1; }
done

out="$ops_dir/.release/s4-prod-${short}"
rm -rf "$out"
mkdir -p "$out/db" "$out/local/sales28-advisor/scripts" "$out/local/sales28-advisor/src" "$out/local/huoshui-sync" "$out/launchd"

{
  printf '%s\n' '-- S4 数据库迁移（单事务包装版；源文件：operations-console/sql/20261222_advisor_bridge_and_task_idempotency.sql）'
  printf '%s\n' '-- 生成时间（UTC）：'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\n' '-- 用法：Supabase SQL Editor 整段执行，或 psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f 02-migrate.sql'
  printf '%s\n' '-- 说明：可重复执行（幂等）；单事务内失败自动回滚；末尾 NOTIFY pgrst 在提交后生效并重载 PostgREST schema。'
  printf '%s\n\n' 'BEGIN;'
  cat "$migration_src"
  printf '\n%s\n' 'COMMIT;'
} >"$out/db/02-migrate.sql"

{
  printf '%s\n' '-- S4 数据库回滚（L3，单事务包装版；源文件：operations-console/deploy/s4-advisor-rollback.sql）'
  printf '%s\n' '-- 生成时间（UTC）：'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\n' '-- 警告：会 DROP 三张新增 advisor_* 表（含全部数据）并恢复 assessment_director_task_mutate 原实现；执行前先运行 03b-export-advisor-data.sql 导出数据。'
  printf '%s\n' '-- 用法：Supabase SQL Editor 整段执行，或 psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f 04-rollback-l3.sql'
  printf '%s\n\n' 'BEGIN;'
  cat "$rollback_src"
  printf '\n%s\n' 'COMMIT;'
} >"$out/db/04-rollback-l3.sql"

cp -p "$script_dir/deploy-s4-prod.sh" "$out/deploy-s4-prod.sh"
cp -p "$script_dir/verify-s4-session.sh" "$out/verify-s4-session.sh"
cp -p "$script_dir/configure-advisor-env.sh" "$out/configure-advisor-env.sh"
cp -p "$script_dir/run-local-advisor-bridge.sh" "$out/local/run-local-advisor-bridge.sh"
cp -p "$script_dir/install-local-runtime.sh" "$out/install-local-runtime.sh"
cp -p "$script_dir/mint-advisor-bridge-token.mjs" "$out/mint-advisor-bridge-token.mjs"
cp -p "$script_dir/RUNBOOK.md" "$out/RUNBOOK.md"
cp -p "$script_dir/check-pr5-config.py" "$out/check-pr5-config.py"
mkdir -p "$out/local/douyin-config"
for source in douyin-core.mjs auth-core.mjs store-utils.mjs; do
  cp -p "$ops_dir/src/$source" "$out/local/douyin-config/$source"
done
cp -p "$script_dir"/db/0*.sql "$out/db/"
cp -p "$sync_sql_src" "$out/db/06-sync-least-privilege.sql"
cp -p "$deals_sql_src" "$out/db/10-sync-deals-upsert.sql"
cp -p "$ops_dir/sql/20261221_manager_daily_reports.sql" "$out/db/11-manager-report-source-health.sql"
cp -p "$ops_dir/sql/20261223_marketing_pilot_schema.sql" "$out/db/12-marketing-capture-guard.sql"
cp -p "$revoke_sql_src" "$out/db/08-revoke-anon-public-reads.sql"
cp -p "$script_dir/launchd/com.hao.sales28-advisor-bridge.plist" "$out/launchd/com.hao.sales28-advisor-bridge.plist"
cp -p "$ops_dir/scripts/advisor-bridge.mjs" "$out/local/sales28-advisor/scripts/advisor-bridge.mjs"
cp -p "$ops_dir/scripts/advisor-orca-responder.mjs" "$out/local/sales28-advisor/scripts/advisor-orca-responder.mjs"
cp -p "$ops_dir/src/advisor-core.mjs" "$out/local/sales28-advisor/src/advisor-core.mjs"
cp -p "$ops_dir/src/store-utils.mjs" "$out/local/sales28-advisor/src/store-utils.mjs"
cp -p "$repo_root/scripts/build_sales28_daily_facts.py" "$out/local/huoshui-sync/build_sales28_daily_facts.py"
cp -p "$repo_root/scripts/sync_manager_reports.py" "$out/local/huoshui-sync/sync_manager_reports.py"
cp -p "$repo_root/scripts/run_sales28_refresh.py" "$out/local/huoshui-sync/run_sales28_refresh.py"
cp -p "$repo_root/scripts/run_sales28_refresh_and_ingest.py" "$out/local/huoshui-sync/run_sales28_refresh_and_ingest.py"
cp -p "$repo_root/operations-sync/sync_deals.py" "$out/local/huoshui-sync/sync_deals.py"
cp -p "$repo_root/sync_workload.py" "$out/local/huoshui-sync/sync_workload.py"
cp -p "$artifact" "$out/"
if [ -f "$artifact.sha256" ]; then cp -p "$artifact.sha256" "$out/"; fi
artifact_build="$(shasum -a 256 "$ops_dir/dist-web/index.html" | awk '{print $1}')"
artifact_release_build="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("build",""))' "$ops_dir/dist-web/release.json" 2>/dev/null || true)"
if [ -n "$artifact_release_build" ] && [ "$artifact_release_build" != "$artifact_build" ]; then
  printf '[中止] dist-web/release.json 与当前构建 index.html 不一致，请重新 npm run package\n' >&2
  exit 1
fi
{
  printf 'RELEASE_REVISION=%s\n' "$rev"
  printf 'RELEASE_BUILD=%s\n' "$artifact_build"
  printf 'RELEASE_ARTIFACT=%s\n' "$(basename "$artifact")"
  printf 'RELEASE_ARTIFACT_SHA256=%s\n' "$(shasum -a 256 "$artifact" | awk '{print $1}')"
} >"$out/release-meta.env"
chmod 755 "$out/deploy-s4-prod.sh" "$out/verify-s4-session.sh" "$out/configure-advisor-env.sh" "$out/install-local-runtime.sh" "$out/local/run-local-advisor-bridge.sh"
chmod 755 "$out/mint-advisor-bridge-token.mjs" 2>/dev/null || true
find "$out" -type f -exec chmod 644 {} +
chmod 755 "$out/deploy-s4-prod.sh" "$out/verify-s4-session.sh" "$out/configure-advisor-env.sh" "$out/install-local-runtime.sh" "$out/local/run-local-advisor-bridge.sh" "$out/mint-advisor-bridge-token.mjs"
find "$out" -type d -exec chmod 755 {} +

(
  cd "$out"
  chmod 644 "$out/RUNBOOK.md" 2>/dev/null || true
  find . -type f ! -name 'MANIFEST.sha256' -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 >MANIFEST.sha256
  shasum -a 256 -c MANIFEST.sha256 >/dev/null
)

bundle="$ops_dir/.release/s4-prod-${short}.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$bundle" -C "$(dirname "$out")" "$(basename "$out")"
(cd "$(dirname "$bundle")" && shasum -a 256 "$(basename "$bundle")" >"$(basename "$bundle").sha256")

printf 'S4_PROD_PACKAGE_OK\n'
printf '上线包目录：%s\n' "$out"
printf '上线包压缩：%s\n' "$bundle"
printf '包 SHA-256：%s\n' "$(shasum -a 256 "$bundle" | awk '{print $1}')"
printf '应用制品：%s\n' "$artifact"
printf '制品 SHA-256：%s\n' "$(shasum -a 256 "$artifact" | awk '{print $1}')"
