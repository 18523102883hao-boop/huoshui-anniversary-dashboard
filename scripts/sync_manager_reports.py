#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
企业微信智能表格经理日报 → assessment_private.manager_daily_reports 同步脚本。

数据源：
a) 原有经理日报源；
b) 市场部日报源，从私有配置读取文档和负责人映射。配置后默认双源同步。
   分源返回状态及已确认回执。失败后使用同一日期窗口重跑相应源。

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
# 原有经理日报表文档 ID 不写入公开仓库：必须由受控环境变量或显式 --docid 传入
MANAGER_REPORT_DOC_ID_ENV = 'WECOM_MANAGER_REPORT_DOC_ID'
SHEET_NAME = '每日工作汇报'
MARKET_DOC_NAME = '日报周报表'
MARKET_SHEET_NAME = '日报'
QUERY_LIMIT = 1000
MAX_BATCH_SIZE = 200
PHONE_RE = re.compile(r'\d{11}')
DEFAULT_ENV_FILE = Path.home() / '.orca/bots/hermes/.secrets/task-ingester.env'


def parse_env_text(text):
    """解析简单的 KEY=VALUE .env 文本（支持可选 export 前缀、注释与单双引号）。"""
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
    优先级：进程环境变量 > --env-file > SALES28_ENV_FILE > 默认 task-ingester.env。
    文件不存在时优雅跳过不报错，返回解析字典（调用方严禁打印其值）。
    """
    chosen = env_file_path or os.environ.get('SALES28_ENV_FILE')
    target = Path(chosen).expanduser() if chosen else DEFAULT_ENV_FILE
    if not target.is_file():
        return {}
    try:
        return parse_env_text(target.read_text(encoding='utf-8'))
    except OSError:
        return {}


def resolve_manager_docid(explicit=None, file_env=None):
    """
    解析原有经理日报表文档 ID：显式 --docid > 环境变量 WECOM_MANAGER_REPORT_DOC_ID > 受控 env 文件。
    公开仓库不保存生产文档定位符；缺省时明确报错（调用方据此非零退出）。
    """
    value = explicit if explicit is not None else os.environ.get(MANAGER_REPORT_DOC_ID_ENV, '')
    value = str(value or '').strip()
    if not value and isinstance(file_env, dict):
        value = str(file_env.get(MANAGER_REPORT_DOC_ID_ENV, '') or '').strip()
    if not value:
        raise RuntimeError(
            '缺少原有经理日报表文档 ID：请先在受控环境配置 WECOM_MANAGER_REPORT_DOC_ID'
            '（或显式传入 --docid / 离线测试传入合成 docid）'
        )
    return value


def redact_secrets(text, secrets=()):
    """替换异常或日志文本中的敏感凭据值并脱敏 11 位手机号。"""
    out = '' if text is None else str(text)
    for secret in secrets:
        if secret and isinstance(secret, str) and len(secret) >= 6:
            out = out.replace(secret, '[REDACTED]')
    return mask_phone(out)


def resolve_sync_credentials(env_file=None):
    """合并进程环境变量与 env 文件，解析经理日报写入 RPC 所需凭据。"""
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
    writer_token = pick(
        'OPERATIONS_MANAGER_REPORTS_WRITER_TOKEN',
        'SUPABASE_SERVICE_ROLE_KEY',
        'TASK_INGEST_TOKEN',
    )
    secrets = tuple(s for s in (api_key, writer_token) if s)
    return base_url, api_key, writer_token, secrets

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

MARKET_SELECT_COLUMNS = (
    '负责人',
    '汇报时间',
    '今日工作总结',
    '下一步计划',
    '所属项目',
    '多选',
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
    entry = {'manager_name': name, 'dept': dept}
    source_name = str(info.get('source_name') or '').strip()
    if source_name:
        entry['source_name'] = source_name
    return entry


def load_market_manager_map(map_path=None, file_env=None):
    """从私有环境变量、凭据文件或显式映射文件加载市场部负责人映射。"""
    merged = {}
    env_raw = os.environ.get('MARKET_REPORT_MAP_JSON', (file_env or {}).get('MARKET_REPORT_MAP_JSON'))
    if env_raw:
        extra = json.loads(env_raw)
        if not isinstance(extra, dict):
            raise ValueError('MARKET_REPORT_MAP_JSON 必须为对象')
        for user_id, info in extra.items():
            merged[str(user_id).strip()] = _validate_manager_entry(user_id, info)
    if map_path:
        extra = json.loads(Path(map_path).read_text(encoding='utf-8'))
        if not isinstance(extra, dict):
            raise ValueError('市场部经理映射文件必须为 JSON 对象')
        for user_id, info in extra.items():
            merged[str(user_id).strip()] = _validate_manager_entry(user_id, info)
    return merged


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


def resolve_market_manager(user_cell, market_map):
    """
    市场部日报负责人解析：仅按企微 user.id 精确命中目标映射。
    非目标 owner / 空值 / 多负责人一律静默忽略（返回 ignored=True），不产生 unknown 告警。
    """
    if not user_cell:
        return None, {'reason': 'empty_user', 'ignored': True}
    users = user_cell if isinstance(user_cell, list) else [user_cell]
    if len(users) != 1:
        return None, {'reason': 'multiple_users', 'ignored': True}
    entry = users[0]
    if not isinstance(entry, dict):
        return None, {'reason': 'invalid_user_shape', 'ignored': True}
    user_id = str(entry.get('id') or entry.get('userId') or '').strip()
    if not user_id:
        return None, {'reason': 'missing_user_id', 'ignored': True}
    mapped = market_map.get(user_id)
    if not mapped:
        return None, {'reason': 'non_target_owner', 'ignored': True}
    return {
        'manager_wecom_id': user_id,
        'manager_name': mapped['manager_name'],
        'dept': mapped['dept'],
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


def build_market_query_sql(since_date=None, until_date=None):
    """构造《日报周报表》→「日报」子表只读 SQL（按汇报时间 Excel 序列号闭区间过滤）。"""
    cols_sql = ', '.join(f'`{col}`' for col in MARKET_SELECT_COLUMNS)
    clauses = []
    if since_date is not None:
        lower = (since_date - EXCEL_EPOCH).days
        clauses.append(f'`汇报时间` >= {lower}')
    if until_date is not None:
        upper = (until_date - EXCEL_EPOCH).days + 1
        clauses.append(f'`汇报时间` < {upper}')
    where_sql = f' WHERE {" AND ".join(clauses)}' if clauses else ''
    return (
        f'SELECT {cols_sql} FROM `{MARKET_SHEET_NAME}`{where_sql} '
        f'ORDER BY `汇报时间` DESC LIMIT {QUERY_LIMIT}'
    )


def query_market_rows(docid, since_date=None, until_date=None):
    """调用本机 wecom-cli 只读查询《日报周报表》→「日报」子表记录（不读取「周报」）。"""
    binary = cli_path()
    sql = build_market_query_sql(since_date=since_date, until_date=until_date)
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
                raise RuntimeError(f'企微市场部日报读取失败：{exc}') from None
            delay = 2 ** attempt
            print(f'市场日报第 {attempt}/3 次读取失败，{delay}s 后重试', file=sys.stderr)
            time.sleep(delay)
    return []


def _merge_grouped_records(grouped, duplicate_groups, warnings, *, keep_history=True):
    """按 (manager_wecom_id, report_date) 幂等合并：同日取最新一条，raw_record 保留完整历史。"""
    records = []
    for key in sorted(grouped.keys(), key=lambda pair: (pair[1], pair[0])):
        candidates = sorted(grouped[key], key=lambda item: item['_sort_key'])
        winner = dict(candidates[-1])
        winner.pop('_sort_key', None)
        if len(candidates) > 1:
            winner_raw = dict(winner['raw_record'])
            winner_raw['duplicate_count'] = len(candidates)
            winner_raw['merge_rule'] = 'latest_by_raw_date_then_source_index'
            if keep_history:
                winner_raw['merged_records'] = [
                    {**{k: v for k, v in item.items() if k not in ('_sort_key', 'raw_record')},
                     'raw_date': item['raw_record'].get('raw_date'),
                     'source_index': item['raw_record'].get('source_index')}
                    for item in candidates
                ]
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
    return records


def transform_manager_rows(raw_rows, manager_map, since_date=None, until_date=None, synced_at=None, docid=None):
    """
    将原始行记录清洗、校验并按 (manager_wecom_id, report_date) 幂等合并。

    同日多条合并规则：按 (raw_date_sort, source_index) 升序排列，
    取最新一条作为主记录覆盖全部业务字段，同时在 raw_record.merged_records 中保留完整历史，
    并在 warnings 中记录 duplicate_same_day 告警，确保多次执行结果完全一致。
    docid 必须由调用方显式传入（生产来自 WECOM_MANAGER_REPORT_DOC_ID，测试传合成值）；
    空行集合（如 --market-only 跳过原源时的占位计划）不强制解析原源定位符。
    """
    effective_docid = resolve_manager_docid(docid) if raw_rows else str(docid or '').strip()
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
                'source_docid': effective_docid,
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

    duplicate_groups = []
    records = _merge_grouped_records(grouped, duplicate_groups, warnings)

    dates = sorted({r['report_date'] for r in records})
    return {
        'source_docid': effective_docid,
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


def _merge_unique_strings(*groups):
    merged = []
    for group in groups:
        for item in group:
            if item and item not in merged:
                merged.append(item)
    return merged


def transform_market_rows(raw_rows, market_map=None, since_date=None, until_date=None, synced_at=None, docid=None):
    """
    将《日报周报表》→「日报」子表原始行归一化为 manager_daily_reports 记录。

    - 仅识别 market_map 中的目标 user.id，其余 owner 全部静默忽略，不计入 unknown_managers；
    - 汇报时间按 Excel 序列号向下取整归为 Asia/Shanghai 自然日；
    - 所属项目 优先，多选 合并去重；
    - 销售额/目标/工时/事项数/饱和度等旧表字段统一为 None（绝不伪造 0）；
    - 同日多条按 (manager_wecom_id, report_date) 取最新，仅保留合并计数。
    """
    synced_iso = synced_at or datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds')
    effective_map = market_map if market_map is not None else load_market_manager_map()
    grouped = {}
    warnings = []
    fractional_dates = []
    empty_work_types_count = 0
    skipped_out_of_range = 0
    ignored_non_target = 0

    for source_index, row in enumerate(raw_rows or []):
        if not isinstance(row, dict):
            warnings.append({'type': 'invalid_row', 'source_index': source_index})
            continue

        # 先按负责人过滤：非目标 owner 即使字段为空/异常也静默忽略，绝不阻断目标行同步
        manager, err = resolve_market_manager(row.get('负责人'), effective_map)
        if err is not None:
            if err.get('ignored'):
                ignored_non_target += 1
            else:
                warnings.append({'type': 'market_owner_skipped', 'source_index': source_index, **err})
            continue

        date_info = parse_report_date(row.get('汇报时间'))
        report_day = date.fromisoformat(date_info['report_date'])
        if since_date is not None and report_day < since_date:
            skipped_out_of_range += 1
            continue
        if until_date is not None and report_day > until_date:
            skipped_out_of_range += 1
            continue

        if date_info['had_fractional_time']:
            fractional_dates.append({
                'manager_name': manager['manager_name'],
                'manager_wecom_id': manager['manager_wecom_id'],
                'report_date': date_info['report_date'],
                'raw_date': str(row.get('汇报时间')),
                'serial_floor': date_info['serial_floor'],
            })

        projects = parse_work_types(row.get('所属项目'))
        multi_select = parse_work_types(row.get('多选'))
        work_types = _merge_unique_strings(projects, multi_select)
        if not work_types:
            empty_work_types_count += 1

        record = {
            'manager_wecom_id': manager['manager_wecom_id'],
            'manager_name': manager['manager_name'],
            'dept': manager['dept'],
            'report_date': date_info['report_date'],
            'self_daily_sales': None,
            'self_mtd_sales': None,
            'self_monthly_target': None,
            'today_work': normalize_text(row.get('今日工作总结')),
            'tomorrow_plan': normalize_text(row.get('下一步计划')),
            'work_types': work_types,
            'estimated_hours': None,
            'item_count': None,
            'saturation': None,
            'raw_record': {
                'source_kind': 'market_daily_report',
                'raw_date': sanitize_value(row.get('汇报时间')),
                'had_fractional_time': date_info['had_fractional_time'],
                'serial_floor': date_info['serial_floor'],
                'source_index': source_index,
            },
            'synced_at': synced_iso,
            '_sort_key': (date_info['raw_date_sort'], source_index),
        }
        key = (manager['manager_wecom_id'], date_info['report_date'])
        grouped.setdefault(key, []).append(record)

    duplicate_groups = []
    records = _merge_grouped_records(grouped, duplicate_groups, warnings, keep_history=False)
    dates = sorted({r['report_date'] for r in records})
    return {
        'source_kind': 'market_daily_report',
        'source_docid': docid,
        'source_doc_name': MARKET_DOC_NAME,
        'sheet_name': MARKET_SHEET_NAME,
        'status': 'live',
        'synced_at': synced_iso,
        'raw_count': len(raw_rows or []),
        'record_count': len(records),
        'ignored_non_target': ignored_non_target,
        'ignored_non_target_count': ignored_non_target,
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
        'empty_work_types_count': empty_work_types_count,
        'duplicate_groups': duplicate_groups,
        'unknown_managers': [],
        'warnings': warnings,
        'records': records,
    }


def apply_via_rpc(records, env_file=None):
    """仅通过受控 RPC public.assessment_upsert_manager_daily_reports 幂等写入。"""
    base_url, api_key, writer_token, secrets = resolve_sync_credentials(env_file=env_file)
    target = urlsplit(base_url)
    if (
        (target.scheme != 'https' and not (target.scheme == 'http' and target.hostname == '127.0.0.1'))
        or target.username or target.password or target.query or target.fragment
        or not api_key or not writer_token
    ):
        raise RuntimeError('缺少合法的 Supabase 连接或写入凭据，终止写入')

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
            raise RuntimeError(f'经理日报 RPC 写入失败 HTTP {exc.code}：{redact_secrets(body, secrets)}') from None
        except URLError as exc:
            raise RuntimeError(f'经理日报 RPC 网络错误：{redact_secrets(exc.reason, secrets)}') from None
        total_inserted += int(receipt.get('inserted', 0))
        total_updated += int(receipt.get('updated', 0))

    return {'upserted': len(records), 'inserted': total_inserted, 'updated': total_updated}


def publish_source_health(source, status, attempted_at, until_date, env_file=None):
    """Publish only the attempt metadata, including successful reads with no rows."""
    base_url, api_key, writer_token, _ = resolve_sync_credentials(env_file)
    target = urlsplit(base_url)
    if (
        (target.scheme != 'https' and not (target.scheme == 'http' and target.hostname == '127.0.0.1'))
        or target.username or target.password or target.query or target.fragment or not api_key or not writer_token
    ):
        raise RuntimeError('缺少经理日报状态写入配置')
    req = Request(
        base_url + '/rest/v1/rpc/assessment_set_manager_report_source_health',
        data=json.dumps({
            'p_source': source, 'p_status': status, 'p_attempted_at': attempted_at,
            'p_through_date': until_date.isoformat() if until_date else None,
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'apikey': api_key, 'Authorization': 'Bearer ' + writer_token},
        method='POST',
    )
    with urlopen(req, timeout=15) as response:
        response.read()


def _manager_display(item):
    if isinstance(item, dict):
        return item.get('manager_name') or '', item.get('dept') or ''
    return item[1], item[2]


def _format_managers(managers):
    return '、'.join(f'{name}（{dept}）' for name, dept in (_manager_display(m) for m in (managers or []))) or '无'


def format_summary(plan, mode):
    """生成脱敏后的终端核验汇总（只含计数/日期/姓名，绝不打印日报正文或手机号）。"""
    legacy = plan.get('legacy') if isinstance(plan.get('legacy'), dict) else plan
    market = plan.get('market') if isinstance(plan.get('market'), dict) else None
    legacy_range = legacy.get('date_range') or {'min': None, 'max': None}
    lines = [
        f'经理日报同步模式：{mode}',
        f'源表：{legacy.get("sheet_name", SHEET_NAME)}（原始 {legacy.get("raw_count", 0)} 行 → 归一化 {legacy.get("record_count", 0)} 条）',
        f'日期跨度：{legacy_range.get("min") or "无"} ~ {legacy_range.get("max") or "无"}',
        f'已映射经理：{_format_managers(plan.get("managers_seen") if isinstance(plan.get("managers_seen"), list) else legacy.get("managers_seen"))}',
        (
            f'小数日期序列号归整：{len(legacy.get("fractional_dates") or [])} 条；'
            f'预计工时为空：{legacy.get("null_estimated_hours_count", 0)} 条；'
            f'工作类型为空：{legacy.get("empty_work_types_count", 0)} 条；'
            f'同日重复合并：{len(legacy.get("duplicate_groups") or [])} 组；'
            f'未知填报人：{len(legacy.get("unknown_managers") or [])} 条'
        ),
    ]
    frac_dates = legacy.get('fractional_dates') or []
    if frac_dates:
        samples = [
            f'{item["manager_name"]} {item["raw_date"]} → {item["report_date"]}'
            for item in frac_dates[:5]
        ]
        lines.append('小数日期样例：' + '；'.join(samples))
    if legacy.get('unknown_managers'):
        lines.append('告警：存在未知填报人，需核对映射后再写入')

    if market is not None:
        market_status = str(market.get('status') or 'live')
        if market_status in ('skipped', 'skipped_offline_input', 'not_configured'):
            reason = {'skipped': '显式跳过', 'skipped_offline_input': '离线输入未提供市场部行',
                      'not_configured': '未配置私有市场源'}[market_status]
            lines.append(
                f'市场部源：{market.get("source_doc_name", MARKET_DOC_NAME)}/{market.get("sheet_name", MARKET_SHEET_NAME)}'
                f'（已跳过：{reason}）'
            )
        else:
            ignored = market.get('ignored_non_target', market.get('ignored_non_target_count', 0))
            m_range = market.get('date_range') or {'min': None, 'max': None}
            lines.append(
                f'市场部源：{market.get("source_doc_name", MARKET_DOC_NAME)}/{market.get("sheet_name", MARKET_SHEET_NAME)}'
                f'（读取 {market.get("raw_count", 0)} 行 → 归一化 {market.get("record_count", 0)} 条；'
                f'忽略非目标填报人 {ignored} 行；日期范围外 {market.get("skipped_out_of_range", 0)} 行）'
            )
            lines.append(f'市场部源日期跨度：{m_range.get("min") or "无"} ~ {m_range.get("max") or "无"}')
            lines.append(
                f'市场部源核验：小数日期序列号归整 {len(market.get("fractional_dates") or [])} 条；'
                f'工作类型为空 {market.get("empty_work_types_count", 0)} 条；'
                f'同日重复合并 {len(market.get("duplicate_groups") or [])} 组；'
                f'未知填报人 {len(market.get("unknown_managers") or [])} 条'
            )
            lines.append(f'市场部已映射经理：{_format_managers(market.get("managers_seen"))}')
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
    parser.add_argument('--docid', default=None,
                        help='原有经理日报表 docid（缺省读取环境变量 WECOM_MANAGER_REPORT_DOC_ID）')
    parser.add_argument('--market-docid', default=None,
                        help='市场部日报文档 ID，默认读取私有配置')
    parser.add_argument('--market-manager-map', type=Path, help='附加市场部负责人 user.id 映射 JSON 文件')
    parser.add_argument('--market-input-json', type=Path, help='市场部源离线输入原始行 JSON（测试/重放用）')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--skip-market', action='store_true', help='仅运行原有源')
    source.add_argument('--market-only', action='store_true', help='仅运行或重试市场源')
    parser.add_argument('--env-file', type=Path, help='本地凭据 env 文件路径（默认 ~/.orca/bots/hermes/.secrets/task-ingester.env）')
    parser.add_argument('--allow-unknown', action='store_true', help='--apply 时允许忽略未知填报人继续写入已知记录')
    return parser


def _load_offline_data(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def _load_rows_file(path):
    data = _load_offline_data(path)
    if isinstance(data, dict):
        for key in ('rows', 'market_rows', 'market', 'records'):
            if key in data and isinstance(data[key], list):
                return data[key]
        return []
    return data if isinstance(data, list) else []


def _rows_from_offline_data(data):
    """
    兼容旧版离线输入：
    - list：按字段自动识别原有行（含 日期/填报人）与市场部行（含 汇报时间/负责人）；
    - dict：支持 {'rows': [...]}、{'legacy': [...], 'market': [...]}、{'rows': [...], 'market_rows': [...]}。
    返回 (legacy_rows, embedded_market_rows_or_None)。
    """
    if isinstance(data, list):
        legacy_rows = []
        market_rows = []
        saw_market = False
        for row in data:
            if isinstance(row, dict) and ('负责人' in row or '汇报时间' in row) and not ('填报人' in row or '日期' in row):
                market_rows.append(row)
                saw_market = True
            else:
                legacy_rows.append(row)
        return legacy_rows, (market_rows if saw_market else None)
    if isinstance(data, dict):
        if 'legacy' in data or 'market' in data:
            legacy = data.get('legacy') or []
            market = data.get('market') or []
            return (legacy if isinstance(legacy, list) else []), (market if isinstance(market, list) else [])
        if 'market_rows' in data:
            rows = data.get('rows') or []
            market_rows = data.get('market_rows') or []
            return (rows if isinstance(rows, list) else []), (market_rows if isinstance(market_rows, list) else [])
        rows = data.get('rows', [])
        return _rows_from_offline_data(rows if isinstance(rows, list) else [])
    return [], None


def _empty_receipt():
    return {'upserted': 0, 'inserted': 0, 'updated': 0}


def _normalize_receipt(result, count):
    if not isinstance(result, dict):
        return {'upserted': count, 'inserted': 0, 'updated': 0}
    return {
        'upserted': int(result.get('upserted', count)),
        'inserted': int(result.get('inserted', 0)),
        'updated': int(result.get('updated', 0)),
    }


def _apply_source(plan, env_file=None):
    """A failed RPC may have committed a batch. Retry this source with the same date window."""
    status = plan['status']
    records = plan['records']
    receipt = _empty_receipt()
    if records and not status.startswith('failed_'):
        try:
            receipt = _normalize_receipt(apply_via_rpc(records, env_file=env_file), len(records))
            status = 'applied'
        except Exception:
            status = 'failed_write'
    return {**receipt, 'status': status}


def _summarize_receipts(receipts):
    return {
        'upserted': receipts['legacy']['upserted'] + receipts['market']['upserted'],
        'inserted': receipts['legacy']['inserted'] + receipts['market']['inserted'],
        'updated': receipts['legacy']['updated'] + receipts['market']['updated'],
        'sources': receipts,
        'legacy_upserted': receipts['legacy']['upserted'],
        'market_upserted': receipts['market']['upserted'],
    }


def _as_manager_dicts(managers):
    result = []
    for item in managers or []:
        if isinstance(item, dict):
            result.append({
                'manager_wecom_id': item.get('manager_wecom_id'),
                'manager_name': item.get('manager_name'),
                'dept': item.get('dept'),
            })
        else:
            result.append({
                'manager_wecom_id': item[0],
                'manager_name': item[1],
                'dept': item[2],
            })
    return result


def _source_brief(plan):
    return {
        'source_kind': plan.get('source_kind', 'legacy'),
        'source_docid': plan.get('source_docid'),
        'sheet_id': plan.get('sheet_id'),
        'sheet_name': plan.get('sheet_name'),
        'status': plan.get('status', 'live'),
        'raw_count': plan.get('raw_count', 0),
        'record_count': plan.get('record_count', 0),
        'ignored_non_target': plan.get('ignored_non_target', 0),
        'skipped_out_of_range': plan.get('skipped_out_of_range', 0),
        'date_range': plan.get('date_range'),
        'duplicate_group_count': len(plan.get('duplicate_groups') or []),
        'unknown_manager_count': len(plan.get('unknown_managers') or []),
        'managers_seen': _as_manager_dicts(plan.get('managers_seen')),
    }


def run_sync(
    *,
    days=None,
    all_rows=False,
    since_date=None,
    until_date=None,
    apply=False,
    plan_out=None,
    manager_map_path=None,
    input_json_path=None,
    docid=None,
    env_file=None,
    allow_unknown=False,
    market_docid=None,
    market_manager_map_path=None,
    market_input_json_path=None,
    skip_market=False,
    market_only=False,
):
    """编程式同步入口，供 run_sales28_refresh.py 同进程安全复用（配置市场部源后默认双源）。"""
    today = datetime.now(SHANGHAI_TZ).date()
    effective_until = until_date or (None if all_rows and until_date is None else today)
    if all_rows:
        effective_since = None
    elif since_date is not None:
        effective_since = since_date
    else:
        effective_days = days if days is not None else 7
        if effective_days < 0:
            raise ValueError('--days 不能为负数')
        effective_since = (effective_until or today) - timedelta(days=effective_days)

    if effective_since is not None and effective_until is not None and effective_since > effective_until:
        raise ValueError('--since 不能晚于 --until')

    synced_iso = datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds')
    if skip_market and market_only:
        raise ValueError('--skip-market 与 --market-only 互斥')
    # --market-only 时原源不参与本次同步，不强制解析原源文档定位符（原源保持 skipped）；其余场景必须配置
    effective_docid = '' if market_only else resolve_manager_docid(docid, file_env=load_env_file(env_file))

    attempted_at = datetime.now(SHANGHAI_TZ).isoformat()
    legacy_status = 'failed_config'
    legacy_map = {}
    legacy_plan = transform_manager_rows([], {}, synced_at=synced_iso, docid=effective_docid)
    embedded_market_rows = None
    try:
        legacy_map = load_manager_map(manager_map_path)
        legacy_status = 'failed_read'
        if market_only:
            legacy_raw_rows = []
            success_status = 'skipped'
        elif input_json_path:
            legacy_raw_rows, embedded_market_rows = _rows_from_offline_data(_load_offline_data(input_json_path))
            success_status = 'offline'
        elif market_input_json_path:
            legacy_raw_rows = []
            success_status = 'skipped_offline_input'
        else:
            legacy_raw_rows = query_manager_rows(effective_docid, since_date=effective_since, until_date=effective_until)
            success_status = 'live'
        legacy_status = 'failed_transform'
        legacy_plan = transform_manager_rows(
            legacy_raw_rows, legacy_map,
            since_date=effective_since, until_date=effective_until, synced_at=synced_iso,
            docid=effective_docid,
        )
        if apply and legacy_plan['unknown_managers'] and not allow_unknown:
            legacy_status = 'failed_validation'
        else:
            legacy_status = success_status
    except Exception:
        # A legacy error is recorded independently of the market source.
        pass
    legacy_plan.update(source_docid=effective_docid, source_kind='legacy', status=legacy_status)
    legacy_receipt = _apply_source(legacy_plan, env_file=env_file) if apply else None

    market_status = 'skipped'
    market_plan = transform_market_rows([], {}, synced_at=synced_iso)
    if not skip_market:
        market_status = 'failed_config'
        try:
            file_env = load_env_file(env_file)
            effective_market_docid = market_docid or os.environ.get(
                'WECOM_MARKET_REPORT_DOC_ID', file_env.get('WECOM_MARKET_REPORT_DOC_ID', '')
            ).strip()
            if market_only and input_json_path:
                _, embedded_market_rows = _rows_from_offline_data(_load_offline_data(input_json_path))
            market_map = load_market_manager_map(market_manager_map_path, file_env=file_env)
            offline = bool(input_json_path or market_input_json_path)
            if offline and not market_input_json_path and embedded_market_rows is None and not market_only:
                market_status = 'skipped_offline_input'
            elif not offline and not (effective_market_docid or market_map) and not market_only:
                market_status = 'not_configured'
            else:
                if (not market_map or (not offline and not effective_market_docid)
                        or set(market_map) & (set(legacy_map) | set(DEFAULT_MANAGER_MAP))
                        or any(info['dept'] != '市场部' for info in market_map.values())):
                    raise ValueError('市场日报源配置不完整')
                market_status = 'failed_read'
                if market_input_json_path:
                    market_raw_rows = _load_rows_file(market_input_json_path)
                elif embedded_market_rows is not None:
                    market_raw_rows = embedded_market_rows
                elif offline:
                    raise ValueError('离线输入缺少市场日报数据')
                else:
                    market_raw_rows = query_market_rows(
                        effective_market_docid, since_date=effective_since, until_date=effective_until
                    )
                market_status = 'failed_transform'
                market_plan = transform_market_rows(
                    market_raw_rows, market_map, since_date=effective_since, until_date=effective_until,
                    synced_at=synced_iso, docid=effective_market_docid or None,
                )
                market_status = 'offline' if offline else 'live'
        except Exception:
            # 市场源错误明细可能包含上游返回的文档或人员标识，仅返回失败阶段。
            pass
    market_plan['status'] = market_status

    source_plans = {'legacy': legacy_plan, 'market': market_plan}
    receipt = _summarize_receipts({
        'legacy': legacy_receipt, 'market': _apply_source(market_plan, env_file=env_file),
    }) if apply else None
    if receipt:
        for key, source_receipt in receipt['sources'].items():
            status = source_receipt['status']
            if status.startswith('failed_'):
                source_plans[key]['status'] = status
            if not (input_json_path or market_input_json_path or status.startswith('skipped')):
                try:
                    publish_source_health(key, 'ok' if status in ('live', 'applied') else status,
                                          attempted_at, effective_until or today, env_file)
                except Exception:
                    source_receipt['health_published'] = False
                else:
                    source_receipt['health_published'] = True

    combined_records = legacy_plan['records'] + market_plan['records']
    combined_records.sort(key=lambda row: (row['report_date'], row['manager_wecom_id']))
    managers_union = sorted(
        set(legacy_plan['managers_seen']) | set(market_plan['managers_seen']),
        key=lambda item: (item[2], item[1]),
    )
    all_dates = [row['report_date'] for row in combined_records]

    plan = {
        'source_docid': effective_docid,
        'source_kind': 'legacy',
        'sheet_name': SHEET_NAME,
        'synced_at': synced_iso,
        'mode': 'apply' if apply else 'dry-run',
        'raw_count': legacy_plan['raw_count'] + market_plan['raw_count'],
        'record_count': len(combined_records),
        'legacy_raw_count': legacy_plan['raw_count'],
        'legacy_record_count': legacy_plan['record_count'],
        'market_raw_count': market_plan['raw_count'],
        'market_record_count': market_plan['record_count'],
        'market_ignored_non_target': market_plan['ignored_non_target'],
        'skipped_out_of_range': legacy_plan['skipped_out_of_range'] + market_plan['skipped_out_of_range'],
        'date_range': {
            'min': min(all_dates) if all_dates else None,
            'max': max(all_dates) if all_dates else None,
        },
        'managers_seen': _as_manager_dicts(managers_union),
        'fractional_dates': legacy_plan['fractional_dates'] + market_plan['fractional_dates'],
        'null_estimated_hours_count': legacy_plan['null_estimated_hours_count'],
        'empty_work_types_count': legacy_plan['empty_work_types_count'] + market_plan['empty_work_types_count'],
        'duplicate_groups': legacy_plan['duplicate_groups'] + market_plan['duplicate_groups'],
        'unknown_managers': legacy_plan['unknown_managers'],
        'warnings': legacy_plan['warnings'] + market_plan['warnings'],
        'records': combined_records,
        'sources': {
            'legacy': _source_brief(legacy_plan),
            'market': _source_brief(market_plan),
        },
        'legacy': legacy_plan,
        'market': market_plan,
    }
    legacy_plan['managers_seen'] = _as_manager_dicts(legacy_plan['managers_seen'])
    market_plan['managers_seen'] = _as_manager_dicts(market_plan['managers_seen'])

    if plan_out:
        out_path = Path(plan_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')

    return plan, receipt


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.days is not None and args.days < 0:
        parser.error('--days 不能为负数')

    resolved_docid = None
    if not args.market_only:
        try:
            resolved_docid = resolve_manager_docid(args.docid, file_env=load_env_file(args.env_file))
        except RuntimeError as exc:
            print(f'经理日报同步失败：{redact_secrets(str(exc))}', file=sys.stderr)
            return 1

    _, _, _, secrets = resolve_sync_credentials(env_file=args.env_file)
    try:
        plan, receipt = run_sync(
            days=args.days,
            all_rows=args.all,
            since_date=args.since,
            until_date=args.until,
            apply=args.apply,
            plan_out=args.plan_out,
            manager_map_path=args.manager_map,
            input_json_path=args.input_json,
            docid=resolved_docid,
            env_file=args.env_file,
            allow_unknown=args.allow_unknown,
            market_docid=args.market_docid,
            market_manager_map_path=args.market_manager_map,
            market_input_json_path=args.market_input_json,
            skip_market=args.skip_market,
            market_only=args.market_only,
        )
    except (RuntimeError, ValueError, OSError) as exc:
        raise RuntimeError(redact_secrets(exc, secrets)) from None

    print(redact_secrets(format_summary(plan, plan['mode']), secrets))
    if args.plan_out:
        print(f'计划 JSON 已写入：{args.plan_out}')

    if args.apply and receipt is not None:
        print(f'已通过受控 RPC 幂等写入：upserted={receipt["upserted"]}, inserted={receipt["inserted"]}, updated={receipt["updated"]}')
        source_receipts = receipt.get('sources') or {}
        labels = {'legacy': '原有源', 'market': '市场部源'}
        parts = []
        for key in ('legacy', 'market'):
            item = source_receipts.get(key)
            if isinstance(item, dict):
                parts.append(
                    f'{labels[key]} {item["status"]} upserted={item.get("upserted", 0)}'
                    f'（inserted={item.get("inserted", 0)}, updated={item.get("updated", 0)}）'
                )
        if parts:
            print('分源写入回执：' + '；'.join(parts))
    else:
        print('预览完成，未写库（手填金额不会写入 wecom_deals 或 report_deals）')
    failed = [f'{key}={item["status"]}' for key, item in plan['sources'].items()
              if item['status'].startswith('failed_')]
    if receipt and any(item.get('health_published') is False for item in receipt['sources'].values()):
        failed.append('状态回执写入失败')
    if failed:
        print('分源失败：' + '，'.join(failed), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError) as exc:
        print(f'经理日报同步失败：{mask_phone(exc)}', file=sys.stderr)
        sys.exit(1)
