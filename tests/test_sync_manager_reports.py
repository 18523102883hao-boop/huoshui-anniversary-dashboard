#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sync_manager_reports.py 离线单元测试。"""

from datetime import date
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / 'scripts'))

import sync_manager_reports as mod  # noqa: E402


class TestSyncManagerReports(unittest.TestCase):
    def test_floor_fractional_excel_dates(self):
        # 46375.99027778 为 2026-12-19 23:46，必须向下取整，不能四舍五入进位成 12-20
        parsed_19 = mod.parse_report_date(46375.99027778)
        self.assertEqual(parsed_19['report_date'], '2026-12-19')
        self.assertTrue(parsed_19['had_fractional_time'])
        self.assertEqual(parsed_19['serial_floor'], 46375)

        parsed_20 = mod.parse_report_date('46376.94305556')
        self.assertEqual(parsed_20['report_date'], '2026-12-20')
        self.assertTrue(parsed_20['had_fractional_time'])

        parsed_int = mod.parse_report_date(46376)
        self.assertEqual(parsed_int['report_date'], '2026-12-20')
        self.assertFalse(parsed_int['had_fractional_time'])

    def test_manager_mapping_and_unknown_alert(self):
        raw_rows = [
            {
                '日期': 46376,
                '填报人': [{'id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w', 'name': '泳训部 冯迪'}],
                '今日销售额': 2250,
                '月累计销售额': 80000,
                '本月目标': 172300,
                '工作类型': ['业绩追踪', '学习'],
                '预计工时': None,
                '事项数': 3,
                '饱和度': '中',
                '今日工作': '联系家长 13800138000',
                '明日计划': '休息',
            },
            {
                '日期': 46376.94305556,
                '填报人': [{'id': 'wo028pEAAAjtVMIIFREOFM-shnpSGfZg', 'name': '会籍部-傅岩珂-13900000002'}],
                '今日销售额': 2898,
                '月累计销售额': 111825,
                '本月目标': 170000,
                '工作类型': None,
                '预计工时': None,
                '事项数': 1,
                '饱和度': '低',
                '今日工作': '今天休息',
                '明日计划': '盘点业绩',
            },
            {
                '日期': 46376,
                '填报人': [{'id': 'unknown_user_xyz', 'name': '新人-13900000003'}],
                '今日销售额': 500,
            },
        ]

        plan = mod.transform_manager_rows(raw_rows, mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00')
        self.assertEqual(plan['record_count'], 2)
        self.assertEqual(len(plan['unknown_managers']), 1)
        self.assertEqual(plan['unknown_managers'][0]['manager_wecom_id'], 'unknown_user_xyz')
        self.assertEqual(plan['unknown_managers'][0]['display_name'], '新人-[手机号]')
        self.assertEqual(plan['null_estimated_hours_count'], 2)
        self.assertEqual(plan['empty_work_types_count'], 1)
        self.assertEqual(len(plan['fractional_dates']), 1)

        # 验证手机号已全部脱敏
        dumped = json.dumps(plan, ensure_ascii=False)
        self.assertNotIn('13900000002', dumped)
        self.assertNotIn('13800138000', dumped)
        self.assertNotIn('13900000003', dumped)

        by_name = {r['manager_name']: r for r in plan['records']}
        self.assertEqual(by_name['冯迪']['dept'], '泳训部')
        self.assertEqual(by_name['冯迪']['self_daily_sales'], '2250.00')
        self.assertEqual(by_name['傅岩珂']['dept'], '会籍部')
        self.assertEqual(by_name['傅岩珂']['work_types'], [])
        self.assertIsNone(by_name['傅岩珂']['estimated_hours'])

    def test_duplicate_same_day_merges_deterministically(self):
        raw_rows = [
            {
                '日期': 46375.50,
                '填报人': [{'id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w', 'name': '泳训部 冯迪'}],
                '今日销售额': 1000,
                '月累计销售额': 75000,
                '今日工作': '早班版',
            },
            {
                '日期': 46375.95,
                '填报人': [{'id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w', 'name': '泳训部 冯迪'}],
                '今日销售额': 3648,
                '月累计销售额': 77775,
                '今日工作': '晚间订正版',
            },
        ]
        # 无论输入顺序如何，均取 raw_date 最大的一条为主并保留合并历史
        plan_a = mod.transform_manager_rows(raw_rows, mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00')
        plan_b = mod.transform_manager_rows(list(reversed(raw_rows)), mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00')

        self.assertEqual(plan_a['record_count'], 1)
        self.assertEqual(plan_b['record_count'], 1)
        self.assertEqual(plan_a['records'][0]['self_daily_sales'], '3648.00')
        self.assertEqual(plan_b['records'][0]['self_daily_sales'], '3648.00')
        self.assertEqual(plan_a['records'][0]['today_work'], '晚间订正版')
        self.assertEqual(plan_a['records'][0]['raw_record']['duplicate_count'], 2)
        self.assertEqual(len(plan_a['duplicate_groups']), 1)

    def test_apply_calls_only_manager_reports_rpc(self):
        captured = []

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps({'upserted': 1, 'inserted': 1, 'updated': 0}).encode('utf-8')

        def fake_urlopen(req, timeout=60):
            captured.append((req.full_url, req.get_method(), req.data.decode('utf-8')))
            return FakeResponse()

        env = {
            'OPERATIONS_SUPABASE_URL': 'https://example.supabase.co',
            'OPERATIONS_SUPABASE_KEY': 'fake_anon_key',
            'OPERATIONS_MANAGER_REPORTS_WRITER_TOKEN': 'fake_writer_token',
        }
        sample = [{
            'manager_wecom_id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w',
            'manager_name': '冯迪',
            'dept': '泳训部',
            'report_date': '2026-12-20',
            'self_daily_sales': '2250.00',
            'self_mtd_sales': '80000.00',
            'self_monthly_target': '172300.00',
            'work_types': ['业绩追踪'],
            'estimated_hours': None,
            'raw_record': {},
        }]
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(mod, 'urlopen', side_effect=fake_urlopen):
            receipt = mod.apply_via_rpc(sample)

        self.assertEqual(receipt['inserted'], 1)
        self.assertEqual(len(captured), 1)
        url, method, body = captured[0]
        self.assertEqual(method, 'POST')
        self.assertTrue(url.endswith('/rest/v1/rpc/assessment_upsert_manager_daily_reports'))
        self.assertNotIn('wecom_deals', url)
        self.assertNotIn('report_deals', url)
        self.assertIn('p_rows', json.loads(body))

    def test_cli_dry_run_writes_plan_json(self):
        raw_rows = [{
            '日期': 46375.99027778,
            '填报人': [{'id': 'wo028pEAAAjtVMIIFREOFM-shnpSGfZg', 'name': '会籍部-傅岩珂-13900000002'}],
            '今日销售额': 12799,
            '月累计销售额': 108927,
            '本月目标': 170000,
            '工作类型': [{'text': '业绩追踪'}, {'text': '会议'}],
            '预计工时': None,
            '事项数': 3,
            '饱和度': '中',
            '今日工作': '联系客户',
            '明日计划': '业绩机会3300+1880',
        }]
        with tempfile.TemporaryDirectory() as tmp:
            input_path = Path(tmp) / 'input.json'
            out_path = Path(tmp) / 'plan.json'
            input_path.write_text(json.dumps(raw_rows, ensure_ascii=False), encoding='utf-8')
            buf = io.StringIO()
            with mock.patch('sys.stdout', buf):
                rc = mod.main(['--all', '--dry-run', '--input-json', str(input_path), '--plan-out', str(out_path)])
            self.assertEqual(rc, 0)
            saved = json.loads(out_path.read_text(encoding='utf-8'))
            self.assertEqual(saved['mode'], 'dry-run')
            self.assertEqual(saved['record_count'], 1)
            self.assertEqual(saved['records'][0]['report_date'], '2026-12-19')
            self.assertNotIn('13900000002', out_path.read_text(encoding='utf-8'))

    def test_env_file_loading_override_and_missing_graceful(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = Path(tmp) / 'mock-task-ingester.env'
            env_path.write_text(
                '# 注释行\n'
                'TASK_INGEST_BASE=https://mock-proj.supabase.co\n'
                'TASK_INGEST_API_KEY="mock_api_key_secret_12345"\n'
                "TASK_INGEST_TOKEN='mock_task_token_secret_67890'\n",
                encoding='utf-8',
            )
            with mock.patch.dict(os.environ, {}, clear=True):
                base, key, token, secrets = mod.resolve_sync_credentials(env_file=env_path)
                self.assertEqual(base, 'https://mock-proj.supabase.co')
                self.assertEqual(key, 'mock_api_key_secret_12345')
                self.assertEqual(token, 'mock_task_token_secret_67890')
                redacted = mod.redact_secrets(f'err {key} {token} 13900000099', secrets)
                self.assertNotIn(key, redacted)
                self.assertNotIn(token, redacted)
                self.assertNotIn('13900000099', redacted)
                self.assertIn('[REDACTED]', redacted)
                self.assertIn('[手机号]', redacted)

            # 进程环境变量优先级高于 env 文件
            with mock.patch.dict(os.environ, {'SUPABASE_SERVICE_ROLE_KEY': 'override_token_99999'}, clear=True):
                _, _, token, _ = mod.resolve_sync_credentials(env_file=env_path)
                self.assertEqual(token, 'override_token_99999')

            # SALES28_ENV_FILE 环境变量指向不存在的文件时优雅跳过不报错
            missing = Path(tmp) / 'nonexistent.env'
            with mock.patch.dict(os.environ, {'SALES28_ENV_FILE': str(missing)}, clear=True):
                loaded = mod.load_env_file()
                self.assertEqual(loaded, {})


if __name__ == '__main__':
    unittest.main()
