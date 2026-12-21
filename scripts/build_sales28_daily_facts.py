#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
28度活水馆 · 确定性每日经营事实包只读引擎（零 LLM）。

所有金额、完成率、缺口、日均需完成额、连续 0 单天数、人效漏斗与三项双向复核差额
均由本脚本使用 Decimal 精确计算，严格遵循 GLOSSARY.md 业务硬口径：
- 金额精确到元（有小数保留小数），严禁「万元」缩写或四舍五入；
- 测试账号（is_test=true）与撤销单（revoked_at/voided）绝不计入统计；
- 普通定金默认不计入统计（仅当 settings.show_deposit=true 时计入），但单独透明列出；
- 经理自报金额与系统逐单实绩双向并列复核，凡差额 ≠ 0 明确标注，绝不自动覆盖任一方；
- 任何数据源缺失、迟到或未对账异常均显式标「待补数 / 需核对」，绝不报绿色。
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

DEPARTMENTS = (
    {'dept': '泳训部', 'role': 'coach', 'manager_name': '冯迪'},
    {'dept': '会籍部', 'role': 'sales', 'manager_name': '傅岩珂'},
)
DEPT_BY_ROLE = {d['role']: d['dept'] for d in DEPARTMENTS}
ROLE_BY_DEPT = {d['dept']: d['role'] for d in DEPARTMENTS}

# 2026-12 已锁部门目标档位（与 operations-console/src/performance-core.mjs 及 operations-sync/20261218_sprint_target_140.sql 一致）
MANAGER_LOCKED_BASELINE_202612 = Decimal('123100')  # 100% 单部门基准；全馆 246,200
DIRECTOR_REF_BASELINE_202612 = Decimal('114300')    # 总监内部基线参考；140% = 160,020（仅分列参考，不混用）
TARGET_TIERS = (100, 130, 140)

WORKLOAD_COLUMNS_BY_ROLE = {
    'sales': ('资源', '电话', '到访'),
    'coach': ('资源', '电话', '体验课', '私教课', '场地开发', '场地服务', '培训班出勤', '明日预约'),
}
ALL_WORKLOAD_METRICS = ('资源', '电话', '到访', '体验课', '私教课', '场地开发', '场地服务', '培训班出勤', '明日预约')

# 过程漏斗风险阈值（纯确定性规则）
HIGH_ACTIVITY_LOW_SALES_THRESHOLDS = {
    'sales': {'resource_min': 20, 'phone_min': 60, 'visit_min': 8, 'sales_max': Decimal('5000')},
    'coach': {'resource_min': 10, 'phone_min': 30, 'trial_min': 3, 'private_min': 20, 'sales_max': Decimal('3000')},
}
ZERO_DEAL_ALERT_DAYS = 3
LOW_FILL_RATE_THRESHOLD = Decimal('0.70')
MAX_STALE_HOURS_DEFAULT = 24


def mask_phone(value):
    if value is None:
        return ''
    return PHONE_RE.sub('[手机号]', str(value))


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
    abs_dec = abs(dec)
    normalized = format(abs_dec, 'f')
    if '.' in normalized:
        whole, frac = normalized.split('.', 1)
        frac = frac.rstrip('0')
    else:
        whole, frac = normalized, ''
    whole_fmt = f'{int(whole):,}'
    return f'{sign}{whole_fmt}.{frac}' if frac else f'{sign}{whole_fmt}'


def money_str(value):
    """JSON 内精确数值字符串（无多余尾零，绝不产生科学计数法）。"""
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
    ratio_str = f'{ratio.quantize(Decimal("0.1"))}%'
    return str(ratio.quantize(Decimal('0.01'))), ratio_str


def fmt_daily_needed(gap, remaining_days):
    """剩余天数日均需完成额（精确到分，不吞掉零头）。"""
    if gap is None:
        return None
    if gap <= 0:
        return Decimal('0')
    if remaining_days <= 0:
        return gap
    return (gap / Decimal(remaining_days)).quantize(Decimal('0.01'))


def load_postgrest_config():
    """读取 Supabase 公开 PostgREST 地址与 key（不打印、不硬编码私有令牌）。"""
    env_url = os.environ.get('OPERATIONS_SUPABASE_URL', '').rstrip('/')
    env_key = os.environ.get('OPERATIONS_SUPABASE_KEY', '')
    if env_url and env_key:
        return env_url, env_key

    candidates = [
        Path(__file__).resolve().parent.parent / 'cloud.js',
        Path.home() / '.local/share/huoshui-sync/cloud.js',
    ]
    for cloud_js in candidates:
        if cloud_js.is_file():
            text = cloud_js.read_text(encoding='utf-8')
            match = re.search(r"createClient\(\s*['\"]([^'\"]+)['\"]\s*,\s*['\"]([^'\"]+)['\"]", text)
            if match:
                return match.group(1).rstrip('/'), match.group(2)

    raise RuntimeError('未找到 Supabase 只读配置（请设置 OPERATIONS_SUPABASE_URL/OPERATIONS_SUPABASE_KEY 或确认仓库含 cloud.js）')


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


