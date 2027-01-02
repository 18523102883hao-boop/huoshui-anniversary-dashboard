#!/usr/bin/env python3
"""Extract the approved 2027 execution sheets without reading the old manager basis."""
import argparse
import hashlib
import json
from decimal import Decimal, InvalidOperation
from pathlib import Path

import openpyxl

SOURCE = Path.home() / '.orca/bots/hermes/deliverables/28度开年会议与千元目标-20270102/C 总监与经理五档千元目标对账.xlsx'
SHEETS = {'director': '总监五档', 'manager': '经理执行档'}
DEPARTMENTS = {'会籍': 'sales', '泳训': 'coach', '市场': 'market', '健身单列': 'fitness'}
TIERS = (100, 110, 120, 130, 140)


def extract(path=SOURCE):
    path = Path(path)
    if path.resolve() != SOURCE.resolve():
        raise ValueError('仅允许指定的执行源')
    wb = openpyxl.load_workbook(path, read_only=True, data_only=False)
    cached = openpyxl.load_workbook(path, read_only=True, data_only=True)
    rows = []
    by_key = {}
    try:
        for scope, name in SHEETS.items():
            sheet = wb[name]
            cached_sheet = cached[name]
            for row in range(6, 26):
                department = DEPARTMENTS.get(sheet.cell(row, 1).value)
                tier_value = sheet.cell(row, 2).value
                if not department or not isinstance(tier_value, str) or not tier_value.endswith('%'):
                    raise ValueError(f'{name}!A{row}: 部门或档位无效')
                tier = int(tier_value[:-1])
                if tier not in TIERS:
                    raise ValueError(f'{name}!B{row}: 档位无效')
                yearly = Decimal(0)
                for month in range(1, 13):
                    cell = sheet.cell(row, month + 2)
                    try:
                        value = Decimal(str(cell.value))
                    except InvalidOperation as exc:
                        raise ValueError(f'{name}!{cell.coordinate}: 必须是数值') from exc
                    if not value.is_finite() or value <= 0 or value * 10 != (value * 10).to_integral_value():
                        raise ValueError(f'{name}!{cell.coordinate}: 金额须为正数且精确到千元')
                    key = (scope, department, tier, month)
                    if key in by_key:
                        raise ValueError(f'{name}!{cell.coordinate}: 重复档位')
                    amount = int(value * 10000)
                    by_key[key] = amount
                    yearly += value
                    rows.append({'scope': scope, 'department': department, 'tier': tier, 'month': month, 'amount_yuan': amount})
                if yearly != Decimal(str(sheet.cell(row, 16).value)):
                    raise ValueError(f'{name}!P{row}: 年度锁定值不符')
                if sheet.cell(row, 15).value != f'=ROUND(SUM(C{row}:N{row}),1)' or Decimal(str(cached_sheet.cell(row, 15).value)) != yearly:
                    raise ValueError(f'{name}!O{row}: 年度公式或缓存不符')
                if sheet.cell(row, 17).value != f'=ROUND(O{row}-P{row},1)' or Decimal(str(cached_sheet.cell(row, 17).value)) != Decimal(0):
                    raise ValueError(f'{name}!Q{row}: 年度差额公式或缓存不符')
            for tier_index in range(5):
                row = 26 + tier_index
                monthly_total = Decimal(0)
                for col in range(3, 15):
                    letter = openpyxl.utils.get_column_letter(col)
                    expected_formula = f'=ROUND({letter}{6+tier_index}+{letter}{11+tier_index}+{letter}{16+tier_index},1)'
                    expected = sum(Decimal(str(sheet.cell(r, col).value)) for r in (6+tier_index, 11+tier_index, 16+tier_index))
                    monthly_total += expected
                    if sheet.cell(row, col).value != expected_formula or Decimal(str(cached_sheet.cell(row, col).value)) != expected:
                        raise ValueError(f'{name}!{letter}{row}: 三部合计公式或缓存不符')
                for col in (15, 16, 17):
                    letter = openpyxl.utils.get_column_letter(col)
                    expected_formula = f'=ROUND({letter}{6+tier_index}+{letter}{11+tier_index}+{letter}{16+tier_index},1)'
                    expected_val = sum(Decimal(str(cached_sheet.cell(r, col).value)) for r in (6+tier_index, 11+tier_index, 16+tier_index))
                    if sheet.cell(row, col).value != expected_formula or Decimal(str(cached_sheet.cell(row, col).value)) != expected_val:
                        raise ValueError(f'{name}!{letter}{row}: 三部合计年度公式或缓存不符')
                if monthly_total != Decimal(str(cached_sheet.cell(row, 15).value)) or Decimal(str(cached_sheet.cell(row, 17).value)) != Decimal(0):
                    raise ValueError(f'{name}!O{row}: 三部合计按月之和与年度不符')
    finally:
        wb.close()
        cached.close()
    if len(rows) != 480:
        raise ValueError('目标必须完整包含两级、四部门、五档和十二个月')
    for scope in SHEETS:
        for department in DEPARTMENTS.values():
            for month in range(1, 13):
                amounts = [by_key[scope, department, tier, month] for tier in TIERS]
                if any(amounts[i] > amounts[i + 1] for i in range(len(amounts) - 1)):
                    raise ValueError(f'{scope}/{department}/{month}月: 五档金额未满足单调不减')
    for department in ('sales', 'coach'):
        for month in range(1, 13):
            if by_key['director', department, 140, month] != by_key['manager', department, 130, month]:
                raise ValueError('总监140%与经理130%逐月不一致')
    for tier in TIERS:
        for month in range(1, 13):
            if by_key['director', 'market', tier, month] != by_key['manager', 'market', tier, month]:
                raise ValueError('市场两级目标不一致')
    total = lambda scope, dept, tier, months: sum(by_key[scope, dept, tier, m] for m in months)
    year = range(1, 13)
    if (total('director', 'sales', 140, year), total('director', 'coach', 140, year)) != (3600000, 4520000):
        raise ValueError('会籍或泳训年度目标不符')
    if (total('manager', 'sales', 140, year), total('manager', 'coach', 140, year)) != (3880000, 4870000):
        raise ValueError('经理会籍或泳训冲刺年度目标不符')
    if (total('director', 'market', 140, range(1, 7)), total('director', 'market', 140, range(7, 13))) != (350000, 1050000):
        raise ValueError('市场半年目标不符')
    for scope in SHEETS:
        if total(scope, 'fitness', 140, year) != 300000:
            raise ValueError('健身年度目标不符')
    if not any(by_key['director', 'fitness', 140, m] != by_key['manager', 'fitness', 140, m] for m in year):
        raise ValueError('健身总监与经理逐月权重未体现差异')
    combined = lambda scope, months: sum(total(scope, d, 140, months) for d in ('sales', 'coach', 'market'))
    if (combined('director', year), combined('manager', year), combined('manager', (1, 2))) != (9520000, 10150000, 387000):
        raise ValueError('三部全年或开年目标不符')
    if (combined('director', (1, 2)), combined('director', range(1, 7)), combined('manager', range(1, 7))) != (360000, 3500000, 3744000):
        raise ValueError('三部阶段目标不符')
    return {'year': 2027, 'source_sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'rows': rows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True, help='新建受控 JSON 文件，不覆盖现有文件')
    args = parser.parse_args()
    result = extract()
    with args.output.open('x', encoding='utf-8') as out:
        json.dump(result, out, ensure_ascii=False, separators=(',', ':'))
        out.write('\n')
    args.output.chmod(0o600)
    print(f"验算通过：{len(result['rows'])} 行，输出 {args.output}")


if __name__ == '__main__':
    main()
