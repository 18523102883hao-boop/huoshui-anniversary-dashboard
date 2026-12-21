#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
企业微信智能表格《每日工作汇报（销售业绩）》→ assessment_private.manager_daily_reports 同步脚本。

安全与数据边界：
1. 默认仅预览（--dry-run），绝不写库；仅在显式传 --apply 且配置专用写入凭据时调用
   public.assessment_upsert_manager_daily_reports RPC。
2. 手填「今日销售额 / 月累计销售额 / 本月目标」仅进入 manager_daily_reports，
   绝不写入 public.wecom_deals 或 assessment_private.report_deals。
3. 严禁打印或硬编码任何密钥、Token 或明文 11 位手机号。
"""

import argparse
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

SHANGHAI_TZ = ZoneInfo('Asia/Shanghai')
EXCEL_EPOCH = date(1899, 12, 30)
DEFAULT_DOCID = 's3_AOMAB3jyAI8CNiBdW6r2WQrCG2x4J_a'
SHEET_NAME = '每日工作汇报'
QUERY_LIMIT = 1000
MAX_BATCH_SIZE = 200
PHONE_RE = re.compile(r'\d{11}')

# 已核验的经理企微 user.id → 标准姓名与部门映射
DEFAULT_MANAGER_MAP = {
    'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w': {'manager_name': '冯迪', 'dept': '泳训部'},
    'wo028pEAAAjtVMIIFREOFM-shnpSGfZg': {'manager_name': '傅岩珂', 'dept': '会籍部'},
}

SELECT_COLUMNS = (
    '今日销售额',
    '月累计销售额',
    '本月目标',
    '工作类型',
    '预计工时',
    '事项数',
    '饱和度',
    '今日工作',
    '明日计划',
)


def mask_phone(text):
    """把文本中的 11 位手机号脱敏为 [手机号]。"""
    if text is None:
        return None
    return PHONE_RE.sub('[手机号]', str(text))


def sanitize_value(value):
    """递归脱敏 JSON 载荷中的手机号。"""
    if isinstance(value, str):
        return mask_phone(value)
    if isinstance(value, list):
        return [sanitize_value(item) for item in value]
    if isinstance(value, dict):
        return {str(k): sanitize_value(v) for k, v in value.items()}
    return value


def cli_path():
    """查找本机 wecom-cli 可执行文件路径（沿用 sync_workload.py 规则）。"""
    configured = os.environ.get('WECOM_CLI') or shutil.which('wecom-cli')
    if configured:
        return configured
    bundled = Path.home() / '.workbuddy/binaries/node/cli-connector-packages/lib/node_modules/@wecom/cli/node_modules'
    for binary in bundled.glob('@wecom/cli-*/bin/wecom-cli'):
        if os.access(binary, os.X_OK):
            return str(binary)
    raise RuntimeError('未找到 wecom-cli；请安装或设置 WECOM_CLI')


def load_manager_map(map_path=None):
    """加载经理 user.id 映射表，支持 JSON 文件或环境变量扩展。"""
    merged = {key: dict(val) for key, val in DEFAULT_MANAGER_MAP.items()}
    env_raw = os.environ.get('MANAGER_REPORT_MAP_JSON')
    if env_raw:
        extra = json.loads(env_raw)
        if not isinstance(extra, dict):
            raise ValueError('MANAGER_REPORT_MAP_JSON 必须为对象')
        for user_id, info in extra.items():
            merged[str(user_id).strip()] = _validate_manager_entry(user_id, info)
    if map_path:
        extra = json.loads(Path(map_path).read_text(encoding='utf-8'))
        if not isinstance(extra, dict):
            raise ValueError('经理映射文件必须为 JSON 对象')
        for user_id, info in extra.items():
            merged[str(user_id).strip()] = _validate_manager_entry(user_id, info)
    return merged


def _validate_manager_entry(user_id, info):
    if not isinstance(info, dict):
        raise ValueError(f'经理映射项无效：{user_id}')
    name = str(info.get('manager_name') or '').strip()
    dept = str(info.get('dept') or '').strip()
    if not name or not dept:
        raise ValueError(f'经理映射缺少 manager_name 或 dept：{user_id}')
    return {'manager_name': name, 'dept': dept}


def parse_report_date(raw_date, fallback_formatted=None):
    """
    将企微智能表格日期解析为 Asia/Shanghai 标准自然日 YYYY-MM-DD。

    重点坑点：带时分秒的日期会以 Excel 小数序列号返回（例如 46375.99027778），
    必须使用 math.floor() 向下取整归为自然日，绝不能四舍五入进位到次日。
    """
    if isinstance(raw_date, bool):
        raise ValueError(f'非法日期值：{raw_date!r}')

    if isinstance(raw_date, (int, float)):
        numeric = float(raw_date)
        if not math.isfinite(numeric):
            raise ValueError(f'日期序列号不是有限数值：{raw_date!r}')
        serial_floor = math.floor(numeric)
        if serial_floor < 1 or serial_floor > 100000:
            raise ValueError(f'日期序列号超出合理范围：{raw_date!r}')
        day = EXCEL_EPOCH + timedelta(days=serial_floor)
        had_fraction = not math.isclose(numeric, float(serial_floor), abs_tol=1e-9)
        return {
            'report_date': day.isoformat(),
            'raw_date_sort': numeric,
            'had_fractional_time': had_fraction,
            'serial_floor': serial_floor,
        }

    if isinstance(raw_date, str) and raw_date.strip():
        text = raw_date.strip()
        try:
            numeric = float(text)
        except ValueError:
            numeric = None
        if numeric is not None:
            return parse_report_date(numeric, fallback_formatted=fallback_formatted)

        # ISO 日期或时间戳字符串
        if re.fullmatch(r'\d{4}-\d{2}-\d{2}', text):
            day = date.fromisoformat(text)
            sort_key = float((day - EXCEL_EPOCH).days)
            return {
                'report_date': day.isoformat(),
                'raw_date_sort': sort_key,
                'had_fractional_time': False,
                'serial_floor': int(sort_key),
            }
        normalized = text.replace('Z', '+00:00')
        try:
            dt = datetime.fromisoformat(normalized)
        except ValueError as exc:
            raise ValueError(f'无法识别的日期字符串：{text!r}') from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=SHANGHAI_TZ)
        else:
            dt = dt.astimezone(SHANGHAI_TZ)
        seconds_in_day = dt.hour * 3600 + dt.minute * 60 + dt.second + dt.microsecond / 1_000_000
        serial_floor = (dt.date() - EXCEL_EPOCH).days
        return {
            'report_date': dt.date().isoformat(),
            'raw_date_sort': float(serial_floor) + seconds_in_day / 86400.0,
            'had_fractional_time': seconds_in_day > 0,
            'serial_floor': serial_floor,
        }

    if fallback_formatted and isinstance(fallback_formatted, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', fallback_formatted.strip()):
        day = date.fromisoformat(fallback_formatted.strip())
        sort_key = float((day - EXCEL_EPOCH).days)
        return {
            'report_date': day.isoformat(),
            'raw_date_sort': sort_key,
            'had_fractional_time': False,
            'serial_floor': int(sort_key),
        }

    raise ValueError(f'缺少有效日期：{raw_date!r}')


def resolve_manager(user_cell, manager_map):
    """
    按企微 user.id 稳定映射经理标准姓名与部门。
    未知 user.id、空填报人或多人填报绝不静默丢弃也不猜测部门。
    """
    if not user_cell:
        return None, {'reason': 'empty_user', 'raw_users': []}
    users = user_cell if isinstance(user_cell, list) else [user_cell]
    if len(users) != 1:
        return None, {'reason': 'multiple_users', 'raw_users': sanitize_value(users)}
    entry = users[0]
    if not isinstance(entry, dict):
        return None, {'reason': 'invalid_user_shape', 'raw_users': sanitize_value(users)}
    user_id = str(entry.get('id') or entry.get('userId') or '').strip()
    display_name = mask_phone(entry.get('name') or entry.get('userName') or '')
    if not user_id:
        return None, {'reason': 'missing_user_id', 'display_name': display_name}
    mapped = manager_map.get(user_id)
    if not mapped:
        return None, {
            'reason': 'unknown_user_id',
            'manager_wecom_id': user_id,
            'display_name': display_name,
        }
    return {
        'manager_wecom_id': user_id,
        'manager_name': mapped['manager_name'],
        'dept': mapped['dept'],
        'display_name': display_name,
    }, None


def parse_decimal_text(value):
    """把数值字段解析为精确两位小数字符串，空值返回 None。"""
    if value is None or value == '' or value == [] or value == {}:
        return None
    if isinstance(value, bool):
        raise ValueError(f'数值字段不能为布尔值：{value!r}')
    text = str(value).strip().replace(',', '')
    if not text:
        return None
    try:
        num = Decimal(text)
    except InvalidOperation as exc:
        raise ValueError(f'无法解析数值：{value!r}') from exc
    if not num.is_finite():
        raise ValueError(f'数值不是有限数：{value!r}')
    return format(num.quantize(Decimal('0.01')), 'f')


def parse_int_value(value):
    """解析整数字段（如事项数），空值返回 None。"""
    if value is None or value == '':
        return None
    if isinstance(value, bool):
        raise ValueError(f'整数字段不能为布尔值：{value!r}')
    if isinstance(value, int):
        return value
    num = Decimal(str(value).strip())
    if not num.is_finite() or num != int(num):
        raise ValueError(f'不是合法整数：{value!r}')
    return int(num)


def parse_work_types(value):
    """规范化工作类型多选字段为去空字符串数组（null/空归为 []）。"""
    if value is None or value == '':
        return []
    items = value if isinstance(value, list) else [value]
    result = []
    for item in items:
        if isinstance(item, dict):
            text = str(item.get('text') or item.get('name') or '').strip()
        else:
            text = str(item).strip()
        if text:
            result.append(text)
    return result


def normalize_text(value):
    if value is None:
        return None
    text = str(value)
    return mask_phone(text)


def query_manager_rows(docid, since_date=None, until_date=None):
    """调用本机 wecom-cli 只读查询《每日工作汇报》全部或区间记录。"""
    binary = cli_path()
    cols_sql = ', '.join(f'`{col}`' for col in SELECT_COLUMNS)
    clauses = []
    if since_date is not None:
        lower = (since_date - EXCEL_EPOCH).days
        clauses.append(f'`日期` >= {lower}')
    if until_date is not None:
        upper = (until_date - EXCEL_EPOCH).days + 1
        clauses.append(f'`日期` < {upper}')
    where_sql = f' WHERE {" AND ".join(clauses)}' if clauses else ''
    sql = (
        'SELECT `日期`, DATE_FORMAT(`日期`, "%Y-%m-%d") AS `_d`, `填报人`, '
        f'{cols_sql} FROM `{SHEET_NAME}`{where_sql} '
        f'ORDER BY `日期` DESC LIMIT {QUERY_LIMIT}'
    )
    cmd = [binary, 'smartsheet', 'records', 'query', '--docid', docid, '--sql', sql]
    for attempt in range(1, 4):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            if proc.returncode != 0:
                raise RuntimeError(f'CLI 退出码 {proc.returncode}：{(proc.stderr or proc.stdout)[:300]}')
            payload = json.loads(proc.stdout, parse_float=str)
            if payload.get('errcode'):
                raise RuntimeError(f'errcode={payload.get("errcode")} {payload.get("errmsg", "")}')
            inner = payload['values'][0]
            if isinstance(inner, str):
                inner = json.loads(inner, parse_float=str)
            rows = inner.get('rows', [])
            if not isinstance(rows, list):
                raise TypeError('返回 rows 不是列表')
            if len(rows) >= QUERY_LIMIT:
                raise RuntimeError(f'查询达到 {QUERY_LIMIT} 行上限，请缩小日期区间后分批同步')
            return rows
        except (subprocess.TimeoutExpired, OSError, RuntimeError, ValueError, KeyError, IndexError, TypeError) as exc:
            if attempt >= 3:
                raise RuntimeError(f'企微经理日报读取失败：{exc}') from None
            delay = 2 ** attempt
            print(f'第 {attempt}/3 次读取失败，{delay}s 后重试：{exc}', file=sys.stderr)
            time.sleep(delay)
    return []


def transform_manager_rows(raw_rows, manager_map, since_date=None, until_date=None, synced_at=None):
    """
    将原始行记录清洗、校验并按 (manager_wecom_id, report_date) 幂等合并。

    同日多条合并规则：按 (raw_date_sort, source_index) 升序排列，
    取最新一条作为主记录覆盖全部业务字段，同时在 raw_record.merged_records 中保留完整历史，
    并在 warnings 中记录 duplicate_same_day 告警，确保多次执行结果完全一致。
    """
    synced_iso = synced_at or datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds')
    grouped = {}
    unknown_managers = []
    warnings = []
    fractional_dates = []
    null_estimated_hours_count = 0
    empty_work_types_count = 0
    skipped_out_of_range = 0

    for source_index, row in enumerate(raw_rows):
        if not isinstance(row, dict):
            warnings.append({'type': 'invalid_row', 'source_index': source_index})
            continue
        date_info = parse_report_date(row.get('日期'), fallback_formatted=row.get('_d'))
        report_day = date.fromisoformat(date_info['report_date'])
        if since_date is not None and report_day < since_date:
            skipped_out_of_range += 1
            continue
        if until_date is not None and report_day > until_date:
            skipped_out_of_range += 1
            continue

        manager, err = resolve_manager(row.get('填报人'), manager_map)
        if err is not None:
            item = {
                'source_index': source_index,
                'report_date': date_info['report_date'],
                'raw_date': sanitize_value(row.get('日期')),
                **err,
            }
            unknown_managers.append(item)
            warnings.append({'type': 'unknown_manager', **item})
            continue

        if date_info['had_fractional_time']:
            fractional_dates.append({
                'manager_name': manager['manager_name'],
                'manager_wecom_id': manager['manager_wecom_id'],
                'report_date': date_info['report_date'],
                'raw_date': str(row.get('日期')),
                'serial_floor': date_info['serial_floor'],
            })

        estimated_hours = parse_decimal_text(row.get('预计工时'))
        if estimated_hours is None:
            null_estimated_hours_count += 1
        work_types = parse_work_types(row.get('工作类型'))
        if not work_types:
            empty_work_types_count += 1

        sanitized_raw = sanitize_value(row)
        record = {
            'manager_wecom_id': manager['manager_wecom_id'],
            'manager_name': manager['manager_name'],
            'dept': manager['dept'],
            'report_date': date_info['report_date'],
            'self_daily_sales': parse_decimal_text(row.get('今日销售额')),
            'self_mtd_sales': parse_decimal_text(row.get('月累计销售额')),
            'self_monthly_target': parse_decimal_text(row.get('本月目标')),
            'today_work': normalize_text(row.get('今日工作')),
            'tomorrow_plan': normalize_text(row.get('明日计划')),
            'work_types': work_types,
            'estimated_hours': estimated_hours,
            'item_count': parse_int_value(row.get('事项数')),
            'saturation': normalize_text(row.get('饱和度')),
            'raw_record': {
                'source_docid': DEFAULT_DOCID,
                'sheet_name': SHEET_NAME,
                'raw_date': sanitize_value(row.get('日期')),
                'had_fractional_time': date_info['had_fractional_time'],
                'serial_floor': date_info['serial_floor'],
                'source_index': source_index,
                'fields': sanitized_raw,
            },
            'synced_at': synced_iso,
            '_sort_key': (date_info['raw_date_sort'], source_index),
        }
        key = (manager['manager_wecom_id'], date_info['report_date'])
        grouped.setdefault(key, []).append(record)

    records = []
    duplicate_groups = []
    for key in sorted(grouped.keys(), key=lambda pair: (pair[1], pair[0])):
        candidates = sorted(grouped[key], key=lambda item: item['_sort_key'])
        winner = dict(candidates[-1])
        winner.pop('_sort_key', None)
        if len(candidates) > 1:
            history = []
            for item in candidates:
                item_copy = {k: v for k, v in item.items() if k not in ('_sort_key', 'raw_record')}
                item_copy['raw_date'] = item['raw_record'].get('raw_date')
                item_copy['source_index'] = item['raw_record'].get('source_index')
                history.append(item_copy)
            winner_raw = dict(winner['raw_record'])
            winner_raw['duplicate_count'] = len(candidates)
            winner_raw['merge_rule'] = 'latest_by_raw_date_then_source_index'
            winner_raw['merged_records'] = history
            winner['raw_record'] = winner_raw
            dup_info = {
                'type': 'duplicate_same_day',
                'manager_wecom_id': winner['manager_wecom_id'],
                'manager_name': winner['manager_name'],
                'dept': winner['dept'],
                'report_date': winner['report_date'],
                'count': len(candidates),
                'merge_rule': 'latest_by_raw_date_then_source_index',
            }
            duplicate_groups.append(dup_info)
            warnings.append(dup_info)
        records.append(winner)

    dates = sorted({r['report_date'] for r in records})
    return {
        'source_docid': DEFAULT_DOCID,
        'sheet_name': SHEET_NAME,
        'synced_at': synced_iso,
        'raw_count': len(raw_rows),
        'record_count': len(records),
        'skipped_out_of_range': skipped_out_of_range,
        'date_range': {'min': dates[0], 'max': dates[-1]} if dates else {'min': None, 'max': None},
        'managers_seen': sorted(
            {
                (r['manager_wecom_id'], r['manager_name'], r['dept'])
                for r in records
            },
            key=lambda item: (item[2], item[1]),
        ),
        'fractional_dates': fractional_dates,
        'null_estimated_hours_count': null_estimated_hours_count,
        'empty_work_types_count': empty_work_types_count,
        'duplicate_groups': duplicate_groups,
        'unknown_managers': unknown_managers,
        'warnings': warnings,
        'records': records,
    }


def apply_via_rpc(records):
    """仅通过受控 RPC public.assessment_upsert_manager_daily_reports 幂等写入。"""
    base_url = os.environ.get('OPERATIONS_SUPABASE_URL', '').rstrip('/')
    api_key = os.environ.get('OPERATIONS_SUPABASE_KEY', '')
    writer_token = (
        os.environ.get('OPERATIONS_MANAGER_REPORTS_WRITER_TOKEN')
        or os.environ.get('SUPABASE_SERVICE_ROLE_KEY')
        or ''
    )
    target = urlsplit(base_url)
    if (
        (target.scheme != 'https' and not (target.scheme == 'http' and target.hostname == '127.0.0.1'))
        or target.username or target.password or target.query or target.fragment
        or not api_key or not writer_token
    ):
        raise RuntimeError('缺少合法的 Supabase 连接或写入凭据环境变量，终止写入')

    endpoint = base_url + '/rest/v1/rpc/assessment_upsert_manager_daily_reports'
    total_inserted = 0
    total_updated = 0
    for start in range(0, len(records), MAX_BATCH_SIZE):
        batch = records[start:start + MAX_BATCH_SIZE]
        req = Request(
            endpoint,
            data=json.dumps({'p_rows': batch}, ensure_ascii=False).encode('utf-8'),
            headers={
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'apikey': api_key,
                'Authorization': 'Bearer ' + writer_token,
            },
            method='POST',
        )
        try:
            with urlopen(req, timeout=60) as resp:
                receipt = json.loads(resp.read().decode('utf-8') or '{}')
        except HTTPError as exc:
            body = exc.read().decode('utf-8', errors='replace')[:300]
            raise RuntimeError(f'经理日报 RPC 写入失败 HTTP {exc.code}：{mask_phone(body)}') from None
        except URLError as exc:
            raise RuntimeError(f'经理日报 RPC 网络错误：{exc.reason}') from None
        total_inserted += int(receipt.get('inserted', 0))
        total_updated += int(receipt.get('updated', 0))

    return {'upserted': len(records), 'inserted': total_inserted, 'updated': total_updated}


def format_summary(plan, mode):
    """生成脱敏后的终端核验汇总。"""
    lines = [
        f'经理日报同步模式：{mode}',
        f'源表：{plan["sheet_name"]}（原始 {plan["raw_count"]} 行 → 归一化 {plan["record_count"]} 条）',
        f'日期跨度：{plan["date_range"]["min"] or "无"} ~ {plan["date_range"]["max"] or "无"}',
    ]
    managers_text = '、'.join(f'{name}（{dept}）' for _, name, dept in plan['managers_seen']) or '无'
    lines.append(f'已映射经理：{managers_text}')
    lines.append(
        f'小数日期序列号归整：{len(plan["fractional_dates"])} 条；'
        f'预计工时为空：{plan["null_estimated_hours_count"]} 条；'
        f'工作类型为空：{plan["empty_work_types_count"]} 条；'
        f'同日重复合并：{len(plan["duplicate_groups"])} 组；'
        f'未知填报人：{len(plan["unknown_managers"])} 条'
    )
    if plan['fractional_dates']:
        samples = [
            f'{item["manager_name"]} {item["raw_date"]} → {item["report_date"]}'
            for item in plan['fractional_dates'][:5]
        ]
        lines.append('小数日期样例：' + '；'.join(samples))
    if plan['unknown_managers']:
        lines.append('告警：存在未知填报人，需核对映射后再写入')
    return '\n'.join(lines)


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    window = parser.add_mutually_exclusive_group()
    window.add_argument('--days', type=int, help='相对结束日回溯 N 天（0 表示仅结束日）')
    window.add_argument('--all', action='store_true', help='拉取全部历史记录')
    window.add_argument('--since', type=date.fromisoformat, help='起始自然日 YYYY-MM-DD（含）')
    parser.add_argument('--until', type=date.fromisoformat, help='结束自然日 YYYY-MM-DD（含），默认上海今天')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='仅预览不写库（默认）')
    mode.add_argument('--apply', action='store_true', help='校验通过后通过受控 RPC 幂等写入')
    parser.add_argument('--plan-out', type=Path, help='把脱敏后的计划 JSON 落盘到指定路径')
    parser.add_argument('--manager-map', type=Path, help='附加经理 user.id 映射 JSON 文件')
    parser.add_argument('--input-json', type=Path, help='离线输入原始行 JSON（测试/重放用）')
    parser.add_argument('--docid', default=os.environ.get('WECOM_MANAGER_REPORT_DOC_ID', DEFAULT_DOCID),
                        help='企微智能表格 docid')
    parser.add_argument('--allow-unknown', action='store_true', help='--apply 时允许忽略未知填报人继续写入已知记录')
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.days is not None and args.days < 0:
        parser.error('--days 不能为负数')

    today = datetime.now(SHANGHAI_TZ).date()
    until_date = args.until or (None if args.all and args.until is None else today)
    if args.all:
        since_date = None
    elif args.since is not None:
        since_date = args.since
    else:
        days = args.days if args.days is not None else 7
        since_date = (until_date or today) - timedelta(days=days)

    if since_date is not None and until_date is not None and since_date > until_date:
        parser.error('--since 不能晚于 --until')

    manager_map = load_manager_map(args.manager_map)
    if args.input_json:
        raw_rows = json.loads(args.input_json.read_text(encoding='utf-8'))
        if isinstance(raw_rows, dict):
            raw_rows = raw_rows.get('rows', [])
    else:
        raw_rows = query_manager_rows(args.docid, since_date=since_date, until_date=until_date)

    plan = transform_manager_rows(
        raw_rows,
        manager_map,
        since_date=since_date,
        until_date=until_date,
    )
    plan['source_docid'] = args.docid
    plan['mode'] = 'apply' if args.apply else 'dry-run'
    plan['managers_seen'] = [
        {'manager_wecom_id': wid, 'manager_name': name, 'dept': dept}
        for wid, name, dept in plan['managers_seen']
    ]

    if args.plan_out:
        args.plan_out.parent.mkdir(parents=True, exist_ok=True)
        args.plan_out.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    # 打印脱敏汇总
    managers_display = [(m['manager_wecom_id'], m['manager_name'], m['dept']) for m in plan['managers_seen']]
    summary_plan = dict(plan)
    summary_plan['managers_seen'] = managers_display
    print(format_summary(summary_plan, plan['mode']))
    if args.plan_out:
        print(f'计划 JSON 已写入：{args.plan_out}')

    if args.apply:
        if plan['unknown_managers'] and not args.allow_unknown:
            raise RuntimeError('存在未知填报人 user.id，未执行写库（核对映射或显式加 --allow-unknown）')
        receipt = apply_via_rpc(plan['records'])
        print(f'已通过受控 RPC 幂等写入：upserted={receipt["upserted"]}, inserted={receipt["inserted"]}, updated={receipt["updated"]}')
    else:
        print('预览完成，未写库（手填金额不会写入 wecom_deals 或 report_deals）')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError) as exc:
        print(f'经理日报同步失败：{mask_phone(exc)}', file=sys.stderr)
        sys.exit(1)
