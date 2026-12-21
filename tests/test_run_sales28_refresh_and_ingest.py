#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run_sales28_refresh_and_ingest.py 离线单元测试：最小权限桥配置、best-effort 写入与既有自动化接入。"""

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / 'scripts'))
sys.path.insert(0, str(REPO_ROOT / 'tests'))

import run_sales28_refresh_and_ingest as mod  # noqa: E402
from test_build_sales28_daily_facts import base_fixture  # noqa: E402


class TestRefreshAndIngest(unittest.TestCase):
    def test_missing_secret_skips_without_failing(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Path(tmp) / 'advisor-bridge.mjs'
            bridge.write_text('// stub\n', encoding='utf-8')
            env_file = Path(tmp) / 'advisor.env'
            env_file.write_text('ADVISOR_BRIDGE_BASE=https://www.cqbuddy.com/assessment\n', encoding='utf-8')
            cfg = mod.resolve_advisor_config(env_file=env_file, environ={})
            cfg['bridge_script'] = bridge
            cfg['configured'] = bool(cfg.get('secret') and bridge.is_file())
            result, secrets = mod.run_ingest(kind='morning', facts_json='facts.json', automation_id=mod.AUTOMATION_IDS['morning'], config=cfg)
            self.assertEqual(result['status'], 'skipped_not_configured')
            self.assertIn('ADVISOR_BRIDGE_HMAC_SECRET', result['detail'])
            self.assertEqual(secrets, ())

    def test_ingest_invokes_bridge_with_env_secret_not_cmdline(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Path(tmp) / 'advisor-bridge.mjs'
            bridge.write_text('// stub\n', encoding='utf-8')
            secret = 'synthetic_hmac_secret_abcdef0123456789'
            cfg = {
                'base': 'https://www.cqbuddy.com/assessment/',
                'secret': secret,
                'bridge_script': bridge,
                'node_bin': '/usr/bin/node',
                'configured': True,
            }
            calls = []

            def fake_runner(cmd, **kwargs):
                calls.append((cmd, kwargs))
                return subprocess.CompletedProcess(cmd, 0, stdout='{"event":"advisor.brief_ingested","inserted":true,"duplicate":false}\n', stderr='')

            result, secrets = mod.run_ingest(
                kind='weekly', facts_json='/tmp/latest-weekly-facts.json',
                automation_id=mod.AUTOMATION_IDS['weekly'], config=cfg, runner=fake_runner, environ={'PATH': '/usr/bin'}
            )
            self.assertEqual(result['status'], 'ingested')
            self.assertIn('duplicate=False', result['detail'])
            self.assertEqual(secrets, (secret,))
            cmd, kwargs = calls[0]
            self.assertEqual(cmd[:3], ['/usr/bin/node', str(bridge), '--base'])
            self.assertIn('https://www.cqbuddy.com/assessment/', cmd)
            self.assertIn('--ingest-brief', cmd)
            self.assertIn('--kind', cmd)
            self.assertEqual(cmd[cmd.index('--kind') + 1], 'weekly')
            self.assertEqual(cmd[cmd.index('--automation-id') + 1], '943aac4e-128c-4639-8ae7-c82fb82eaa72')
            self.assertNotIn(secret, ' '.join(cmd), '密钥不得出现在命令行参数')
            self.assertEqual(kwargs['env']['ADVISOR_BRIDGE_HMAC_SECRET'], secret)

    def test_ingest_failure_redacts_secret_and_phone(self):
        with tempfile.TemporaryDirectory() as tmp:
            bridge = Path(tmp) / 'advisor-bridge.mjs'
            bridge.write_text('// stub\n', encoding='utf-8')
            secret = 'synthetic_hmac_secret_abcdef0123456789'
            cfg = {'base': 'https://example.test/assessment', 'secret': secret, 'bridge_script': bridge, 'node_bin': 'node', 'configured': True}

            def fake_fail(cmd, **kwargs):
                return subprocess.CompletedProcess(cmd, 1, stdout='', stderr=f'bridge failed token={secret} phone=13900001122')

            result, _ = mod.run_ingest(kind='morning', facts_json='f.json', automation_id='a' * 8, config=cfg, runner=fake_fail)
            self.assertEqual(result['status'], 'failed')
            self.assertNotIn(secret, result['detail'])
            self.assertNotIn('13900001122', result['detail'])
            self.assertIn('[REDACTED]', result['detail'])
            self.assertIn('[手机号]', result['detail'])

            def fake_timeout(cmd, **kwargs):
                raise subprocess.TimeoutExpired(cmd, 30)

            result2, _ = mod.run_ingest(kind='morning', facts_json='f.json', automation_id='a' * 8, config=cfg, runner=fake_timeout)
            self.assertEqual(result2['status'], 'failed')
            self.assertIn('超时', result2['detail'])

    def test_main_uses_existing_automation_ids_and_best_effort_exit_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / 'memory'
            out_dir.mkdir()
            env_file = Path(tmp) / 'task-ingester.env'
            env_file.write_text('TASK_INGEST_BASE=https://mock.supabase.co\nTASK_INGEST_API_KEY=api_key_123456\nTASK_INGEST_TOKEN=token_123456\n', encoding='utf-8')
            advisor_env = Path(tmp) / 'advisor.env'
            advisor_env.write_text('ADVISOR_BRIDGE_BASE=https://www.cqbuddy.com/assessment\nADVISOR_BRIDGE_HMAC_SECRET=secret_1234567890\n', encoding='utf-8')
            bridge = Path(tmp) / 'advisor-bridge.mjs'
            bridge.write_text('// stub\n', encoding='utf-8')

            def fake_refresh(**kwargs):
                stem = 'latest-weekly-facts' if kwargs['mode'] == 'weekly' else 'latest-daily-facts'
                json_path = out_dir / f'{stem}.json'
                md_path = out_dir / f'{stem}.md'
                json_path.write_text('{}', encoding='utf-8')
                md_path.write_text('# ok', encoding='utf-8')
                facts = {'mode': kwargs['mode'], 'as_of_date': '2026-12-21', 'generated_at': '2026-12-21T08:30:00+08:00',
                         'manager_sync_status': 'ok', 'overall_status': '需核对', 'is_green': False}
                return facts, json_path, md_path

            ingest_calls = []

            def fake_run_ingest(**kwargs):
                ingest_calls.append(kwargs)
                return {'status': 'failed', 'detail': 'bridge unavailable'}, (kwargs['config']['secret'],)

            with (
                mock.patch.object(mod.refresh_mod, 'run_refresh', side_effect=fake_refresh),
                mock.patch.object(mod, 'run_ingest', side_effect=fake_run_ingest),
                mock.patch('sys.stdout', io.StringIO()) as out_buf,
            ):
                rc_daily = mod.main(['--mode', 'daily', '--date', '2026-12-21', '--out-dir', str(out_dir),
                                     '--env-file', str(env_file), '--advisor-env-file', str(advisor_env), '--bridge-script', str(bridge)])
                rc_weekly = mod.main(['--mode', 'weekly', '--date', '2026-12-21', '--out-dir', str(out_dir),
                                      '--env-file', str(env_file), '--advisor-env-file', str(advisor_env), '--bridge-script', str(bridge)])
                rc_strict = mod.main(['--mode', 'daily', '--date', '2026-12-21', '--out-dir', str(out_dir),
                                      '--env-file', str(env_file), '--advisor-env-file', str(advisor_env), '--bridge-script', str(bridge),
                                      '--strict-ingest'])
            self.assertEqual(rc_daily, 0)
            self.assertEqual(rc_weekly, 0)
            self.assertEqual(rc_strict, 1)
            self.assertEqual(ingest_calls[0]['kind'], 'morning')
            self.assertEqual(ingest_calls[0]['automation_id'], '29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94')
            self.assertEqual(ingest_calls[1]['kind'], 'weekly')
            self.assertEqual(ingest_calls[1]['automation_id'], '943aac4e-128c-4639-8ae7-c82fb82eaa72')
            self.assertIn('advisor_brief_ingest=failed', out_buf.getvalue())
            self.assertNotIn('secret_1234567890', out_buf.getvalue())


if __name__ == '__main__':
    unittest.main()
