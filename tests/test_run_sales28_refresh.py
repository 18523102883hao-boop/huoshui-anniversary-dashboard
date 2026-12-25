#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run_sales28_refresh.py 离线单元测试（含独立目录拷贝运行、降级告警、原子写入与零泄露）。"""

from datetime import date
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / 'scripts'))
sys.path.insert(0, str(REPO_ROOT / 'tests'))

import run_sales28_refresh as refresh_mod  # noqa: E402
from test_build_sales28_daily_facts import base_fixture  # noqa: E402


class TestRunSales28Refresh(unittest.TestCase):
    def _write_mock_env(self, tmp_dir):
        env_path = Path(tmp_dir) / 'task-ingester.env'
        env_path.write_text(
            'TASK_INGEST_BASE=https://mock.supabase.co\n'
            'TASK_INGEST_API_KEY=super_secret_api_key_998877\n'
            'TASK_INGEST_TOKEN=super_secret_bearer_token_445566\n',
            encoding='utf-8',
        )
        return env_path

    def test_normal_daily_and_weekly_atomic_write_no_tmp(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = self._write_mock_env(tmp)
            out_dir = Path(tmp) / 'memory'
            bundle = base_fixture()

            with (
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(refresh_mod.sync_mod, 'run_sync', return_value=({'record_count': 2}, {'upserted': 2})),
                mock.patch.object(refresh_mod.facts_mod, 'fetch_live_bundle', return_value=bundle),
                mock.patch('sys.stdout', io.StringIO()) as out_buf,
                mock.patch('sys.stderr', io.StringIO()) as err_buf,
            ):
                rc_daily = refresh_mod.main([
                    '--mode', 'daily', '--date', '2026-12-21', '--days', '14',
                    '--out-dir', str(out_dir), '--env-file', str(env_path),
                ])
                rc_weekly = refresh_mod.main([
                    '--mode', 'weekly', '--date', '2026-12-21', '--days', '14',
                    '--out-dir', str(out_dir), '--env-file', str(env_path),
                ])

            self.assertEqual(rc_daily, 0)
            self.assertEqual(rc_weekly, 0)
            self.assertEqual(list(out_dir.glob('*.tmp')), [])

            daily_json = json.loads((out_dir / 'latest-daily-facts.json').read_text(encoding='utf-8'))
            weekly_json = json.loads((out_dir / 'latest-weekly-facts.json').read_text(encoding='utf-8'))
            self.assertEqual(daily_json['manager_sync_status'], 'ok')
            self.assertIn('generated_at', daily_json)
            self.assertIn('weekly_review', weekly_json['sections'])

            combined = (
                out_buf.getvalue()
                + err_buf.getvalue()
                + (out_dir / 'latest-daily-facts.json').read_text(encoding='utf-8')
                + (out_dir / 'latest-daily-facts.md').read_text(encoding='utf-8')
                + (out_dir / 'latest-weekly-facts.json').read_text(encoding='utf-8')
                + (out_dir / 'latest-weekly-facts.md').read_text(encoding='utf-8')
            )
            self.assertNotIn('super_secret_api_key_998877', combined)
            self.assertNotIn('super_secret_bearer_token_445566', combined)

    def test_sync_failure_degrades_gracefully_exit_zero_and_redacts_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = self._write_mock_env(tmp)
            out_dir = Path(tmp) / 'memory'
            bundle = base_fixture()

            def fail_sync(**_kwargs):
                raise RuntimeError('errcode=850003 token=super_secret_bearer_token_445566 phone=13900001122')

            with (
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(refresh_mod.sync_mod, 'run_sync', side_effect=fail_sync),
                mock.patch.object(refresh_mod.facts_mod, 'fetch_live_bundle', return_value=bundle),
                mock.patch('sys.stdout', io.StringIO()) as out_buf,
                mock.patch('sys.stderr', io.StringIO()) as err_buf,
            ):
                rc = refresh_mod.main([
                    '--mode', 'daily', '--date', '2026-12-21',
                    '--out-dir', str(out_dir), '--env-file', str(env_path),
                ])

            self.assertEqual(rc, 0, '同步失败降级写盘成功后仍应返回 0 以便唤醒告警')
            data = json.loads((out_dir / 'latest-daily-facts.json').read_text(encoding='utf-8'))
            md = (out_dir / 'latest-daily-facts.md').read_text(encoding='utf-8')
            self.assertEqual(data['manager_sync_status'], 'failed')
            self.assertFalse(data['is_green'])
            self.assertIn('850003', data['manager_sync_error'])
            self.assertIn('failed', md)
            self.assertIn('[REDACTED]', data['manager_sync_error'])
            self.assertIn('[手机号]', data['manager_sync_error'])

            all_text = out_buf.getvalue() + err_buf.getvalue() + md + json.dumps(data, ensure_ascii=False)
            self.assertNotIn('super_secret_bearer_token_445566', all_text)
            self.assertNotIn('super_secret_api_key_998877', all_text)
            self.assertNotIn('13900001122', all_text)

    def test_partial_source_receipt_degrades_facts_and_skip_market_passes_through(self):
        result = (
            {'legacy': {'status': 'live'}, 'market': {'status': 'failed_write'}},
            {'upserted': 1, 'sources': {
                'legacy': {'status': 'applied', 'upserted': 1},
                'market': {'status': 'failed_write', 'upserted': 0},
            }},
        )
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.object(refresh_mod.sync_mod, 'run_sync', return_value=result) as sync,
            mock.patch.object(refresh_mod.facts_mod, 'fetch_live_bundle', return_value=base_fixture()),
        ):
            # The fake returns the previous partial result so we can verify that it survives the entry point.
            facts, _, _ = refresh_mod.run_refresh(
                as_of_date=date(2026, 12, 21), out_dir=tmp, skip_market=True
            )
        self.assertTrue(sync.call_args.kwargs['skip_market'])
        self.assertEqual(facts['manager_sync_status'], 'failed')
        self.assertFalse(facts['is_green'])
        self.assertEqual(facts['manager_sync_summary']['legacy_upserted'], 1)
        self.assertEqual(facts['manager_sync_summary']['market_status'], 'failed_write')

    def test_dry_run_writes_nothing_and_write_failure_returns_nonzero(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = self._write_mock_env(tmp)
            out_dir = Path(tmp) / 'memory'
            with (
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(refresh_mod.sync_mod, 'run_sync') as mock_sync,
                mock.patch.object(refresh_mod.facts_mod, 'fetch_live_bundle', return_value=base_fixture()),
                mock.patch('sys.stdout', io.StringIO()),
            ):
                rc = refresh_mod.main([
                    '--mode', 'daily', '--date', '2026-12-21', '--dry-run',
                    '--out-dir', str(out_dir), '--env-file', str(env_path),
                ])
            self.assertEqual(rc, 0)
            mock_sync.assert_not_called()
            self.assertFalse(out_dir.exists())

            with (
                mock.patch.dict(os.environ, {}, clear=True),
                mock.patch.object(refresh_mod.facts_mod, 'fetch_live_bundle', return_value=base_fixture()),
                mock.patch.object(refresh_mod, '_atomic_write_text', side_effect=OSError('disk full')),
                mock.patch('sys.stderr', io.StringIO()),
            ):
                rc_fail = refresh_mod.main([
                    '--mode', 'daily', '--date', '2026-12-21', '--skip-sync',
                    '--out-dir', str(out_dir), '--env-file', str(env_path),
                ])
            self.assertNotEqual(rc_fail, 0)

    def test_standalone_copy_runs_outside_repo(self):
        """验证仅拷贝 3 个 .py 文件到独立目录即可脱离 worktree 正常导入执行。"""
        with tempfile.TemporaryDirectory() as tmp:
            for name in ('sync_manager_reports.py', 'build_sales28_daily_facts.py', 'run_sales28_refresh.py'):
                shutil.copy2(REPO_ROOT / 'scripts' / name, Path(tmp) / name)
            proc = subprocess.run(
                [sys.executable, str(Path(tmp) / 'run_sales28_refresh.py'), '--help'],
                capture_output=True, text=True, timeout=15,
            )
            self.assertEqual(proc.returncode, 0)
            self.assertIn('--mode', proc.stdout)
            self.assertIn('--skip-sync', proc.stdout)


if __name__ == '__main__':
    unittest.main()
