#!/usr/bin/env bash
# =============================================================================
# S4 经营中枢生产发布 / 回滚脚本（无任何密钥；幂等；失败自动恢复）
#
# 现网拓扑（与 2026-12-21 Stage 3 生产发布一致）：
#   - nginx /etc/nginx/conf.d/cqbuddy.conf 直接按路由分流 4178(CoachMate 体测) 与 4179(经营 BFF)；
#     无 4180 edge 服务；仅需给 4179 的 API 分流正则补上 advisor（保留既有 manager-reports 等路由）；
#   - /opt/coachmate-operations 为指向 /opt/coachmate-operations-<rev12> 的软链；
#   - 服务：coachmate-operations.service（4179）、coachmate-assessment-console.service（4178，绝不改动）。
#
# 用法：
#   bash deploy-s4-prod.sh                  # 预检 → 备份 → 解包校验 → nginx 路由补丁 → 软链切换 → 重启 4179 → 冒烟（失败自动恢复）
#   bash deploy-s4-prod.sh --preflight-only # 仅只读预检（不修改任何线上文件/服务）
#   bash deploy-s4-prod.sh --smoke          # 仅公网只读冒烟（可任意机器执行，无需 root）
#   bash deploy-s4-prod.sh --rollback-l1    # L1 快速降级：备份并移除 ADVISOR_*、重启 4179（不动数据库）
#   bash deploy-s4-prod.sh --rollback-l2    # L2 应用回滚：恢复 nginx 备份 + 软链回上一版 + 重启 4179（不动数据库）
#   bash deploy-s4-prod.sh --rollback-l3    # L3 数据库回滚：需 psql + PROD_DB_URL；否则按提示在 Supabase SQL Editor 执行 db/03b、04、05
#
# 安全边界：
#   - 不启用未审批的真实 Orca responder / 自动化 ingest；不新增 ADVISOR_* 环境变量（参谋区安全降级）；
#   - 不触碰 CoachMate 4178、tv/、report/、operations-sync/、既有 Orca 自动化与 45894/45896 预览；
#   - 不打印任何环境变量值/令牌/密钥；环境文件备份仅 root 可读。
#
# 可选环境变量：
#   S4_UPLOAD_DIR   制品/脚本/状态文件目录（默认脚本所在目录）
#   S4_PKG          应用制品 tar.gz 路径（默认 $S4_UPLOAD_DIR/coachmate-operations-75f297c8dd1f.tar.gz，
#                   若不存在则回退查找 $HOME/coachmate-operations-75f297c8dd1f.tar.gz）
#   S4_STATE_FILE   部署成功状态文件（默认 $S4_UPLOAD_DIR/s4-last-deploy.env）
#   S4_ORIGIN       公网入口（默认 https://www.cqbuddy.com）
#   PROD_DB_URL     仅 --rollback-l3 使用（请通过受控环境注入，勿写入命令行历史/仓库）
#   S4_SQL_DIR      db/*.sql 所在目录（默认脚本同级 db/）
# =============================================================================
set -Eeuo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
upload="${S4_UPLOAD_DIR:-$script_dir}"
say() { printf '%s\n' "$*"; }
die() { printf '\n[中止] %s\n' "$*" >&2; exit 1; }

# 候选制品期望值：默认内置本次基线；若同包提供 release-meta.env（由 build-s4-prod-package.sh 按当前提交生成），
# 则读取并严格校验后用于 SHA-256 / release.json / index.html 校验（不跳过任何校验）。
new_rev='75f297c8dd1fd9f80c26fe25cb9e1bd8f088434a'
new_build='1c17f5c3144836dfe739dad6c7bb57947510186860ad34ff56447cffcd84989b'   # dist-web/index.html SHA-256
want_sha='49fdaefde3e67204e339c43566e558662480ae4dc6a445991903a2a4b71030b7'    # 应用制品 tar.gz SHA-256
meta_file="${S4_RELEASE_META:-$upload/release-meta.env}"
meta_required=0
case "${1:-}" in ''|deploy|--preflight-only|preflight) meta_required=1 ;; esac
if [ -f "$meta_file" ]; then
  meta_get() { grep -m1 -E "^${1}=" "$meta_file" 2>/dev/null | cut -d= -f2- | tr -d '\r\n' || true; }
  m_rev="$(meta_get RELEASE_REVISION)"
  m_build="$(meta_get RELEASE_BUILD)"
  m_sha="$(meta_get RELEASE_ARTIFACT_SHA256)"
  if ! [[ "$m_rev" =~ ^[0-9a-f]{40}$ ]] || ! [[ "$m_build" =~ ^[0-9a-f]{64}$ ]] || ! [[ "$m_sha" =~ ^[0-9a-f]{64}$ ]]; then
    die "release-meta.env 格式无效（需 RELEASE_REVISION/RELEASE_BUILD/RELEASE_ARTIFACT_SHA256）"
  fi
  new_rev="$m_rev"
  new_build="$m_build"
  want_sha="$m_sha"
elif [ "$meta_required" = 1 ]; then
  die "缺少 release-meta.env（${meta_file}）：请使用 build-s4-prod-package.sh 生成的完整上线包目录，不能跳过制品/构建校验"
fi
new_short="${new_rev:0:12}"
old_expected_revs='490a1abd841b7ddb36d0c9d479111a2eaf4092de 75f297c8dd1fd9f80c26fe25cb9e1bd8f088434a'  # 允许的部署前基线（Stage 3 / S4 首版）
tv_js_sha='79fbb154db8eab5e35600eff7fe7a39c9a0a1417d5876850aac26a54ad86cebd'      # TV4（不得变化）
new_root="/opt/coachmate-operations-${new_short}"
old_rev_allowed() { case " ${old_expected_revs} " in *" ${1} "*) return 0 ;; *) return 1 ;; esac; }
live=/opt/coachmate-operations
ops=coachmate-operations.service
assess=coachmate-assessment-console.service
env_file=/etc/coachmate-operations.env
nginx_conf=/etc/nginx/conf.d/cqbuddy.conf
origin="${S4_ORIGIN:-https://www.cqbuddy.com}"

pkg="${S4_PKG:-$upload/coachmate-operations-${new_short}.tar.gz}"
if [ ! -f "$pkg" ] && [ -z "${S4_PKG:-}" ] && [ -f "$HOME/coachmate-operations-${new_short}.tar.gz" ]; then
  pkg="$HOME/coachmate-operations-${new_short}.tar.gz"
  if [ -z "${S4_UPLOAD_DIR:-}" ]; then upload="$HOME"; fi
fi
info="${S4_STATE_FILE:-$upload/s4-last-deploy.env}"
sql_dir="${S4_SQL_DIR:-$script_dir/db}"

if [ "$(id -u)" -eq 0 ]; then SUDO=(); else SUDO=(sudo); fi

if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi

