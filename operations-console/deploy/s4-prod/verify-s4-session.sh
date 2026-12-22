#!/usr/bin/env bash
# S4 登录态只读核验（不写入任何数据、不调用 /api/advisor/ask、不打印 Cookie/令牌）
#
# 用法（在任意可访问公网的机器执行，推荐运维终端）：
#   bash verify-s4-session.sh
#   按提示安全输入总监浏览器会话 Cookie（隐藏输入；形如 ac_session=...，也可输入完整 "Cookie: ..." 头）
# 也可用受控文件 / 环境变量注入（不写入命令行历史）：
#   S4_DIRECTOR_COOKIE_FILE=/path/to/director.cookie bash verify-s4-session.sh
#   S4_MANAGER_COOKIE_FILE=/path/to/manager.cookie bash verify-s4-session.sh   # 可选：同时核验经理 403
#
# 核验内容（只读 GET）：
#   总监：/api/auth/me → 200；/api/performance/snapshot → 200；/api/advisor/briefs/latest → 200 且 configured=true
#         （证明迁移 RPC、assessment_director_reader 权限与参谋上游可用；无简报时应为 brief=null，不伪造数据）；
#         /api/manager-reports/overview → 200；/api/tasks → 200。
#   经理（若提供 Cookie）：/api/advisor/briefs/latest → 403；/api/manager-reports/overview → 403；
#         /api/tasks → 200；/api/performance/snapshot → 200。
# 说明：新旧看板同源对照与 window.__S4_AUDIT__ 需在浏览器登录后按 RUNBOOK 第 7 步人工核对。
set -Eeuo pipefail
umask 077
origin="${S4_ORIGIN:-https://www.cqbuddy.com}"
if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || { printf '[中止] 需要 node\n' >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { printf '[中止] 需要 curl\n' >&2; exit 1; }

cookie_jar=""
curl_cfg=""
cleanup() { rm -f "$cookie_jar" "$curl_cfg"; }
trap cleanup EXIT

normalize_cookie() {
  local value="$1"
  value="${value%$'\r'}"
  value="${value#Cookie: }"
  value="${value#cookie: }"
  printf '%s' "$value" | tr -d '\n'
}

read_cookie_from_input() {
  local label="$1" var_name="$2" file_var="${3:-}"
  local cookie=""
  local env_value="${!var_name-}"
  if [ -n "$file_var" ] && [ -f "$file_var" ]; then
    cookie="$(normalize_cookie "$(cat "$file_var")")"
  elif [ -n "$env_value" ]; then
    cookie="$(normalize_cookie "$env_value")"
  else
    printf '请输入%s Cookie（隐藏输入，回车确认；不会回显或写入日志）：' "$label" >&2
    IFS= read -rs cookie || true
    printf '\n' >&2
    cookie="$(normalize_cookie "$cookie")"
  fi
  [ -n "$cookie" ] || { printf '[中止] %s Cookie 为空\n' "$label" >&2; exit 1; }
  printf '%s' "$cookie"
}

failures=0
check_eq() {
  local name="$1" actual="$2" expected="$3"
  if [ "$actual" = "$expected" ]; then
    printf '  OK  %s → %s\n' "$name" "$actual"
  else
    printf '  不符：%s 期望 %s，实际 %s\n' "$name" "$expected" "$actual" >&2
    failures=$((failures + 1))
  fi
}

request_with_cookie() {
  local cookie="$1" method="$2" path="$3" body_out="$4"
  local code
  curl_cfg="$(mktemp)"
  chmod 600 "$curl_cfg"
  printf 'header = "Cookie: %s"\n' "$cookie" >"$curl_cfg"
  code=$(curl -sS --max-time 25 -K "$curl_cfg" -X "$method" -o "$body_out" -w '%{http_code}' "$origin$path" 2>/dev/null || true)
  rm -f "$curl_cfg"; curl_cfg=""
  printf '%s' "${code:-000}"
}

root_tmp="$(mktemp)"
root_code="$(curl -sS --max-time 20 -o "$root_tmp" -w '%{http_code}' "$origin/assessment/" 2>/dev/null || true)"
if [ "$root_code" = "200" ] && grep -q '/assessment/ops-assets/' "$root_tmp"; then
  printf '  OK  公网 ${origin}/assessment/ → 200 且由经营端 S4 首页承接\n'
else
  printf '  不符：${origin}/assessment/ 期望 200 且包含 /assessment/ops-assets/，实际 HTTP %s（可能仍落到 4178 或 nginx 根路由未切换）\n' "${root_code:-000}" >&2
  failures=$((failures + 1))
fi
rm -f "$root_tmp"

tmpdir="$(mktemp -d /tmp/s4-session.XXXXXX)"
cleanup_dir() { rm -rf "$tmpdir"; cleanup; }
trap cleanup_dir EXIT

director_cookie_file="${S4_DIRECTOR_COOKIE_FILE:-}"
director_cookie="$(read_cookie_from_input '总监' S4_DIRECTOR_COOKIE "$director_cookie_file")"
say() { printf '%s\n' "$*"; }
say "== S4 登录态只读核验（${origin}；不打印/不落盘 Cookie） =="

# 1) 会话身份
code="$(request_with_cookie "$director_cookie" GET '/assessment/api/auth/me' "$tmpdir/me.json")"
check_eq 'GET /assessment/api/auth/me (总监)' "$code" '200'
if [ "$code" = "200" ]; then
  "$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).data||{}; const a=d.actor||d.user||d; console.log("  身份：" + (a.role||"unknown") + (a.isAdmin ? "（总监）" : ""));' "$tmpdir/me.json" 2>/dev/null || true
fi

# 2) 业绩快照（新旧同源接口）
code="$(request_with_cookie "$director_cookie" GET '/assessment/api/performance/snapshot?view=month&range=month' "$tmpdir/perf.json")"
check_eq 'GET /assessment/api/performance/snapshot (总监)' "$code" '200'
if [ "$code" = "200" ]; then
  "$NODE_BIN" -e 'const raw=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const d=raw.data||raw; if(raw.success===false) process.exit(1); const meta=d.meta||d.snapshot?.meta||{}; console.log("  快照字段：" + Object.keys(d).slice(0,8).join(","));' "$tmpdir/perf.json" 2>/dev/null || true
fi

# 3) 参谋简报只读（验证迁移 + 权限 + 上游 + 安全降级状态）
code="$(request_with_cookie "$director_cookie" GET '/assessment/api/advisor/briefs/latest?kind=morning' "$tmpdir/brief.json")"
check_eq 'GET /assessment/api/advisor/briefs/latest?kind=morning (总监)' "$code" '200'
if [ "$code" = "200" ]; then
  "$NODE_BIN" -e 'const raw=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); const d=raw.data||raw; if(raw.success===false||d.configured!==true){console.error("configured!=true");process.exit(1);} console.log("  configured=" + d.configured + " brief=" + (d.brief ? "present" : "null（尚未接入简报，符合安全降级）") + " effects=" + (Array.isArray(d.effectTracking?.items)?d.effectTracking.items.length:(Array.isArray(d.effectTracking)?d.effectTracking.length:0)));' "$tmpdir/brief.json" || { printf '  参谋简报响应异常\n' >&2; failures=$((failures + 1)); }
fi

# 4) 既有功能回归
code="$(request_with_cookie "$director_cookie" GET '/assessment/api/manager-reports/overview' "$tmpdir/mgr-reports.json")"
check_eq 'GET /assessment/api/manager-reports/overview (总监)' "$code" '200'
code="$(request_with_cookie "$director_cookie" GET '/assessment/api/tasks' "$tmpdir/tasks.json")"
check_eq 'GET /assessment/api/tasks (总监)' "$code" '200'

# 5) 可选：经理只读隔离核验
manager_cookie_file="${S4_MANAGER_COOKIE_FILE:-}"
if [ -n "$manager_cookie_file" ] || [ -n "${S4_MANAGER_COOKIE:-}" ]; then
  say "-- 经理账号只读隔离核验 --"
  manager_cookie="$(read_cookie_from_input '经理' S4_MANAGER_COOKIE "$manager_cookie_file")"
  code="$(request_with_cookie "$manager_cookie" GET '/assessment/api/auth/me' "$tmpdir/m-me.json")"
  check_eq 'GET /assessment/api/auth/me (经理)' "$code" '200'
  code="$(request_with_cookie "$manager_cookie" GET '/assessment/api/advisor/briefs/latest?kind=morning' "$tmpdir/m-brief.json")"
  check_eq 'GET /assessment/api/advisor/briefs/latest (经理应 403)' "$code" '403'
  code="$(request_with_cookie "$manager_cookie" GET '/assessment/api/manager-reports/overview' "$tmpdir/m-mgr.json")"
  check_eq 'GET /assessment/api/manager-reports/overview (经理应 403)' "$code" '403'
  code="$(request_with_cookie "$manager_cookie" GET '/assessment/api/tasks' "$tmpdir/m-tasks.json")"
  check_eq 'GET /assessment/api/tasks (经理)' "$code" '200'
  code="$(request_with_cookie "$manager_cookie" GET '/assessment/api/performance/snapshot?view=month&range=month' "$tmpdir/m-perf.json")"
  check_eq 'GET /assessment/api/performance/snapshot (经理)' "$code" '200'
fi

say ""
say "浏览器人工核验（需总监登录）："
say "  1) 经营首页（4179 S4 承接根路径）：${origin}/assessment/ ；旧版业绩看板直达：${origin}/assessment/performance"
say "     （体测 / 学员 / 教练子路径 ${origin}/assessment/overview|assessment|students|coaches 仍由 CoachMate 4178 承接）"
say "  2) 首页应渲染雷达/五档/全员摘要/今日待办；控制台执行 window.__S4_AUDIT__，确认 balance.moneyOk === true 且 balance.countOk === true。"
say "  3) 打开旧看板 /assessment/performance，核对总实绩/目标/完成率与经营首页一致（同源 /api/performance/snapshot）。"
say "  4) 参谋区安全降级：未配置 ADVISOR_* / 未启动 Worker 时，简报位显示「本期简报尚未接入」，不展示模拟数据；追问会超时并保留原问题可重试。"
say "  5) 经理账号：直达 /assessment/manager-reports 与 /api/advisor/*、/api/manager-reports/overview 应为 403；经理首页无 Sales 28 / 经理日报 / 待审草稿箱 / 双部门合计。"

if [ "$failures" -gt 0 ]; then
  printf '\n[结果] S4_SESSION_VERIFY_FAILED（%s 项未通过）\n' "$failures" >&2
  exit 1
fi
say ""
say "S4_SESSION_VERIFY_OK"