def fetch_live_bundle(as_of_date, manager_json_path=None, tasks_json_path=None, report_deals_json_path=None):
    """只读拉取 Supabase 现有数据，绝不执行任何写入操作。"""
    base_url, api_key = load_postgrest_config()
    month_start = as_of_date.replace(day=1)
    if as_of_date.month == 12:
        next_month_start = date(as_of_date.year + 1, 1, 1)
    else:
        next_month_start = date(as_of_date.year, as_of_date.month + 1, 1)

    def get(path):
        return http_json('GET', base_url + path, api_key)

    bundle = {
        'staff': get('/rest/v1/staff?select=id,name,role,active,is_test&limit=1000') or [],
        'wecom_deals': get(
            f'/rest/v1/wecom_deals?select=dept,staff_name,deal_date,slot,product,card_type,attribute,amount,synced_at'
            f'&deal_date=gte.{month_start.isoformat()}&deal_date=lt.{next_month_start.isoformat()}&limit=5000'
        ) or [],
        'worklogs': get(
            f'/rest/v1/worklogs?select=staff_name,log_date,metrics,created_at'
            f'&log_date=gte.{month_start.isoformat()}&log_date=lt.{next_month_start.isoformat()}&limit=5000'
        ) or [],
        'targets': get('/rest/v1/targets?select=id,scope,dept,staff_id,metric,period,target_value&limit=1000') or [],
        'settings': get('/rest/v1/settings?select=key,value&limit=100') or [],
        'wecom_sync_meta': get('/rest/v1/wecom_sync_meta?select=key,value,updated_at&limit=20') or [],
        'report_deals': None,
        'report_deals_source': 'unavailable',
        'report_pending_days': [],
        'manager_reports': None,
        'manager_reports_source': 'unavailable',
        'manager_reports_meta': {},
        'tasks_payload': None,
        'tasks_source': 'unavailable',
        'source_errors': [],
    }

    director_token = (
        os.environ.get('OPERATIONS_SUPABASE_DIRECTOR_TOKEN')
        or os.environ.get('PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN')
        or ''
    )

    # 1. 可选读取未对账 report_deals
    if report_deals_json_path:
        loaded = json.loads(Path(report_deals_json_path).read_text(encoding='utf-8'))
        bundle['report_deals'] = loaded.get('rows', loaded) if isinstance(loaded, dict) else loaded
        bundle['report_deals_source'] = f'file:{Path(report_deals_json_path).name}'
    elif director_token:
        try:
            snap = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_director_snapshot',
                api_key,
                bearer_token=director_token,
                payload={'p_view': 'month', 'p_range': 'month'},
            )
            bundle['director_snapshot'] = snap
            bundle['report_pending_days'] = (snap or {}).get('policy', {}).get('reportPending') or []
            bundle['report_deals_source'] = 'rpc:assessment_director_snapshot'
            # snapshot 中 deals 已按未对账日合并了有效 report_deals
            bundle['report_deals'] = []
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(f'report_deals RPC 不可用：{type(exc).__name__}')

    # 2. 读取经理日报（支持 --manager-json 在表上线前直接试跑真实数据）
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
    elif director_token:
        try:
            res = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_director_manager_reports',
                api_key,
                bearer_token=director_token,
                payload={'p_from': month_start.isoformat(), 'p_to': as_of_date.isoformat()},
            )
            bundle['manager_reports'] = (res or {}).get('rows') or []
            bundle['manager_reports_source'] = 'rpc:assessment_director_manager_reports'
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(f'manager_daily_reports RPC 不可用：{type(exc).__name__}')

    # 3. 读取会议任务闭环摘要
    if tasks_json_path:
        bundle['tasks_payload'] = json.loads(Path(tasks_json_path).read_text(encoding='utf-8'))
        bundle['tasks_source'] = f'file:{Path(tasks_json_path).name}'
    elif director_token:
        try:
            bundle['tasks_payload'] = http_json(
                'POST',
                base_url + '/rest/v1/rpc/assessment_director_tasks_list',
                api_key,
                bearer_token=director_token,
                payload={},
            )
            bundle['tasks_source'] = 'rpc:assessment_director_tasks_list'
        except (HTTPError, URLError, ValueError, OSError) as exc:
            bundle['source_errors'].append(f'tasks RPC 不可用：{type(exc).__name__}')

    return bundle


def load_fixture_bundle(fixture_path, manager_json_path=None, tasks_json_path=None, report_deals_json_path=None):
    bundle = json.loads(Path(fixture_path).read_text(encoding='utf-8'))
    bundle.setdefault('staff', [])
    bundle.setdefault('wecom_deals', [])
    bundle.setdefault('worklogs', [])
    bundle.setdefault('targets', [])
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


def _is_deposit_deal(deal):
    dept = str(deal.get('dept') or '').strip()
    category = str(deal.get('category') or '').strip()
    product = str(deal.get('product') or deal.get('product_name') or '').strip()
    card_type = str(deal.get('card_type') or '').strip()
    return dept == '定金' or category == '定金' or product == '定金' or card_type == '定金'


