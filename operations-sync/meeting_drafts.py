#!/usr/bin/env python3
"""Turn an explicitly supplied meeting export into draft tasks."""
import argparse
from datetime import date
import json
import os
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

def required(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError('会议导出缺少必填字段或字段过长')
    return value.strip()

def drafts(source):
    note = required(source.get('sourceNoteId'), 120)
    title = required(source.get('sourceTitle'), 200)
    kind = source.get('sourceType')
    if kind not in ('getnote', 'local_whisper'):
        raise ValueError('会议来源无效')
    items = source.get('items')
    if not isinstance(items, list) or not 1 <= len(items) <= 100:
        raise ValueError('会议导出应包含 1–100 项')
    output = []
    seen = set()
    for item in items:
        identity = required(item.get('id'), 120)
        if identity in seen:
            raise ValueError('会议任务 ID 重复')
        seen.add(identity)
        visibility = item.get('visibility')
        if visibility not in ('team', 'director_only'):
            raise ValueError('会议任务必须明确可见范围')
        due_date = item.get('dueDate')
        if due_date:
            due_date = date.fromisoformat(due_date).isoformat()
        output.append({
            'title': required(item.get('title'), 160),
            'detail': str(item.get('detail') or '')[:1000],
            'assigneeHint': str(item.get('assigneeHint') or '')[:80] if visibility == 'team' else '',
            'visibility': visibility, 'dueDate': due_date,
            'sourceType': kind, 'sourceNoteId': note, 'sourceTitle': title,
            'dedupeKey': json.dumps([kind, note, identity], ensure_ascii=False, separators=(',', ':')),
        })
    return output

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        items = drafts(json.loads(args.input.read_text(encoding='utf-8')))
        if not args.apply:
            print(json.dumps({'mode': 'preview', 'drafts': len(items)}, ensure_ascii=False))
            return
        if os.environ.get('OPERATIONS_MEETING_ENABLED') != 'yes':
            raise ValueError('会议写入尚未授权')
        base = os.environ.get('OPERATIONS_SUPABASE_URL', '').rstrip('/')
        api_key = os.environ.get('OPERATIONS_SUPABASE_KEY')
        token = os.environ.get('OPERATIONS_MEETING_TOKEN')
        target = urlsplit(base)
        if (target.scheme != 'https' and (target.scheme != 'http' or target.hostname != '127.0.0.1')
                or target.username or target.password or target.path or target.query or target.fragment
                or not api_key or not token):
            raise ValueError('会议草稿数据库连接无效')
        request = Request(base + '/rest/v1/rpc/assessment_ingest_task_draft',
                          data=json.dumps({'p_items': items}, ensure_ascii=False).encode(),
                          headers={'Content-Type': 'application/json', 'apikey': api_key,
                                   'Authorization': 'Bearer ' + token}, method='POST')
        with urlopen(request, timeout=60) as response:
            receipt = json.load(response)
        if receipt.get('insertedCount', 0) + receipt.get('skippedCount', 0) != len(items):
            raise ValueError('会议草稿回执不可确认')
        print(json.dumps(receipt))
    except (ValueError, TypeError, AttributeError, OSError) as error:
        parser.exit(1, f'会议导入失败 ({type(error).__name__})\n')

if __name__ == '__main__':
    main()
