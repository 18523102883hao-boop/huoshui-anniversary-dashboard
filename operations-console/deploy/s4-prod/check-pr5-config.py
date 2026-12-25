#!/usr/bin/env python3
"""PR5 旧配置接续检查。仅解析指定文件，输出检查名称和结果。"""
import argparse
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE / 'local/huoshui-sync'), str(HERE.parents[2] / 'scripts')]
from sync_manager_reports import DEFAULT_MANAGER_MAP, parse_env_text  # noqa: E402


def config(path):
    return parse_env_text(path.read_text(encoding='utf-8'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('bff', 'douyin', 'ai-bridge', 'sync'):
        parser.add_argument('--' + name, required=True, type=Path)
    parser.add_argument('--previous-bff', required=True, type=Path)
    opts = parser.parse_args()
    try:
        bff, douyin, ai, sync, previous = map(config, (opts.bff, opts.douyin, opts.ai_bridge, opts.sync, opts.previous_bff))
    except (OSError, UnicodeError):
        print('配置文件不可读', file=sys.stderr)
        return 1

    def mappings(module):
        result = {}
        for entry in module.get('DOUYIN_ACCOUNT_MAP', '').split(','):
            parts = re.split(r'[=:]', entry, maxsplit=1)
            if len(parts) == 2:
                phone, slot = parts
                result[re.sub(r'[^0-9]', '', phone)] = slot.strip().lower()
        return result

    def valid_url(value, scheme, loopback=False):
        try:
            url = urlsplit(value)
            port = url.port
            return ((port is None or port > 0) and url.scheme == scheme and bool(url.hostname) and not url.username and not url.password
                    and not url.query and not url.fragment
                    and (not loopback or (url.hostname in ('127.0.0.1', '::1') and url.path in ('', '/'))))
        except ValueError:
            return False

    allowed = {part.strip() for part in douyin.get('DOUYIN_ALLOWED_SLOTS', '').split(',') if part.strip()}
    old_map, new_map = mappings(previous), mappings(bff)
    match = all(new_map.get(actor) == slot for actor, slot in old_map.items())
    token = bff.get('MARKETING_AI_BRIDGE_TOKEN', '')
    try:
        # Use the named file only. Inherited environment cannot make a missing setting pass.
        raw = json.loads(sync.get('MARKET_REPORT_MAP_JSON', '{}'))
        market_ready = bool(sync.get('WECOM_MARKET_REPORT_DOC_ID', '').strip() and isinstance(raw, dict) and raw
                            and not set(raw) & set(DEFAULT_MANAGER_MAP)
                            and all(key and isinstance(item, dict) and str(item.get('manager_name', '')).strip()
                                    and item.get('dept') == '市场部' for key, item in raw.items()))
    except (TypeError, ValueError):
        market_ready = False
    checks = {
        'douyin_slots': bool(old_map and new_map and match and allowed and set(new_map.values()) <= allowed
                            and douyin.get('DOUYIN_DEFAULT_SLOT') in allowed
                            and valid_url(bff.get('DOUYIN_BRIDGE_URL', ''), 'http', loopback=True)
                            and all(re.fullmatch(r'[a-z0-9][a-z0-9_-]{1,31}', slot) for slot in allowed)),
        'market_reports': market_ready,
        'marketing_ai': (bff.get('MARKETING_AI_EGRESS_APPROVED') == ai.get('MARKETING_AI_EGRESS_APPROVED') == 'true'
                         and bool(token) and token == ai.get('MARKETING_AI_BRIDGE_TOKEN')
                         and valid_url(bff.get('MARKETING_AI_BRIDGE_URL', ''), 'http', loopback=True)
                         and valid_url(ai.get('MARKETING_AI_UPSTREAM_URL', ''), 'https')),
    }
    for name, ok in checks.items():
        print(f'{name}={"ok" if ok else "blocked"}')
    return 0 if all(checks.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
