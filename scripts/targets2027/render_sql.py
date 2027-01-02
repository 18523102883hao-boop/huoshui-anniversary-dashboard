#!/usr/bin/env python3
"""Prepare, but never execute, a transaction from the approved workbook."""
import argparse
import json
from pathlib import Path
from extract import extract


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--commit', action='store_true', help='生成 COMMIT 脚本；默认生成 ROLLBACK 预演脚本')
    args = parser.parse_args()
    source = extract()
    payload = json.dumps(source['rows'], ensure_ascii=True, separators=(',', ':'))
    assert "'" not in payload
    sql = (
        '-- 仅限确认数据库、备份和迁移后，由授权数据库操作者执行。\n'
        'BEGIN;\n'
        f"SELECT assessment_private.apply_department_targets_2027('{source['source_sha256']}', '{payload}'::jsonb) AS import_id;\n"
        + ('COMMIT;\n' if args.commit else 'ROLLBACK;\n')
    )
    with args.output.open('x', encoding='utf-8') as out:
        out.write(sql)
    args.output.chmod(0o600)
    print(f"已生成{'提交' if args.commit else '回滚预演'}脚本：{args.output}")


if __name__ == '__main__':
    main()