sha256_file() {
  local file=$1
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$file" | awk '{print $1}'
  else shasum -a 256 "$file" | awk '{print $1}'; fi
}
sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum | awk '{print $1}'
  else shasum -a 256 | awk '{print $1}'; fi
}
http_code() {
  local url=$1 code
  code=$(curl -sS --max-time 25 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)
  if [ -z "$code" ] || [ "$code" = "000" ]; then
    sleep 1
    code=$(curl -sS --max-time 25 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null || true)
  fi
  printf '%s' "${code:-000}"
}

wait_ops_health() {
  local out=$1 rev=$2 build=${3:-} i
  for i in $(seq 1 60); do
    if curl -fsS --max-time 2 http://127.0.0.1:4179/api/health >"$out" 2>/dev/null; then
      if "$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1])).data; if(!d?.configured||d.release?.revision!==process.argv[2]||(process.argv[3]&&d.release?.build!==process.argv[3])) process.exit(1);' "$out" "$rev" "$build" 2>/dev/null; then
        return 0
      fi
    fi
    sleep 0.5
  done
  return 1
}

curl_fetch() {
  local url=$1 out=$2
  curl -fsS --max-time 25 "$url" -o "$out" 2>/dev/null || { sleep 1; curl -fsS --max-time 25 "$url" -o "$out"; }
}

same_public_health() {
  local out=$1 base=$2
  curl_fetch "$origin/assessment/api/health" "$out" || return 1
  "$NODE_BIN" -e 'const fs=require("node:fs"); const a=JSON.parse(fs.readFileSync(process.argv[1])).data; const b=JSON.parse(fs.readFileSync(process.argv[2])).data; if(!a?.configured||JSON.stringify(a.release)!==JSON.stringify(b.release)) process.exit(1);' "$out" "$base"
}

check_status() {
  local path=$1 want=$2 code
  code=$(http_code "$origin$path")
  if [ "$code" != "$want" ]; then
    printf '  不符：%s 期望 HTTP %s，实际 %s\n' "$path" "$want" "$code" >&2
    return 1
  fi
  printf '  OK  %s → %s\n' "$path" "$code"
}

smoke_sequence() {
  local spec path want
  for spec in \
    '/assessment/api/health:200' \
    '/assessment/:200' \
    '/assessment/.env:404' \
    '/.env:404' \
    '/assessment/performance:401' \
    '/assessment/tasks:401' \
    '/assessment/manager-reports:401' \
    '/assessment/api/manager-reports/overview:401' \
    '/assessment/api/advisor/briefs/latest?kind=morning:401' \
    '/assessment/api/advisor/jobs/00000000-0000-4000-8000-000000000000:401' \
    '/assessment/api/performance/snapshot:401' \
    '/assessment/api/tv/snapshot:401' \
    '/assessment/api/report:401' \
    '/assessment/tv:200' \
    '/assessment/report:200' \
    '/console/performance?view=year:308'
  do
    path="${spec%:*}"; want="${spec##*:}"
    check_status "$path" "$want" || return 1
  done
}

usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

# 生成 nginx 路由补丁计划（不修改线上文件）：仅确保 4179 页面/API 分流正则包含必需 token。
plan_nginx() {
  local dst=$1
  "${SUDO[@]}" python3 - "$nginx_conf" "$dst" <<'PY'
import re, sys
src, dst = sys.argv[1], sys.argv[2]
text = open(src, encoding='utf-8').read()
if text.count('# BEGIN coachmate-split-routes') != 1 or text.count('# END coachmate-split-routes') != 1:
    sys.exit('缺少唯一的 coachmate-split-routes 标记')
b = text.index('# BEGIN coachmate-split-routes')
e = text.index('# END coachmate-split-routes')
replacements = []

page_canonical = ['ops-assets', 'performance', 'tasks', 'manager-reports', 'social-media', 'report', 'tv-control', 'tv']
api_canonical = ['performance', 'tasks', 'manager-reports', 'advisor', 'report', 'tv', 'auth/wecom']
page_pat = re.compile(r'(?m)^([ \t]*)location ~ \^(/assessment)/\(\?:([^)\n]+)\)\(\?:/\|\$\) \{([ \t]*)$')
api_pat = re.compile(r'(?m)^([ \t]*)location ~ \^(/assessment/api)/\(\?:([^)\n]+)\)\(\?:/\|\$\) \{([ \t]*)$')
pm = [m for m in page_pat.finditer(text) if 'ops-assets' in m.group(3).split('|')]
am = [m for m in api_pat.finditer(text) if 'performance' in m.group(3).split('|')]
if len(pm) != 1:
    sys.exit(f'预期恰好 1 处 4179 页面 location（含 ops-assets），实际 {len(pm)} 处')
if len(am) != 1:
    sys.exit(f'预期恰好 1 处 4179 API location（含 performance），实际 {len(am)} 处')
for m in pm + am:
    if not (b < m.start() < e):
        sys.exit('4179 location 不在 coachmate-split-routes 标记块内')

def plan_line(m, canonical, required, label):
    tokens = m.group(3).split('|')
    unexpected = [t for t in tokens if t not in canonical]
    missing = [t for t in required if t not in tokens]
    if unexpected or missing:
        sys.exit(f'{label} 路由不符合预期：tokens={tokens} unexpected={unexpected} missing={missing}')
    desired = f"{m.group(1)}location ~ ^{m.group(2)}/(?:{'|'.join(canonical)})(?:/|$) {{{m.group(4)}"
    return desired, desired != m.group(0)

new_page, page_changed = plan_line(pm[0], page_canonical,
    ['ops-assets', 'performance', 'tasks', 'social-media', 'report', 'tv-control', 'tv'], '页面')
new_api, api_changed = plan_line(am[0], api_canonical,
    ['performance', 'tasks', 'report', 'tv', 'auth/wecom'], 'API')
if page_changed:
    replacements.append((pm[0].start(), pm[0].end(), new_page))
if api_changed:
    replacements.append((am[0].start(), am[0].end(), new_api))

# 统一入口根路径：/assessment/ 由经营端 S4 经营首页（4179）承接；体测子路径仍由 4178 承接。
root_pat = re.compile(r'(?m)^([ \t]*)location\s*=\s*/assessment/\s*\{')
rm = list(root_pat.finditer(text))
if len(rm) != 1:
    sys.exit(f'预期恰好 1 处 location = /assessment/，实际 {len(rm)} 处')
root_m = rm[0]
if not (b < root_m.start() < e):
    sys.exit('location = /assessment/ 不在 coachmate-split-routes 标记块内')
open_idx = text.find('{', root_m.start())
depth = 0
close_idx = None
for idx in range(open_idx, len(text)):
    if text[idx] == '{':
        depth += 1
    elif text[idx] == '}':
        depth -= 1
        if depth == 0:
            close_idx = idx + 1
            break
if close_idx is None:
    sys.exit('无法解析 location = /assessment/ 配置块')
root_block = text[root_m.start():close_idx]
proxy_passes = re.findall(r'proxy_pass\s+http://127\.0\.0\.1:(\d+);', root_block)
if len(proxy_passes) != 1 or proxy_passes[0] not in ('4178', '4179'):
    sys.exit(f'location = /assessment/ 的 proxy_pass 不符合预期：{proxy_passes}')
root_changed = False
if proxy_passes[0] != '4179':
    proxy_match = re.search(r'proxy_pass\s+http://127\.0\.0\.1:4178;', root_block)
    if not proxy_match:
        sys.exit('无法定位 location = /assessment/ 的 4178 proxy_pass')
    abs_start = root_m.start() + proxy_match.start()
    abs_end = root_m.start() + proxy_match.end()
    replacements.append((abs_start, abs_end, 'proxy_pass http://127.0.0.1:4179;'))
    root_changed = True

# 按位置倒序应用替换，避免偏移失效
text2 = text
for start, end, repl in sorted(replacements, key=lambda x: x[0], reverse=True):
    text2 = text2[:start] + repl + text2[end:]

res_pm = [m for m in page_pat.finditer(text2) if 'ops-assets' in m.group(3).split('|')]
res_am = [m for m in api_pat.finditer(text2) if 'performance' in m.group(3).split('|')]
if len(res_pm) != 1 or len(res_am) != 1:
    sys.exit('补丁后 4179 路由数量异常')
if '|advisor|' not in res_am[0].group(0):
    sys.exit('补丁后 API 路由缺少 advisor')
if 'manager-reports' not in res_pm[0].group(0) or 'manager-reports' not in res_am[0].group(0):
    sys.exit('补丁后路由缺少 manager-reports')
res_root = list(root_pat.finditer(text2))
if len(res_root) != 1:
    sys.exit('补丁后 location = /assessment/ 数量异常')
o = text2.find('{', res_root[0].start())
d = 0
c = None
for idx in range(o, len(text2)):
    if text2[idx] == '{':
        d += 1
    elif text2[idx] == '}':
        d -= 1
        if d == 0:
            c = idx + 1
            break
if c is None or 'proxy_pass http://127.0.0.1:4179;' not in text2[res_root[0].start():c]:
    sys.exit('补丁后 location = /assessment/ 未指向 4179')
if 'location ~ ^/assessment/(?:assessment-assets|overview|assessment|students|coaches)' not in text2:
    sys.exit('补丁后 4178 体测子路径 location 缺失或被改动')
changed = bool(page_changed or api_changed or root_changed)
open(dst, 'w', encoding='utf-8').write(text2)
print('NGINX_PATCH_PLAN_OK changed=' + ('True' if changed else 'False'))
PY
}

