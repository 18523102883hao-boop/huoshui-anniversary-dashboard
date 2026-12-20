#!/usr/bin/env python3
"""将企业微信两张日报原表的逐单明细同步到隔离的 Supabase 表。"""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import unicodedata
from zoneinfo import ZoneInfo

sys.dont_write_bytecode = True
from sync_workload import DOCID, clean_name, cli_path, postgrest_request, require_sync_configuration

ORDINALS = '一二三四五六七八九十'
SHEETS = (
    ('泳训部', 'coach', '泳训日报数据', '今日业绩和'),
    ('会籍部', 'sales', '会籍日报数据', '今日总业绩'),
)
EXCEL_EPOCH = date(1899, 12, 30)
# Historical reconciliation corrections are supplied privately, outside Git.
CHECK_START, CHECK_END = '', ''
EXPECTED = {}
UNSIGNED_OVERRIDES = {}
KNOWN_ACCOUNT_FORMS = {}


def configure_reconciliation(config_path):
    global CHECK_START, CHECK_END, EXPECTED, UNSIGNED_OVERRIDES, KNOWN_ACCOUNT_FORMS
    if not config_path:
        raise RuntimeError('缺少私有逐单对账配置')
    config = json.loads(Path(config_path).read_text(encoding='utf-8'))
    first_day, last_day = (date.fromisoformat(config[key]) for key in ('check_start', 'check_end'))
    expected = config['expected']
    if first_day > last_day or set(expected) != {dept for dept, *_ in SHEETS}:
        raise RuntimeError('私有逐单对账配置无效')
    CHECK_START, CHECK_END = first_day.isoformat(), last_day.isoformat()
    EXPECTED = expected
    UNSIGNED_OVERRIDES = {
        (row['dept'], row['day'], Decimal(str(row['amount'])), row['product']): (row['name'], row['raw'])
        for row in config['unsigned_overrides']
    }
    KNOWN_ACCOUNT_FORMS = {
        (row['dept'], row['name']): row['forms'] for row in config['known_account_forms']
    }


def slot_columns(role):
    for index, ordinal in enumerate(ORDINALS, 1):
        prefix = f'第{ordinal}单'
        amount_column = '成交金额' if role == 'coach' and index <= 2 else '金额'
        product_column = '产品' if role == 'coach' else '卡型'
        yield tuple(prefix + suffix for suffix in (amount_column, product_column, '属性', '来源'))


def run_cli(binary, sheet, columns, since, until):
    """日期按上海自然日查询，结束日含全天，达到企微上限时终止。"""
    selection = ', '.join(f'`{column}`' for column in columns)
    lower = (since - EXCEL_EPOCH).days
    upper = (until - EXCEL_EPOCH).days + 1
    sql = (
        'SELECT DATE_FORMAT(`日期`, "%Y-%m-%d") AS `_d`, `人员`, '
        f'{selection} FROM `{sheet}` WHERE `日期` >= {lower} AND `日期` < {upper} '
        'ORDER BY `日期` DESC LIMIT 1000'
    )
    cmd = [binary, 'smartsheet', 'records', 'query', '--docid', DOCID, '--sql', sql]
    for attempt in range(1, 4):
        try:
            response = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            if response.returncode:
                raise RuntimeError(f'CLI 退出码 {response.returncode}：{(response.stderr or response.stdout)[:300]}')
            result = json.loads(response.stdout, parse_float=str)
            if result.get('errcode'):
                raise RuntimeError(f'{result["errcode"]} {result.get("errmsg", "")}')
            value = result['values'][0]
            if isinstance(value, str):
                value = json.loads(value, parse_float=str)
            rows = value['rows']
            if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
                raise TypeError('rows 不是对象列表')
        except (subprocess.TimeoutExpired, OSError, RuntimeError, ValueError, KeyError, IndexError,
                AttributeError, TypeError) as exc:
            if attempt == 3:
                raise RuntimeError(f'{sheet} 读取失败：{exc}') from None
            delay = 2 ** attempt
            print(f'{sheet} 第 {attempt}/3 次读取失败，{delay} 秒后重试：{exc}', file=sys.stderr)
            time.sleep(delay)
            continue
        if len(rows) >= 1000:
            raise RuntimeError(f'{sheet} 查询达到 1000 行上限，请缩小日期范围后重试')
        return rows


def is_filled(value):
    return value is not None and value not in ([], {}) and not (isinstance(value, str) and not value.strip())


def display_name(raw):
    return clean_name(unicodedata.normalize('NFKC', raw))