def _normalize_deals(bundle, as_of_date, staff_by_id, staff_by_name, show_deposit):
    """
    清洗并合并 wecom_deals 与未对账 report_deals：
    - 剔除测试单（is_test=true 或测试账号）、撤销单（revoked_at/voided）；
    - 普通定金按 settings.show_deposit 过滤（默认剔除），并单独保留透明统计。
    """
    month_start_str = as_of_date.replace(day=1).isoformat()
    as_of_str = as_of_date.isoformat()

    test_names = {s['name'] for s in staff_by_name.values() if s.get('is_test') is True}
    included = []
    excluded_test = []
    excluded_revoked = []
    excluded_deposit = []

    def handle_one(deal, origin):
        day = str(deal.get('deal_date') or '')[:10]
        if not day or day < month_start_str or day > as_of_str:
            return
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
            return

        product = str(deal.get('product') or deal.get('product_name') or deal.get('card_type') or '未标注').strip()
        record = {
            'origin': origin,
            'deal_date': day,
            'dept': dept,
            'staff_name': staff_name or '未署名',
            'product': product,
            'attribute': str(deal.get('attribute') or '').strip() or '未标注',
            'amount': amount,
        }

        if deal.get('revoked_at') or deal.get('voided') is True:
            excluded_revoked.append(record)
            return
        if deal.get('is_test') is True or staff_name in test_names:
            excluded_test.append(record)
            return
        if not show_deposit and _is_deposit_deal(deal):
            excluded_deposit.append(record)
            return
        included.append(record)

    # 若总监快照存在且包含未对账日合并结果，直接使用 snapshot deals 作为基准
    snapshot = bundle.get('director_snapshot')
    if isinstance(snapshot, dict) and isinstance(snapshot.get('deals'), list):
        pending_set = set(bundle.get('report_pending_days') or [])
        for deal in snapshot['deals']:
            day = str(deal.get('deal_date') or '')[:10]
            origin = 'report_deals_provisional' if day in pending_set or day == as_of_str else 'wecom_deals'
            handle_one(deal, origin)
    else:
        for deal in bundle.get('wecom_deals') or []:
            handle_one(deal, 'wecom_deals')
        if isinstance(bundle.get('report_deals'), list):
            for deal in bundle['report_deals']:
                handle_one(deal, 'report_deals')

    return included, excluded_test, excluded_revoked, excluded_deposit


def _extract_dept_targets(targets, period_key, settings_map):
    """
    提取已锁部门目标，严格避免 period='2026-12' 与 period=NULL 重复累加。
    2026-12 主锁口径：100%=123,100 / 130%=160,030 / 140%=172,340（与 targets 及 settings.total_target 对齐）。
    """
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

    # 从 140% 主锁目标反推 100% 基准（2026-12 标准为 123,100 / 172,340）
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
            t100 = baseline
            t130 = (baseline * Decimal('130') / Decimal('100')).quantize(Decimal('0.01'))
            t140 = dept_target_140.get(dept, (baseline * Decimal('140') / Decimal('100')).quantize(Decimal('0.01')))
            dept_tiers[dept] = {100: t100, 130: t130, 140: t140}
        else:
            dept_tiers[dept] = {100: None, 130: None, 140: None}

    total_tiers = {}
    for tier in TARGET_TIERS:
        vals = [dept_tiers[d['dept']][tier] for d in DEPARTMENTS]
        if all(v is not None for v in vals):
            total_tiers[tier] = sum(vals, Decimal('0'))
        else:
            total_tiers[tier] = None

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
    for tier in TARGET_TIERS:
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
    """
    同时返回两个精确口径，避免晨报误报昨日已开单员工：
    - days_since_last_deal：相对 as_of_date 距最近成交日天数（当月无单则从月初起算）
    - completed_days_zero_streak：若 as_of_date 已有成交则为 0；否则截至 yesterday 连续 0 单完整自然日数
    """
    if not deal_dates:
        since_month_start = max(0, (as_of_date - month_start).days)
        return None, since_month_start, since_month_start

    last_day = max(deal_dates)
    days_since_last = max(0, (as_of_date - last_day).days)
    if last_day == as_of_date:
        streak_completed = 0
    else:
        yesterday = as_of_date - timedelta(days=1)
        streak_completed = max(0, (yesterday - last_day).days)
    return last_day.isoformat(), days_since_last, streak_completed


