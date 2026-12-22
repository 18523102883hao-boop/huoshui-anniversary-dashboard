#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Sales 28 晨报/周报自动化自包含入口：先刷新事实包，再尽力写入经营中枢受限简报。

- 保留既有 Orca 自动化聊天输出（不新建调度器、不重复自动化）：
  现有「周二至周日 08:30 每日作战简报」与「周一 09:00 每周经营复盘」的 precheck 调用本脚本；
- 第 1 步完全复用 run_sales28_refresh.py（经理日报同步 + 确定性事实包写盘）；
- 第 2 步如已配置 ADVISOR_BRIDGE_HMAC_SECRET / ADVISOR_BRIDGE_BASE，则调用
  scripts/advisor-bridge.mjs --ingest-brief <facts.json> --kind morning|weekly --automation-id <既有ID>；
  密钥只经受控环境/受控 env 文件传入子进程，不经命令行参数、不打印；
- 第 2 步为 best-effort：未配置/网络失败/校验拒绝时只记录脱敏状态且仍返回 0，绝不阻断既有聊天简报；
- 幂等：写入以 run_key = sales28:<kind>:<as_of_date> 去重，重复执行不会双建。
"""

import argparse
from datetime import date, datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from zoneinfo import ZoneInfo

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import build_sales28_daily_facts as facts_mod  # noqa: E402
import run_sales28_refresh as refresh_mod  # noqa: E402

SHANGHAI_TZ = ZoneInfo('Asia/Shanghai')
DEFAULT_OUT_DIR = refresh_mod.DEFAULT_OUT_DIR
DEFAULT_ENV_FILE = refresh_mod.DEFAULT_ENV_FILE
DEFAULT_ADVISOR_ENV = Path.home() / '.config/sales28-advisor/advisor.env'
DEFAULT_BRIDGE_SCRIPT = Path.home() / '.local/share/sales28-advisor/scripts/advisor-bridge.mjs'
DEFAULT_BRIDGE_BASE = 'https://www.cqbuddy.com/assessment'
AUTOMATION_IDS = {
    'morning': '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94',
    'weekly': '943aac4e-128c-4639-8ae7-c82fb82eaa72',
}
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
PHONE_RE = re.compile(r'(?<!\d)1[3-9]\d{9}(?!\d)')


def parse_env_file(path):
    """读取简单 KEY=VALUE env 文件；不存在/不可读返回空字典；调用方严禁打印值。"""
    target = Path(path).expanduser()
    if not target.is_file():
        return {}
    try:
        text = target.read_text(encoding='utf-8')
    except OSError:
        return {}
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
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        if key:
            parsed[key] = val
    return parsed


def redact(text, secrets=()):
    out = '' if text is None else str(text)
    for secret in secrets:
        if secret and isinstance(secret, str) and len(secret) >= 6:
            out = out.replace(secret, '[REDACTED]')
    out = PHONE_RE.sub('[手机号]', out)
    out = re.sub(r'(?i)(bearer\s+)[A-Za-z0-9._\-]{8,}', r'\1[REDACTED]', out)
    out = re.sub(r'(?i)(eyJ[A-Za-z0-9._\-]{20,})', '[REDACTED]', out)
    return out


def resolve_advisor_config(env_file=None, environ=None):
    """从进程环境 + 受控 env 文件解析顾问桥配置；值绝不写入日志。"""
    src_env = os.environ if environ is None else environ
    file_env = parse_env_file(env_file or DEFAULT_ADVISOR_ENV)

    def pick(key, default=''):
        val = src_env.get(key)
        if val:
            return str(val).strip()
        val = file_env.get(key)
        if val:
            return str(val).strip()
        return default

    base = pick('ADVISOR_BRIDGE_BASE', DEFAULT_BRIDGE_BASE).rstrip('/')
    secret = pick('ADVISOR_BRIDGE_HMAC_SECRET', '')
    bridge_script = Path(pick('ADVISOR_BRIDGE_SCRIPT', str(DEFAULT_BRIDGE_SCRIPT))).expanduser()
    node_bin = pick('ADVISOR_BRIDGE_NODE', '') or os.environ.get('NODE_BIN', '') or shutil.which('node') or ''
    if not node_bin:
        candidate = Path.home() / '.local/bin/node'
        node_bin = str(candidate) if candidate.is_file() else 'node'
    return {
        'base': base,
        'secret': secret,
        'bridge_script': bridge_script,
        'node_bin': node_bin,
        'configured': bool(base and secret and bridge_script.is_file()),
    }


def run_ingest(*, kind, facts_json, automation_id, config, timeout=30, runner=subprocess.run, environ=None):
    """调用 advisor-bridge --ingest-brief；返回脱敏状态字典，不抛出（由上层决定）。"""
    result = {'status': 'skipped', 'detail': ''}
    if not config.get('configured'):
        missing = []
        if not config.get('base'):
            missing.append('ADVISOR_BRIDGE_BASE')
        if not config.get('secret'):
            missing.append('ADVISOR_BRIDGE_HMAC_SECRET')
        if not Path(config.get('bridge_script', '')).is_file():
            missing.append('advisor-bridge.mjs')
        result.update(status='skipped_not_configured', detail='缺少 ' + ','.join(missing))
        return result, ()
    secrets = (config.get('secret'),)
    child_env = dict(os.environ if environ is None else environ)
    child_env['ADVISOR_BRIDGE_HMAC_SECRET'] = config['secret']
    cmd = [
        config['node_bin'], str(config['bridge_script']),
        '--base', config['base'],
        '--ingest-brief', str(facts_json),
        '--kind', kind,
        '--automation-id', automation_id,
    ]
    try:
        proc = runner(cmd, capture_output=True, text=True, timeout=timeout, env=child_env)
    except subprocess.TimeoutExpired:
        result.update(status='failed', detail='advisor brief ingest 超时')
        return result, secrets
    except OSError as exc:
        result.update(status='failed', detail=redact(f'advisor bridge 启动失败：{type(exc).__name__}', secrets))
        return result, secrets
    stdout = (proc.stdout or '').strip()
    stderr = (proc.stderr or '').strip()
    if proc.returncode == 0:
        detail = ''
        try:
            data = json.loads(stdout.splitlines()[-1]) if stdout else {}
            if isinstance(data, dict):
                detail = 'duplicate=' + str(bool(data.get('duplicate'))) if 'duplicate' in data else ''
        except (ValueError, IndexError):
            detail = ''
        result.update(status='ingested', detail=detail)
        return result, secrets
    err = redact((stderr or stdout or f'exit={proc.returncode}')[:240], secrets)
    result.update(status='failed', detail=err)
    return result, secrets


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('daily', 'weekly'), default='daily')
    parser.add_argument('--date', type=date.fromisoformat, default=datetime.now(SHANGHAI_TZ).date())
    parser.add_argument('--days', type=int, default=14)
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument('--env-file', type=Path, default=DEFAULT_ENV_FILE)
    parser.add_argument('--advisor-env-file', type=Path, default=DEFAULT_ADVISOR_ENV)
    parser.add_argument('--bridge-script', type=Path, default=DEFAULT_BRIDGE_SCRIPT)
    parser.add_argument('--skip-sync', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--no-ingest', action='store_true', help='仅刷新事实包，不写入经营中枢简报')
    parser.add_argument('--strict-ingest', action='store_true', help='仅在显式要求时把 ingest 失败视为非零退出')
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.days < 0:
        print('--days 不能为负数', file=sys.stderr)
        return 2
    if args.dry_run and args.strict_ingest:
        print('--dry-run 与 --strict-ingest 不能同时使用', file=sys.stderr)
        return 2
    secrets = refresh_mod._collect_known_secrets(env_file=args.env_file)
    try:
        facts, json_target, md_target = refresh_mod.run_refresh(
            mode=args.mode,
            as_of_date=args.date,
            days=args.days,
            out_dir=args.out_dir,
            env_file=args.env_file,
            skip_sync=args.skip_sync,
            dry_run=args.dry_run,
        )
    except OSError as exc:
        print(facts_mod.redact_secrets(f'刷新写盘失败：{type(exc).__name__}', secrets), file=sys.stderr)
        return 1

    summary = (
        f'Sales 28 刷新完成：mode={facts["mode"]} date={facts["as_of_date"]} '
        f'generated_at={facts["generated_at"]} '
        f'manager_sync_status={facts["manager_sync_status"]} '
        f'overall_status={facts["overall_status"]} is_green={facts["is_green"]}'
    )
    print(facts_mod.redact_secrets(summary, secrets))
    if args.dry_run:
        print('（dry-run 模式，未执行写库、未写入目标目录、未写入顾问简报）')
        return 0

    kind = 'weekly' if args.mode == 'weekly' else 'morning'
    automation_id = AUTOMATION_IDS[kind]
    ingest_result = {'status': 'skipped', 'detail': ''}
    if args.no_ingest:
        ingest_result.update(status='skipped_no_ingest', detail='--no-ingest')
    else:
        config = resolve_advisor_config(env_file=args.advisor_env_file)
        config['bridge_script'] = args.bridge_script
        config['configured'] = bool(config.get('base') and config.get('secret') and Path(config['bridge_script']).is_file())
        ingest_result, ingest_secrets = run_ingest(
            kind=kind, facts_json=json_target, automation_id=automation_id, config=config
        )
        secrets = tuple(dict.fromkeys(list(secrets) + list(ingest_secrets)))
    print('advisor_brief_ingest=' + redact(ingest_result['status'] + ((' ' + ingest_result['detail']) if ingest_result['detail'] else ''), secrets))
    print(f'JSON: {json_target}')
    print(f'MD:   {md_target}')
    if args.strict_ingest and ingest_result['status'] not in ('ingested',):
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