def mask_phone(raw):
    return re.sub(r'\d{11}', '[手机号]', raw)


def text_cell(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def money(value):
    if not is_filled(value):
        return Decimal(0)
    text = str(value).strip()
    if re.fullmatch(r'[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?', text):
        text = text.replace(',', '')
    try:
        amount = Decimal(text)
    except InvalidOperation:
        raise RuntimeError(f'金额字段无法识别：{value!r}') from None
    if not amount.is_finite():
        raise RuntimeError(f'金额字段不是有限数值：{value!r}')
    return amount


def money_string(amount):
    return format(amount, 'f')


def collect(since, until, roster):
    binary = cli_path()
    deals, reports = [], []
    anomalies = {'blank_rows': 0, 'merged_accounts': [], 'daily_variance': [], 'unknown_staff': []}
    anomalies['account_checks'] = []
    accounts = defaultdict(Counter)
    source_keys = {}
    for dept, role, sheet, total_column in SHEETS:
        slots = list(slot_columns(role))
        columns = [total_column, *(column for slot in slots for column in slot)]
        if role == 'sales' and '第一单属' not in columns:
            columns.append('第一单属')
        rows = run_cli(binary, sheet, columns, since, until)
        print(f'{sheet}：{len(rows)} 行日报')
        for row_number, row in enumerate(rows, 1):
            day = row.get('_d')
            if not isinstance(day, str) or not since.isoformat() <= day <= until.isoformat():
                raise RuntimeError(f'{sheet} 查询结果第 {row_number} 行日期超出查询区间：{day!r}')
            people = row.get('人员') or []
            if not isinstance(people, list):
                people = [people]
            names = [person.get('name') if isinstance(person, dict) else person for person in people]
            names = [name for name in names if isinstance(name, str) and name.strip()]
            raw_override = None
            if not names:
                # 有业绩但未填人员：先查归属修正表，没有则记为「未署名」（避免部门总额漏计）
                anomalies['blank_rows'] += 1
                has_amount = any(is_filled(row.get(column)) for slot in slots for column in slot)
                if not has_amount:
                    continue
                first_amount_col, first_product_col = slots[0][0], slots[0][1]
                first_amount = money(row.get(first_amount_col))
                first_product = (
                    text_cell(row.get(first_product_col)).strip()
                    if is_filled(row.get(first_product_col)) else None
                )
                override = UNSIGNED_OVERRIDES.get((dept, day, first_amount, first_product))
                if override:
                    override_name, override_raw = override
                    names = [override_name]
                    raw_override = override_raw
                else:
                    names = ['未署名']
                    raw_override = f'未署名#{row_number}'
            if len(names) != 1:
                raise RuntimeError(f'{sheet} {day} 查询结果第 {row_number} 行有多个填报人：'
                                   f'{[mask_phone(name) for name in names]}')
            raw_name = names[0]
            if raw_override:
                raw_name = raw_override
            name = '未署名' if names[0] == '未署名' else (names[0] if names[0] in roster else display_name(names[0]))
            location = {'dept': dept, 'date': day, 'sheet': sheet, 'row': row_number, 'staff_name': name}
            member = roster.get(name)
            if name != '未署名' and (not member or member['role'] != role or member['active'] is not True or member['is_test'] is not False):
                anomalies['unknown_staff'].append({**location, 'account': mask_phone(raw_name)})
            accounts[dept, name][raw_name] += 1

            daily_sum = Decimal(0)
            details = []
            for index, slot in enumerate(slots, 1):
                raw_slot = {column: row.get(column) for column in slot}
                if role == 'sales' and index == 1 and not is_filled(raw_slot.get('第一单属性')) and is_filled(row.get('第一单属')):
                    raw_slot['第一单属性'] = row.get('第一单属')
                if not any(is_filled(value) for value in raw_slot.values()):
                    continue
                amount, product, attribute, source = raw_slot.values()
                try:
                    parsed = money(amount)
                except RuntimeError as exc:
                    raise RuntimeError(f'{sheet} {day} 第 {row_number} 行 {name} 第 {index} 单：{exc}') from None
                # 教练没开单时会在第一单成交金额填 0（产品/属性/来源全为空），不计入逐单成交表，但保留该行日报参与日合计对账
                if parsed == 0 and not any(is_filled(value) for value in (product, attribute, source)):
                    continue
                key_name = raw_name if raw_name != '未署名' else f'未署名#{row_number}'
                key = (dept, key_name, day, index)
                if key in source_keys:
                    previous_row, previous_slot = source_keys[key]
                    raise RuntimeError(
                        f'{sheet} {day} {name} 第 {index} 单在查询结果第 {previous_row}、{row_number} 行使用同一账号，'
                        f'无法写成两条：{previous_slot!r} / {raw_slot!r}'
                    )
                source_keys[key] = row_number, raw_slot
                daily_sum += parsed
                details.append({'slot': index, 'raw': raw_slot, 'amount': money_string(parsed)})
                product, attribute, source = (
                    text_cell(value) if is_filled(value) else None for value in (product, attribute, source)
                )
                deals.append({
                    'dept': dept, 'staff_name': name, 'staff_raw': raw_name, 'deal_date': day,
                    'slot': index, 'product': product, 'attribute': attribute, 'source': source,
                    'card_type': product if role == 'sales' else None,
                    'amount': money_string(parsed), 'raw': raw_slot,
                })
            try:
                reported = money(row.get(total_column))
            except RuntimeError as exc:
                raise RuntimeError(f'{sheet} {day} 第 {row_number} 行 {name} {total_column}：{exc}') from None
            report = {**location, 'account': mask_phone(raw_name), 'daily_amount': money_string(daily_sum),
                      'reported_amount': money_string(reported), 'summary_column': total_column,
                      'reported_raw': row.get(total_column), 'slots': details}
            reports.append(report)
            if daily_sum != reported:
                anomalies['daily_variance'].append({**report, 'difference': money_string(daily_sum - reported)})

    for (dept, name), raw_accounts in sorted(accounts.items()):
        if len(raw_accounts) > 1:
            anomalies['merged_accounts'].append({
                'dept': dept, 'staff_name': name,
                'accounts': [{'name': mask_phone(raw), 'reports': count} for raw, count in sorted(raw_accounts.items())],
            })
    for (dept, name), forms in KNOWN_ACCOUNT_FORMS.items():
        raw_accounts = accounts[dept, name]
        anomalies['account_checks'].append({
            'dept': dept, 'staff_name': name,
            'accounts': [
                {'name': label, 'reports': sum(count for raw, count in raw_accounts.items()
                                               if unicodedata.normalize('NFKC', raw).startswith(prefix))}
                for label, prefix in forms.items()
            ],
        })
    anomalies['daily_variance'].sort(key=lambda entry: abs(money(entry['difference'])), reverse=True)
    return deals, reports, anomalies


def reconcile(reports, since, until, print_report):
    """覆盖完整验收段时，单独卡住这十天的逐人及部门金额。"""
    locked = since.isoformat() <= CHECK_START and until.isoformat() >= CHECK_END
    requested = (since.isoformat(), until.isoformat())
    baseline_window = (CHECK_START, CHECK_END)
    windows = [requested] if not locked or requested == baseline_window else [requested, baseline_window]

    mismatches = []
    for start, end in windows:
        check_truth = (start, end) == baseline_window
        by_person = defaultdict(list)
        for report in reports:
            if start <= report['date'] <= end:
                by_person[report['dept'], report['staff_name']].append(report)
        if print_report:
            print(f'\n逐人对账 {start} 至 {end}')
            print('部门\t姓名\t逐单合计（元）\t原表日报合计（元）\t基准（元）')
        for dept, *_ in SHEETS:
            expected = EXPECTED[dept]
            actual_names = {name for member_dept, name in by_person if member_dept == dept}
            names = actual_names | (expected.keys() if check_truth else set())
            subtotal = Decimal(0)
            for name in sorted(names):
                entries = by_person[dept, name]
                amount = sum((money(entry['daily_amount']) for entry in entries), Decimal(0))
                reported = sum((money(entry['reported_amount']) for entry in entries), Decimal(0))
                subtotal += amount
                baseline = expected.get(name, 0)
                if print_report:
                    expected_text = baseline if check_truth else '—'
                    print(f'{dept}\t{name}\t{amount:,f}\t{reported:,f}\t{expected_text}')
                if check_truth and amount != baseline:
                    mismatches.append(f'{dept} {name}：基准 {baseline}，实绩 {amount}，差额 {amount - baseline}')
                    for entry in entries:
                        print(json.dumps(entry, ensure_ascii=False), file=sys.stderr)
            if print_report:
                print(f'{dept} 合计\t\t{subtotal:,f}')
            if check_truth and subtotal != sum(expected.values()):
                mismatches.append(f'{dept} 合计：基准 {sum(expected.values())}，实绩 {subtotal}')
            if check_truth and actual_names != expected.keys():
                missing = '、'.join(sorted(expected.keys() - actual_names)) or '无'
                extra = '、'.join(sorted(actual_names - expected.keys())) or '无'
                mismatches.append(f'{dept} 填报名单：缺少 {missing}，多出 {extra}')
    if mismatches:
        raise RuntimeError('验收基准不符，未写库：' + '；'.join(mismatches))


def apply_deals(deals, anomalies, since, until, observed_at, manifest, writer_token):
    if not deals:
        raise RuntimeError('来源为空，保留原数据与待对账状态')
    result = postgrest_request('POST', '/rest/v1/rpc/assessment_replace_deals_v2', payload={
        'p_since': since.isoformat(), 'p_until': until.isoformat(),
        'p_rows': deals, 'p_anomalies': anomalies,
        'p_observed_at': observed_at, 'p_manifest': manifest,
    }, extra_headers={'Authorization': 'Bearer ' + writer_token})
    if result != {'rows': len(deals)}:
        raise RuntimeError('写入回执不可确认，请核对水位后重跑')
    print(f'原子替换 {len(deals)} 条逐单明细并更新同步元信息')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    start = parser.add_mutually_exclusive_group()
    start.add_argument('--since', type=date.fromisoformat, help='起始日期（含），YYYY-MM-DD')
    start.add_argument('--days', type=int, help='相对结束日回溯天数，0 表示仅结束日')
    parser.add_argument('--until', type=date.fromisoformat, help='结束日期（含），默认北京时间今天')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='只读预览（默认）')
    mode.add_argument('--apply', action='store_true', help='校验通过后写入隔离表')
    parser.add_argument('--manifest', type=Path, help='独立核对的逐日部门/员工笔数与金额分 JSON')
    parser.add_argument('--report', action='store_true', help='输出逐人对账和按日明细分布')
    args = parser.parse_args()
    if args.apply and args.manifest is None:
        parser.error('--apply 必须提供独立核对的 --manifest')
    writer_token = os.environ.get('OPERATIONS_DEALS_WRITER_TOKEN', '').strip()
    if args.apply and not writer_token:
        parser.error('--apply 必须配置专用 OPERATIONS_DEALS_WRITER_TOKEN')
    manifest = json.loads(args.manifest.read_text(encoding='utf-8')) if args.manifest else None
    require_sync_configuration()
    configure_reconciliation(os.environ.get('OPERATIONS_RECONCILIATION_CONFIG'))
    observed = datetime.now(ZoneInfo('Asia/Shanghai'))
    today = observed.date()
    until = args.until or today
    if args.days is not None and args.days < 0:
        parser.error('--days 不能为负数')
    since = args.since or (until - timedelta(days=args.days or 0))
    if until > today or (until - since).days > 31:
        parser.error('区间至多 32 天且不可包含未来日期')
    if since > until:
        parser.error('--since 不能晚于 --until')

    staff = postgrest_request('GET', '/rest/v1/staff?select=name,role,active,is_test&limit=1000')
    if not isinstance(staff, list) or not staff or len(staff) >= 1000:
        raise RuntimeError('无法完整读取花名册，未写库')
    roster = {row['name']: row for row in staff}
    if len(roster) != len(staff):
        raise RuntimeError('花名册存在重名，未写库')
    print(f'同步区间 {since} 至 {until}')
    deals, reports, anomalies = collect(since, until, roster)
    reconcile(reports, since, until, args.report)
    if args.report:
        dates = Counter(deal['deal_date'] for deal in deals)
        print('\n按日条数\t' + '  '.join(f'{day} {count}' for day, count in sorted(dates.items())))
        for entry in anomalies['daily_variance']:
            print(json.dumps(entry, ensure_ascii=False))
    print(f'逐单 {len(deals)} 条，空白日报 {anomalies["blank_rows"]} 行，'
          f'合并账号 {len(anomalies["merged_accounts"])} 组，日报差额 {len(anomalies["daily_variance"])} 行')
    for entry in anomalies['merged_accounts'] + anomalies['account_checks']:
        print(json.dumps(entry, ensure_ascii=False))
    if anomalies['unknown_staff']:
        raise RuntimeError('员工花名册校验失败，未写库：'
                           + json.dumps(anomalies['unknown_staff'], ensure_ascii=False))
    if args.apply:
        apply_deals(deals, anomalies, since, until, observed.isoformat(), manifest, writer_token)
    else:
        print('预览完成，未写库')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError, OverflowError) as exc:
        print(f'同步失败：{exc}', file=sys.stderr)
        sys.exit(1)
