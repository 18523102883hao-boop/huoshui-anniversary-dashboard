#!/usr/bin/env python3
"""PR5 旧配置接续检查。仅解析指定文件，输出检查名称和结果。"""
import argparse
import json
import os
from pathlib import Path
import subprocess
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

    def valid_url(value, scheme, loopback=False):
        try:
            url = urlsplit(value)
            port = url.port
            return ((port is None or port > 0) and url.scheme == scheme and bool(url.hostname) and not url.username and not url.password
                    and not url.query and not url.fragment
                    and (not loopback or (url.hostname in ('127.0.0.1', '::1') and url.path in ('', '/'))))
        except ValueError:
            return False

    parser_dir = HERE / 'local/douyin-config'
    if not parser_dir.is_dir():
        parser_dir = HERE.parents[1] / 'src'
    try:
        parsed = subprocess.run(
            ['node', '--input-type=module', '-e', """
                import { readFileSync } from 'node:fs';
                import { inspectDouyinAccountMap, SLOT_PATTERN } from './douyin-core.mjs';
                const { previous, candidate, slots, defaultSlot } = JSON.parse(readFileSync(0, 'utf8'));
                const old = inspectDouyinAccountMap(previous);
                const next = inspectDouyinAccountMap(candidate);
                const allowed = new Set(slots.split(',').map(value => value.trim()).filter(Boolean));
                const ok = old.entries.size > 0 && next.entries.size > 0
                    && !old.invalid && !next.invalid && !old.conflicts && !next.conflicts
                    && [...old.entries].every(([phone, slot]) => next.entries.get(phone) === slot)
                    && [...next.entries.values()].every(slot => allowed.has(slot))
                    && [...allowed].every(slot => SLOT_PATTERN.test(slot))
                    && allowed.has(defaultSlot);
                process.exitCode = ok ? 0 : 1;
            """],
            cwd=parser_dir, env={"PATH": os.environ.get("PATH", os.defpath)}, input=json.dumps({
                'previous': previous.get('DOUYIN_ACCOUNT_MAP', ''),
                'candidate': bff.get('DOUYIN_ACCOUNT_MAP', ''),
                'slots': douyin.get('DOUYIN_ALLOWED_SLOTS', ''),
                'defaultSlot': douyin.get('DOUYIN_DEFAULT_SLOT', ''),
            }), text=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5,
        )
        mapping_ready = parsed.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        mapping_ready = False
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
        'douyin_slots': mapping_ready and valid_url(bff.get('DOUYIN_BRIDGE_URL', ''), 'http', loopback=True),
        'market_reports': market_ready,
        'marketing_ai': (bff.get('MARKETING_AI_DISABLED') != 'true' and ai.get('MARKETING_AI_DISABLED') != 'true'
                         and token == ai.get('MARKETING_AI_BRIDGE_TOKEN', '')
                         and valid_url(bff.get('MARKETING_AI_BRIDGE_URL', ''), 'http', loopback=True)
                         and (not ai.get('MARKETING_AI_UPSTREAM_URL') or valid_url(ai['MARKETING_AI_UPSTREAM_URL'], 'https'))),
    }
    for name, ok in checks.items():
        print(f'{name}={"ok" if ok else "blocked"}')
    return 0 if all(checks.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
