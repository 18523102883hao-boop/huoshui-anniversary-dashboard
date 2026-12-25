#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Sales 28 自包含经营事实包刷新脚本。

可与 sync_manager_reports.py、build_sales28_daily_facts.py 一同拷贝到独立目录
（如 /Users/Zhuanz/.local/share/huoshui-sync/）脱离仓库直接运行：
1. 优先从同目录导入 sync_manager_reports 与 build_sales28_daily_facts；
2. 除非 --skip-sync 或 --dry-run，先执行经理日报同步（--days <days> --apply）；
   原有经理日报先写入，私有配置启用时再同步市场部日报；
   若企微同步失败（如 850003 授权过期、超时等），不崩溃退出，而是脱敏记录
   manager_sync_status="failed" 与 manager_sync_error，强制 is_green=false 并继续生成降级事实包；
3. 原子写入（同目录 .tmp + os.replace）latest-daily-facts.{md,json} 或 latest-weekly-facts.{md,json}；
4. 仅在无法写出目标文件时返回非 0；正常完成或同步失败降级写盘成功均返回 0（适配 Orca --precheck）。
"""

import argparse
from datetime import date, datetime
import json
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo

# 确保同目录优先导入，支持脱离仓库独立部署
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import build_sales28_daily_facts as facts_mod  # noqa: E402
import sync_manager_reports as sync_mod  # noqa: E402

SHANGHAI_TZ = ZoneInfo('Asia/Shanghai')
DEFAULT_OUT_DIR = Path('/Users/Zhuanz/.orca/bots/sales-28/memory')
DEFAULT_ENV_FILE = Path.home() / '.orca/bots/hermes/.secrets/task-ingester.env'


def _atomic_write_text(target_path, content):
    """同目录先写 .tmp 再 os.replace 原子替换，异常时清理临时文件。"""
    target = Path(target_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.parent / f'.{target.name}.{os.getpid()}.tmp'
    try:
        tmp_path.write_text(content, encoding='utf-8')
        os.replace(tmp_path, target)
    except BaseException:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def _collect_known_secrets(env_file=None):
    secrets = []
    for mod in (sync_mod, facts_mod):
        file_env = mod.load_env_file(env_file)
        for key in (
            'TASK_INGEST_API_KEY', 'TASK_INGEST_TOKEN',
            'OPERATIONS_SUPABASE_KEY', 'OPERATIONS_MANAGER_REPORTS_WRITER_TOKEN',
            'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_DIRECTOR_TOKEN',
            'OPERATIONS_SUPABASE_DIRECTOR_TOKEN', 'PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN',
        ):
            for source in (os.environ, file_env):
                val = source.get(key)
                if val and len(val) >= 6:
                    secrets.append(val)
    return tuple(dict.fromkeys(secrets))


def _build_sync_summary(plan, receipt):
    """从 run_sync 返回提取脱敏的源级计数/写入回执，供事实包与自动化输出观察。"""
    if not isinstance(plan, dict):
        return None
    legacy = plan.get('legacy') if isinstance(plan.get('legacy'), dict) else plan
    market = plan.get('market') if isinstance(plan.get('market'), dict) else {}
    summary = {
        'legacy_raw_count': legacy.get('raw_count'),
        'legacy_record_count': legacy.get('record_count'),
        'market_raw_count': market.get('raw_count', plan.get('market_raw_count')),
        'market_record_count': market.get('record_count', plan.get('market_record_count')),
        'market_ignored_non_target': market.get('ignored_non_target', plan.get('market_ignored_non_target')),
        'legacy_status': legacy.get('status'),
        'market_status': market.get('status'),
    }
    if isinstance(receipt, dict):
        summary['upserted'] = receipt.get('upserted')
        summary['inserted'] = receipt.get('inserted')
        summary['updated'] = receipt.get('updated')
        sources = receipt.get('sources')
        if isinstance(sources, dict):
            summary['legacy_upserted'] = (sources.get('legacy') or {}).get('upserted')
            summary['market_upserted'] = (sources.get('market') or {}).get('upserted')
            for source in ('legacy', 'market'):
                status = (sources.get(source) or {}).get('status')
                if status:
                    summary[f'{source}_status'] = status
                summary[f'{source}_health_published'] = (sources.get(source) or {}).get('health_published')
    return summary


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('daily', 'weekly'), default='daily', help='刷新模式：daily 或 weekly')
    parser.add_argument('--date', type=date.fromisoformat,
                        default=datetime.now(SHANGHAI_TZ).date(),
                        help='基准自然日 YYYY-MM-DD（默认上海今天）')
    parser.add_argument('--days', type=int, default=14, help='经理日报回溯同步天数（默认 14）')
    parser.add_argument('--out-dir', type=Path, default=DEFAULT_OUT_DIR,
                        help='输出目录（默认 /Users/Zhuanz/.orca/bots/sales-28/memory）')
    parser.add_argument('--env-file', type=Path, default=DEFAULT_ENV_FILE,
                        help='本地凭据 env 文件路径（默认 ~/.orca/bots/hermes/.secrets/task-ingester.env）')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--skip-market', action='store_true', help='仅同步原有经理日报源')
    source.add_argument('--market-only', action='store_true', help='仅同步或重试市场日报源')
    parser.add_argument('--skip-sync', action='store_true', help='跳过第 1 步经理日报同步')
    parser.add_argument('--dry-run', action='store_true', help='仅预览不执行同步写库且不写入目标目录')
    return parser


def run_refresh(
    *,
    mode='daily',
    as_of_date=None,
    days=14,
    out_dir=DEFAULT_OUT_DIR,
    env_file=DEFAULT_ENV_FILE,
    skip_sync=False,
    skip_market=False,
    market_only=False,
    dry_run=False,
):
    effective_date = as_of_date or datetime.now(SHANGHAI_TZ).date()
    secrets = _collect_known_secrets(env_file=env_file)

    # 第 1 步：分源同步经理日报，保留已完成源的回执。
    manager_sync_status = 'skipped' if skip_sync else ('dry_run' if dry_run else 'ok')
    manager_sync_error = None
    manager_sync_summary = None
    if not skip_sync and not dry_run:
        try:
            sync_result = sync_mod.run_sync(
                days=days,
                until_date=effective_date,
                apply=True,
                env_file=env_file,
                skip_market=skip_market,
                market_only=market_only,
            )
            if isinstance(sync_result, tuple) and len(sync_result) == 2:
                sync_plan, sync_receipt = sync_result
            else:
                sync_plan, sync_receipt = sync_result, None
            manager_sync_summary = _build_sync_summary(sync_plan, sync_receipt)
            failures = [f'{key}={manager_sync_summary.get(key)}'
                        for key in ('legacy_status', 'market_status')
                        if (str((manager_sync_summary or {}).get(key)).startswith('failed_')
                            or (manager_sync_summary or {}).get(key) == 'not_configured')]
            failures.extend(f'{key}=状态回执写入失败' for key in ('legacy', 'market')
                            if (manager_sync_summary or {}).get(f'{key}_health_published') is False)
            if failures:
                manager_sync_status = 'failed'
                manager_sync_error = '分源同步失败：' + '，'.join(failures)
        except Exception as exc:  # noqa: BLE001 - 需捕获任意企微/网络故障以生成降级告警包
            manager_sync_status = 'failed'
            manager_sync_error = facts_mod.redact_secrets(
                f'{type(exc).__name__}: {exc}', secrets
            )[:300]

    # 第 2 步：拉取数据并构建事实包（即使上游部分失败也不丢降级告警写盘）
    try:
        bundle = facts_mod.fetch_live_bundle(effective_date, env_file=env_file)
    except Exception as exc:  # noqa: BLE001
        bundle = {
            'staff': [],
            'wecom_deals': [],
            'worklogs': [],
            'targets': [],
            'settings': [],
            'wecom_sync_meta': [],
            'report_deals': None,
            'report_deals_source': 'unavailable',
            'report_pending_days': [],
            'manager_reports': None,
            'manager_reports_source': 'unavailable',
            'manager_reports_meta': {},
            'tasks_payload': None,
            'tasks_source': 'unavailable',
            'source_errors': [facts_mod.redact_secrets(f'数据拉取失败：{type(exc).__name__}', secrets)],
            '_secrets': secrets,
        }

    bundle['_secrets'] = tuple(dict.fromkeys(list(bundle.get('_secrets') or ()) + list(secrets)))
    facts = facts_mod.build_daily_facts(
        bundle,
        effective_date,
        mode=mode,
        manager_sync_status=manager_sync_status,
        manager_sync_error=manager_sync_error,
    )
    if manager_sync_summary is not None:
        facts['manager_sync_summary'] = manager_sync_summary
    md_text = facts_mod.redact_secrets(facts_mod.render_markdown(facts), secrets)
    json_text = facts_mod.redact_secrets(json.dumps(facts, ensure_ascii=False, indent=2) + '\n', secrets)

    stem = f'latest-{mode}-facts'
    json_target = Path(out_dir) / f'{stem}.json'
    md_target = Path(out_dir) / f'{stem}.md'
    if not dry_run:
        _atomic_write_text(json_target, json_text)
        _atomic_write_text(md_target, md_text)

    return facts, json_target, md_target


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.days < 0:
        parser.error('--days 不能为负数')
    secrets = _collect_known_secrets(env_file=args.env_file)
    try:
        facts, json_target, md_target = run_refresh(
            mode=args.mode,
            as_of_date=args.date,
            days=args.days,
            out_dir=args.out_dir,
            env_file=args.env_file,
            skip_sync=args.skip_sync,
            skip_market=args.skip_market,
            market_only=args.market_only,
            dry_run=args.dry_run,
        )
    except OSError as exc:
        print(facts_mod.redact_secrets(f'刷新写盘失败：{type(exc).__name__}: {exc}', secrets), file=sys.stderr)
        return 1

    summary = (
        f'Sales 28 刷新完成：mode={facts["mode"]} date={facts["as_of_date"]} '
        f'generated_at={facts["generated_at"]} '
        f'manager_sync_status={facts["manager_sync_status"]} '
        f'overall_status={facts["overall_status"]} is_green={facts["is_green"]}'
    )
    print(facts_mod.redact_secrets(summary, secrets))
    sync_summary = facts.get('manager_sync_summary')
    if isinstance(sync_summary, dict):
        receipt_text = (
            f'；写入回执 upserted={sync_summary.get("upserted")}'
            f'（原有源 {sync_summary.get("legacy_upserted")}, 市场部源 {sync_summary.get("market_upserted")}）'
            if sync_summary.get('upserted') is not None else ''
        )
        print(facts_mod.redact_secrets(
            f'经理日报同步汇总：原有源 读取 {sync_summary.get("legacy_raw_count")} 行/归一化 {sync_summary.get("legacy_record_count")} 条；'
            f'市场部源 读取 {sync_summary.get("market_raw_count")} 行/归一化 {sync_summary.get("market_record_count")} 条/'
            f'忽略非目标 {sync_summary.get("market_ignored_non_target")} 行{receipt_text}',
            secrets,
        ))
    if args.dry_run:
        print('（dry-run 模式，未执行写库且未写入目标目录）')
    else:
        print(f'JSON: {json_target}')
        print(f'MD:   {md_target}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
