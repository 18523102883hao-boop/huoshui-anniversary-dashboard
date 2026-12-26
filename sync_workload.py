#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
智能文档 → 大屏云库 · 工作量同步
================================
数据源：企业微信智能表格「202604启用日报数据汇总」
        ├─ 泳训日报数据（教练每日工作量）
        └─ 会籍日报数据（销售每日工作量）
目标库：Supabase worklogs 表（经最小权限 RPC 幂等写入）

策略：**只同步增量，历史不重写**
  - 默认只取「当天」及之后的记录；--days N 可回溯N 天做补跑
  - 同一人同一天用原子 UPSERT 覆盖写入，避免重复累加
  - 不碰 deals / staff / products 等其它表
  - 增量范围由 --since 显式指定，便于精确控制

用法：
    python3 sync_workload.py                # 只同步当天（推荐，21:00 定时跑这个）
    python3 sync_workload.py --days 3       # 回溯 3 天补跑
    python3 sync_workload.py --dry-run      # 只预览不写库
    python3 sync_workload.py --days 2 --apply # 最近三天写入 Supabase（最小权限 RPC：assessment_sync_workload_upsert）
"""

import argparse
import json
import re
import os
import shutil
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener
from urllib.error import HTTPError, URLError
from zoneinfo import ZoneInfo
import subprocess
import sys
import time
from datetime import datetime, timedelta

DOCID = os.environ.get("WECOM_WORKLOAD_DOC_ID", "")
# 连接与最小权限令牌仅从受控环境/受控 env 文件读取；不再内置任何 publishable/anon key 回退。


DEFAULT_ENV_FILE = Path.home() / '.orca/bots/hermes/.secrets/task-ingester.env'


def _parse_env_file(path):
    """读取受控 env 文件（密钥不打印）；不存在/不可读返回空字典。"""
    target = Path(path).expanduser()
    if not target.is_file():
        return {}
    try:
        text = target.read_text(encoding='utf-8')
    except OSError:
        return {}
    parsed = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('export '):
            line = line[7:].strip()
        if '=' not in line:
            continue
        key, val = line.split('=', 1)
        key, val = key.strip(), val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        if key:
            parsed[key] = val
    return parsed


# Supabase RPCs use a direct connection, matching the deployed sync runtime.
_DIRECT_OPENER = build_opener(ProxyHandler({}))


def require_sync_configuration():
    if not DOCID:
        raise RuntimeError("缺少 WECOM_WORKLOAD_DOC_ID")


def load_postgrest_config():
    """解析最小权限 PostgREST 配置：publishable apikey 仅作网关头，Bearer 必须使用 assessment_task_ingester 令牌；不回退匿名读表。"""
    env_file = Path(os.environ.get('SALES28_ENV_FILE') or DEFAULT_ENV_FILE).expanduser()
    file_env = _parse_env_file(env_file)

    def pick(*keys):
        for key in keys:
            val = os.environ.get(key)
            if val:
                return str(val).strip()
        for key in keys:
            val = file_env.get(key)
            if val:
                return str(val).strip()
        return ''

    base_url = pick('OPERATIONS_SUPABASE_URL', 'SUPABASE_URL', 'TASK_INGEST_BASE').rstrip('/')
    api_key = pick('OPERATIONS_SUPABASE_KEY', 'SUPABASE_ANON_KEY', 'TASK_INGEST_API_KEY')
    token = pick('TASK_INGEST_TOKEN', 'OPERATIONS_SYNC_INGESTER_TOKEN', 'OPERATIONS_SUPABASE_INGESTER_TOKEN')
    if not base_url or not api_key or not token:
        raise RuntimeError('缺少最小权限同步配置（base/api_key/TASK_INGEST_TOKEN）；禁止匿名直读或直写 public 表')
    return base_url, api_key, token


def postgrest_request(method, path, payload=None, extra_headers=None, bearer_token=None):
    """通过 Supabase PostgREST 发起请求（默认使用最小权限 ingester 令牌；错误消息不泄露任何凭据）。"""
    base_url, api_key, default_token = load_postgrest_config()
    token = bearer_token or default_token
    headers = {
        'apikey': api_key,
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/json',
    }
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    if extra_headers:
        headers.update(extra_headers)
    req = Request(base_url + path, data=data, headers=headers, method=method)
    try:
        with _DIRECT_OPENER.open(req, timeout=60) as response:
            raw = response.read().decode('utf-8', errors='replace')
            return json.loads(raw) if raw.strip() else None
    except HTTPError as exc:
        body = exc.read().decode('utf-8', errors='replace')[:500]
        raise RuntimeError('Supabase PostgREST HTTP %s 错误：%s' % (exc.code, body)) from None
    except URLError as exc:
        raise RuntimeError('Supabase PostgREST 网络错误：%s' % exc.reason) from None


def validate_records_against_staff(records, staff_rows):
    """严格校验 100% 员工姓名与角色（coach/sales）一致，任一不匹配立即中止不写库。"""
    roster = {}
    for member in staff_rows:
        name = member.get('name')
        if name:
            roster[name] = member
    mismatches = []
    for record in records:
        member = roster.get(record['name'])
        if not member:
            mismatches.append('%s（花名册不存在）' % record['name'])
        elif member.get('is_test') is True:
            mismatches.append('%s（测试账号禁止写入）' % record['name'])
        elif member.get('active') is False:
            mismatches.append('%s（员工已停用）' % record['name'])
        elif member.get('role') != record['role']:
            mismatches.append('%s（角色不匹配：花名册=%s，日报=%s）' % (
                record['name'], member.get('role'), record['role']
            ))
    if mismatches:
        raise RuntimeError('员工或部门映射不匹配：%s，未写库' % '；'.join(mismatches))


def apply_records_via_postgrest(records):
    """最小权限通道：经 assessment_sync_staff_roster / assessment_sync_workload_upsert RPC 校验并幂等写入（不直读/写表）。"""
    roster = postgrest_request('POST', '/rest/v1/rpc/assessment_sync_staff_roster', payload={})
    if not isinstance(roster, list) or not roster:
        raise RuntimeError('无法读取员工花名册或花名册为空，未写库')
    validate_records_against_staff(records, roster)
    if not records:
        print('无待写入日报记录（最小权限 RPC 通道，0 条变更）')
        return
    total = 0
    batch_size = 500
    for start in range(0, len(records), batch_size):
        batch = [
            {
                'staff_name': record['name'],
                'log_date': record['date'],
                'role': record['role'],
                'metrics': record['metrics'],
            }
            for record in records[start:start + batch_size]
        ]
        result = postgrest_request(
            'POST',
            '/rest/v1/rpc/assessment_sync_workload_upsert',
            payload={'p_records': batch},
        )
        if not isinstance(result, dict) or result.get('count') != len(batch):
            raise RuntimeError('工作量写入回执不可确认，请核对后重跑')
        total += len(batch)
    print('已通过最小权限 RPC 幂等写入 %d 条日报；同一员工同一天重复同步不会累加' % total)


def cli_path():
    configured = os.environ.get('WECOM_CLI') or shutil.which('wecom-cli')
    if configured:
        return configured
    bundled = Path.home() / '.workbuddy/binaries/node/cli-connector-packages/lib/node_modules/@wecom/cli/node_modules'
    for binary in bundled.glob('@wecom/cli-*/bin/wecom-cli'):
        if os.access(binary, os.X_OK):
            return str(binary)
    raise RuntimeError('未找到 wecom-cli；请安装或设置 WECOM_CLI')


def apply_records(records):
    """仅允许最小权限 RPC 写入；不再支持匿名/Management API 直写路径。"""
    apply_records_via_postgrest(records)


# ---------- 姓名清洗规则 ----------
DEPT_PREFIXES = [
    "会籍部", "泳训部", "28度活水馆", "28°活水馆", "28度", "28°",
    "综合数据", "数据",
]
# 企业微信显示格式里的噪声
PHONE_RE = re.compile(r"\d{11}")
# 括号（含全角）及其内容（匹配最内层括号，配合循环可剥离嵌套括号）
PAREN_RE = re.compile(r"[（(][^（(）)]*[）)]")
EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+")
# 允许出现在姓名里的字符：中文、字母、数字
KEEP_RE = re.compile(r"[^一-龥a-zA-Z0-9]+")
# 已知称谓（出现在括号或尾部时不算姓名的一部分）
TITLE_WORDS = ("教练", "老师", "顾问", "经理", "主管", "总监")
# 按长度降序预排序，避免短词先匹配导致残留（如先删 "28°" 剩 "活水馆"）
_SORTED_DEPT_PREFIXES = tuple(sorted(DEPT_PREFIXES, key=len, reverse=True))
_HAS_CJK_RE = re.compile(r"[一-龥]")


def clean_name(raw: str) -> str:
    """把企业微信的显示名清洗成真实姓名。

    策略（按优先级）：
      1. 清理邮箱后，循环剥离各层括号块，同时保留括号内正文供回退。
      2. 优先清洗括号外主体：先剥离 11 位手机号与空白，再**先剥 DEPT_PREFIXES**
         （如「泳训部」「28°活水馆」「28°」「28度」），再剥称谓词，最后才用
         KEEP_RE 清理残留符号，避免 `°` 先被删掉导致 `28°` 无法匹配。
      3. 若括号外主体清洗为空（或不含汉字但括号内有汉字姓名），则回退清洗括号内正文。
      4. 剥掉开头残留的孤立拉丁字母前缀（如 `A张力` -> `张力`）。
      5. 长度兜底：2-4 字保留，超过 4 字时取尾部 3 字。

    合成占位样例（真实名单与手机号不写入公开仓库；号码槽位以 <11位手机号> 表示，清洗时必须全部正确）：
      会籍部-示例员工A-<11位手机号>(示例A（28 °活水馆）) -> 示例员工A
      泳训部+示例员工B+<11位手机号>                     -> 示例员工B
      A28度示例员工C<11位手机号>(28度示例员工C)         -> 示例员工C
      A28°示例员工C<11位手机号>                         -> 示例员工C
      示例员工D-泳训部(示例教练)                        -> 示例员工D
      示例员工E—泳训部                                  -> 示例员工E
      示例员工F(28°活水馆游泳教练 示例员工F)            -> 示例员工F
    """
    if not raw:
        return ""
    s = str(raw).strip()
    s = EMAIL_RE.sub("", s)

    def strip_segment(t: str) -> str:
        # 1. 先剥手机号与空白（兼容「28 °活水馆」这类带空格的品牌词）
        t = PHONE_RE.sub("", t)
        t = re.sub(r"\s+", "", t)
        # 2. 在清除符号前先剥部门/品牌关键词，防止 `°` 被 KEEP_RE 提前删除
        for p in _SORTED_DEPT_PREFIXES:
            t = t.replace(p, "")
        # 3. 剥掉称谓词
        for w in TITLE_WORDS:
            t = t.replace(w, "")
        # 4. 清理其余标点/符号
        t = KEEP_RE.sub("", t).strip()
        # 5. 剥掉残留的开头拉丁字母前缀（如 `A张力` -> `张力`）
        m_lead = re.match(r"^[a-zA-Z]+(?=[一-龥])", t)
        if m_lead:
            t = t[m_lead.end():]
        return t.strip()

    # ---- 1. 循环剥离括号块，同时收集括号内正文（去掉首尾括号） ----
    outer = s
    inner_segs = []
    while True:
        matches = PAREN_RE.findall(outer)
        if not matches:
            break
        for seg in matches:
            inner_segs.append(seg[1:-1])
        outer = PAREN_RE.sub("", outer)

    # ---- 2. 优先清洗括号外主体 ----
    candidate = strip_segment(outer)

    # ---- 3. 回退：括号外为空或无汉字时，尝试清洗括号内正文 ----
    if not candidate or not _HAS_CJK_RE.search(candidate):
        for inner in reversed(inner_segs):
            t = strip_segment(inner)
            if t and (_HAS_CJK_RE.search(t) or not candidate):
                candidate = t
                break

    if not candidate:
        return ""

    # ---- 4. 长度兜底 ----
    # 4 字：可能是正常的双姓/复名，直接保留
    # >4 字：取最后 3 字（去掉残留前缀，如「王芳小」这类）
    if len(candidate) > 4:
        candidate = candidate[-3:]
    return candidate


# ---------- 字段映射 ----------
# 泳训（教练）指标：文档列 -> 大屏指标名
COACH_MAP = {
    "今日私教课": "私教课",
    "今日培训班出勤": "培训班出勤",
    "今日资源量": "资源",
    "今日电话": "电话",
    "今日体验课": "体验课",
    "今日场地服务数": "场地服务",
    "今日场地开发": "场地开发",
    "明天预约人数": "明日预约",
}
# 会籍（销售）指标
SALES_MAP = {
    "今日新增资源数": "资源",
    "会员电话维护数量": "电话",
    "今日到访": "到访",
}


def run_cli(sheet: str, cols: list, since_serial: int) -> list:
    """调用 wecom-cli 读取指定子表的数据行（含 3 次指数退避重试）。"""
    sel = ", ".join("`" + c + "`" for c in cols)
    # 注意：SQL 里的 "%Y-%m-%d" 含 % ，不能用 %-格式化，改用 join 拼接
    sql = (
        "SELECT DATE_FORMAT(`日期`, \"%Y-%m-%d\") AS `_d`, `人员`, " + sel +
        " FROM `" + sheet + "` WHERE `日期` >= " + str(since_serial) +
        " ORDER BY `日期` DESC LIMIT 1000"
    )
    cmd = [
        cli_path(), "smartsheet", "records", "query",
        "--docid", DOCID, "--sql", sql,
    ]
    max_attempts = 3
    for attempt in range(1, max_attempts + 1):
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            if p.returncode != 0:
                print("  [!] CLI 失败:", (p.stderr or p.stdout)[:300], file=sys.stderr)
                raise RuntimeError("企业微信读取失败，终止同步，未写库")
            try:
                d = json.loads(p.stdout)
            except json.JSONDecodeError:
                print("  [!] 返回非 JSON:", p.stdout[:200], file=sys.stderr)
                raise RuntimeError("企业微信读取失败，终止同步，未写库")
            if d.get("errcode"):
                print("  [!] errcode=%s %s" % (d.get("errcode"), d.get("errmsg")), file=sys.stderr)
                raise RuntimeError("企业微信读取失败，终止同步，未写库")
            v = d["values"][0]
            if isinstance(v, str):
                v = json.loads(v)
            rows = v.get("rows", [])
            break
        except subprocess.TimeoutExpired:
            print("  [!] CLI 执行超时", file=sys.stderr)
            if attempt >= max_attempts:
                raise RuntimeError("企业微信读取失败，终止同步，未写库") from None
        except RuntimeError:
            if attempt >= max_attempts:
                raise
        except (KeyError, IndexError, TypeError, json.JSONDecodeError) as exc:
            print("  [!] 返回结构异常:", str(exc)[:200], file=sys.stderr)
            if attempt >= max_attempts:
                raise RuntimeError("企业微信读取失败，终止同步，未写库") from None
        wait_sec = 2 ** attempt
        print("  [!] 第 %d/%d 次读取失败，%ds 后重试..." % (attempt, max_attempts, wait_sec), file=sys.stderr)
        time.sleep(wait_sec)
    if len(rows) >= 1000:
        raise RuntimeError("查询达到1000行上限，请缩小日期范围后分批同步，避免截断")
    return rows


def extract_metrics(row: dict, mapping: dict) -> dict:
    """从一行里按映射抽取非负指标，保留已填报的零值。"""
    out = {}
    for src, dst in mapping.items():
        val = row.get(src)
        if val is None:
            continue
        try:
            n = float(val)
        except (TypeError, ValueError):
            continue
        if n >= 0:
            out[dst] = n
    return out


def sql_quote(s: str) -> str:
    return "'" + str(s).replace("'", "''") + "'"


def jsonb_literal(obj: dict) -> str:
    """把 dict 转成 PostgreSQL jsonb 字面量。"""
    return "'" + json.dumps(obj, ensure_ascii=False).replace("'", "''") + "'::jsonb"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=0,
                    help="回溯天数：0=只同步当天（默认），1=含昨天，以此类推")
    ap.add_argument("--dry-run", action="store_true", help="只预览不写库")
    ap.add_argument('--apply', action='store_true', help='原子写入 Supabase worklogs')
    args = ap.parse_args()
    require_sync_configuration()
    if args.days < 0 or (args.apply and args.dry_run):
        ap.error('--days 不能为负；--apply 与 --dry-run 不能同时使用')

    # Excel 序列号（1900 日期系统，1899-12-30 为 0）
    since = (datetime.now(ZoneInfo('Asia/Shanghai')) - timedelta(days=args.days)).date()
    since_serial = int((since - datetime(1899, 12, 30).date()).days)
    today = datetime.now(ZoneInfo('Asia/Shanghai')).date()
    if args.days == 0:
        print("增量模式：只同步 %s 当天记录（历史不动）" % today)
    else:
        print("补跑模式：同步 %s 起（Excel 序列号 >= %d）" % (since, since_serial))

    # ---- 读取泳训 ----
    print("\n[1/2] 读取 泳训日报数据 …")
    coach_cols = list(COACH_MAP.keys())
    coach_rows = run_cli("泳训日报数据", coach_cols, since_serial)
    print("      取到 %d 行" % len(coach_rows))

    # ---- 读取会籍 ----
    print("[2/2] 读取 会籍日报数据 …")
    sales_cols = list(SALES_MAP.keys())
    sales_rows = run_cli("会籍日报数据", sales_cols, since_serial)
    print("      取到 %d 行" % len(sales_rows))

    # ---- 汇总待写入记录 ----
    roles = {}
    records = {}   # (realname, date) -> metrics
    unknown = set()

    def collect(rows, mapping, role_tag):
        for r in rows:
            d = r.get("_d")
            users = r.get("人员") or []
            if not d or not users:
                continue
            raw = users[0].get("name", "") if isinstance(users[0], dict) else str(users[0])
            real = clean_name(raw)
            if not real:
                unknown.add(raw)
                continue
            m = extract_metrics(r, mapping)
            if not m:
                continue
            if d > today.isoformat():
                continue
            key = (real, d)
            if key in roles and roles[key] != role_tag:
                raise RuntimeError('同一员工出现在两个部门：' + real)
            roles[key] = role_tag
            records.setdefault(key, {}).update(m)

    collect(coach_rows, COACH_MAP, "coach")
    collect(sales_rows, SALES_MAP, "sales")

    print("\n清洗结果：识别 %d 个 (员工, 日期) 组合" % len(records))
    people = sorted({k[0] for k in records})
    print("涉及员工（%d 人）：%s" % (len(people), "、".join(people)))
    if unknown:
        print("⚠️ 未能清洗：%s" % "、".join(unknown))

    dates = sorted({k[1] for k in records}, reverse=True)
    if dates:
        print("涉及日期：%s ~ %s" % (dates[-1], dates[0]))

    # ---- 输出数据计划，可按 --apply 原子写入 Supabase ----
    sqls = []
    for (name, d), metrics in sorted(records.items(), key=lambda x: (x[0][1], x[0][0]), reverse=True):
        sqls.append({"name": name, "date": d, "role": roles[(name,d)], "metrics": metrics})

    out = {"mode": "apply" if args.apply else "dry-run",
           "count": len(sqls), "sqls": sqls,
           "people": people, "dates": dates,
           "unknown": sorted(unknown)}
    with open("/tmp/sync_workload_plan.json", "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)

    print("\n→ 已生成 %d 条写入计划：/tmp/sync_workload_plan.json" % len(sqls))
    if args.apply:
        if unknown:
            raise RuntimeError("有无法识别的员工，未写库")
        apply_records(sqls)
    if not args.apply:
        print("（预览模式，未写库；添加 --apply 才执行同步）")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print('同步失败：' + str(exc), file=sys.stderr)
        sys.exit(1)