def _build_section_1_performance(as_of_date, month_start, days_in_month, remaining_days, staff_rows, deals, targets, period_key, settings_map):
    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    as_of_str = as_of_date.isoformat()
    time_progress_pct, time_progress_display = fmt_pct(Decimal(as_of_date.day), Decimal(days_in_month))

    dept_tiers, total_tiers, settings_total, director_ref = _extract_dept_targets(targets, period_key, settings_map)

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

    # 聚合部门与个人实绩（普通定金按 show_deposit 开关决定是否计入全馆与员工；部门列单列普通定金）
    dept_stats = {d['dept']: {'today': Decimal('0'), 'yesterday': Decimal('0'), 'mtd': Decimal('0'), 'count': 0, 'today_count': 0} for d in DEPARTMENTS}
    deposit_stats = {'today': Decimal('0'), 'yesterday': Decimal('0'), 'mtd': Decimal('0'), 'count': 0, 'today_count': 0}
    person_deals = defaultdict(list)
    for deal in deals:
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
            # 归属到员工本人所属部门的个人实绩（对齐 boss-m.js depositsByStaff 逻辑）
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

    # 员工个人明细（严格排除 is_test=true）
    staff_out = []
    for member in staff_rows:
        if member.get('is_test') is True:
            continue
        role = member.get('role')
        if role not in DEPT_BY_ROLE:
            continue
        dept = DEPT_BY_ROLE[role]
        name = str(member.get('name') or '').strip()
        deals_list = person_deals.get((dept, name), [])
        if member.get('active') is not True and not deals_list:
            continue
        today_amt = sum((x['amount'] for x in deals_list if x['deal_date'] == as_of_str), Decimal('0'))
        yesterday_amt = sum((x['amount'] for x in deals_list if x['deal_date'] == yesterday_str), Decimal('0'))
        mtd_amt = sum((x['amount'] for x in deals_list), Decimal('0'))
        deal_dates = [date.fromisoformat(x['deal_date']) for x in deals_list]
        last_deal, days_since, completed_zero_streak = _compute_zero_streaks(deal_dates, as_of_date, month_start)

        # targets 中个人 2026-12 业绩目标当前已按 140% 口径录入（总和 343,000 ≈ 344,680）
        goal_140 = person_goals_by_id.get(str(member.get('id')))
        if goal_140 is not None and goal_140 > 0:
            baseline = (goal_140 * Decimal('100') / Decimal('140')).quantize(Decimal('0.01'))
            tier_map = {
                100: baseline,
                130: (baseline * Decimal('130') / Decimal('100')).quantize(Decimal('0.01')),
                140: goal_140,
            }
        else:
            tier_map = {100: None, 130: None, 140: None}

        staff_out.append({
            'staff_id': str(member.get('id')),
            'name': name,
            'dept': dept,
            'role': role,
            'active': member.get('active') is True,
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


def _build_section_2_manager_reconciliation(as_of_date, month_start, bundle, included_deals, dept_tiers):
    reports = bundle.get('manager_reports')
    if reports is None:
        return {
            'status': 'pending_data',
            'source': bundle.get('manager_reports_source', 'unavailable'),
            'message': '待补数：未获取到经理日报数据',
            'reconciliation_items': [],
            'discrepancy_count': 0,
            'managers': {},
        }

    # 按 (dept, date) 组织系统逐单实绩与线索
    sys_by_dept_date = defaultdict(list)
    for deal in included_deals:
        sys_by_dept_date[(deal['dept'], deal['deal_date'])].append(deal)

    def sys_mtd_until(dept, end_day_str):
        return sum(
            (d['amount'] for d in included_deals if d['dept'] == dept and d['deal_date'] <= end_day_str),
            Decimal('0'),
        )

    # 按 (manager_name, report_date) 排序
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
        reports_by_manager[str(r.get('manager_name') or '')].append(r)

        dept = str(r.get('dept') or '')
        m_name = str(r.get('manager_name') or '')
        r_date = str(r.get('report_date') or '')[:10]
        if not dept or not r_date:
            continue

        day_deals = sys_by_dept_date.get((dept, r_date), [])
        sys_daily = sum((d['amount'] for d in day_deals), Decimal('0'))
        self_daily = to_optional_decimal(r.get('self_daily_sales'))
        daily_diff = (self_daily - sys_daily) if self_daily is not None else None

        sys_mtd = sys_mtd_until(dept, r_date)
        self_mtd = to_optional_decimal(r.get('self_mtd_sales'))
        mtd_diff = (self_mtd - sys_mtd) if self_mtd is not None else None

        tier_map = dept_tiers.get(dept, {})
        locked_140 = tier_map.get(140)
        locked_130 = tier_map.get(130)
        locked_100 = tier_map.get(100)
        self_target = to_optional_decimal(r.get('self_monthly_target'))
        target_diff_140 = (self_target - locked_140) if (self_target is not None and locked_140 is not None) else None

        has_diff = any(x is not None and x != 0 for x in (daily_diff, mtd_diff, target_diff_140))
        if has_diff:
            discrepancy_count += 1

        clues = [
            f'{d["staff_name"]} {fmt_money(d["amount"])}元({d["product"]})'
            for d in sorted(day_deals, key=lambda x: (-x['amount'], x['staff_name']))
        ]
        reconciliation_items.append({
            'report_date': r_date,
            'dept': dept,
            'manager_name': m_name,
            'has_discrepancy': has_diff,
            'daily_sales_check': {
                'manager_reported': money_str(self_daily),
                'system_calculated': money_str(sys_daily),
                'difference_manager_minus_system': money_str(daily_diff),
                'matched': daily_diff == 0 if daily_diff is not None else None,
                'system_deal_count': len(day_deals),
                'system_deal_clues': clues,
            },
            'mtd_sales_check': {
                'manager_reported': money_str(self_mtd),
                'system_calculated_as_of_report_date': money_str(sys_mtd),
                'difference_manager_minus_system': money_str(mtd_diff),
                'matched': mtd_diff == 0 if mtd_diff is not None else None,
            },
            'monthly_target_check': {
                'manager_reported': money_str(self_target),
                'system_locked_100': money_str(locked_100),
                'system_locked_130': money_str(locked_130),
                'system_locked_140': money_str(locked_140),
                'difference_vs_locked_140': money_str(target_diff_140),
                'matched_locked_140': target_diff_140 == 0 if target_diff_140 is not None else None,
            },
        })

    # 汇总冯迪、傅岩珂近 3 天工作类型分布、最新今日工作/明日计划与缺报提示
    managers_summary = {}
    for d_info in DEPARTMENTS:
        m_name = d_info['manager_name']
        dept = d_info['dept']
        m_rows = reports_by_manager.get(m_name, [])
        reported_dates = {str(r.get('report_date') or '')[:10] for r in m_rows}
        recent_rows = [r for r in m_rows if recent_3d_start <= str(r.get('report_date') or '')[:10] <= as_of_date.isoformat()]
        wt_counter = Counter()
        for r in recent_rows:
            for wt in (r.get('work_types') or []):
                wt_counter[str(wt)] += 1
        latest = m_rows[-1] if m_rows else None
        missing_recent = [day for day in sorted(recent_5d_days) if day not in reported_dates]
        managers_summary[m_name] = {
            'dept': dept,
            'total_reports': len(m_rows),
            'latest_report_date': str(latest.get('report_date') or '')[:10] if latest else None,
            'reported_today': as_of_date.isoformat() in reported_dates,
            'missing_recent_5d': missing_recent,
            'recent_3d_report_count': len(recent_rows),
            'recent_3d_work_type_distribution': dict(wt_counter.most_common()),
            'latest_today_work': mask_phone(latest.get('today_work') or '') if latest else '',
            'latest_tomorrow_plan': mask_phone(latest.get('tomorrow_plan') or '') if latest else '',
            'latest_saturation': latest.get('saturation') if latest else None,
            'latest_estimated_hours': latest.get('estimated_hours') if latest else None,
            'latest_item_count': latest.get('item_count') if latest else None,
        }

    return {
        'status': 'reconciled_with_discrepancies' if discrepancy_count > 0 else 'matched',
        'source': bundle.get('manager_reports_source', 'unknown'),
        'report_count': len(reconciliation_items),
        'discrepancy_count': discrepancy_count,
        'note': '双向复核绝不自动覆盖任何一方；差额≠0 项需管理层与当事人核对原始凭证。',
        'reconciliation_items': reconciliation_items,
        'managers': managers_summary,
    }


def _build_section_3_workload_funnel(as_of_date, month_start, staff_rows, worklogs, perf_staff):
    yesterday_str = (as_of_date - timedelta(days=1)).isoformat()
    as_of_str = as_of_date.isoformat()
    month_start_str = month_start.isoformat()
    # 统计分母为截至昨日的完整自然日（避免晨报把今日尚未填报计为漏填）
    expected_fill_days = max(1, (as_of_date - month_start).days)

    # 同一员工同日去重取最后一行（对齐 boss-m.js summarizeWork）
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
        is_high_activity = False
        if role == 'sales':
            is_high_activity = (
                m.get('资源', Decimal('0')) >= th['resource_min']
                or m.get('电话', Decimal('0')) >= th['phone_min']
                or m.get('到访', Decimal('0')) >= th['visit_min']
            )
        else:
            is_high_activity = (
                m.get('资源', Decimal('0')) >= th['resource_min']
                or m.get('电话', Decimal('0')) >= th['phone_min']
                or m.get('体验课', Decimal('0')) >= th['trial_min']
                or m.get('私教课', Decimal('0')) >= th['private_min']
            )
        if is_high_activity and mtd_sales < th['sales_max']:
            flags.append('高过程低成交')
            high_activity_low_sales.append({
                'name': name,
                'dept': dept,
                'mtd_sales': money_str(mtd_sales),
                'metrics': metric_dict,
            })

        staff_funnel.append({
            'name': name,
            'dept': dept,
            'role': role,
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
        dept = d['dept']
        role = d['role']
        rows = [r for r in staff_funnel if r['dept'] == dept]
        totals = {}
        for col in WORKLOAD_COLUMNS_BY_ROLE[role]:
            totals[col] = money_str(sum((to_decimal(r['metrics'].get(col)) for r in rows), Decimal('0')))
        dept_totals[dept] = totals

    return {
        'expected_completed_days': expected_fill_days,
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
            'message': '待补数：未提供总监只读令牌或任务导出文件（assessment_private.tasks 受 RLS 保护，匿名 key 无权读取）',
            'counts': None,
            'highlights': [],
        }

    tasks = payload.get('tasks') or []
    as_of_str = as_of_date.isoformat()
    open_tasks = [t for t in tasks if t.get('status') == 'open']
    overdue_tasks = [t for t in open_tasks if t.get('isOverdue') is True or (t.get('dueDate') and str(t['dueDate'])[:10] < as_of_str)]
    pending_review = [t for t in tasks if t.get('status') == 'pending_review']
    draft_tasks = [t for t in tasks if t.get('status') == 'draft']
    urgent_drafts = [
        t for t in draft_tasks
        if (t.get('dueDate') and str(t['dueDate'])[:10] <= (as_of_date + timedelta(days=1)).isoformat())
        or to_decimal(t.get('draftAgeHours')) >= Decimal('48')
    ]
    counts_raw = payload.get('counts') or {}
    counts = {
        'open': counts_raw.get('open', len(open_tasks)),
        'overdue': counts_raw.get('overdue', len(overdue_tasks)),
        'pending_review': counts_raw.get('pendingReview', len(pending_review)),
        'draft': counts_raw.get('draft', len(draft_tasks)),
        'urgent_or_stale_draft': counts_raw.get('staleDraft48h', len(urgent_drafts)),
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
                'title': str(t.get('title') or ''),
                'assignee_name': str(t.get('assigneeName') or '未指派'),
                'due_date': t.get('dueDate'),
                'visibility': t.get('visibility') or 'team',
            })

    return {
        'status': 'ok',
        'source': bundle.get('tasks_source', 'unknown'),
        'counts': counts,
        'highlights': highlights,
    }


def _build_section_5_freshness(as_of_date, bundle, excluded_test, excluded_revoked, excluded_deposit, sec2, sec4):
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

    # 1. wecom_deals
    if not wecom_deals:
        s_status, s_note = 'pending_data', '待补数：当月无 wecom_deals 记录'
    elif latest_deal_date and latest_deal_date < yesterday_str:
        s_status, s_note = 'stale', f'待补数：最新成交日 {latest_deal_date} 早于昨日 {yesterday_str}'
    else:
        s_status, s_note = 'fresh', f'已覆盖至 {latest_deal_date}（同步时间 {deals_synced_at or "未知"}）'
    sources.append({
        'name': 'wecom_deals',
        'latest_date': latest_deal_date,
        'latest_synced_at': deals_synced_at,
        'row_count': len(wecom_deals),
        'status': s_status,
        'note': s_note,
    })

    # 2. report_deals（未对账快报）
    rd_source = bundle.get('report_deals_source', 'unavailable')
    if bundle.get('report_deals') is None:
        sources.append({
            'name': 'report_deals',
            'latest_date': None,
            'latest_synced_at': None,
            'row_count': None,
            'status': 'pending_data',
            'note': '待补数：未提供总监只读令牌或快报导出（仅靠公开只读 key 无法读 assessment_private.report_deals）',
        })
    else:
        pending_days = bundle.get('report_pending_days') or []
        note = f'来源 {rd_source}；待核对日：{",".join(pending_days) if pending_days else "无"}'
        sources.append({
            'name': 'report_deals',
            'latest_date': max((str(r.get('deal_date') or '')[:10] for r in bundle['report_deals']), default=as_of_date.isoformat()),
            'latest_synced_at': None,
            'row_count': len(bundle['report_deals']),
            'status': 'needs_review' if pending_days else 'fresh',
            'note': note,
        })

    # 3. worklogs
    if not worklogs:
        w_status, w_note = 'pending_data', '待补数：当月无 worklogs 记录'
    elif latest_worklog_date and latest_worklog_date < yesterday_str:
        w_status, w_note = 'stale', f'待补数：最新工作量日期 {latest_worklog_date} 早于昨日 {yesterday_str}'
    else:
        w_status, w_note = 'fresh', f'已覆盖至 {latest_worklog_date}'
    sources.append({
        'name': 'worklogs',
        'latest_date': latest_worklog_date,
        'latest_synced_at': None,
        'row_count': len(worklogs),
        'status': w_status,
        'note': w_note,
    })

    # 4. manager_daily_reports
    if manager_reports is None:
        m_status, m_note = 'pending_data', '待补数：未提供经理日报数据'
    elif not manager_reports:
        m_status, m_note = 'pending_data', '待补数：经理日报记录为空'
    elif latest_mgr_date and latest_mgr_date < yesterday_str:
        m_status, m_note = 'stale', f'待补数：最新经理日报日期 {latest_mgr_date} 早于昨日 {yesterday_str}'
    else:
        mgr_meta = bundle.get('manager_reports_meta') or {}
        unknown_cnt = len(mgr_meta.get('unknown_managers') or [])
        if unknown_cnt > 0:
            m_status, m_note = 'needs_review', f'已覆盖至 {latest_mgr_date}，但含 {unknown_cnt} 条未知填报人待映射'
        elif sec2.get('discrepancy_count', 0) > 0:
            m_status, m_note = 'needs_review', f'已覆盖至 {latest_mgr_date}，双向复核发现 {sec2["discrepancy_count"]} 条日报存在差额'
        else:
            m_status, m_note = 'fresh', f'已覆盖至 {latest_mgr_date}（来源 {bundle.get("manager_reports_source")}）'
    sources.append({
        'name': 'manager_daily_reports',
        'latest_date': latest_mgr_date,
        'latest_synced_at': (bundle.get('manager_reports_meta') or {}).get('synced_at'),
        'row_count': len(manager_reports) if isinstance(manager_reports, list) else None,
        'status': m_status,
        'note': m_note,
    })

    # 5. assessment_private.tasks
    sources.append({
        'name': 'assessment_private.tasks',
        'latest_date': as_of_date.isoformat() if sec4['status'] == 'ok' else None,
        'latest_synced_at': None,
        'row_count': (sec4.get('counts') or {}).get('open') if sec4['status'] == 'ok' else None,
        'status': 'fresh' if sec4['status'] == 'ok' else 'pending_data',
        'note': '已读取' if sec4['status'] == 'ok' else sec4.get('message', '待补数'),
    })

    # 6. staff & targets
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
    has_review = any(s['status'] == 'needs_review' for s in sources) or bool(bundle.get('source_errors'))
    if has_pending:
        overall = '待补数'
        is_green = False
    elif has_review:
        overall = '需核对'
        is_green = False
    else:
        overall = '正常'
        is_green = True

    return {
        'overall_status': overall,
        'is_green': is_green,
        'sources': sources,
        'source_errors': bundle.get('source_errors') or [],
        'exclusions': {
            'test_deals_excluded': len(excluded_test),
            'revoked_deals_excluded': len(excluded_revoked),
            'deposit_deals_excluded': len(excluded_deposit),
            'deposit_excluded_amount': money_str(sum((d['amount'] for d in excluded_deposit), Decimal('0'))),
        },
    }


def build_daily_facts(bundle, as_of_date):
    """纯确定性主计算入口：返回完整的 5 大板块事实包字典。"""
    month_start = as_of_date.replace(day=1)
    days_in_month = calendar.monthrange(as_of_date.year, as_of_date.month)[1]
    remaining_days = max(0, days_in_month - as_of_date.day + 1)
    period_key = as_of_date.strftime('%Y-%m')

    settings_map = {str(s.get('key')): s.get('value') for s in (bundle.get('settings') or []) if s.get('key')}
    show_deposit = parse_bool_setting(settings_map.get('show_deposit'), default=False)

    staff_rows = bundle.get('staff') or []
    staff_by_id = {str(s.get('id')): s for s in staff_rows if s.get('id') is not None}
    staff_by_name = {str(s.get('name')).strip(): s for s in staff_rows if s.get('name')}

    included_deals, excluded_test, excluded_revoked, excluded_deposit = _normalize_deals(
        bundle, as_of_date, staff_by_id, staff_by_name, show_deposit=show_deposit
    )

    sec1 = _build_section_1_performance(
        as_of_date, month_start, days_in_month, remaining_days,
        staff_rows, included_deals, bundle.get('targets') or [], period_key, settings_map
    )
    dept_tiers = sec1.pop('_dept_tiers_decimal')
    sec2 = _build_section_2_manager_reconciliation(as_of_date, month_start, bundle, included_deals, dept_tiers)
    sec3 = _build_section_3_workload_funnel(as_of_date, month_start, staff_rows, bundle.get('worklogs') or [], sec1['staff'])
    sec4 = _build_section_4_tasks(as_of_date, bundle)
    sec5 = _build_section_5_freshness(as_of_date, bundle, excluded_test, excluded_revoked, excluded_deposit, sec2, sec4)

    return {
        'schema_version': 'sales28.daily_facts.v1',
        'generated_at': datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds'),
        'as_of_date': as_of_date.isoformat(),
        'show_deposit': show_deposit,
        'overall_status': sec5['overall_status'],
        'is_green': sec5['is_green'],
        'sections': {
            'performance': sec1,
            'manager_reconciliation': sec2,
            'workload_funnel': sec3,
            'meeting_tasks': sec4,
            'data_freshness': sec5,
        },
    }


def render_markdown(facts):
    """把事实包渲染为可读的中文 Markdown 简报（金额精确到元，无「万元」缩写）。"""
    sec = facts['sections']
    p = sec['performance']
    m = sec['manager_reconciliation']
    w = sec['workload_funnel']
    t = sec['meeting_tasks']
    f = sec['data_freshness']

    lines = [
        f'# Sales 28 每日经营事实包（{facts["as_of_date"]}）',
        '',
        f'- **生成时间**：{facts["generated_at"]}',
        f'- **总体数据状态**：**{facts["overall_status"]}**（`is_green={str(facts["is_green"]).lower()}`）',
        f'- **统计口径**：精确到元（禁止缩写或四舍五入）；测试单/撤销单排除；普通定金计入={str(facts["show_deposit"]).lower()}',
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
        return (
            f'{fmt_money(tier_obj["target"])} / {tier_obj["completion_display"]} / '
            f'缺 {fmt_money(tier_obj["gap"])} / 日需 {fmt_money(tier_obj["daily_needed"])}'
        )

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

    if p.get('director_reference_baseline_202612'):
        ref = p['director_reference_baseline_202612']
        lines.append('')
        lines.append(
            f'> 口径说明：主锁 2026-12 部门目标 100%=123,100 元 / 130%=160,030 元 / 140%=172,340 元（全馆 140%=344,680 元，`settings.total_target`={fmt_money(p["settings_total_target"])} 元）。'
            f'总监内部基线参考（分列不混用）：单部门 100%={fmt_money(ref["per_dept"]["100"])} / 130%={fmt_money(ref["per_dept"]["130"])} / 140%={fmt_money(ref["per_dept"]["140"])}（全馆 140%={fmt_money(ref["total_140"])} 元）。'
        )

    lines.extend([
        '',
        '### 员工个人进度明细',
        '',
        '| 部门 | 姓名 | 当日（元） | 月累（元） | 单数 | 140%目标（元） | 140%完成率 | 140%缺口（元） | 剩余日均需（元） | 最后成交日 | 连续0单(完整日) |',
        '|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|',
    ])
    for sp in p['staff']:
        t140 = sp['tiers']['140']
        lines.append(
            f'| {sp["dept"]} | {sp["name"]} | {fmt_money(sp["today_sales"])} | {fmt_money(sp["mtd_sales"])} | '
            f'{sp["mtd_deal_count"]} | {fmt_money(t140["target"])} | {t140["completion_display"]} | '
            f'{fmt_money(t140["gap"])} | {fmt_money(t140["daily_needed"])} | '
            f'{sp["last_deal_date"] or "当月无单"} | {sp["completed_days_zero_streak"]} |'
        )

    lines.extend(['', '## 二、经理日报与三项双向复核', ''])
    if m['status'] == 'pending_data':
        lines.append(f'- **状态**：待补数（{m["message"]}）')
    else:
        lines.append(f'- **状态**：共核对 **{m["report_count"]}** 条经理日报，其中 **{m["discrepancy_count"]}** 条存在差额（{m["note"]}）')
        lines.extend([
            '',
            '| 日期 | 部门/经理 | ①当日：经理报 / 系统算 / 差额 | ②月累：经理报 / 系统算 / 差额 | ③目标：经理报 / 140%锁 / 差额 | 当日系统单数与逐单线索 |',
            '|---|---|---|---|---|---|',
        ])
        for item in m['reconciliation_items']:
            c1 = item['daily_sales_check']
            c2 = item['mtd_sales_check']
            c3 = item['monthly_target_check']
            d1 = f'{fmt_money(c1["manager_reported"])} / {fmt_money(c1["system_calculated"])} / {fmt_money(c1["difference_manager_minus_system"])}'
            d2 = f'{fmt_money(c2["manager_reported"])} / {fmt_money(c2["system_calculated_as_of_report_date"])} / {fmt_money(c2["difference_manager_minus_system"])}'
            d3 = f'{fmt_money(c3["manager_reported"])} / {fmt_money(c3["system_locked_140"])} / {fmt_money(c3["difference_vs_locked_140"])}'
            mark = ' **⚠**' if item['has_discrepancy'] else ''
            clue_text = f'{c1["system_deal_count"]}单：' + ('；'.join(c1['system_deal_clues']) if c1['system_deal_clues'] else '无')
            lines.append(f'| {item["report_date"]} | {item["dept"]}·{item["manager_name"]}{mark} | {d1} | {d2} | {d3} | {clue_text} |')

        lines.extend(['', '### 经理近 3 天工作摘要与缺报提示', ''])
        for m_name, ms in m['managers'].items():
            wt = '、'.join(f'{k}({v})' for k, v in ms['recent_3d_work_type_distribution'].items()) or '无'
            miss = '、'.join(ms['missing_recent_5d']) or '无'
            today_flag = '已交' if ms['reported_today'] else '未交'
            work_one = (ms['latest_today_work'] or '—').replace('\n', ' / ')
            plan_one = (ms['latest_tomorrow_plan'] or '—').replace('\n', ' / ')
            lines.append(
                f'- **{ms["dept"]} · {m_name}**：最新日报 {ms["latest_report_date"] or "无"}（今日{today_flag}，近5日未交：{miss}）；'
                f'近3天({ms["recent_3d_report_count"]}份)工作类型：{wt}；'
                f'预计工时：{ms["latest_estimated_hours"] if ms["latest_estimated_hours"] is not None else "未填"}；'
                f'饱和度：{ms["latest_saturation"] or "—"}；'
                f'最新今日工作：{work_one}；最新明日计划：{plan_one}'
            )

    lines.extend([
        '',
        '## 三、员工过程工作量漏斗（worklogs）',
        '',
        f'- 会籍部合计：资源 {fmt_money(w["department_totals"]["会籍部"]["资源"])} · 电话 {fmt_money(w["department_totals"]["会籍部"]["电话"])} · 到访 {fmt_money(w["department_totals"]["会籍部"]["到访"])}',
        f'- 泳训部合计：资源 {fmt_money(w["department_totals"]["泳训部"]["资源"])} · 电话 {fmt_money(w["department_totals"]["泳训部"]["电话"])} · 体验课 {fmt_money(w["department_totals"]["泳训部"]["体验课"])} · 私教课 {fmt_money(w["department_totals"]["泳训部"]["私教课"])} · 场地开发 {fmt_money(w["department_totals"]["泳训部"]["场地开发"])} · 培训班出勤 {fmt_money(w["department_totals"]["泳训部"]["培训班出勤"])}',
        f'- **昨日漏填日报**（{len(w["alerts"]["missed_yesterday"])}人）：' + ('、'.join(x['name'] for x in w['alerts']['missed_yesterday']) or '无'),
        f'- **高过程低成交**（{len(w["alerts"]["high_activity_low_sales"])}人）：' + ('、'.join(f'{x["name"]}({fmt_money(x["mtd_sales"])}元)' for x in w['alerts']['high_activity_low_sales']) or '无'),
        f'- **连续0单≥3完整日**（{len(w["alerts"]["zero_deal_streak"])}人）：' + ('、'.join(f'{x["name"]}({x["completed_days_zero_streak"]}天)' for x in w['alerts']['zero_deal_streak']) or '无'),
        '',
        '## 四、28 度会议任务闭环摘要（assessment_private.tasks）',
        '',
    ])
    if t['status'] != 'ok':
        lines.append(f'- **状态**：待补数（{t["message"]}）')
    else:
        c = t['counts']
        lines.append(
            f'- **计数**：已下发未完成 {c["open"]} · 已逾期 {c["overdue"]} · 待验收 {c["pending_review"]} · '
            f'待审草稿 {c["draft"]}（高优/超48h {c["urgent_or_stale_draft"]}） · 7日已完成 {c["done_7d"]}'
        )
        for h in t['highlights']:
            lines.append(f'  - [{h["category"]}] {h["title"]}（{h["assignee_name"]}，截止：{h["due_date"] or "未定"}）')

    lines.extend([
        '',
        '## 五、数据时效与完整性标记',
        '',
        '| 数据源 | 最新日期 | 同步时间 | 行数 | 状态 | 说明 |',
        '|---|---|---|---:|---|---|',
    ])
    for s in f['sources']:
        lines.append(
            f'| {s["name"]} | {s["latest_date"] or "—"} | {s["latest_synced_at"] or "—"} | '
            f'{s["row_count"] if s["row_count"] is not None else "—"} | {s["status"]} | {s["note"]} |'
        )
    ex = f['exclusions']
    lines.append('')
    lines.append(
        f'- **口径排除明细**：测试单排除 {ex["test_deals_excluded"]} 笔；撤销单排除 {ex["revoked_deals_excluded"]} 笔；'
        f'普通定金排除 {ex["deposit_deals_excluded"]} 笔（{fmt_money(ex["deposit_excluded_amount"])} 元）'
    )
    if f['source_errors']:
        lines.append('- **读取错误**：' + '；'.join(f['source_errors']))
    lines.append('')
    return '\n'.join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--date', type=date.fromisoformat,
                        default=datetime.now(SHANGHAI_TZ).date(),
                        help='基准自然日 YYYY-MM-DD（默认上海今天）')
    parser.add_argument('--source', choices=('live', 'fixture'), default='live', help='数据来源模式')
    parser.add_argument('--fixture-path', type=Path, help='fixture 模式输入 JSON 文件')
    parser.add_argument('--manager-json', type=Path, help='经理日报 dry-run 计划 JSON 路径')
    parser.add_argument('--tasks-json', type=Path, help='可选任务导出 JSON 路径')
    parser.add_argument('--report-deals-json', type=Path, help='可选未对账快报 JSON 路径')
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
        )

    facts = build_daily_facts(bundle, args.date)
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
        f'已生成 {facts["as_of_date"]} 事实包：'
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