capture_baseline() {
  local dir=$1
  base_4178="$dir/baseline-4178.json"
  base_4179="$dir/baseline-4179.json"
  base_public="$dir/baseline-public.json"
  curl_fetch http://127.0.0.1:4178/api/health "$base_4178" || die "4178 健康检查失败（CoachMate 基线不可用）"
  curl_fetch http://127.0.0.1:4179/api/health "$base_4179" || die "4179 健康检查失败"
  curl_fetch "$origin/assessment/api/health" "$base_public" || die "公网 /assessment/api/health 检查失败"
  "$NODE_BIN" -e 'const fs=require("node:fs"); const [a,o,p]=process.argv.slice(1).map(f=>JSON.parse(fs.readFileSync(f,"utf8")).data); if(!a?.configured||!o?.configured||!p?.configured||!a.release?.revision||!o.release?.revision) process.exit(1); if(JSON.stringify(a.release)!==JSON.stringify(p.release)) process.exit(1); console.log(JSON.stringify({assessment:a.release,operations:o.release}));' "$base_4178" "$base_4179" "$base_public" \
    || die "线上基线健康响应异常（4178/4179/公网 release 不一致或未配置）"
  old_rev="$("$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).data; if(!d?.release?.revision) process.exit(1); process.stdout.write(d.release.revision);' "$base_4179")"
  old_build="$("$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).data; process.stdout.write(String(d?.release?.build ?? ""));' "$base_4179")"
  local tmp_root="$dir/baseline-root.html" tmp_tv="$dir/baseline-tv-app.js"
  curl_fetch "$origin/assessment/" "$tmp_root" || die "无法获取公网 /assessment/ 基线"
  curl_fetch "$origin/assessment/tv/assets/tv-app.js" "$tmp_tv" || die "无法获取公网 tv-app.js 基线"
  base_root_sha="$(sha256_file "$tmp_root")"
  base_tv_sha="$(sha256_file "$tmp_tv")"
  [ "$base_tv_sha" = "$tv_js_sha" ] || die "TV4 脚本哈希与预期不一致：${base_tv_sha}（基线异常，停止）"
  base_4178_asset="$(NODE_BIN="$NODE_BIN" "$NODE_BIN" -e 'const fs=require("node:fs"); const t=fs.readFileSync(process.argv[1],"utf8"); const m=t.match(/src="(\/assessment\/assessment-assets\/[^"]+\.js)"/); if(m) process.stdout.write(m[1]);' "$tmp_root" 2>/dev/null || true)"
  base_4178_asset_sha=""
  if [ -n "$base_4178_asset" ]; then
    local tmp_asset="$dir/baseline-4178-asset.js"
    curl_fetch "$origin$base_4178_asset" "$tmp_asset" || die "无法获取 4178 入口资产基线（${base_4178_asset}）"
    base_4178_asset_sha="$(sha256_file "$tmp_asset")"
  fi
}

env_key_nonempty() {
  local key=$1
  grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=.+" "$env_file" 2>/dev/null
}
env_key_any() {
  local key=$1
  grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=" "$env_file" 2>/dev/null
}

read_advisor_env_flags() {
  env_has_advisor_token=0; env_has_advisor_hmac=0
  if env_key_nonempty ADVISOR_BRIDGE_TOKEN; then env_has_advisor_token=1; fi
  if env_key_nonempty ADVISOR_BRIDGE_HMAC_SECRET; then env_has_advisor_hmac=1; fi
  env_has_advisor_both=0
  if [ "$env_has_advisor_token" = 1 ] && [ "$env_has_advisor_hmac" = 1 ]; then env_has_advisor_both=1; fi
}

# =============================================================================
# 模式分发
# =============================================================================
mode='deploy'
case "${1:-}" in
  ''|deploy) mode=deploy ;;
  --preflight-only|preflight) mode=preflight ;;
  --smoke|smoke) mode=smoke ;;
  --rollback-l1) mode=rollback_l1 ;;
  --rollback-l2) mode=rollback_l2 ;;
  --rollback-l3) mode=rollback_l3 ;;
  -h|--help) usage; exit 0 ;;
  *) die "未知参数：${1}（可用：--preflight-only | --smoke | --rollback-l1 | --rollback-l2 | --rollback-l3 | --help）" ;;
