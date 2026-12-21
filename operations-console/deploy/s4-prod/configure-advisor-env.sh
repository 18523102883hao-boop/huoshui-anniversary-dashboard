#!/usr/bin/env bash
# 在生产 BFF 上配置 ADVISOR_BRIDGE_TOKEN / ADVISOR_BRIDGE_HMAC_SECRET（OrcaTerm root 执行）
# 用法：
#   bash configure-advisor-env.sh --from-env-file /root/s4-prod-.../advisor.env
#   bash configure-advisor-env.sh --remove        # 移除 ADVISOR_*（等同 L1 降级，不动数据库）
# 说明：
# - --from-env-file 读取本机 mint-advisor-bridge-token.mjs 生成文件的 ADVISOR_BRIDGE_TOKEN 与 ADVISOR_BRIDGE_HMAC_SECRET 两行；
# - 先备份 /etc/coachmate-operations.env（600），仅替换/追加这两个键，其余变量原样保留；
# - 校验令牌可解码且 role=assessment_advisor_bridge（绝不打印令牌/密钥）；
# - 重启 coachmate-operations.service，核对 4179 健康与启动日志 advisorBridge=true，并按未签名 bridge 请求返回 403 验证 HMAC 已生效；
# - 失败自动恢复备份并重启；可重复执行（幂等）。
set -Eeuo pipefail
umask 077

env_file=/etc/coachmate-operations.env
ops=coachmate-operations.service
assess=coachmate-assessment-console.service
origin="${S4_ORIGIN:-https://www.cqbuddy.com}"
from_file=''
remove=0
while [ $# -gt 0 ]; do
  case "$1" in
    --from-env-file) from_file="${2:-}"; shift 2 ;;
    --remove) remove=1; shift ;;
    *) printf '[中止] 未知参数：%s\n' "$1" >&2; exit 2 ;;
  esac
done
if [ "$(id -u)" -eq 0 ]; then SUDO=(); else SUDO=(sudo); fi
say() { printf '%s\n' "$*"; }
die() { printf '\n[中止] %s\n' "$*" >&2; exit 1; }
if [ -x /usr/bin/node ]; then NODE_BIN=/usr/bin/node; else NODE_BIN="$(command -v node 2>/dev/null || true)"; fi
[ -n "$NODE_BIN" ] || die "缺少 node"
[ -f "$env_file" ] || die "未找到 $env_file"
"${SUDO[@]}" systemctl is-active --quiet "$ops" || die "$ops 当前不是 active"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup="/root/s4-advisor-env-backup-$stamp.env"
"${SUDO[@]}" cp -p "$env_file" "$backup"
"${SUDO[@]}" chmod 600 "$backup"
say "已备份环境文件 → ${backup}（仅 root 可读）"

token_value=''
hmac_value=''
if [ "$remove" = 0 ]; then
  [ -n "$from_file" ] && [ -f "$from_file" ] || die "请用 --from-env-file 指定 mint-advisor-bridge-token.mjs 生成的 advisor.env"
  token_value="$(grep -E '^ADVISOR_BRIDGE_TOKEN=' "$from_file" | head -1 | cut -d= -f2- | tr -d '\r\n')"
  hmac_value="$(grep -E '^ADVISOR_BRIDGE_HMAC_SECRET=' "$from_file" | head -1 | cut -d= -f2- | tr -d '\r\n')"
  [ -n "$token_value" ] && [ -n "$hmac_value" ] || die "advisor.env 缺少 ADVISOR_BRIDGE_TOKEN 或 ADVISOR_BRIDGE_HMAC_SECRET"
  [ "${#hmac_value}" -ge 32 ] || die "ADVISOR_BRIDGE_HMAC_SECRET 长度不足 32"
  printf '%s\n%s\n' "$token_value" "$hmac_value" | "$NODE_BIN" -e '
    const fs=require("node:fs");
    const [t="",h=""]=fs.readFileSync(0,"utf8").split(/\r?\n/);
    const parts=t.split("."); if(parts.length!==3) { console.error("bad token"); process.exit(1); }
    let p=parts[1].replace(/-/g,"+").replace(/_/g,"/"); while(p.length%4) p+="=";
    const c=JSON.parse(Buffer.from(p,"base64").toString("utf8"));
    if(c.role!=="assessment_advisor_bridge"){console.error("role=",c.role);process.exit(1);}
    if(h.length<32){console.error("short hmac");process.exit(1);}
    console.log(JSON.stringify({role:c.role,exp:c.exp,hmacLength:h.length}));
  ' || die "令牌/密钥格式校验失败（未做任何修改）"
fi

secret_tmp="$(mktemp /tmp/s4-advisor-secret.XXXXXX)"
chmod 600 "$secret_tmp"
trap 'rm -f "$secret_tmp"' EXIT
if [ "$remove" = 0 ]; then printf '%s\n%s\n' "$token_value" "$hmac_value" >"$secret_tmp"; fi

