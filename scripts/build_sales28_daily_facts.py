#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
28度活水馆 · 确定性每日 / 每周经营事实包只读引擎（零 LLM）。

所有金额、完成率、缺口、日均需完成额、连续 0 单天数、人效漏斗、三项双向复核差额、
report_deals 跨日核账线索及 28 度任务过滤均由本脚本使用 Decimal 精确计算，严格遵循硬口径：
- 金额精确到元（保留真实非零小数），严禁「万元」缩写或四舍五入；
- 测试账号（is_test=true）与撤销单（revoked_at/voided）绝不计入统计；
- 普通定金默认不计入统计（仅当 settings.show_deposit=true 时计入），但单独透明列出；
- 部门经理（默认冯迪/傅岩珂，并自动合并经理日报中的 manager_name）与一线员工严格分口径；
- 经理「明日计划」强制绑定日历日期（对应 YYYY-MM-DD（今日）计划 / 对应 YYYY-MM-DD 计划）；
- 28 度任务过滤仅基于确定性关键词规则，非 28 度私密项仅计整数 excluded_non_28deg_count，绝不透传明细；
- 严禁在 stdout、stderr、异常或落盘文件中泄露任何 token、apiKey 或真实手机号。
"""

import argparse
import calendar
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

SHANGHAI_TZ = ZoneInfo('Asia/Shanghai')
PHONE_RE = re.compile(r'\d{11}')
DEFAULT_ENV_FILE = Path.home() / '.orca/bots/hermes/.secrets/task-ingester.env'

DEPARTMENTS = (
    {'dept': '泳训部', 'role': 'coach', 'manager_name': '冯迪'},
    {'dept': '会籍部', 'role': 'sales', 'manager_name': '傅岩珂'},
)
DEPT_BY_ROLE = {d['role']: d['dept'] for d in DEPARTMENTS}
ROLE_BY_DEPT = {d['dept']: d['role'] for d in DEPARTMENTS}
MARKET_DEPARTMENT = {'dept': '市场部', 'manager_name': '市场部经理'}
DEFAULT_MANAGER_NAMES = frozenset(d['manager_name'] for d in DEPARTMENTS)

# 2026-12 已锁部门目标档位（与 performance-core.mjs 及 20261218_sprint_target_140.sql 一致）
MANAGER_LOCKED_BASELINE_202612 = Decimal('123100')  # 100% 单部门基准；全馆 246,200
DIRECTOR_REF_BASELINE_202612 = Decimal('114300')    # 总监内部基线参考；140% = 160,020（分列不混用）
TARGET_TIERS = (100, 130, 140)

WORKLOAD_COLUMNS_BY_ROLE = {
    'sales': ('资源', '电话', '到访'),
    'coach': ('资源', '电话', '体验课', '私教课', '场地开发', '场地服务', '培训班出勤', '明日预约'),
}

# 28 度任务确定性分类词表（严格按任务 B.3 规范）
NON_28DEG_KEYWORDS = (
    '小吃铺', '地摊小吃', '园区门口铺位', '文旅园区', '景区配套', '面包店', '鸡脚',
    '云南香料', '海外独立站', '海外账号', 'AI商业化赛道', '视频号同城小店',
    '视频号本地生活', '代理分销', '连锁品牌决策人', '餐饮项目选品',
)
PROTECTED_28DEG_KEYWORDS = (
    '28度', '活水馆', '泳训', '会籍', '教练', '大屏', '小程序', '业绩', '游泳',
    '跑步机', '水灸', '体测', '工资', '薪酬', '日报', '冯迪', '傅岩珂', '阿珂',
    '市场部',
)

# 过程漏斗风险阈值（纯确定性规则）
HIGH_ACTIVITY_LOW_SALES_THRESHOLDS = {
    'sales': {'resource_min': 20, 'phone_min': 60, 'visit_min': 8, 'sales_max': Decimal('5000')},
    'coach': {'resource_min': 10, 'phone_min': 30, 'trial_min': 3, 'private_min': 20, 'sales_max': Decimal('3000')},
}
ZERO_DEAL_ALERT_DAYS = 3
LOW_FILL_RATE_THRESHOLD = Decimal('0.70')


def mask_phone(value):
    if value is None:
        return ''
    return PHONE_RE.sub('[手机号]', str(value))


def redact_secrets(text, secrets=()):
    out = '' if text is None else str(text)
    for secret in secrets:
        if secret and isinstance(secret, str) and len(secret) >= 6:
            out = out.replace(secret, '[REDACTED]')
    return mask_phone(out)


def parse_env_text(text):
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
        key = key.strip()
        val = val.strip()
        if not key:
            continue
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        parsed[key] = val
    return parsed


def load_env_file(env_file_path=None):
    """
    免交互加载本地 env 文件：
    优先级：进程环境变量 > --env-file > SALES28_ENV_FILE > 默认 ~/.orca/bots/hermes/.secrets/task-ingester.env。
    文件不存在时优雅跳过不报错（严禁打印文件内容或凭据值）。
    """
    chosen = env_file_path or os.environ.get('SALES28_ENV_FILE')
    target = Path(chosen).expanduser() if chosen else DEFAULT_ENV_FILE
    if not target.is_file():
        return {}
    try:
        return parse_env_text(target.read_text(encoding='utf-8'))
    except OSError:
        return {}


def resolve_supabase_config(env_file=None):
    """合并进程环境变量、env 文件及仓库 cloud.js 回退，解析最小权限 RPC 配置与令牌（匿名 key 仅作网关 apikey，不作 Bearer 读表）。"""
    file_env = load_env_file(env_file)

    def pick(*keys):
        for k in keys:
            val = os.environ.get(k)
            if val:
                return val.strip()
        for k in keys:
            val = file_env.get(k)
            if val:
                return val.strip()
        return ''

    base_url = pick('OPERATIONS_SUPABASE_URL', 'SUPABASE_URL', 'TASK_INGEST_BASE').rstrip('/')
    api_key = pick('OPERATIONS_SUPABASE_KEY', 'SUPABASE_ANON_KEY', 'TASK_INGEST_API_KEY')
    rpc_token = pick(
        'SUPABASE_DIRECTOR_TOKEN',
        'OPERATIONS_SUPABASE_DIRECTOR_TOKEN',
        'PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN',
        'SUPABASE_SERVICE_ROLE_KEY',
        'TASK_INGEST_TOKEN',
    )

    if not base_url or not api_key:
        candidates = [
            Path(__file__).resolve().parent.parent / 'cloud.js',
            Path.home() / '.local/share/huoshui-sync/cloud.js',
        ]
        for cloud_js in candidates:
            if cloud_js.is_file():
                text = cloud_js.read_text(encoding='utf-8')
                match = re.search(r"createClient\(\s*['\"]([^'\"]+)['\"]\s*,\s*['\"]([^'\"]+)['\"]", text)
                if match:
                    base_url = base_url or match.group(1).rstrip('/')
                    api_key = api_key or match.group(2)
                    break

    if not base_url or not api_key:
        raise RuntimeError('未找到 Supabase 只读配置（请设置 env-file / 环境变量或确认仓库含 cloud.js）')

    secrets = tuple(s for s in (api_key, rpc_token) if s)
    return base_url, api_key, rpc_token, secrets


def to_decimal(value, default=Decimal('0')):
    if value is None or value == '':
        return default
    if isinstance(value, Decimal):
        return value
    text = str(value).strip().replace(',', '')
    if not text:
        return default
    try:
        dec = Decimal(text)
    except InvalidOperation:
        return default
    return dec if dec.is_finite() else default


def to_optional_decimal(value):
    if value is None or value == '':
        return None
    text = str(value).strip().replace(',', '')
    if not text:
        return None
    try:
        dec = Decimal(text)
    except InvalidOperation:
        return None
    return dec if dec.is_finite() else None


def fmt_money(value):
    """精确到元格式化（千分位，保留真实非零小数，严禁万元缩写与四舍五入）。"""
    if value is None:
        return '—'
    dec = to_decimal(value)
    sign = '-' if dec < 0 else ''
    normalized = format(abs(dec), 'f')
    if '.' in normalized:
        whole, frac = normalized.split('.', 1)
        frac = frac.rstrip('0')
    else:
        whole, frac = normalized, ''
    whole_fmt = f'{int(whole):,}'
    return f'{sign}{whole_fmt}.{frac}' if frac else f'{sign}{whole_fmt}'


def money_str(value):
    if value is None:
        return None
    dec = to_decimal(value)
    text = format(dec, 'f')
    if '.' in text:
        whole, frac = text.split('.', 1)
        frac = frac.rstrip('0')
        return f'{whole}.{frac}' if frac else whole
    return text


def fmt_pct(actual, target):
    if target is None or target <= 0:
        return None, '—'
    ratio = (actual / target) * Decimal('100')
    return str(ratio.quantize(Decimal('0.01'))), f'{ratio.quantize(Decimal("0.1"))}%'


def fmt_daily_needed(gap, remaining_days):
    if gap is None:
        return None
    if gap <= 0:
        return Decimal('0')
    if remaining_days <= 0:
        return gap
    return (gap / Decimal(remaining_days)).quantize(Decimal('0.01'))


def http_json(method, url, api_key, bearer_token=None, payload=None):
    token = bearer_token or api_key
    headers = {
        'apikey': api_key,
        'Authorization': 'Bearer ' + token,
        'Accept': 'application/json',
    }
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    req = Request(url, data=data, headers=headers, method=method)
    with urlopen(req, timeout=30) as resp:
        raw = resp.read().decode('utf-8', errors='replace')
        return json.loads(raw) if raw.strip() else None


def parse_bool_setting(raw_value, default=False):
    if raw_value is None:
        return default
    if isinstance(raw_value, bool):
        return raw_value
    return str(raw_value).strip().lower() in ('true', '1', 'yes', 'on')


def fetch_live_bundle(as_of_date, manager_json_path=None, tasks_json_path=None, report_deals_json_path=None, env_file=None):
    """只读调用最小权限事实表 RPC 与 3 个受控只读 RPC（绝不直读 public 表、绝不执行写操作、绝不泄露凭据）。"""
    base_url, api_key, rpc_token, secrets = resolve_supabase_config(env_file=env_file)
    month_start = as_of_date.replace(day=1)
    week_start = as_of_date - timedelta(days=7)
    fetch_start = min(month_start, week_start)
    if as_of_date.month == 12:
        next_month_start = date(as_of_date.year + 1, 1, 1)
    else:
        next_month_start = date(as_of_date.year, as_of_date.month + 1, 1)

    if not rpc_token:
        raise RuntimeError('缺少最小权限只读令牌（TASK_INGEST_TOKEN / OPERATIONS_SUPABASE_DIRECTOR_TOKEN 等），拒绝使用匿名读权限')

    # 经最小权限 RPC 一次性读取经营事实所需表字段（不再直读 public 表，不依赖 anon 读权限）
    try:
        tables = http_json(
            'POST',
            base_url + '/rest/v1/rpc/assessment_sync_facts_tables',
            api_key,
            bearer_token=rpc_token,
            payload={'p_from': fetch_start.isoformat(), 'p_to': next_month_start.isoformat()},
        )
    except (HTTPError, URLError, ValueError, OSError) as exc:
        raise RuntimeError(redact_secrets(f'Supabase 最小权限事实表 RPC 不可用：{type(exc).__name__}', secrets)) from None
    if not isinstance(tables, dict):
        raise RuntimeError('最小权限事实表 RPC 返回格式无效')

    def table_rows(key):
        value = tables.get(key)
        return value if isinstance(value, list) else []

    bundle = {
        'staff': table_rows('staff'),
        'wecom_deals': table_rows('wecom_deals'),
        'worklogs': table_rows('worklogs'),
        'targets': table_rows('targets'),
        'target_tiers': table_rows('target_tiers'),
        'settings': table_rows('settings'),
        'wecom_sync_meta': table_rows('wecom_sync_meta'),
        'report_deals': None,
        'report_deals_source': 'unavailable',
        'report_pending_days': [],
        'manager_reports': None,
        'manager_reports_source': 'unavailable',
        'manager_reports_meta': {},
        'tasks_payload': None,
        'tasks_source': 'unavailable',
        'source_errors': [],
        '_secrets': secrets,
    }

    # 1. 拉取近 7 日 report_deals（含今日）
    if report_deals_json_path:
        loaded = json.loads(Path(report_deals_json_path).read_text(encoding='utf-8'))
        bundle['report_deals'] = loaded.get('rows', loaded) if isinstance(loaded, dict) else loaded
        bundle['report_deals_source'] = f'file:{Path(report_deals_json_path).name}'
    elif rpc_token:
        try:
            res = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_sales28_report_deals',
                api_key,
                bearer_token=rpc_token,
                payload={'p_from': week_start.isoformat(), 'p_to': as_of_date.isoformat()},
            )
            bundle['report_deals'] = res if isinstance(res, list) else []
            bundle['report_deals_source'] = 'rpc:assessment_sales28_report_deals'
            bundle['report_pending_days'] = sorted({
                str(r.get('deal_date') or '')[:10]
                for r in bundle['report_deals']
                if isinstance(r, dict) and r.get('is_reconciled') is False and r.get('deal_date')
            })
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(redact_secrets(f'report_deals RPC 不可用：{type(exc).__name__}', secrets))

    # 2. 拉取经理日报
    if manager_json_path:
        loaded = json.loads(Path(manager_json_path).read_text(encoding='utf-8'))
        if isinstance(loaded, dict):
            bundle['manager_reports'] = loaded.get('records') or loaded.get('rows') or []
            bundle['manager_reports_meta'] = {
                'synced_at': loaded.get('synced_at'),
                'date_range': loaded.get('date_range'),
                'warnings': loaded.get('warnings') or [],
                'unknown_managers': loaded.get('unknown_managers') or [],
            }
        else:
            bundle['manager_reports'] = loaded
        bundle['manager_reports_source'] = f'file:{Path(manager_json_path).name}'
    elif rpc_token:
        try:
            res = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_director_manager_reports',
                api_key,
                bearer_token=rpc_token,
                payload={'p_from': fetch_start.isoformat(), 'p_to': as_of_date.isoformat()},
            )
            rows = (res or {}).get('rows') if isinstance(res, dict) else res
            bundle['manager_reports'] = rows if isinstance(rows, list) else []
            bundle['manager_reports_source'] = 'rpc:assessment_director_manager_reports'
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(redact_secrets(f'manager_daily_reports RPC 不可用：{type(exc).__name__}', secrets))

    # 3. 拉取会议任务闭环摘要
    if tasks_json_path:
        bundle['tasks_payload'] = json.loads(Path(tasks_json_path).read_text(encoding='utf-8'))
        bundle['tasks_source'] = f'file:{Path(tasks_json_path).name}'
    elif rpc_token:
        try:
            res = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_director_tasks_list',
                api_key,
                bearer_token=rpc_token,
                payload={},
            )
            bundle['tasks_payload'] = res if isinstance(res, dict) else {}
            bundle['tasks_source'] = 'rpc:assessment_director_tasks_list'
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(redact_secrets(f'tasks RPC 不可用：{type(exc).__name__}', secrets))

    return bundle


def load_fixture_bundle(fixture_path, manager_json_path=None, tasks_json_path=None, report_deals_json_path=None):
    bundle = json.loads(Path(fixture_path).read_text(encoding='utf-8'))
    bundle.setdefault('staff', [])
    bundle.setdefault('wecom_deals', [])
    bundle.setdefault('worklogs', [])
    bundle.setdefault('targets', [])
    bundle.setdefault('target_tiers', [])
    bundle.setdefault('settings', [])
    bundle.setdefault('wecom_sync_meta', [])
    bundle.setdefault('report_deals', None)
    bundle.setdefault('report_deals_source', 'fixture' if bundle.get('report_deals') is not None else 'unavailable')
    bundle.setdefault('report_pending_days', [])
    bundle.setdefault('manager_reports', None)
    bundle.setdefault('manager_reports_source', 'fixture' if bundle.get('manager_reports') is not None else 'unavailable')
    bundle.setdefault('manager_reports_meta', {})
    bundle.setdefault('tasks_payload', None)
    bundle.setdefault('tasks_source', 'fixture' if bundle.get('tasks_payload') is not None else 'unavailable')
    bundle.setdefault('source_errors', [])

    if manager_json_path:
        loaded = json.loads(Path(manager_json_path).read_text(encoding='utf-8'))
        bundle['manager_reports'] = loaded.get('records', loaded.get('rows', [])) if isinstance(loaded, dict) else loaded
        if isinstance(loaded, dict):
            bundle['manager_reports_meta'] = {
                'synced_at': loaded.get('synced_at'),
                'date_range': loaded.get('date_range'),
                'warnings': loaded.get('warnings') or [],
                'unknown_managers': loaded.get('unknown_managers') or [],
            }
        bundle['manager_reports_source'] = f'file:{Path(manager_json_path).name}'
    if tasks_json_path:
        bundle['tasks_payload'] = json.loads(Path(tasks_json_path).read_text(encoding='utf-8'))
        bundle['tasks_source'] = f'file:{Path(tasks_json_path).name}'
    if report_deals_json_path:
        loaded = json.loads(Path(report_deals_json_path).read_text(encoding='utf-8'))
        bundle['report_deals'] = loaded.get('rows', loaded) if isinstance(loaded, dict) else loaded
        bundle['report_deals_source'] = f'file:{Path(report_deals_json_path).name}'
    return bundle


def _collect_manager_names(bundle):
    names = set(DEFAULT_MANAGER_NAMES)
    for r in (bundle.get('manager_reports') or []):
        if isinstance(r, dict):
            m_name = str(r.get('manager_name') or '').strip()
            if m_name:
                names.add(m_name)
    if not any(isinstance(row, dict) and row.get('dept') == MARKET_DEPARTMENT['dept']
               and row.get('manager_name') for row in (bundle.get('manager_reports') or [])):
        names.add(MARKET_DEPARTMENT['manager_name'])
    return names


def classify_task_scope(task, manager_names=()):
    """
    28 度任务确定性分类（28deg vs non_28deg）：
    当 visibility == 'director_only' 且 (title 或 sourceTitle 命中非 28 度关键词)
    且 title 不含任何 28 度内部保护词 -> 'non_28deg'；其余一律归为 '28deg'。
    """
    visibility = str(task.get('visibility') or 'team').strip()
    if visibility != 'director_only':
        return '28deg'
    title = str(task.get('title') or '')
    source_title = str(task.get('sourceTitle') or task.get('source_title') or '')
    combined = title + '\n' + source_title
    has_non_28 = any(kw in combined for kw in NON_28DEG_KEYWORDS)
    has_protected = any(kw in title for kw in (*PROTECTED_28DEG_KEYWORDS, *manager_names))
    if has_non_28 and not has_protected:
        return 'non_28deg'
    return '28deg'


def _is_deposit_deal(deal):
    dept = str(deal.get('dept') or '').strip()
    category = str(deal.get('category') or '').strip()
    product = str(deal.get('product') or deal.get('product_name') or '').strip()
    card_type = str(deal.get('card_type') or '').strip()
    return dept == '定金' or category == '定金' or product == '定金' or card_type == '定金'


def _coerce_single_deal(deal, origin, staff_by_id, staff_by_name):
    day = str(deal.get('deal_date') or '')[:10]
    if not day:
        return None
    staff_name = str(deal.get('staff_name') or '').strip()
    if not staff_name and deal.get('staff_id') is not None:
        member = staff_by_id.get(str(deal.get('staff_id')))
        staff_name = member['name'] if member else ''
    dept = str(deal.get('dept') or '').strip()
    if not dept and staff_name in staff_by_name:
        dept = DEPT_BY_ROLE.get(staff_by_name[staff_name].get('role', ''), '')

    amount = to_optional_decimal(deal.get('amount'))
    if amount is None and deal.get('amount_cents') is not None:
        amount = to_decimal(deal.get('amount_cents')) / Decimal('100')
    if amount is None or amount <= 0:
        return None

    product = str(deal.get('product') or deal.get('product_name') or deal.get('card_type') or '未标注').strip()
    return {
        'origin': origin,
        'deal_date': day,
        'dept': dept,
        'staff_name': staff_name or '未署名',
        'product': product,
        'attribute': str(deal.get('attribute') or '').strip() or '未标注',
        'amount': amount,
        'is_reconciled': deal.get('is_reconciled'),
        'is_test': deal.get('is_test') is True,
        'revoked': bool(deal.get('revoked_at')) or deal.get('voided') is True,
        'is_deposit': _is_deposit_deal(deal),
    }


def _normalize_deals(bundle, start_date, end_date, staff_by_id, staff_by_name, show_deposit):
    """
    清洗并合并区间 [start_date, end_date] 内的 wecom_deals 与未对账 report_deals：
    - 防双计：跳过 is_reconciled=True 的 report_deals（已由 wecom_deals 承接）；
    - 剔除测试单、撤销单；普通定金按 show_deposit 过滤并单独透明记录。
    """
    start_str = start_date.isoformat()
    end_str = end_date.isoformat()
    test_names = {s['name'] for s in staff_by_name.values() if s.get('is_test') is True}

    included = []
    wecom_clean = []
    report_clean = []
    unreconciled_report_deals = []
    excluded_test = []
    excluded_revoked = []
    excluded_deposit = []

    def filter_record(record):
        if record is None or record['deal_date'] < start_str or record['deal_date'] > end_str:
            return False
        if record['revoked']:
            excluded_revoked.append(record)
            return False
        if record['is_test'] or record['staff_name'] in test_names:
            excluded_test.append(record)
            return False
        if not show_deposit and record['is_deposit']:
            excluded_deposit.append(record)
            return False
        return True

    for raw in (bundle.get('wecom_deals') or []):
        rec = _coerce_single_deal(raw, 'wecom_deals', staff_by_id, staff_by_name)
        if filter_record(rec):
            wecom_clean.append(rec)
            included.append(rec)

    if isinstance(bundle.get('report_deals'), list):
        for raw in bundle['report_deals']:
            rec = _coerce_single_deal(raw, 'report_deals', staff_by_id, staff_by_name)
            if not filter_record(rec):
                continue
            report_clean.append(rec)
            if rec['is_reconciled'] is True:
                # 已对账快报由 wecom_deals 承接，不重复计入业绩，仅保留参与跨日核账线索
                continue
            unreconciled_report_deals.append(rec)
            included.append(rec)

    return included, wecom_clean, report_clean, unreconciled_report_deals, excluded_test, excluded_revoked, excluded_deposit


def _build_report_deals_reconciliation(as_of_date, wecom_deals_7d, report_deals_7d, unreconciled_deals, report_source):
    """生成近 7 日 report_deals 与 wecom_deals 跨日核账线索及未对账快报清单。"""
    window_start = (as_of_date - timedelta(days=7)).isoformat()
    window_end = as_of_date.isoformat()

    w_rows = [d for d in wecom_deals_7d if window_start <= d['deal_date'] <= window_end]
    r_rows = [d for d in report_deals_7d if window_start <= d['deal_date'] <= window_end]

    clues = []
    # 1. 按 (dept, staff_name, deal_date) 对比笔数与金额
    all_keys = sorted({(d['dept'], d['staff_name'], d['deal_date']) for d in w_rows} | {(d['dept'], d['staff_name'], d['deal_date']) for d in r_rows})
    for dept, staff_name, day in all_keys:
        w_sub = [d for d in w_rows if d['dept'] == dept and d['staff_name'] == staff_name and d['deal_date'] == day]
        r_sub = [d for d in r_rows if d['dept'] == dept and d['staff_name'] == staff_name and d['deal_date'] == day]
        if not r_sub:
            continue
        w_amt = sum((d['amount'] for d in w_sub), Decimal('0'))
        r_amt = sum((d['amount'] for d in r_sub), Decimal('0'))
        if len(r_sub) != len(w_sub) or r_amt != w_amt:
            clue_type = 'same_day_count_or_amount_diff' if w_sub else 'report_only_unmatched'
            clues.append({
                'type': clue_type,
                'dept': dept,
                'staff_name': staff_name,
                'deal_date': day,
                'report_count': len(r_sub),
                'report_amount': money_str(r_amt),
                'wecom_count': len(w_sub),
                'wecom_amount': money_str(w_amt),
                'difference_report_minus_wecom': money_str(r_amt - w_amt),
            })

    # 2. 跨日日期差线索：同部门、同员工、同产品、同金额但不同日期
    w_by_sig = defaultdict(list)
    for d in w_rows:
        w_by_sig[(d['dept'], d['staff_name'], d['product'], money_str(d['amount']))].append(d['deal_date'])
    for r in r_rows:
        sig = (r['dept'], r['staff_name'], r['product'], money_str(r['amount']))
        w_dates = sorted(set(w_by_sig.get(sig, [])))
        if r['deal_date'] not in w_dates and w_dates:
            clues.append({
                'type': 'cross_day_date_shift',
                'dept': r['dept'],
                'staff_name': r['staff_name'],
                'product': r['product'],
                'amount': money_str(r['amount']),
                'report_date': r['deal_date'],
                'wecom_dates': w_dates,
            })

    unrec_out = [
        {
            'deal_date': d['deal_date'],
            'dept': d['dept'],
            'staff_name': d['staff_name'],
            'product': d['product'],
            'amount': money_str(d['amount']),
            'is_reconciled': bool(d['is_reconciled']) if d['is_reconciled'] is not None else False,
        }
        for d in unreconciled_deals
    ]
    return {
        'source': report_source,
        'window': {'from': window_start, 'to': window_end},
        'total_report_deals_7d': len(r_rows),
        'unreconciled_count': len(unrec_out),
        'unreconciled_report_deals': unrec_out,
        'cross_day_clues': clues,
    }


def _extract_dept_targets(targets, period_key, settings_map, target_tiers=None):
    # 2027 只接受按角色、月份、档位明确保存的目标；缺失时保持待配置。
    if period_key.startswith('2027-'):
        roles = {'会籍部': 'sales', '泳训部': 'coach'}
        selected = {}
        for row in target_tiers or []:
            if not isinstance(row, dict) or row.get('scope') != 'manager':
                continue
            if str(row.get('target_year')) != period_key[:4] or str(row.get('month')).zfill(2) != period_key[5:7]:
                continue
            try:
                tier = int(row.get('tier'))
            except (TypeError, ValueError) as exc:
                raise ValueError('目标档位无效') from exc
            if tier not in (100, 110, 120, 130, 140):
                raise ValueError('目标档位无效')
            key = (row.get('department'), tier)
            if key in selected:
                raise ValueError('目标档位重复')
            value = to_optional_decimal(row.get('amount_yuan'))
            if value is None or value <= 0:
                raise ValueError('目标档位金额无效')
            selected[key] = value
        explicit_tiers = (100, 110, 120, 130, 140)
        dept_tiers = {dept: {tier: selected.get((role, tier)) for tier in explicit_tiers} for dept, role in roles.items()}
        total_tiers = {}
        for tier in explicit_tiers:
            values = [dept_tiers[d['dept']][tier] for d in DEPARTMENTS]
            total_tiers[tier] = sum(values, Decimal('0')) if all(v is not None for v in values) else None
        return dept_tiers, total_tiers, None, None
    dept_target_140 = {}
    for dept_info in DEPARTMENTS:
        dept = dept_info['dept']
        exact = [
            t for t in targets
            if t.get('scope') == 'dept'
            and t.get('dept') == dept
            and t.get('metric') == '业绩'
            and str(t.get('period') or '') == period_key
            and to_optional_decimal(t.get('target_value')) is not None
        ]
        fallback_null = [
            t for t in targets
            if t.get('scope') == 'dept'
            and t.get('dept') == dept
            and t.get('metric') == '业绩'
            and not t.get('period')
            and to_optional_decimal(t.get('target_value')) is not None
        ]
        chosen = exact[0] if exact else (fallback_null[0] if fallback_null else None)
        if chosen is not None:
            dept_target_140[dept] = to_decimal(chosen['target_value'])

    dept_tiers = {}
    for dept_info in DEPARTMENTS:
        dept = dept_info['dept']
        if period_key == '2026-12':
            baseline = MANAGER_LOCKED_BASELINE_202612
        elif dept in dept_target_140:
            baseline = (dept_target_140[dept] * Decimal('100') / Decimal('140')).quantize(Decimal('0.01'))
        else:
            baseline = None
        if baseline is not None:
            dept_tiers[dept] = {
                100: baseline,
                130: (baseline * Decimal('130') / Decimal('100')).quantize(Decimal('0.01')),
                140: dept_target_140.get(dept, (baseline * Decimal('140') / Decimal('100')).quantize(Decimal('0.01'))),
            }
        else:
            dept_tiers[dept] = {100: None, 130: None, 140: None}

    total_tiers = {}
    for tier in TARGET_TIERS:
        vals = [dept_tiers[d['dept']][tier] for d in DEPARTMENTS]
        total_tiers[tier] = sum(vals, Decimal('0')) if all(v is not None for v in vals) else None

    settings_total = to_optional_decimal(settings_map.get('total_target'))
    director_ref = None
    if period_key == '2026-12':
        director_ref = {
            'per_dept': {
                '100': money_str(DIRECTOR_REF_BASELINE_202612),
                '130': money_str((DIRECTOR_REF_BASELINE_202612 * Decimal('130') / Decimal('100')).quantize(Decimal('0.01'))),
                '140': money_str((DIRECTOR_REF_BASELINE_202612 * Decimal('140') / Decimal('100')).quantize(Decimal('0.01'))),
            },
            'total_140': money_str((DIRECTOR_REF_BASELINE_202612 * Decimal('140') / Decimal('100') * Decimal('2')).quantize(Decimal('0.01'))),
        }
    return dept_tiers, total_tiers, settings_total, director_ref


def _build_tier_metrics(actual, tier_map, remaining_days):
    out = {}
    for tier in tier_map:
        target = tier_map.get(tier)
        if target is None or target <= 0:
            out[str(tier)] = {
                'target': None,
                'completion_pct': None,
                'completion_display': '—',
                'gap': None,
                'daily_needed': None,
            }
            continue
        gap = max(Decimal('0'), target - actual)
        pct_num, pct_disp = fmt_pct(actual, target)
        out[str(tier)] = {
            'target': money_str(target),
            'completion_pct': pct_num,
            'completion_display': pct_disp,
            'gap': money_str(gap),
            'daily_needed': money_str(fmt_daily_needed(gap, remaining_days)),
        }
    return out


def _compute_zero_streaks(deal_dates, as_of_date, month_start):
    if not deal_dates:
        since_month_start = max(0, (as_of_date - month_start).days)
        return None, since_month_start, since_month_start
    last_day = max(deal_dates)
    days_since_last = max(0, (as_of_date - last_day).days)
    if last_day == as_of_date:
        streak_completed = 0
    else:
        streak_completed = max(0, ((as_of_date - timedelta(days=1)) - last_day).days)
    return last_day.isoformat(), days_since_last, streak_completed


def _extract_targets_2027_matrix(period_key, target_tiers):
    if not period_key.startswith('2027-') or not target_tiers:
        return None
    year_str, month_str = period_key[:4], period_key[5:7]
    by_key = {}
    for row in target_tiers:
        if not isinstance(row, dict):
            continue
        if str(row.get('target_year')) != year_str or str(row.get('month')).zfill(2) != month_str:
            continue
        scope = row.get('scope')
        department = row.get('department')
        if scope not in ('director', 'manager') or department not in ('sales', 'coach', 'market', 'fitness'):
            continue
        try:
            tier = int(row.get('tier'))
        except (TypeError, ValueError):
            continue
        if tier not in (100, 110, 120, 130, 140):
            continue
        value = to_optional_decimal(row.get('amount_yuan'))
        if value is None or value <= 0:
            continue
        by_key[(scope, department, tier)] = value
    explicit_tiers = (100, 110, 120, 130, 140)
    out = {}
    for scope in ('director', 'manager'):
        scope_map = {}
        for department in ('sales', 'coach', 'market', 'fitness'):
            scope_map[department] = {
                str(tier): money_str(by_key.get((scope, department, tier)))
                for tier in explicit_tiers
            }
        tri = {}
        for tier in explicit_tiers:
            vals = [by_key.get((scope, dept, tier)) for dept in ('sales', 'coach', 'market')]
            tri[str(tier)] = money_str(sum(vals, Decimal('0'))) if all(v is not None for v in vals) else None
        scope_map['three_dept_total'] = tri
        out[scope] = scope_map
    return out


def _build_section_1_performance(as_of_date, month_start, days_in_month, remaining_days, staff_rows, mtd_deals, targets, period_key, settings_map, manager_names, target_tiers=None):
    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    as_of_str = as_of_date.isoformat()
    time_progress_pct, time_progress_display = fmt_pct(Decimal(as_of_date.day), Decimal(days_in_month))
    dept_tiers, total_tiers, settings_total, director_ref = _extract_dept_targets(targets, period_key, settings_map, target_tiers)
    targets_2027 = _extract_targets_2027_matrix(period_key, target_tiers)

    person_goals_by_id = {}
    for t in targets:
        if (
            t.get('scope') == 'person'
            and t.get('metric') == '业绩'
            and str(t.get('period') or '') == period_key
            and t.get('staff_id') is not None
        ):
            val = to_optional_decimal(t.get('target_value'))
            if val is not None:
                person_goals_by_id[str(t['staff_id'])] = val

    dept_stats = {d['dept']: {'today': Decimal('0'), 'yesterday': Decimal('0'), 'mtd': Decimal('0'), 'count': 0, 'today_count': 0} for d in DEPARTMENTS}
    deposit_stats = {'today': Decimal('0'), 'yesterday': Decimal('0'), 'mtd': Decimal('0'), 'count': 0, 'today_count': 0}
    person_deals = defaultdict(list)

    for deal in mtd_deals:
        dept = deal['dept']
        amt = deal['amount']
        if dept in dept_stats:
            dept_stats[dept]['mtd'] += amt
            dept_stats[dept]['count'] += 1
            if deal['deal_date'] == as_of_str:
                dept_stats[dept]['today'] += amt
                dept_stats[dept]['today_count'] += 1
            if deal['deal_date'] == yesterday_str:
                dept_stats[dept]['yesterday'] += amt
            person_deals[(dept, deal['staff_name'])].append(deal)
        elif dept == '定金':
            deposit_stats['mtd'] += amt
            deposit_stats['count'] += 1
            if deal['deal_date'] == as_of_str:
                deposit_stats['today'] += amt
                deposit_stats['today_count'] += 1
            if deal['deal_date'] == yesterday_str:
                deposit_stats['yesterday'] += amt
            for member in staff_rows:
                if member.get('is_test') is not True and str(member.get('name') or '').strip() == deal['staff_name'] and member.get('role') in DEPT_BY_ROLE:
                    person_deals[(DEPT_BY_ROLE[member['role']], deal['staff_name'])].append(deal)
                    break

    total_today = sum((s['today'] for s in dept_stats.values()), Decimal('0')) + deposit_stats['today']
    total_yesterday = sum((s['yesterday'] for s in dept_stats.values()), Decimal('0')) + deposit_stats['yesterday']
    total_mtd = sum((s['mtd'] for s in dept_stats.values()), Decimal('0')) + deposit_stats['mtd']
    total_count = sum((s['count'] for s in dept_stats.values()), 0) + deposit_stats['count']
    total_today_count = sum((s['today_count'] for s in dept_stats.values()), 0) + deposit_stats['today_count']

    departments_out = {}
    for d in DEPARTMENTS:
        dept = d['dept']
        st = dept_stats[dept]
        avg_ticket = (st['mtd'] / Decimal(st['count'])).quantize(Decimal('0.01')) if st['count'] else None
        departments_out[dept] = {
            'today_sales': money_str(st['today']),
            'today_deal_count': st['today_count'],
            'yesterday_sales': money_str(st['yesterday']),
            'mtd_sales': money_str(st['mtd']),
            'mtd_deal_count': st['count'],
            'avg_ticket': money_str(avg_ticket),
            'tiers': _build_tier_metrics(st['mtd'], dept_tiers[dept], remaining_days),
        }

    staff_out = []
    for member in staff_rows:
        if member.get('is_test') is True or member.get('role') not in DEPT_BY_ROLE:
            continue
        dept = DEPT_BY_ROLE[member['role']]
        name = str(member.get('name') or '').strip()
        deals_list = person_deals.get((dept, name), [])
        if member.get('active') is not True and not deals_list:
            continue
        today_amt = sum((x['amount'] for x in deals_list if x['deal_date'] == as_of_str), Decimal('0'))
        yesterday_amt = sum((x['amount'] for x in deals_list if x['deal_date'] == yesterday_str), Decimal('0'))
        mtd_amt = sum((x['amount'] for x in deals_list), Decimal('0'))
        deal_dates = [date.fromisoformat(x['deal_date']) for x in deals_list]
        last_deal, days_since, completed_zero_streak = _compute_zero_streaks(deal_dates, as_of_date, month_start)
        goal_140 = person_goals_by_id.get(str(member.get('id')))
        if goal_140 is not None and goal_140 > 0:
            baseline = (goal_140 * Decimal('100') / Decimal('140')).quantize(Decimal('0.01'))
            tier_map = {100: baseline, 130: (baseline * Decimal('130') / Decimal('100')).quantize(Decimal('0.01')), 140: goal_140}
        else:
            tier_map = {100: None, 130: None, 140: None}
        staff_out.append({
            'staff_id': str(member.get('id')),
            'name': name,
            'dept': dept,
            'role': member['role'],
            'active': member.get('active') is True,
            'is_manager': name in manager_names,
            'today_sales': money_str(today_amt),
            'yesterday_sales': money_str(yesterday_amt),
            'mtd_sales': money_str(mtd_amt),
            'mtd_deal_count': len(deals_list),
            'last_deal_date': last_deal,
            'days_since_last_deal': days_since,
            'completed_days_zero_streak': completed_zero_streak,
            'personal_target_140': money_str(goal_140),
            'tiers': _build_tier_metrics(mtd_amt, tier_map, remaining_days),
        })

    staff_out.sort(key=lambda item: (item['dept'], -to_decimal(item['mtd_sales']), item['name']))
    return {
        'period': period_key,
        'as_of_date': as_of_str,
        'days_in_month': days_in_month,
        'elapsed_days_inclusive': as_of_date.day,
        'remaining_days_inclusive': remaining_days,
        'time_progress_pct': time_progress_pct,
        'time_progress_display': time_progress_display,
        'settings_total_target': money_str(settings_total),
        'director_reference_baseline_202612': director_ref,
        'targets_2027': targets_2027,
        'total': {
            'today_sales': money_str(total_today),
            'today_deal_count': total_today_count,
            'yesterday_sales': money_str(total_yesterday),
            'mtd_sales': money_str(total_mtd),
            'mtd_deal_count': total_count,
            'avg_ticket': money_str((total_mtd / Decimal(total_count)).quantize(Decimal('0.01')) if total_count else None),
            'tiers': _build_tier_metrics(total_mtd, total_tiers, remaining_days),
        },
        'departments': departments_out,
        'staff': staff_out,
        '_dept_tiers_decimal': dept_tiers,
    }


def _build_section_2_manager_reconciliation(as_of_date, bundle, mtd_deals, dept_tiers, manager_names):
    reports = bundle.get('manager_reports')
    if reports is None:
        return {
            'status': 'pending_data',
            'source': bundle.get('manager_reports_source', 'unavailable'),
            'message': '待补数：未获取到经理日报数据',
            'reconciliation_items': [],
            'discrepancy_count': 0,
            'manager_report_submission': [],
            'managers': {},
        }

    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    as_of_str = as_of_date.isoformat()

    sys_by_dept_date = defaultdict(list)
    for deal in mtd_deals:
        sys_by_dept_date[(deal['dept'], deal['deal_date'])].append(deal)

    def sys_mtd_until(dept, end_day_str):
        return sum((d['amount'] for d in mtd_deals if d['dept'] == dept and d['deal_date'] <= end_day_str), Decimal('0'))

    sorted_reports = sorted(
        [r for r in reports if isinstance(r, dict)],
        key=lambda r: (str(r.get('report_date') or ''), str(r.get('dept') or ''), str(r.get('manager_name') or '')),
    )

    reconciliation_items = []
    discrepancy_count = 0
    recent_3d_start = (as_of_date - timedelta(days=3)).isoformat()
    recent_5d_days = [(as_of_date - timedelta(days=i)).isoformat() for i in range(1, 6)]
    reports_by_manager = defaultdict(list)

    for r in sorted_reports:
        dept = str(r.get('dept') or '')
        m_name = str(r.get('manager_name') or '')
        r_date_str = str(r.get('report_date') or '')[:10]
        if not dept or not r_date_str:
            continue
        reports_by_manager[m_name].append(r)

        r_day = date.fromisoformat(r_date_str)
        plan_target_date = (r_day + timedelta(days=1)).isoformat()
        plan_is_today = (plan_target_date == as_of_str)

        day_deals = sys_by_dept_date.get((dept, r_date_str), [])
        sys_daily = sum((d['amount'] for d in day_deals), Decimal('0'))
        self_daily = to_optional_decimal(r.get('self_daily_sales'))
        daily_diff = (self_daily - sys_daily) if self_daily is not None else None

        sys_mtd = sys_mtd_until(dept, r_date_str)
        self_mtd = to_optional_decimal(r.get('self_mtd_sales'))
        mtd_diff = (self_mtd - sys_mtd) if self_mtd is not None else None

        tier_map = dept_tiers.get(dept, {})
        locked_140, locked_130, locked_100 = tier_map.get(140), tier_map.get(130), tier_map.get(100)
        self_target = to_optional_decimal(r.get('self_monthly_target'))
        target_diff_140 = (self_target - locked_140) if (self_target is not None and locked_140 is not None) else None

        sales_reconciled = dept in ROLE_BY_DEPT
        has_diff = sales_reconciled and any(x is not None and x != 0 for x in (daily_diff, mtd_diff, target_diff_140))
        if has_diff:
            discrepancy_count += 1

        clues = [
            f'{d["staff_name"]} {fmt_money(d["amount"])}元({d["product"]})'
            for d in sorted(day_deals, key=lambda x: (-x['amount'], x['staff_name']))
        ]
        if sales_reconciled:
            daily_check = {
                'manager_reported': money_str(self_daily),
                'system_calculated': money_str(sys_daily),
                'difference_manager_minus_system': money_str(daily_diff),
                'matched': daily_diff == 0 if daily_diff is not None else None,
                'system_deal_count': len(day_deals),
                'system_deal_clues': clues,
            }
            mtd_check = {
                'manager_reported': money_str(self_mtd),
                'system_calculated_as_of_report_date': money_str(sys_mtd),
                'difference_manager_minus_system': money_str(mtd_diff),
                'matched': mtd_diff == 0 if mtd_diff is not None else None,
            }
            target_check = {
                'manager_reported': money_str(self_target),
                'system_locked_100': money_str(locked_100),
                'system_locked_130': money_str(locked_130),
                'system_locked_140': money_str(locked_140),
                'difference_vs_locked_140': money_str(target_diff_140),
                'matched_locked_140': target_diff_140 == 0 if target_diff_140 is not None else None,
            }
        else:
            # 市场部等非销售部门：只纳入日报提交/内容跟踪，不参与销售业绩双向核账，绝不把空销售额误报为 0 差额
            daily_check = {
                'manager_reported': money_str(self_daily),
                'system_calculated': None,
                'difference_manager_minus_system': None,
                'matched': None,
                'system_deal_count': 0,
                'system_deal_clues': [],
            }
            mtd_check = {
                'manager_reported': money_str(self_mtd),
                'system_calculated_as_of_report_date': None,
                'difference_manager_minus_system': None,
                'matched': None,
            }
            target_check = {
                'manager_reported': money_str(self_target),
                'system_locked_100': None,
                'system_locked_130': None,
                'system_locked_140': None,
                'difference_vs_locked_140': None,
                'matched_locked_140': None,
            }
        item = {
            'report_date': r_date_str,
            'dept': dept,
            'manager_name': m_name,
            'tomorrow_plan_target_date': plan_target_date,
            'tomorrow_plan_is_today': plan_is_today,
            'sales_reconciled': sales_reconciled,
            'has_discrepancy': has_diff,
            'daily_sales_check': daily_check,
            'mtd_sales_check': mtd_check,
            'monthly_target_check': target_check,
        }
        if not sales_reconciled:
            item['reconciliation_note'] = '非销售部门，不参与销售业绩双向核账'
        reconciliation_items.append(item)

    dept_by_manager = {d['manager_name']: d['dept'] for d in (*DEPARTMENTS, MARKET_DEPARTMENT)}
    for r in sorted_reports:
        m_name = str(r.get('manager_name') or '').strip()
        if m_name and m_name not in dept_by_manager:
            dept_by_manager[m_name] = str(r.get('dept') or '')

    managers_summary = {}
    manager_submission = []
    for m_name in sorted(manager_names, key=lambda n: (dept_by_manager.get(n, 'ZZ'), n)):
        dept = dept_by_manager.get(m_name, '')
        m_rows = reports_by_manager.get(m_name, [])
        reported_dates = {str(r.get('report_date') or '')[:10] for r in m_rows}
        recent_rows = [r for r in m_rows if recent_3d_start <= str(r.get('report_date') or '')[:10] <= as_of_str]
        wt_counter = Counter()
        for r in recent_rows:
            for wt in (r.get('work_types') or []):
                wt_counter[str(wt)] += 1
        latest = m_rows[-1] if m_rows else None
        latest_date = str(latest.get('report_date') or '')[:10] if latest else None
        latest_plan_target = (date.fromisoformat(latest_date) + timedelta(days=1)).isoformat() if latest_date else None
        latest_plan_is_today = (latest_plan_target == as_of_str) if latest_plan_target else False
        submitted_yesterday = yesterday_str in reported_dates
        missing_recent = [day for day in sorted(recent_5d_days) if day not in reported_dates]

        manager_submission.append({
            'manager_name': m_name,
            'dept': dept,
            'yesterday_date': yesterday_str,
            'submitted_yesterday': submitted_yesterday,
            'latest_report_date': latest_date,
        })
        managers_summary[m_name] = {
            'dept': dept,
            'total_reports': len(m_rows),
            'latest_report_date': latest_date,
            'submitted_yesterday': submitted_yesterday,
            'reported_today': as_of_str in reported_dates,
            'missing_recent_5d': missing_recent,
            'recent_3d_report_count': len(recent_rows),
            'recent_3d_work_type_distribution': dict(wt_counter.most_common()),
            'latest_today_work': mask_phone(latest.get('today_work') or '') if latest else '',
            'latest_tomorrow_plan': mask_phone(latest.get('tomorrow_plan') or '') if latest else '',
            'tomorrow_plan_target_date': latest_plan_target,
            'tomorrow_plan_is_today': latest_plan_is_today,
            'latest_saturation': latest.get('saturation') if latest else None,
            'latest_estimated_hours': latest.get('estimated_hours') if latest else None,
            'latest_item_count': latest.get('item_count') if latest else None,
        }

    return {
        'status': 'reconciled_with_discrepancies' if discrepancy_count > 0 else 'matched',
        'source': bundle.get('manager_reports_source', 'unknown'),
        'report_count': len(reconciliation_items),
        'discrepancy_count': discrepancy_count,
        'sales_reconciled_report_count': sum(1 for x in reconciliation_items if x.get('sales_reconciled', True)),
        'non_sales_report_count': sum(1 for x in reconciliation_items if not x.get('sales_reconciled', True)),
        'note': '双向复核绝不自动覆盖任何一方；差额≠0 项需管理层与当事人核对原始凭证。非销售部门（如市场部）仅纳入日报提交与内容跟踪，不参与销售业绩核账。',
        'manager_report_submission': manager_submission,
        'reconciliation_items': reconciliation_items,
        'managers': managers_summary,
    }


def _build_section_3_workload_funnel(as_of_date, month_start, staff_rows, worklogs, perf_staff, manager_names):
    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    as_of_str = as_of_date.isoformat()
    month_start_str = month_start.isoformat()
    expected_fill_days = max(1, (as_of_date - month_start).days)

    dedup_logs = {}
    for row in worklogs:
        s_name = str(row.get('staff_name') or '').strip()
        day = str(row.get('log_date') or '')[:10]
        if not s_name or not day or day < month_start_str or day > as_of_str:
            continue
        dedup_logs[(s_name, day)] = row

    metrics_by_staff = defaultdict(lambda: defaultdict(Decimal))
    days_by_staff = defaultdict(set)
    for (s_name, day), row in dedup_logs.items():
        days_by_staff[s_name].add(day)
        metrics = row.get('metrics') or {}
        if isinstance(metrics, dict):
            for key, val in metrics.items():
                dec = to_optional_decimal(val)
                if dec is not None and dec >= 0:
                    metrics_by_staff[s_name][key] += dec

    perf_by_name = {p['name']: p for p in perf_staff}
    active_staff = [s for s in staff_rows if s.get('active') is True and s.get('is_test') is not True and s.get('role') in DEPT_BY_ROLE]

    staff_funnel = []
    high_activity_low_sales = []
    missed_yesterday = []
    low_fill_rate = []
    zero_deal_alerts = []

    for member in sorted(active_staff, key=lambda x: (DEPT_BY_ROLE[x['role']], x['name'])):
        name = str(member['name']).strip()
        role = member['role']
        dept = DEPT_BY_ROLE[role]
        is_manager = name in manager_names
        m = metrics_by_staff.get(name, {})
        filled_days = days_by_staff.get(name, set())
        filled_completed_days = len([d for d in filled_days if d < as_of_str])
        fill_rate = (Decimal(filled_completed_days) / Decimal(expected_fill_days)).quantize(Decimal('0.01'))
        filed_yesterday = yesterday_str in filled_days

        perf = perf_by_name.get(name) or {}
        mtd_sales = to_decimal(perf.get('mtd_sales'))
        zero_streak = int(perf.get('completed_days_zero_streak') or 0)
        metric_dict = {k: money_str(m.get(k, Decimal('0'))) for k in WORKLOAD_COLUMNS_BY_ROLE[role]}
        flags = []

        # 经理与一线分口径：所有一线过程与 0 单告警严格排除部门经理
        if not is_manager:
            if not filed_yesterday:
                flags.append('昨日漏填日报')
                missed_yesterday.append({'name': name, 'dept': dept})
            if fill_rate < LOW_FILL_RATE_THRESHOLD:
                flags.append('月填报率偏低')
                low_fill_rate.append({'name': name, 'dept': dept, 'filled_days': filled_completed_days, 'expected_days': expected_fill_days, 'fill_rate': str(fill_rate)})
            if zero_streak >= ZERO_DEAL_ALERT_DAYS:
                flags.append(f'连续{zero_streak}日0单')
                zero_deal_alerts.append({'name': name, 'dept': dept, 'completed_days_zero_streak': zero_streak, 'last_deal_date': perf.get('last_deal_date')})

            th = HIGH_ACTIVITY_LOW_SALES_THRESHOLDS[role]
            if role == 'sales':
                is_high = m.get('资源', Decimal('0')) >= th['resource_min'] or m.get('电话', Decimal('0')) >= th['phone_min'] or m.get('到访', Decimal('0')) >= th['visit_min']
            else:
                is_high = m.get('资源', Decimal('0')) >= th['resource_min'] or m.get('电话', Decimal('0')) >= th['phone_min'] or m.get('体验课', Decimal('0')) >= th['trial_min'] or m.get('私教课', Decimal('0')) >= th['private_min']
            if is_high and mtd_sales < th['sales_max']:
                flags.append('高过程低成交')
                high_activity_low_sales.append({'name': name, 'dept': dept, 'mtd_sales': money_str(mtd_sales), 'metrics': metric_dict})

        staff_funnel.append({
            'name': name,
            'dept': dept,
            'role': role,
            'is_manager': is_manager,
            'filled_days_total': len(filled_days),
            'filled_completed_days': filled_completed_days,
            'expected_completed_days': expected_fill_days,
            'fill_rate': str(fill_rate),
            'filed_yesterday': filed_yesterday,
            'mtd_sales': money_str(mtd_sales),
            'completed_days_zero_streak': zero_streak,
            'metrics': metric_dict,
            'flags': flags,
        })

    dept_totals = {}
    for d in DEPARTMENTS:
        dept, role = d['dept'], d['role']
        rows = [r for r in staff_funnel if r['dept'] == dept]
        dept_totals[dept] = {col: money_str(sum((to_decimal(r['metrics'].get(col)) for r in rows), Decimal('0'))) for col in WORKLOAD_COLUMNS_BY_ROLE[role]}

    return {
        'expected_completed_days': expected_fill_days,
        'excluded_manager_names': sorted(manager_names),
        'department_totals': dept_totals,
        'staff': staff_funnel,
        'alerts': {
            'high_activity_low_sales': high_activity_low_sales,
            'missed_yesterday': missed_yesterday,
            'low_fill_rate': low_fill_rate,
            'zero_deal_streak': zero_deal_alerts,
        },
    }


def _build_section_4_tasks(as_of_date, bundle):
    payload = bundle.get('tasks_payload')
    if not isinstance(payload, dict):
        return {
            'status': 'pending_data',
            'source': bundle.get('tasks_source', 'unavailable'),
            'message': '待补数：未提供受控令牌或任务导出文件（assessment_private.tasks 受 RLS 保护）',
            'excluded_non_28deg_count': 0,
            'counts': None,
            'highlights': [],
        }

    raw_tasks = payload.get('tasks') or []
    tasks_28 = []
    excluded_non_28deg_count = 0
    manager_names = _collect_manager_names(bundle)
    for task in raw_tasks:
        if not isinstance(task, dict):
            continue
        if classify_task_scope(task, manager_names) == 'non_28deg':
            excluded_non_28deg_count += 1
        else:
            tasks_28.append(task)

    as_of_str = as_of_date.isoformat()
    done_7d_start = (as_of_date - timedelta(days=6)).isoformat()
    open_tasks = [t for t in tasks_28 if t.get('status') == 'open']
    overdue_tasks = [t for t in open_tasks if t.get('isOverdue') is True or (t.get('dueDate') and str(t['dueDate'])[:10] < as_of_str)]
    pending_review = [t for t in tasks_28 if t.get('status') == 'pending_review']
    draft_tasks = [t for t in tasks_28 if t.get('status') == 'draft']
    urgent_drafts = [
        t for t in draft_tasks
        if (t.get('dueDate') and str(t['dueDate'])[:10] <= (as_of_date + timedelta(days=1)).isoformat())
        or to_decimal(t.get('draftAgeHours')) >= Decimal('48')
    ]
    done_7d_tasks = [
        t for t in tasks_28
        if t.get('status') == 'done' and t.get('closedAt') and str(t['closedAt'])[:10] >= done_7d_start
    ]
    # 当未提供 tasks 列表仅给 counts 时回退 counts，否则一律按 28deg 过滤后重新计数
    counts_raw = payload.get('counts') or {}
    if raw_tasks:
        counts = {
            'open': len(open_tasks),
            'overdue': len(overdue_tasks),
            'pending_review': len(pending_review),
            'draft': len(draft_tasks),
            'urgent_or_stale_draft': len(urgent_drafts),
            'done_7d': len(done_7d_tasks),
        }
    else:
        counts = {
            'open': counts_raw.get('open', 0),
            'overdue': counts_raw.get('overdue', 0),
            'pending_review': counts_raw.get('pendingReview', 0),
            'draft': counts_raw.get('draft', 0),
            'urgent_or_stale_draft': counts_raw.get('staleDraft48h', 0),
            'done_7d': counts_raw.get('done7d', 0),
        }

    highlights = []
    for label, group in (
        ('已逾期', overdue_tasks),
        ('待验收', pending_review),
        ('高优待审草稿', urgent_drafts),
        ('进行中', [t for t in open_tasks if t not in overdue_tasks]),
    ):
        for t in group[:5]:
            highlights.append({
                'category': label,
                'title': mask_phone(t.get('title') or ''),
                'assignee_name': str(t.get('assigneeName') or '未指派'),
                'due_date': t.get('dueDate'),
                'visibility': t.get('visibility') or 'team',
            })

    return {
        'status': 'ok',
        'source': bundle.get('tasks_source', 'unknown'),
        'excluded_non_28deg_count': excluded_non_28deg_count,
        'counts': counts,
        'highlights': highlights,
    }


def _build_weekly_review(as_of_date, staff_rows, all_included_deals, worklogs, sec2, sec4, manager_names):
    """周复盘窗口：[as_of_date - 7d, as_of_date - 1d] 已完成 7 个自然日。"""
    w_start = as_of_date - timedelta(days=7)
    w_end = as_of_date - timedelta(days=1)
    days_list = [(w_start + timedelta(days=i)).isoformat() for i in range(7)]
    w_start_str, w_end_str = w_start.isoformat(), w_end.isoformat()

    week_deals = [d for d in all_included_deals if w_start_str <= d['deal_date'] <= w_end_str]
    total_sales = sum((d['amount'] for d in week_deals), Decimal('0'))
    total_count = len(week_deals)

    dept_summary = {}
    for d_info in DEPARTMENTS:
        dept = d_info['dept']
        sub = [x for x in week_deals if x['dept'] == dept]
        amt = sum((x['amount'] for x in sub), Decimal('0'))
        dept_summary[dept] = {
            'sales': money_str(amt),
            'deal_count': len(sub),
            'avg_ticket': money_str((amt / Decimal(len(sub))).quantize(Decimal('0.01')) if sub else None),
        }

    daily_breakdown = []
    for day in days_list:
        day_all = [x for x in week_deals if x['deal_date'] == day]
        row = {
            'date': day,
            'total_sales': money_str(sum((x['amount'] for x in day_all), Decimal('0'))),
            'total_deal_count': len(day_all),
        }
        for d_info in DEPARTMENTS:
            dept = d_info['dept']
            d_sub = [x for x in day_all if x['dept'] == dept]
            row[dept] = money_str(sum((x['amount'] for x in d_sub), Decimal('0')))
            row[f'{dept}_count'] = len(d_sub)
        daily_breakdown.append(row)

    # 7 日过程漏斗汇总（按员工去重）
    dedup_logs = {}
    for row in worklogs:
        s_name = str(row.get('staff_name') or '').strip()
        day = str(row.get('log_date') or '')[:10]
        if s_name and w_start_str <= day <= w_end_str:
            dedup_logs[(s_name, day)] = row
    wl_by_staff = defaultdict(lambda: defaultdict(Decimal))
    for (s_name, _day), row in dedup_logs.items():
        metrics = row.get('metrics') or {}
        if isinstance(metrics, dict):
            for k, v in metrics.items():
                dec = to_optional_decimal(v)
                if dec is not None and dec >= 0:
                    wl_by_staff[s_name][k] += dec

    # 7 日一线员工榜（严格排除经理）
    frontline_ranking = []
    for member in staff_rows:
        if member.get('is_test') is True or member.get('active') is not True or member.get('role') not in DEPT_BY_ROLE:
            continue
        name = str(member.get('name') or '').strip()
        if name in manager_names:
            continue
        role = member['role']
        dept = DEPT_BY_ROLE[role]
        p_deals = [x for x in week_deals if x['dept'] == dept and x['staff_name'] == name]
        sales = sum((x['amount'] for x in p_deals), Decimal('0'))
        m = wl_by_staff.get(name, {})
        frontline_ranking.append({
            'name': name,
            'dept': dept,
            'sales': money_str(sales),
            'deal_count': len(p_deals),
            'process': {k: money_str(m.get(k, Decimal('0'))) for k in WORKLOAD_COLUMNS_BY_ROLE[role]},
        })
    frontline_ranking.sort(key=lambda x: (-to_decimal(x['sales']), -x['deal_count'], x['name']))

    frontline_top3 = frontline_ranking[:3]
    frontline_zero_deal = [{'name': x['name'], 'dept': x['dept']} for x in frontline_ranking if x['deal_count'] == 0]
    frontline_process_totals = {
        '电话': money_str(sum((to_decimal(x['process'].get('电话')) for x in frontline_ranking), Decimal('0'))),
        '资源': money_str(sum((to_decimal(x['process'].get('资源')) for x in frontline_ranking), Decimal('0'))),
        '到访': money_str(sum((to_decimal(x['process'].get('到访')) for x in frontline_ranking), Decimal('0'))),
        '体验课': money_str(sum((to_decimal(x['process'].get('体验课')) for x in frontline_ranking), Decimal('0'))),
        'deals': sum(x['deal_count'] for x in frontline_ranking),
        'sales': money_str(sum((to_decimal(x['sales']) for x in frontline_ranking), Decimal('0'))),
    }

    # 7 日经理日报覆盖率与 work_types 分布
    mgr_coverage = []
    week_recon_items = [x for x in (sec2.get('reconciliation_items') or []) if w_start_str <= x['report_date'] <= w_end_str]
    mgr_wt_by_name = defaultdict(Counter)
    mgr_dates_by_name = defaultdict(set)
    for r in (sec2.get('_raw_reports') or []):
        day = str(r.get('report_date') or '')[:10]
        m_name = str(r.get('manager_name') or '').strip()
        if w_start_str <= day <= w_end_str and m_name:
            mgr_dates_by_name[m_name].add(day)
            for wt in (r.get('work_types') or []):
                mgr_wt_by_name[m_name][str(wt)] += 1

    dept_by_mgr = {d['manager_name']: d['dept'] for d in (*DEPARTMENTS, MARKET_DEPARTMENT)}
    for r in (sec2.get('_raw_reports') or []):
        m_name = str(r.get('manager_name') or '').strip()
        if m_name and m_name not in dept_by_mgr:
            dept_by_mgr[m_name] = str(r.get('dept') or '')
    for m_name in sorted(manager_names):
        dept = dept_by_mgr.get(m_name, '')
        submitted_cnt = len(mgr_dates_by_name.get(m_name, set()))
        rate_num, rate_disp = fmt_pct(Decimal(submitted_cnt), Decimal(7))
        dept_sales_info = dept_summary.get(dept)
        mgr_coverage.append({
            'manager_name': m_name,
            'dept': dept,
            'submitted_days': submitted_cnt,
            'expected_days': 7,
            'coverage_pct': rate_num,
            'coverage_display': rate_disp,
            'work_type_distribution': dict(mgr_wt_by_name[m_name].most_common()),
            'sales_reconciled': dept_sales_info is not None,
            'dept_7d_sales': dept_sales_info.get('sales') if dept_sales_info else None,
            'dept_7d_deal_count': dept_sales_info.get('deal_count') if dept_sales_info else None,
        })

    # 7 日双向核账汇总
    daily_diff_items = [x for x in week_recon_items if x['daily_sales_check']['matched'] is False]
    mtd_diff_items = [x for x in week_recon_items if x['mtd_sales_check']['matched'] is False]
    target_diff_items = [x for x in week_recon_items if x['monthly_target_check']['matched_locked_140'] is False]

    tasks_counts = sec4.get('counts') or {}
    return {
        'window': {'from': w_start_str, 'to': w_end_str},
        'total_sales': money_str(total_sales),
        'total_deal_count': total_count,
        'avg_ticket': money_str((total_sales / Decimal(total_count)).quantize(Decimal('0.01')) if total_count else None),
        'departments': dept_summary,
        'daily_breakdown': daily_breakdown,
        'frontline_ranking': frontline_ranking,
        'frontline_top3': frontline_top3,
        'frontline_zero_deal': frontline_zero_deal,
        'frontline_process_totals': frontline_process_totals,
        'manager_coverage': mgr_coverage,
        'reconciliation_summary': {
            'daily_diff_days': len({x['report_date'] for x in daily_diff_items}),
            'mtd_diff_days': len({x['report_date'] for x in mtd_diff_items}),
            'target_diff_days': len({x['report_date'] for x in target_diff_items}),
            'daily_diff_details': [
                f'{x["report_date"]} {x["dept"]}·{x["manager_name"]} 差 {fmt_money(x["daily_sales_check"]["difference_manager_minus_system"])}元'
                for x in daily_diff_items
            ],
            'mtd_diff_details': [
                f'{x["report_date"]} {x["dept"]}·{x["manager_name"]} 差 {fmt_money(x["mtd_sales_check"]["difference_manager_minus_system"])}元'
                for x in mtd_diff_items
            ],
            'target_diff_details': [
                f'{x["report_date"]} {x["dept"]}·{x["manager_name"]} 差 {fmt_money(x["monthly_target_check"]["difference_vs_locked_140"])}元'
                for x in target_diff_items
            ],
        },
        'tasks_summary': {
            'status': sec4['status'],
            'done7d': tasks_counts.get('done_7d', 0) if sec4['status'] == 'ok' else None,
            'overdue': tasks_counts.get('overdue', 0) if sec4['status'] == 'ok' else None,
            'pendingReview': tasks_counts.get('pending_review', 0) if sec4['status'] == 'ok' else None,
            'urgentDrafts': tasks_counts.get('urgent_or_stale_draft', 0) if sec4['status'] == 'ok' else None,
            'excluded_non_28deg_count': sec4.get('excluded_non_28deg_count', 0),
        },
    }


def _build_section_5_freshness(as_of_date, bundle, excluded_test, excluded_revoked, excluded_deposit, sec2, sec4, rd_recon, manager_sync_status, manager_sync_error):
    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    meta_rows = bundle.get('wecom_sync_meta') or []
    deals_meta = next((m for m in meta_rows if m.get('key') == 'deals_last_sync'), None)
    deals_meta_val = (deals_meta or {}).get('value') or {}
    deals_synced_at = deals_meta_val.get('synced_at') or (deals_meta or {}).get('updated_at')
    wecom_deals = bundle.get('wecom_deals') or []
    latest_deal_date = max((str(d.get('deal_date') or '')[:10] for d in wecom_deals), default=None)
    worklogs = bundle.get('worklogs') or []
    latest_worklog_date = max((str(w.get('log_date') or '')[:10] for w in worklogs), default=None)
    manager_reports = bundle.get('manager_reports')
    latest_mgr_date = (
        max((str(r.get('report_date') or '')[:10] for r in manager_reports if isinstance(r, dict)), default=None)
        if manager_reports else None
    )

    sources = []

    if not wecom_deals:
        s_status, s_note = 'pending_data', '待补数：区间内无 wecom_deals 记录'
    elif latest_deal_date and latest_deal_date < yesterday_str:
        s_status, s_note = 'stale', f'待补数：最新成交日 {latest_deal_date} 早于昨日 {yesterday_str}'
    else:
        s_status, s_note = 'fresh', f'已覆盖至 {latest_deal_date}（同步时间 {deals_synced_at or "未知"}）'
    sources.append({'name': 'wecom_deals', 'latest_date': latest_deal_date, 'latest_synced_at': deals_synced_at, 'row_count': len(wecom_deals), 'status': s_status, 'note': s_note})

    if bundle.get('report_deals') is None:
        sources.append({'name': 'report_deals', 'latest_date': None, 'latest_synced_at': None, 'row_count': None, 'status': 'pending_data', 'note': '待补数：未提供受控令牌或快报导出'})
    else:
        clues_cnt = len(rd_recon.get('cross_day_clues') or [])
        unrec_cnt = rd_recon.get('unreconciled_count', 0)
        r_status = 'needs_review' if (unrec_cnt > 0 or clues_cnt > 0) else 'fresh'
        r_latest = max((str(r.get('deal_date') or '')[:10] for r in bundle['report_deals']), default=as_of_date.isoformat())
        sources.append({
            'name': 'report_deals',
            'latest_date': r_latest,
            'latest_synced_at': None,
            'row_count': len(bundle['report_deals']),
            'status': r_status,
            'note': f'来源 {bundle.get("report_deals_source")}；未对账 {unrec_cnt} 笔，跨日线索 {clues_cnt} 条',
        })

    if not worklogs:
        w_status, w_note = 'pending_data', '待补数：区间内无 worklogs 记录'
    elif latest_worklog_date and latest_worklog_date < yesterday_str:
        w_status, w_note = 'stale', f'待补数：最新工作量日期 {latest_worklog_date} 早于昨日 {yesterday_str}'
    else:
        w_status, w_note = 'fresh', f'已覆盖至 {latest_worklog_date}'
    sources.append({'name': 'worklogs', 'latest_date': latest_worklog_date, 'latest_synced_at': None, 'row_count': len(worklogs), 'status': w_status, 'note': w_note})

    if manager_reports is None:
        m_status, m_note = 'pending_data', '待补数：未提供经理日报数据'
    elif manager_sync_status == 'failed':
        m_status, m_note = 'needs_review', f'经理日报同步失败降级：{manager_sync_error or "未知错误"}'
    elif latest_mgr_date and latest_mgr_date < yesterday_str:
        m_status, m_note = 'stale', f'待补数：最新经理日报日期 {latest_mgr_date} 早于昨日 {yesterday_str}'
    elif sec2.get('discrepancy_count', 0) > 0:
        m_status, m_note = 'needs_review', f'已覆盖至 {latest_mgr_date}，双向复核发现 {sec2["discrepancy_count"]} 条日报存在差额'
    else:
        m_status, m_note = 'fresh', f'已覆盖至 {latest_mgr_date or as_of_date.isoformat()}（来源 {bundle.get("manager_reports_source")}）'
    sources.append({'name': 'manager_daily_reports', 'latest_date': latest_mgr_date, 'latest_synced_at': (bundle.get('manager_reports_meta') or {}).get('synced_at'), 'row_count': len(manager_reports) if isinstance(manager_reports, list) else None, 'status': m_status, 'note': m_note})

    sources.append({
        'name': 'assessment_private.tasks',
        'latest_date': as_of_date.isoformat() if sec4['status'] == 'ok' else None,
        'latest_synced_at': None,
        'row_count': (sec4.get('counts') or {}).get('open') if sec4['status'] == 'ok' else None,
        'status': 'fresh' if sec4['status'] == 'ok' else 'pending_data',
        'note': f'已读取（已过滤非28度 {sec4.get("excluded_non_28deg_count", 0)} 条）' if sec4['status'] == 'ok' else sec4.get('message', '待补数'),
    })

    staff_cnt = len(bundle.get('staff') or [])
    target_cnt = len(bundle.get('targets') or [])
    sources.append({
        'name': 'staff_and_targets',
        'latest_date': as_of_date.isoformat() if (staff_cnt and target_cnt) else None,
        'latest_synced_at': None,
        'row_count': staff_cnt,
        'status': 'fresh' if (staff_cnt and target_cnt) else 'pending_data',
        'note': f'员工 {staff_cnt} 人，目标行 {target_cnt} 条' if (staff_cnt and target_cnt) else '待补数：缺少花名册或目标',
    })

    has_pending = any(s['status'] in ('pending_data', 'stale') for s in sources)
    has_review = any(s['status'] == 'needs_review' for s in sources) or bool(bundle.get('source_errors')) or (manager_sync_status == 'failed')
    if has_pending:
        overall, is_green = '待补数', False
    elif has_review:
        overall, is_green = '需核对', False
    else:
        overall, is_green = '正常', True

    return {
        'overall_status': overall,
        'is_green': is_green,
        'manager_sync_status': manager_sync_status,
        'manager_sync_error': manager_sync_error,
        'sources': sources,
        'source_errors': bundle.get('source_errors') or [],
        'exclusions': {
            'test_deals_excluded': len(excluded_test),
            'revoked_deals_excluded': len(excluded_revoked),
            'deposit_deals_excluded': len(excluded_deposit),
            'deposit_excluded_amount': money_str(sum((d['amount'] for d in excluded_deposit), Decimal('0'))),
        },
    }


def build_daily_facts(bundle, as_of_date, mode='daily', manager_sync_status='not_run', manager_sync_error=None):
    """纯确定性主计算入口：兼容 daily（默认）与 weekly 两种模式。"""
    month_start = as_of_date.replace(day=1)
    week_start = as_of_date - timedelta(days=7)
    fetch_start = min(month_start, week_start)
    days_in_month = calendar.monthrange(as_of_date.year, as_of_date.month)[1]
    remaining_days = max(0, days_in_month - as_of_date.day + 1)
    period_key = as_of_date.strftime('%Y-%m')

    settings_map = {str(s.get('key')): s.get('value') for s in (bundle.get('settings') or []) if s.get('key')}
    show_deposit = parse_bool_setting(settings_map.get('show_deposit'), default=False)
    manager_names = _collect_manager_names(bundle)

    staff_rows = bundle.get('staff') or []
    staff_by_id = {str(s.get('id')): s for s in staff_rows if s.get('id') is not None}
    staff_by_name = {str(s.get('name')).strip(): s for s in staff_rows if s.get('name')}

    all_included, wecom_clean, report_clean, unreconciled_deals, ex_test, ex_revoked, ex_deposit = _normalize_deals(
        bundle, fetch_start, as_of_date, staff_by_id, staff_by_name, show_deposit=show_deposit
    )
    month_start_str = month_start.isoformat()
    mtd_deals = [d for d in all_included if d['deal_date'] >= month_start_str]

    sec1 = _build_section_1_performance(
        as_of_date, month_start, days_in_month, remaining_days,
        staff_rows, mtd_deals, bundle.get('targets') or [], period_key, settings_map, manager_names, bundle.get('target_tiers')
    )
    dept_tiers = sec1.pop('_dept_tiers_decimal')

    sec2 = _build_section_2_manager_reconciliation(as_of_date, bundle, mtd_deals, dept_tiers, manager_names)
    sec2['_raw_reports'] = [r for r in (bundle.get('manager_reports') or []) if isinstance(r, dict)]

    rd_recon = _build_report_deals_reconciliation(
        as_of_date, wecom_clean, report_clean, unreconciled_deals, bundle.get('report_deals_source', 'unavailable')
    )
    sec2['report_deals_reconciliation'] = rd_recon

    sec3 = _build_section_3_workload_funnel(as_of_date, month_start, staff_rows, bundle.get('worklogs') or [], sec1['staff'], manager_names)
    sec4 = _build_section_4_tasks(as_of_date, bundle)

    weekly_section = None
    if mode == 'weekly':
        weekly_section = _build_weekly_review(as_of_date, staff_rows, all_included, bundle.get('worklogs') or [], sec2, sec4, manager_names)

    sec2.pop('_raw_reports', None)
    clean_sync_error = redact_secrets(manager_sync_error, bundle.get('_secrets') or ()) if manager_sync_error else None
    sec5 = _build_section_5_freshness(
        as_of_date, bundle, ex_test, ex_revoked, ex_deposit, sec2, sec4, rd_recon, manager_sync_status, clean_sync_error
    )

    sections = {
        'performance': sec1,
        'manager_reconciliation': sec2,
        'workload_funnel': sec3,
        'meeting_tasks': sec4,
        'data_freshness': sec5,
    }
    if weekly_section is not None:
        sections['weekly_review'] = weekly_section

    return {
        'schema_version': 'sales28.daily_facts.v2' if mode == 'daily' else 'sales28.weekly_facts.v1',
        'mode': mode,
        'generated_at': datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds'),
        'as_of_date': as_of_date.isoformat(),
        'show_deposit': show_deposit,
        'manager_sync_status': manager_sync_status,
        'manager_sync_error': clean_sync_error,
        'overall_status': sec5['overall_status'],
        'is_green': sec5['is_green'],
        'sections': sections,
    }


def _plan_anchor_label(target_date, is_today):
    if not target_date:
        return '对应日期未定计划'
    return f'对应 {target_date}（今日）计划' if is_today else f'对应 {target_date} 计划'


def render_markdown(facts):
    sec = facts['sections']
    p = sec['performance']
    m = sec['manager_reconciliation']
    w = sec['workload_funnel']
    t = sec['meeting_tasks']
    f = sec['data_freshness']
    mode_label = '每周经营复盘事实包' if facts.get('mode') == 'weekly' else '每日经营事实包'

    lines = [
        f'# Sales 28 {mode_label}（{facts["as_of_date"]}）',
        '',
        f'- **生成时间**：{facts["generated_at"]}',
        f'- **经理同步状态**：`{facts.get("manager_sync_status", "not_run")}`' + (f'（告警：{facts["manager_sync_error"]}）' if facts.get('manager_sync_error') else ''),
        f'- **总体数据状态**：**{facts["overall_status"]}**（`is_green={str(facts["is_green"]).lower()}`）',
        f'- **统计口径**：精确到元（禁止缩写或四舍五入）；测试单/撤销单排除；普通定金计入={str(facts["show_deposit"]).lower()}；经理与一线分口径',
        f'- **时间进度**：本月已过 {p["elapsed_days_inclusive"]}/{p["days_in_month"]} 天（{p["time_progress_display"]}），含今日剩余 **{p["remaining_days_inclusive"]} 天**',
        '',
        '## 一、业绩进度与缺口',
        '',
        '| 口径 | 当日实绩（元） | 昨日实绩（元） | 月累实绩（元） | 单数 | 100% 目标 / 完成率 / 缺口 / 日均需 | 130% 目标 / 完成率 / 缺口 / 日均需 | 140% 目标 / 完成率 / 缺口 / 日均需 |',
        '|---|---:|---:|---:|---:|---|---|---|',
    ]

    def fmt_tier_cell(tier_obj):
        if not tier_obj or tier_obj.get('target') is None:
            return '—'
        return f'{fmt_money(tier_obj["target"])} / {tier_obj["completion_display"]} / 缺 {fmt_money(tier_obj["gap"])} / 日需 {fmt_money(tier_obj["daily_needed"])}'

    tot = p['total']
    lines.append(
        f'| **全馆合计** | {fmt_money(tot["today_sales"])} | {fmt_money(tot["yesterday_sales"])} | '
        f'{fmt_money(tot["mtd_sales"])} | {tot["mtd_deal_count"]} | '
        f'{fmt_tier_cell(tot["tiers"]["100"])} | {fmt_tier_cell(tot["tiers"]["130"])} | {fmt_tier_cell(tot["tiers"]["140"])} |'
    )
    for d in DEPARTMENTS:
        dept = d['dept']
        ds = p['departments'][dept]
        lines.append(
            f'| {dept} | {fmt_money(ds["today_sales"])} | {fmt_money(ds["yesterday_sales"])} | '
            f'{fmt_money(ds["mtd_sales"])} | {ds["mtd_deal_count"]} | '
            f'{fmt_tier_cell(ds["tiers"]["100"])} | {fmt_tier_cell(ds["tiers"]["130"])} | {fmt_tier_cell(ds["tiers"]["140"])} |'
        )

    lines.extend([
        '',
        '### 员工个人进度明细',
        '',
        '| 部门 | 姓名 | 角色 | 当日（元） | 月累（元） | 单数 | 140%目标（元） | 140%完成率 | 140%缺口（元） | 剩余日均需（元） | 最后成交日 | 连续0单(完整日) |',
        '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|',
    ])
    for sp in p['staff']:
        t140 = sp['tiers']['140']
        role_lbl = '经理' if sp.get('is_manager') else '一线'
        lines.append(
            f'| {sp["dept"]} | {sp["name"]} | {role_lbl} | {fmt_money(sp["today_sales"])} | {fmt_money(sp["mtd_sales"])} | '
            f'{sp["mtd_deal_count"]} | {fmt_money(t140["target"])} | {t140["completion_display"]} | '
            f'{fmt_money(t140["gap"])} | {fmt_money(t140["daily_needed"])} | {sp["last_deal_date"] or "当月无单"} | {sp["completed_days_zero_streak"]} |'
        )

    lines.extend(['', '## 二、经理日报与三项双向复核', ''])
    if m['status'] == 'pending_data':
        lines.append(f'- **状态**：待补数（{m["message"]}）')
    else:
        non_sales_note = (
            f'；其中非销售部门 {m["non_sales_report_count"]} 条仅纳入提交与内容跟踪，不参与销售业绩核账'
            if m.get('non_sales_report_count') else ''
        )
        lines.append(f'- **状态**：共核对 **{m["report_count"]}** 条经理日报，其中 **{m["discrepancy_count"]}** 条存在差额（{m["note"]}{non_sales_note}）')
        if m.get('manager_report_submission'):
            sub_parts = [
                f'{s["dept"]}·{s["manager_name"]}：昨日({s["yesterday_date"]}){"已提交" if s["submitted_yesterday"] else "未提交"}（最近提交：{s["latest_report_date"] or "无"}）'
                for s in m['manager_report_submission']
            ]
            lines.append('- **经理日报提交核验**：' + '；'.join(sub_parts))
        lines.extend([
            '',
            '| 日期 | 部门/经理 | ①当日：经理报 / 系统算 / 差额 | ②月累：经理报 / 系统算 / 差额 | ③目标：经理报 / 140%锁 / 差额 | 当日系统单数与逐单线索 |',
            '|---|---|---|---|---|---|',
        ])
        for item in m['reconciliation_items']:
            c1, c2, c3 = item['daily_sales_check'], item['mtd_sales_check'], item['monthly_target_check']
            d1 = f'{fmt_money(c1["manager_reported"])} / {fmt_money(c1["system_calculated"])} / {fmt_money(c1["difference_manager_minus_system"])}'
            d2 = f'{fmt_money(c2["manager_reported"])} / {fmt_money(c2["system_calculated_as_of_report_date"])} / {fmt_money(c2["difference_manager_minus_system"])}'
            d3 = f'{fmt_money(c3["manager_reported"])} / {fmt_money(c3["system_locked_140"])} / {fmt_money(c3["difference_vs_locked_140"])}'
            mark = ' **⚠**' if item['has_discrepancy'] else ''
            sales_note = '（非销售部门，不参与销售核账）' if not item.get('sales_reconciled', True) else ''
            clue_text = f'{c1["system_deal_count"]}单：' + ('；'.join(c1['system_deal_clues']) if c1['system_deal_clues'] else '无')
            lines.append(f'| {item["report_date"]} | {item["dept"]}·{item["manager_name"]}{mark}{sales_note} | {d1} | {d2} | {d3} | {clue_text} |')

        lines.extend(['', '### 经理近 3 天工作摘要与日期锚定计划', ''])
        for m_name, ms in m['managers'].items():
            wt = '、'.join(f'{k}({v})' for k, v in ms['recent_3d_work_type_distribution'].items()) or '无'
            miss = '、'.join(ms['missing_recent_5d']) or '无'
            work_one = (ms['latest_today_work'] or '—').replace('\n', ' / ')
            plan_one = (ms['latest_tomorrow_plan'] or '—').replace('\n', ' / ')
            anchor = _plan_anchor_label(ms.get('tomorrow_plan_target_date'), ms.get('tomorrow_plan_is_today'))
            lines.append(
                f'- **{ms["dept"]} · {m_name}**：最新日报 {ms["latest_report_date"] or "无"}（近5日未交：{miss}）；'
                f'近3天({ms["recent_3d_report_count"]}份)工作类型：{wt}；'
                f'预计工时：{ms["latest_estimated_hours"] if ms["latest_estimated_hours"] is not None else "未填"}；'
                f'饱和度：{ms["latest_saturation"] or "—"}；'
                f'当日工作：{work_one}；{anchor}：{plan_one}'
            )

    rd = m.get('report_deals_reconciliation') or {}
    if rd.get('source') != 'unavailable':
        lines.append('')
        lines.append(
            f'- **近 7 日快报（report_deals）核账线索**：共 {rd.get("total_report_deals_7d", 0)} 笔，'
            f'未对账 {rd.get("unreconciled_count", 0)} 笔，跨日/差异线索 {len(rd.get("cross_day_clues") or [])} 条'
        )
        for clue in (rd.get('cross_day_clues') or [])[:10]:
            if clue['type'] == 'cross_day_date_shift':
                lines.append(f'  - [跨日日期差] {clue["dept"]}·{clue["staff_name"]} {clue["product"]} {fmt_money(clue["amount"])}元：快报 {clue["report_date"]} vs 日报 {",".join(clue["wecom_dates"])}')
            else:
                lines.append(f'  - [{clue["type"]}] {clue["deal_date"]} {clue["dept"]}·{clue["staff_name"]}：快报 {clue["report_count"]}笔/{fmt_money(clue["report_amount"])}元 vs 日报 {clue["wecom_count"]}笔/{fmt_money(clue["wecom_amount"])}元')

    lines.extend([
        '',
        '## 三、一线员工过程工作量漏斗（已排除部门经理）',
        '',
        f'- 会籍部合计：资源 {fmt_money(w["department_totals"]["会籍部"]["资源"])} · 电话 {fmt_money(w["department_totals"]["会籍部"]["电话"])} · 到访 {fmt_money(w["department_totals"]["会籍部"]["到访"])}',
        f'- 泳训部合计：资源 {fmt_money(w["department_totals"]["泳训部"]["资源"])} · 电话 {fmt_money(w["department_totals"]["泳训部"]["电话"])} · 体验课 {fmt_money(w["department_totals"]["泳训部"]["体验课"])} · 私教课 {fmt_money(w["department_totals"]["泳训部"]["私教课"])} · 场地开发 {fmt_money(w["department_totals"]["泳训部"]["场地开发"])} · 培训班出勤 {fmt_money(w["department_totals"]["泳训部"]["培训班出勤"])}',
        f'- **一线昨日漏填日报**（{len(w["alerts"]["missed_yesterday"])}人）：' + ('、'.join(x['name'] for x in w['alerts']['missed_yesterday']) or '无'),
        f'- **一线高过程低成交**（{len(w["alerts"]["high_activity_low_sales"])}人）：' + ('、'.join(f'{x["name"]}({fmt_money(x["mtd_sales"])}元)' for x in w['alerts']['high_activity_low_sales']) or '无'),
        f'- **一线连续0单≥3完整日**（{len(w["alerts"]["zero_deal_streak"])}人）：' + ('、'.join(f'{x["name"]}({x["completed_days_zero_streak"]}天)' for x in w['alerts']['zero_deal_streak']) or '无'),
        '',
        '## 四、28 度会议任务闭环摘要（assessment_private.tasks）',
        '',
    ])
    if t['status'] != 'ok':
        lines.append(f'- **状态**：待补数（{t["message"]}）')
    else:
        c = t['counts']
        lines.append(
            f'- **计数（已过滤非28度 {t.get("excluded_non_28deg_count", 0)} 条）**：已下发未完成 {c["open"]} · 已逾期 {c["overdue"]} · '
            f'待验收 {c["pending_review"]} · 待审草稿 {c["draft"]}（高优/超48h {c["urgent_or_stale_draft"]}） · 7日已完成 {c["done_7d"]}'
        )
        for h in t['highlights']:
            lines.append(f'  - [{h["category"]}] {h["title"]}（{h["assignee_name"]}，截止：{h["due_date"] or "未定"}）')

    if 'weekly_review' in sec:
        wk = sec['weekly_review']
        lines.extend([
            '',
            f'## 周复盘专板（{wk["window"]["from"]} ~ {wk["window"]["to"]}）',
            '',
            f'- **7日全馆实绩**：{fmt_money(wk["total_sales"])} 元（{wk["total_deal_count"]}单，客单价 {fmt_money(wk["avg_ticket"])} 元）',
            f'- **泳训部 7 日**：{fmt_money(wk["departments"]["泳训部"]["sales"])} 元（{wk["departments"]["泳训部"]["deal_count"]}单） · **会籍部 7 日**：{fmt_money(wk["departments"]["会籍部"]["sales"])} 元（{wk["departments"]["会籍部"]["deal_count"]}单）',
            '- **7日一线 Top3**：' + ('、'.join(f'{x["name"]}({fmt_money(x["sales"])}元/{x["deal_count"]}单)' for x in wk['frontline_top3']) or '无'),
            '- **7日0单一线**：' + ('、'.join(x['name'] for x in wk['frontline_zero_deal']) or '无'),
            f'- **7日一线过程汇总**：电话 {fmt_money(wk["frontline_process_totals"]["电话"])} · 资源 {fmt_money(wk["frontline_process_totals"]["资源"])} · 到访 {fmt_money(wk["frontline_process_totals"]["到访"])} · 体验课 {fmt_money(wk["frontline_process_totals"]["体验课"])} · 成交 {wk["frontline_process_totals"]["deals"]}单/{fmt_money(wk["frontline_process_totals"]["sales"])}元',
            '- **7日经理日报覆盖率**：' + '；'.join(
                f'{mc["dept"]}·{mc["manager_name"]} {mc["submitted_days"]}/7（{mc["coverage_display"]}，'
                + (f'部门7日 {fmt_money(mc["dept_7d_sales"])}元' if mc.get('dept_7d_sales') is not None else '非销售部门不参与销售核账')
                + '）'
                for mc in wk['manager_coverage']
            ),
            f'- **7日核账汇总**：日差 {wk["reconciliation_summary"]["daily_diff_days"]} 天 · 月累差 {wk["reconciliation_summary"]["mtd_diff_days"]} 天 · 目标差 {wk["reconciliation_summary"]["target_diff_days"]} 天',
            f'- **7日28度任务闭环**：已完成 {wk["tasks_summary"]["done7d"]} · 逾期 {wk["tasks_summary"]["overdue"]} · 待验收 {wk["tasks_summary"]["pendingReview"]} · 高优草稿 {wk["tasks_summary"]["urgentDrafts"]}',
        ])

    lines.extend([
        '',
        '## 五、数据时效与完整性标记',
        '',
        '| 数据源 | 最新日期 | 同步时间 | 行数 | 状态 | 说明 |',
        '|---|---|---|---:|---|---|',
    ])
    for s in f['sources']:
        lines.append(f'| {s["name"]} | {s["latest_date"] or "—"} | {s["latest_synced_at"] or "—"} | {s["row_count"] if s["row_count"] is not None else "—"} | {s["status"]} | {s["note"]} |')
    ex = f['exclusions']
    lines.append('')
    lines.append(f'- **口径排除明细**：测试单排除 {ex["test_deals_excluded"]} 笔；撤销单排除 {ex["revoked_deals_excluded"]} 笔；普通定金排除 {ex["deposit_deals_excluded"]} 笔（{fmt_money(ex["deposit_excluded_amount"])} 元）')
    if f['source_errors']:
        lines.append('- **读取错误**：' + '；'.join(f['source_errors']))
    lines.append('')
    return '\n'.join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('daily', 'weekly'), default='daily', help='生成模式：daily（默认）或 weekly')
    parser.add_argument('--date', type=date.fromisoformat, default=datetime.now(SHANGHAI_TZ).date(), help='基准自然日 YYYY-MM-DD（默认上海今天）')
    parser.add_argument('--source', choices=('live', 'fixture'), default='live', help='数据来源模式')
    parser.add_argument('--fixture-path', type=Path, help='fixture 模式输入 JSON 文件')
    parser.add_argument('--manager-json', type=Path, help='经理日报 dry-run 计划 JSON 路径')
    parser.add_argument('--tasks-json', type=Path, help='可选任务导出 JSON 路径')
    parser.add_argument('--report-deals-json', type=Path, help='可选未对账快报 JSON 路径')
    parser.add_argument('--env-file', type=Path, help='本地凭据 env 文件路径（默认 ~/.orca/bots/hermes/.secrets/task-ingester.env）')
    parser.add_argument('--out-json', type=Path, help='输出事实包 JSON 路径')
    parser.add_argument('--out-md', type=Path, help='输出事实包 Markdown 路径')
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.source == 'fixture':
        if not args.fixture_path:
            parser.error('--source fixture 必须指定 --fixture-path')
        bundle = load_fixture_bundle(
            args.fixture_path,
            manager_json_path=args.manager_json,
            tasks_json_path=args.tasks_json,
            report_deals_json_path=args.report_deals_json,
        )
    else:
        bundle = fetch_live_bundle(
            args.date,
            manager_json_path=args.manager_json,
            tasks_json_path=args.tasks_json,
            report_deals_json_path=args.report_deals_json,
            env_file=args.env_file,
        )

    facts = build_daily_facts(bundle, args.date, mode=args.mode)
    md_text = render_markdown(facts)
    if args.out_json:
        args.out_json.parent.mkdir(parents=True, exist_ok=True)
        args.out_json.write_text(json.dumps(facts, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if args.out_md:
        args.out_md.parent.mkdir(parents=True, exist_ok=True)
        args.out_md.write_text(md_text, encoding='utf-8')

    tot = facts['sections']['performance']['total']
    rec = facts['sections']['manager_reconciliation']
    print(
        f'已生成 {facts["as_of_date"]} [{facts["mode"]}] 事实包：'
        f'全馆月累 {fmt_money(tot["mtd_sales"])} 元（{tot["mtd_deal_count"]}单），'
        f'双向复核差额 {rec["discrepancy_count"]} 条，'
        f'总体状态={facts["overall_status"]}（is_green={facts["is_green"]}）'
    )
    if args.out_json:
        print(f'JSON: {args.out_json}')
    if args.out_md:
        print(f'MD:   {args.out_md}')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError) as exc:
        print(f'事实包生成失败：{mask_phone(exc)}', file=sys.stderr)
        sys.exit(1)