esac

if [ "$mode" = "smoke" ]; then
  command -v curl >/dev/null 2>&1 || die "缺少 curl"
  [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "缺少 node"
  say "== S4 公网只读冒烟（${origin}） =="
  smoke_sequence || die "冒烟检查存在失败项"
  health_tmp="$(mktemp)"
  trap 'rm -f "$health_tmp"' EXIT
  curl -fsS --max-time 20 "$origin/assessment/api/health" >"$health_tmp" || die "无法获取 /assessment/api/health"
  "$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1])).data; if(!d?.configured||!d?.release?.revision) { console.error("health 未配置或缺少 release"); process.exit(1); } console.log("  health configured=true release=" + d.release.revision.slice(0,12) + " build=" + String(d.release.build||"").slice(0,12));' "$health_tmp" || die "health 响应异常"
  tv_file="$(mktemp)"
  curl_fetch "$origin/assessment/tv/assets/tv-app.js" "$tv_file" || die "无法获取 tv-app.js"
  tv_sha="$(sha256_file "$tv_file")"; rm -f "$tv_file"
  [ "$tv_sha" = "$tv_js_sha" ] || die "TV4 脚本哈希变化：$tv_sha"
  say "  OK  TV4 脚本哈希未变化"
  say "S4_SMOKE_OK"
  exit 0
fi

if [ "$mode" = "rollback_l3" ]; then
  sql_file="$sql_dir/04-rollback-l3.sql"
  export_file="$sql_dir/03b-export-advisor-data.sql"
  verify_file="$sql_dir/05-verify-rollback.sql"
  [ -f "$sql_file" ] && [ -f "$export_file" ] && [ -f "$verify_file" ] || die "缺少 db 回滚 SQL 文件（期望目录 ${sql_dir}）"
  if ! command -v psql >/dev/null 2>&1 || [ -z "${PROD_DB_URL:-}" ]; then
    say "未检测到 psql 或 PROD_DB_URL：当前终端无法直接连库，请改在 Supabase SQL Editor 按顺序整段执行："
    say "  1) $export_file"
    say "     —— 导出 advisor_briefs / advisor_jobs / advisor_effect_observations 数据并保存结果（受控位置）"
    say "  2) $sql_file"
    say "     —— 单事务删除新增 RPC/三张表/桥角色，并还原 assessment_director_task_mutate 原实现（末尾 NOTIFY pgrst）"
    say "  3) $verify_file"
    say "     —— 核对全部 ok = true"
    say "若在具备 psql 的运维机执行：export PROD_DB_URL='<受控连接串>' 后运行 bash $0 --rollback-l3"
    exit 2
  fi
  command -v psql >/dev/null 2>&1 || die "缺少 psql"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  out_dir="${S4_UPLOAD_DIR:-$upload}"
  export_json="$out_dir/s4-advisor-export-$stamp.json"
  say "== L3 数据库回滚（${stamp}） =="
  say "1/3 导出三张新增表数据 → ${export_json}（仅属主可读）"
  psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -At -f "$export_file" >"$export_json" || { rm -f "$export_json"; die "数据导出失败，未执行回滚"; }
  chmod 600 "$export_json"
  [ -s "$export_json" ] || { rm -f "$export_json"; die "导出结果为空，未执行回滚"; }
  "$NODE_BIN" -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));' "$export_json" || die "导出结果不是有效 JSON，未执行回滚"
  say "2/3 执行回滚 SQL（单事务）"
  psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f "$sql_file" || die "回滚 SQL 执行失败（事务已回滚，未产生部分变更）"
  say "3/3 回滚后核对"
  verify_out="$(psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -At -F '|' -f "$verify_file")" || die "回滚核对查询执行失败"
  printf '%s\n' "$verify_out" | tee "$out_dir/s4-rollback-l3-verify-$stamp.txt"
  printf '%s\n' "$verify_out" | awk -F'|' 'NF < 4 || $4 != "t" { bad = 1 } END { exit bad ? 1 : 0 }' \
    || die "回滚核对存在未通过项，请人工检查"
  say "S4_ROLLBACK_L3_SUCCEEDED 数据已导出至 ${export_json}；PostgREST 已由 NOTIFY pgrst 重载"
  exit 0
fi

# 其余模式需要 root/sudo、systemd、nginx、curl、node、python3
for c in curl tar systemctl nginx python3; do
  command -v "$c" >/dev/null 2>&1 || die "缺少命令：$c"
done
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "缺少 node（期望 /usr/bin/node）"
[ -f "$nginx_conf" ] || die "未找到 $nginx_conf"
[ -f "$env_file" ] || die "未找到 $env_file"
[ -L "$live" ] || die "$live 不是软链（实际：$(ls -ld "$live" 2>&1)），拒绝自动切换"
old_root="$(readlink -f "$live")"
[ -d "$old_root/operations-console/dist-web" ] || die "旧版本目录异常：$old_root"

if [ "$mode" = "preflight" ]; then
  say "== S4 只读预检（不修改线上文件/服务） =="
  say "目标版本：${new_rev}（目录 ${new_root}）"
  say "当前软链：$live → $old_root"
  # 校验顺序：候选制品完整性 → 线上只读基线 → 版本/幂等判定；任何一步不通过即中止，不跳过。
  [ -f "$pkg" ] || die "未找到制品：${pkg}（请先上传 coachmate-operations-${new_short}.tar.gz 到 $upload/）"
  pkg_sha="$(sha256_file "$pkg")"
  [ "$pkg_sha" = "$want_sha" ] || die "制品 SHA-256 不匹配：${pkg_sha}（期望 ${want_sha}）"
  say "1/4 制品：${pkg}（SHA-256 校验通过：${pkg_sha}）"
  for svc in "$ops" "$assess"; do
    if "${SUDO[@]}" systemctl is-active --quiet "$svc"; then say "服务 ${svc}：active"; else die "服务 $svc 当前不是 active"; fi
  done
  "${SUDO[@]}" systemctl is-active --quiet nginx || die "nginx 当前不是 active"
  say "2/4 nginx：active"
  tmp_plan="$(mktemp)"
  trap 'rm -f "$tmp_plan"' EXIT
  plan_out="$(plan_nginx "$tmp_plan")" || die "nginx 配置解析/生成失败"
  say "3/4 $plan_out"
  read_advisor_env_flags
  say "环境变量键存在性（只输出布尔，不打印值）：gateway_base=$(env_key_nonempty ASSESSMENT_GATEWAY_BASE && echo true || echo false) gateway_secret=$(env_key_nonempty ASSESSMENT_GATEWAY_SECRET && echo true || echo false) perf_base=$(env_key_nonempty PERFORMANCE_UPSTREAM_BASE && echo true || echo false) perf_api_key=$(env_key_nonempty PERFORMANCE_UPSTREAM_API_KEY && echo true || echo false) perf_director_token=$(env_key_nonempty PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN && echo true || echo false) advisor_bridge_token=$env_has_advisor_token advisor_hmac=$env_has_advisor_hmac"
  tmp_base="$(mktemp -d /tmp/s4-preflight.XXXXXX)"
  trap 'rm -rf "$tmp_plan" "$tmp_base"' EXIT
  capture_baseline "$tmp_base"
  say "4/4 4179 当前版本：${old_rev}（build ${old_build:0:12}）"
  say "公网基线：/assessment/ 200（sha ${base_root_sha:0:12}），tv-app.js sha ${base_tv_sha:0:12}${base_4178_asset:+，4178 入口资产 ${base_4178_asset} sha ${base_4178_asset_sha:0:12}}"
  if [ "$old_root" = "$new_root" ] && [ "$old_rev" = "$new_rev" ]; then
    say "状态：S4 目标版本已在线上（重复部署将走幂等验证路径）"
  else
    old_rev_allowed "$old_rev" || die "4179 当前版本 $old_rev 不在允许基线（${old_expected_revs}）中，请人工确认后再部署"
  fi
  say "磁盘：$(df -Pk /opt | awk 'NR==2 {print $4 " KB 可用"}')"
  say "PREFLIGHT_OK"
  exit 0