"${SUDO[@]}" python3 - "$env_file" "$remove" "$secret_tmp" <<'PY'
import os, sys, tempfile
path, remove = sys.argv[1], sys.argv[2] == '1'
token = ''
hmac = ''
if not remove:
    with open(sys.argv[3], encoding='utf-8') as sf:
        parts = sf.read().splitlines()
    token = parts[0] if len(parts) > 0 else ''
    hmac = parts[1] if len(parts) > 1 else ''
with open(path, encoding='utf-8') as f:
    lines = f.readlines()
out = []
seen = set()
for line in lines:
    stripped = line.lstrip()
    body = stripped[7:] if stripped.startswith('export ') else stripped
    key = body.split('=', 1)[0].strip() if '=' in body else ''
    if key in ('ADVISOR_BRIDGE_TOKEN', 'ADVISOR_BRIDGE_HMAC_SECRET'):
        seen.add(key)
        continue
    out.append(line)
if not remove:
    if out and not out[-1].endswith('\n'):
        out[-1] += '\n'
    out.append('ADVISOR_BRIDGE_TOKEN=' + token + '\n')
    out.append('ADVISOR_BRIDGE_HMAC_SECRET=' + hmac + '\n')
st = os.stat(path)
fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or '.', prefix='.s4-advisor-env-')
os.close(fd)
with open(tmp, 'w', encoding='utf-8') as f:
    f.writelines(out)
os.chmod(tmp, st.st_mode & 0o777)
os.chown(tmp, st.st_uid, st.st_gid)
os.replace(tmp, path)
print('ADVISOR_ENV_PATCH_OK mode=' + ('remove' if remove else 'set'))
PY
# 通过环境变量安全传递值（避免出现在命令行参数）；上面 python 读取 S4_TOKEN_VALUE/S4_HMAC_VALUE
say "环境变量已更新：${env_file}（未打印任何值）"
"${SUDO[@]}" systemctl restart "$ops"
cur_rev="$("$NODE_BIN" -e 'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.revision||""));' "$(readlink -f /opt/coachmate-operations)/operations-console/dist-web/release.json")"
cur_build="$("$NODE_BIN" -e 'const fs=require("node:fs"); const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.build||""));' "$(readlink -f /opt/coachmate-operations)/operations-console/dist-web/release.json")"
for i in $(seq 1 40); do
  if curl -fsS --max-time 2 http://127.0.0.1:4179/api/health >/tmp/s4-advisor-health.json 2>/dev/null; then
    if "$NODE_BIN" -e 'const d=JSON.parse(require("node:fs").readFileSync("/tmp/s4-advisor-health.json")).data; process.exit(d?.configured && d?.release?.revision===process.argv[1] && d?.release?.build===process.argv[2] ? 0 : 1);' "$cur_rev" "$cur_build" 2>/dev/null; then break; fi
  fi
  sleep 0.5
done
"${SUDO[@]}" systemctl is-active --quiet "$ops" "$assess" || die "重启后服务不是 active；备份在 $backup"
since_ts="$(date -d '5 seconds ago' '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date '+%Y-%m-%d %H:%M:%S')"
sleep 1
"${SUDO[@]}" journalctl -u "$ops" --since "$since_ts" -o cat --no-pager >/tmp/s4-advisor-journal.log
if grep -qE 'console\.not_ready|advisor\.upstream_not_ready' /tmp/s4-advisor-journal.log; then
  "${SUDO[@]}" cp -p "$backup" "$env_file"
  "${SUDO[@]}" systemctl restart "$ops"
  die "启动日志出现异常，已恢复环境备份 $backup 并重启"
fi
started_json="$(grep '"event":"console.started"' /tmp/s4-advisor-journal.log | tail -1 || true)"
[ -n "$started_json" ] || { "${SUDO[@]}" cp -p "$backup" "$env_file"; "${SUDO[@]}" systemctl restart "$ops"; die "未找到 console.started，已恢复"; }
expect_bridge=1
[ "$remove" = 1 ] && expect_bridge=0
"$NODE_BIN" -e 'const d=JSON.parse(process.argv[1]); if(d.advisorUpstream!==true||d.advisorBridge!==(process.argv[2]==="1")){console.error("startup_mismatch",JSON.stringify(d));process.exit(1);} console.log(JSON.stringify({advisorUpstream:d.advisorUpstream,advisorBridge:d.advisorBridge}));' "$started_json" "$expect_bridge" \
  || { "${SUDO[@]}" cp -p "$backup" "$env_file"; "${SUDO[@]}" systemctl restart "$ops"; die "启动布尔不符合预期，已恢复环境备份"; }
code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$origin/assessment/api/advisor/bridge/claim" || true)"
if [ "$remove" = 1 ]; then
  [ "$code" = "503" ] || die "移除 ADVISOR_* 后 bridge/claim 期望 503，实际 $code"
  say "ADVISOR_ENV_REMOVED_OK（bridge/claim → 503，参谋区待接入）"
else
  [ "$code" = "403" ] || die "配置 ADVISOR_* 后未签名 bridge/claim 期望 403，实际 $code"
  say "ADVISOR_ENV_CONFIGURED_OK（advisorBridge=true；未签名 bridge/claim → 403；已打印 0 个密钥）"
fi
rm -f /tmp/s4-advisor-health.json /tmp/s4-advisor-journal.log