fi

if [ "$mode" = "rollback_l1" ]; then
  say "== L1 快速降级（不动数据库） =="
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_dir="${S4_UPLOAD_DIR:-$upload}/s4-rollback-l1-$stamp"
  mkdir -p "$backup_dir"; chmod 700 "$backup_dir"
  "${SUDO[@]}" cp -p "$env_file" "$backup_dir/coachmate-operations.env.bak"
  "${SUDO[@]}" chmod 600 "$backup_dir/coachmate-operations.env.bak"
  patch_out="$("${SUDO[@]}" python3 - "$env_file" <<'PY'
import os, sys, tempfile
p = sys.argv[1]
with open(p, encoding='utf-8') as f:
    lines = f.readlines()
st = os.stat(p)
out = []
removed = []
targets = ('ADVISOR_BRIDGE_TOKEN', 'ADVISOR_BRIDGE_HMAC_SECRET')
for line in lines:
    stripped = line.lstrip()
    is_export = stripped.startswith('export ')
    body = stripped[7:] if is_export else stripped
    key = body.split('=', 1)[0].strip() if '=' in body else ''
    if key in targets and not stripped.startswith('#'):
        removed.append(key)
        continue
    out.append(line)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p) or '.', prefix='.s4-env-')
os.close(fd)
with open(tmp, 'w', encoding='utf-8') as f:
    f.writelines(out)
os.chmod(tmp, st.st_mode & 0o777)
os.chown(tmp, st.st_uid, st.st_gid)
os.replace(tmp, p)
print('L1_ENV_PATCH_OK removed=' + (','.join(removed) if removed else 'none'))
PY
)"
  say "$patch_out"
  current_root="$(readlink -f "$live")"
  current_rev="$("$NODE_BIN" -e 'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.revision||""));' "$current_root/operations-console/dist-web/release.json")"
  current_build="$("$NODE_BIN" -e 'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.build||""));' "$current_root/operations-console/dist-web/release.json")"
  [ -n "$current_rev" ] || die "无法读取当前线上 release.json"
  if [[ "$patch_out" != *"removed=none"* ]]; then
    say "已移除 ADVISOR_* 并重启 $ops"
    "${SUDO[@]}" systemctl restart "$ops"
  else
    say "环境文件未包含 ADVISOR_*，无需改动；仍校验当前服务健康"
  fi
  wait_ops_health "$backup_dir/health-4179.json" "$current_rev" "$current_build" || die "4179 健康检查未通过，请人工检查 systemctl status $ops"
  "${SUDO[@]}" systemctl is-active --quiet "$ops" "$assess" || die "4179/4178 服务未全部 active"
  say "当前 4179 版本：${current_rev}（build ${current_build:0:12}）；4178 未改动"
  unit_files="$("${SUDO[@]}" systemctl list-unit-files 2>/dev/null || true)"
  case "$unit_files" in
    *coachmate-advisor-bridge*) say "提示：检测到 coachmate-advisor-bridge 单元，请确认其已停止（L1 要求停止本机 Pull Worker）" ;;
    *) say "提示：服务器上未发现 advisor-bridge 守护单元；若本机运行了 Pull Worker，请在 Worker 主机停止它" ;;
  esac
  say "L1_ROLLBACK_OK（数据库未改动；此状态下本机参谋桥接口返回 503，参谋区安全降级）"
  exit 0
fi

if [ "$mode" = "rollback_l2" ]; then
  [ -f "$info" ] || die "未找到回滚记录 ${info}（说明还未通过本脚本成功部署，或状态文件路径不同；可设置 S4_STATE_FILE 指定）"
  # shellcheck disable=SC1090
  . "$info"
  [ -n "${OLD_ROOT:-}" ] && [ -d "$OLD_ROOT/operations-console" ] || die "旧版本目录不存在：${OLD_ROOT:-<empty>}"
  [ -n "${OLD_REV:-}" ] || die "回滚记录缺少 OLD_REV"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  state_dir="$(dirname "$info")"
  current_root="$(readlink -f "$live")"
  say "== L2 应用回滚（不动数据库） =="
  say "当前软链：$live → ${current_root}；目标：${OLD_ROOT}（${OLD_REV}）"
  if [ "$current_root" != "$OLD_ROOT" ]; then
    if [ "${NGINX_CHANGED:-0}" = "1" ]; then
      [ -f "${NGINX_BACKUP:-}" ] || die "nginx 备份不存在：${NGINX_BACKUP:-<empty>}，拒绝自动回滚 nginx"
      "${SUDO[@]}" cp -p "$NGINX_BACKUP" "$nginx_conf"
      "${SUDO[@]}" nginx -t || die "恢复 nginx 备份后 nginx -t 失败，请人工检查"
      "${SUDO[@]}" systemctl reload nginx
      say "nginx 配置已恢复为部署前备份：$NGINX_BACKUP"
    else
      say "本次发布未修改 nginx，跳过 nginx 恢复"
    fi
    "${SUDO[@]}" ln -s "$OLD_ROOT" "$live.rollback.$stamp"
    "${SUDO[@]}" mv -T "$live.rollback.$stamp" "$live"
    "${SUDO[@]}" systemctl restart "$ops"
  else
    say "软链已指向旧版本，跳过切换（幂等）"
  fi
  wait_ops_health "$state_dir/rollback-4179-$stamp.json" "$OLD_REV" "${OLD_BUILD:-}" || die "回滚后 4179 健康检查未通过，请立即人工检查 systemctl status $ops 与 nginx"
  "${SUDO[@]}" systemctl is-active --quiet "$ops" "$assess" || die "回滚后 4179/4178 服务未全部 active"
  if [ -n "${BASELINE_PUBLIC:-}" ] && [ -f "$BASELINE_PUBLIC" ]; then
    same_public_health "$state_dir/rollback-public-$stamp.json" "$BASELINE_PUBLIC" || die "回滚后公网 assessment health 与基线不一致"
    say "公网 /assessment/api/health 与基线一致（4178 未受影响）"
  fi
  if [ -n "${BASELINE_ROOT_SHA:-}" ]; then
    rollback_root_file="$state_dir/rollback-root-$stamp.html"
    curl_fetch "$origin/assessment/" "$rollback_root_file" || die "回滚后无法获取 /assessment/ 页面"
    rollback_root_sha="$(sha256_file "$rollback_root_file")"
    [ "$rollback_root_sha" = "$BASELINE_ROOT_SHA" ] || die "回滚后 /assessment/ 页面哈希与部署前基线不一致"
    say "/assessment/ 入口页面与部署前基线一致"
  fi
  say "提示：L2 仅回滚应用；数据库迁移仍保留（旧版应用与迁移兼容）。如需彻底撤销数据库迁移，另行执行 L3。"
  say "S4_ROLLBACK_L2_SUCCEEDED 已回到 ${OLD_REV}（${OLD_ROOT}）"
  exit 0
fi

# =============================================================================
# 部署模式
# 校验顺序固定为：候选包 SHA-256 → 服务与只读基线采集 → 版本/幂等判定 → 备份 → 分阶段校验 → 切换；
# 任一环节失败立即中止（切换前不修改线上；切换后由 recover 自动恢复），任何分支都不跳过校验。
# =============================================================================
say "== 1/6 只读预检（候选包校验 → 线上基线 → 版本判定） =="
[ -f "$pkg" ] || die "未找到制品：${pkg}（请先上传 coachmate-operations-${new_short}.tar.gz 到 $upload/）"
pkg_sha="$(sha256_file "$pkg")"
[ "$pkg_sha" = "$want_sha" ] || die "制品 SHA-256 不匹配：${pkg_sha}（期望 ${want_sha}），请重新上传"
say "PACKAGE_SHA_OK $pkg_sha"
"${SUDO[@]}" systemctl is-active --quiet "$ops" || die "$ops 当前不是 active，先不要部署"
"${SUDO[@]}" systemctl is-active --quiet "$assess" || die "$assess 当前不是 active，先不要部署"
"${SUDO[@]}" systemctl is-active --quiet nginx || die "nginx 当前不是 active"
[ "$("${SUDO[@]}" systemctl show -p WorkingDirectory --value "$ops")" = "$live/operations-console" ] || die "$ops 的 WorkingDirectory 与预期不一致"
exec_start="$("${SUDO[@]}" systemctl show -p ExecStart --value "$ops")"
case "$exec_start" in
  *server.mjs*) ;;
  *) die "$ops 的 ExecStart 不是 server.mjs" ;;
esac

tmpdir="$(mktemp -d /tmp/s4-prod.XXXXXX)"
cleanup_tmp() { rm -rf "$tmpdir"; }
trap cleanup_tmp EXIT
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_dir="$upload/s4-backup-$stamp"

capture_baseline "$tmpdir"
say "PREFLIGHT_OK old_root=$old_root old_rev=$old_rev old_build=${old_build:0:12}"
say "  公网基线：/assessment/ sha ${base_root_sha:0:12}；tv-app.js sha ${base_tv_sha:0:12}${base_4178_asset:+；4178 入口资产 ${base_4178_asset} sha ${base_4178_asset_sha:0:12}}"
read_advisor_env_flags
say "  ADVISOR_* 环境变量：token=$env_has_advisor_token hmac=${env_has_advisor_hmac}（本次不新增/不启用）"

if [ "$old_root" = "$new_root" ]; then
  [ "$old_rev" = "$new_rev" ] || die "软链指向 $new_root 但 4179 当前版本为 ${old_rev}（期望 ${new_rev}），请人工检查"
  say "== 检测到目标版本已在线上（幂等复验；已通过候选包 SHA 与基线校验） =="
  check_status '/assessment/api/health' 200 || die "冒烟失败"
  check_status '/assessment/api/advisor/briefs/latest?kind=morning' 401 || die "冒烟失败"
  smoke_sequence || die "冒烟失败"
  root_html="$tmpdir/idempotent-root.html"
  curl_fetch "$origin/assessment/" "$root_html" || die "无法获取 /assessment/ 页面"
  root_asset="$("$NODE_BIN" -e 'const fs=require("node:fs"); const m=fs.readFileSync(process.argv[1],"utf8").match(/src="(\/assessment\/ops-assets\/[^"]+\.js)"/); if(m) process.stdout.write(m[1]);' "$root_html")"
  [ -n "$root_asset" ] || die "/assessment/ 未由经营端 S4 页面承接，拒绝判定为已部署"
  say "S4_ALREADY_DEPLOYED 版本 $new_rev 已在线上并通过只读冒烟"
  exit 0
fi
old_rev_allowed "$old_rev" || die "4179 当前版本 $old_rev 不在允许基线（${old_expected_revs}）中，请人工确认后再部署"

say "== 2/6 备份当前线上版本、配置与数据库前置提示 =="
printf '%s\n' "注意：数据库 assessment_private 定义/数据备份需按 RUNBOOK 第 3 步在 Supabase SQL Editor 执行 db/01-backup-snapshot.sql（本脚本不连接数据库）。"
mkdir -p "$backup_dir"; chmod 700 "$backup_dir"
"${SUDO[@]}" cp -p "$nginx_conf" "$backup_dir/cqbuddy.conf.before-s4"
"${SUDO[@]}" chmod 600 "$backup_dir/cqbuddy.conf.before-s4"
"${SUDO[@]}" cp -p "$env_file" "$backup_dir/coachmate-operations.env.bak"
"${SUDO[@]}" chmod 600 "$backup_dir/coachmate-operations.env.bak"
"${SUDO[@]}" systemctl cat "$ops" >"$backup_dir/coachmate-operations.service.txt" 2>/dev/null || true
readlink "$live" >"$backup_dir/old-live-symlink.txt" || true
ls -ld /opt/coachmate-operations* >"$backup_dir/opt-release-dirs.txt" 2>&1 || true
cp -p "$old_root/operations-console/dist-web/release.json" "$backup_dir/old-release.json"
cp -p "$base_4178" "$base_4179" "$base_public" "$backup_dir/"
say "  旧版本目录保持原样：${old_root}（同时归档备份至 $backup_dir/prev-release-root.tar.gz）"
"${SUDO[@]}" tar -czf "$backup_dir/prev-release-root.tar.gz" -C "$old_root" .
"${SUDO[@]}" tar -tzf "$backup_dir/prev-release-root.tar.gz" >"$backup_dir/prev-release-root.list"
grep -q 'operations-console/server.mjs' "$backup_dir/prev-release-root.list" || die "旧版本备份归档校验失败（缺少 operations-console/server.mjs）"
[ -s "$backup_dir/prev-release-root.list" ] || die "旧版本备份归档列表为空"
sha256_file "$backup_dir/prev-release-root.tar.gz" >"$backup_dir/prev-release-root.tar.gz.sha256"
say "  旧版本归档校验通过：$(wc -l < "$backup_dir/prev-release-root.list" | tr -d ' ') 个条目，SHA-256 $(cut -d' ' -f1 "$backup_dir/prev-release-root.tar.gz.sha256")"
say "  备份目录：${backup_dir}（仅 root 可读；含 nginx/env/服务定义/旧版归档，未打印任何密钥）"

say "== 3/6 解包并校验新版本到 $new_root =="
if [ -e "$new_root" ]; then
  stale="${new_root}.stale.$stamp"
  say "  发现未生效的同名目录，移至 $stale"
  "${SUDO[@]}" mv "$new_root" "$stale"
fi
"${SUDO[@]}" install -d -m 0755 "$new_root"
"${SUDO[@]}" tar -xzf "$pkg" -C "$new_root" --no-same-owner
"${SUDO[@]}" chmod -R a+rX "$new_root"
app="$new_root/operations-console"
[ -f "$app/server.mjs" ] || die "包内容异常：缺少 operations-console/server.mjs"
[ -f "$app/deploy/s4-advisor-rollback.sql" ] || die "包内容异常：缺少 deploy/s4-advisor-rollback.sql"
"$NODE_BIN" -e 'const fs=require("node:fs"),c=require("node:crypto"),p=process.argv[1];const meta=JSON.parse(fs.readFileSync(p+"/dist-web/release.json","utf8"));const hash=c.createHash("sha256").update(fs.readFileSync(p+"/dist-web/index.html")).digest("hex");if(meta.revision!==process.argv[2]||meta.build!==hash||hash!==process.argv[3]){console.error(meta,hash);process.exit(1);}' "$app" "$new_rev" "$new_build" \
  || die "包内 release.json / index.html 校验失败"
APP_DIR="$app" "$NODE_BIN" --input-type=module -e 'const { routeOwner } = await import("file://" + process.env.APP_DIR + "/src/route-owner.mjs"); const cases=[["/assessment/api/advisor/briefs/latest","operations"],["/assessment/api/advisor/ask","operations"],["/assessment/api/advisor/jobs/x","operations"],["/assessment/api/advisor/bridge/claim","operations"],["/assessment/api/health","assessment"],["/assessment/","operations"],["/assessment","operations"],["/assessment/performance","operations"],["/assessment/manager-reports","operations"],["/assessment/overview","assessment"],["/assessment/students","assessment"]]; for (const [p,w] of cases) { if (routeOwner(p)!==w) { console.error("route mismatch",p,routeOwner(p)); process.exit(1); } }' \
  || die "新版本路由表校验失败"
if env_key_nonempty ASSESSMENT_GATEWAY_BASE && env_key_nonempty ASSESSMENT_GATEWAY_SECRET; then
  say "  AUTH_STORE_MODE=gateway（沿用现有网关认证，无需安装 npm 依赖）"
else
  say "  非网关认证模式，安装生产依赖..."
  ( umask 022; cd "$app" && "${SUDO[@]}" env PATH=/usr/bin:/bin HOME=/tmp npm ci --omit=dev --no-audit --no-fund ) \
    || die "npm ci 失败（服务尚未切换）"
  "${SUDO[@]}" chmod -R a+rX "$new_root"
fi
say "STAGE_READY=$app"

say "== 4/6 生成 nginx 路由补丁计划 =="
patched_conf="$tmpdir/cqbuddy.conf.s4.$stamp"
plan_out="$(plan_nginx "$patched_conf")" || die "nginx 配置解析/生成失败（未做任何修改）"
say "$plan_out"
nginx_changed=0
if [[ "$plan_out" == *"changed=True"* ]]; then nginx_changed=1; fi

say "== 5/6 切换 nginx 路由 + 4179 软链并重启 =="
nginx_backup="$backup_dir/cqbuddy.conf.before-s4"
nginx_applied=0
switched=0

recover() {
  rc=$?
  trap - ERR
  set +e
  printf '\n[自动恢复] 部署中断（退出码 %s），开始恢复原版本...\n' "$rc" >&2
  if [ "$nginx_applied" = 1 ]; then
    "${SUDO[@]}" cp -p "$nginx_backup" "$nginx_conf"
    "${SUDO[@]}" nginx -t && "${SUDO[@]}" systemctl reload nginx
    printf '[自动恢复] nginx 配置已恢复（%s）\n' "$nginx_backup" >&2
  fi
  if [ "$switched" = 1 ]; then
    "${SUDO[@]}" ln -s "$old_root" "$live.restore.$stamp"
    "${SUDO[@]}" mv -T "$live.restore.$stamp" "$live"
    "${SUDO[@]}" systemctl restart "$ops"
    printf '[自动恢复] 软链已切回 %s\n' "$old_root" >&2
  fi
  "${SUDO[@]}" systemctl is-active "$ops" "$assess"
  if wait_ops_health "$upload/recover-4179-$stamp.json" "$old_rev" "$old_build"; then
    printf '[自动恢复] 已完成，4179 已回到部署前版本（%s）；新目录保留在 %s\n' "$old_rev" "$new_root" >&2
  else
    printf '[自动恢复] 校验失败，请立即人工检查！nginx 备份：%s\n' "$nginx_backup" >&2
  fi
  exit "$rc"
}

trap recover ERR

if [ "$nginx_changed" = 1 ]; then
  "${SUDO[@]}" install -m 0644 "$patched_conf" "$nginx_conf"
  nginx_applied=1
  "${SUDO[@]}" nginx -t || { printf 'nginx -t 未通过\n' >&2; false; }
  "${SUDO[@]}" systemctl reload nginx
else
  say "  nginx 路由已包含全部所需 token（manager-reports/advisor），无需修改配置"
fi

"${SUDO[@]}" ln -s "$new_root" "$live.next.$stamp"
switched=1
"${SUDO[@]}" mv -T "$live.next.$stamp" "$live"
"${SUDO[@]}" systemctl restart "$ops"

say "== 6/6 验证 4179 新版本、启动日志与公网路由 =="
health="$upload/health-4179-$stamp.json"
if ! wait_ops_health "$health" "$new_rev" "$new_build"; then
  printf '4179 新版本健康检查超时或版本不符\n' >&2
  false
fi
"${SUDO[@]}" systemctl is-active --quiet "$ops" "$assess"
say "  4179 已运行 ${new_rev}（build ${new_build:0:12}）"

since_ts="$(date -d '5 seconds ago' '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date '+%Y-%m-%d %H:%M:%S')"
sleep 1
journal="$backup_dir/journal-$stamp.log"
"${SUDO[@]}" journalctl -u "$ops" --since "$since_ts" -o cat --no-pager >"$journal"
if grep -qE 'console\.not_ready|advisor\.upstream_not_ready|manager_reports\.upstream_not_ready|report\.transport_conflict|report\.bridge_not_ready' "$journal"; then
  printf '启动日志出现异常事件：\n' >&2
  grep -E 'console\.not_ready|upstream_not_ready|transport_conflict|bridge_not_ready' "$journal" >&2 || true
  false
fi
started_json="$(grep '"event":"console.started"' "$journal" | tail -1 || true)"
[ -n "$started_json" ] || { printf '启动日志未找到 console.started 事件\n' >&2; false; }
"$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); const expectBridge=process.argv[2]==="1"; if(d.advisorUpstream!==true){console.error("advisorUpstream != true",JSON.stringify(d));process.exit(1);} if(d.advisorBridge!==expectBridge){console.error("advisorBridge=",d.advisorBridge,"expected=",expectBridge);process.exit(1);} console.log(JSON.stringify({advisorUpstream:d.advisorUpstream,advisorBridge:d.advisorBridge,managerReportsUpstream:d.managerReportsUpstream,performanceUpstream:d.performanceUpstream,reportMode:d.reportMode,wecomSso:d.wecomSso}));' "$started_json" "$env_has_advisor_both" \
  || { printf '启动状态不符合预期（参谋桥应保持未启用，除非 ADVISOR_* 已配置）\n' >&2; false; }
say "  启动状态（仅布尔）：advisorUpstream=true advisorBridge=$([ "$env_has_advisor_both" = 1 ] && echo true || echo false)"

same_public_health "$tmpdir/after-public.json" "$base_public" || { printf '公网 assessment health 与基线不一致（4178 可能受影响）\n' >&2; false; }
say "  公网 /assessment/api/health 与基线一致（4178 未受影响）"
if [ -n "$base_4178_asset" ] && [ -n "$base_4178_asset_sha" ]; then
  after_4178_asset="$tmpdir/after-4178-asset.js"
  curl_fetch "$origin$base_4178_asset" "$after_4178_asset" || { printf '无法获取 4178 入口资产（%s）\n' "$base_4178_asset" >&2; false; }
  [ "$(sha256_file "$after_4178_asset")" = "$base_4178_asset_sha" ] || { printf '4178 入口资产与基线不一致（CoachMate 4178 可能受影响）\n' >&2; false; }
  say "  4178 静态资产与基线一致（CoachMate 4178 未受影响）"
fi
after_root_file="$tmpdir/after-root.html"
curl_fetch "$origin/assessment/" "$after_root_file" || { printf '无法获取 /assessment/ 页面\n' >&2; false; }
asset="$("$NODE_BIN" -e 'const fs=require("node:fs"); const m=fs.readFileSync(process.argv[1],"utf8").match(/src="(\/assessment\/ops-assets\/[^"]+\.js)"/); if(!m) process.exit(1); process.stdout.write(m[1]);' "$after_root_file")" || { printf '/assessment/ 未由经营端 S4 站点承接（仍可能落到 4178）\n' >&2; false; }
case "$asset" in
  /assessment/ops-assets/*) ;;
  *) printf '意外的入口资源路径：%s\n' "$asset" >&2; false ;;
esac
curl_fetch "$origin$asset" "$tmpdir/public-entry.js" || { printf '无法获取公网入口 JS：%s\n' "$asset" >&2; false; }
cmp "$tmpdir/public-entry.js" "$live/operations-console/dist-web/${asset#/assessment/}" || { printf '公网入口 JS 与包内不一致：%s\n' "$asset" >&2; false; }
say "  /assessment/ 已由经营端 S4 首页承接，入口 JS 与包内一致：$asset"

tv_file="$tmpdir/after-tv-app.js"
curl_fetch "$origin/assessment/tv/assets/tv-app.js" "$tv_file" || { printf '无法获取 tv-app.js\n' >&2; false; }
tv_sha="$(sha256_file "$tv_file")"
[ "$tv_sha" = "$tv_js_sha" ] && [ "$tv_sha" = "$base_tv_sha" ] || { printf 'TV4 脚本哈希变化：%s\n' "$tv_sha" >&2; false; }
say "  TV4 脚本未变化"
smoke_sequence

cp -p "$tmpdir/after-public.json" "$backup_dir/" 2>/dev/null || true
{
  printf 'OLD_ROOT=%q\n' "$old_root"
  printf 'OLD_REV=%q\n' "$old_rev"
  printf 'OLD_BUILD=%q\n' "$old_build"
  printf 'NEW_ROOT=%q\n' "$new_root"
  printf 'NEW_REV=%q\n' "$new_rev"
  printf 'NEW_BUILD=%q\n' "$new_build"
  printf 'STAMP=%q\n' "$stamp"
  printf 'BACKUP_DIR=%q\n' "$backup_dir"
  printf 'NGINX_BACKUP=%q\n' "$nginx_backup"
  printf 'NGINX_CHANGED=%q\n' "$nginx_changed"
  printf 'BASELINE_PUBLIC=%q\n' "$backup_dir/baseline-public.json"
  printf 'BASELINE_4178=%q\n' "$backup_dir/baseline-4178.json"
  printf 'BASELINE_4179=%q\n' "$backup_dir/baseline-4179.json"
  printf 'BASELINE_ROOT_SHA=%q\n' "$base_root_sha"
  printf 'BASE_TV_SHA=%q\n' "$base_tv_sha"
  printf 'BASE_4178_ASSET=%q\n' "$base_4178_asset"
  printf 'BASE_4178_ASSET_SHA=%q\n' "$base_4178_asset_sha"
} >"$info"
chmod 600 "$info"
trap - ERR
trap - EXIT
cleanup_tmp
say "== 完成 =="
say "S4_DEPLOY_SUCCEEDED"
say "新版本：4179 ${new_rev}（build ${new_build}）"
say "旧版本保留：${old_root}（归档备份 $backup_dir/prev-release-root.tar.gz）"
say "备份目录：$backup_dir"
say "nginx 备份：${nginx_backup}（changed=${nginx_changed}）"
say "回滚：L1=bash $0 --rollback-l1；L2=bash $0 --rollback-l2；L3 见 RUNBOOK（Supabase SQL Editor 或 --rollback-l3）"
say "提示：本次未启用 ADVISOR_* / 真实 Orca responder / 自动化 ingest，参谋区为安全降级状态。"
