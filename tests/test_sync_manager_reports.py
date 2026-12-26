#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sync_manager_reports.py 离线单元测试。"""

from datetime import date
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

import sync_manager_reports as mod  # noqa: E402


LEGACY_DOC = 'synthetic_legacy_doc_1'
MARKET_USER = 'synthetic_market_id_5'
MARKET_DOC = 'synthetic_market_id_1'
MARKET_MAP = {MARKET_USER: {'manager_name': '示例市场经理', 'dept': '市场部'}}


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

        plan = mod.transform_manager_rows(raw_rows, mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00', docid=LEGACY_DOC)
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
        plan_a = mod.transform_manager_rows(raw_rows, mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00', docid=LEGACY_DOC)
        plan_b = mod.transform_manager_rows(list(reversed(raw_rows)), mod.DEFAULT_MANAGER_MAP, synced_at='2026-12-21T08:00:00+08:00', docid=LEGACY_DOC)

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
                rc = mod.main(['--all', '--dry-run', '--docid', LEGACY_DOC, '--input-json', str(input_path), '--plan-out', str(out_path)])
            self.assertEqual(rc, 0)
            saved = json.loads(out_path.read_text(encoding='utf-8'))
            self.assertEqual(saved['mode'], 'dry-run')
            self.assertEqual(saved['source_docid'], LEGACY_DOC)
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

    def setUp(self):
        env = mock.patch.dict(os.environ, {'MARKET_REPORT_MAP_JSON': json.dumps(MARKET_MAP)})
        env.start()
        self.addCleanup(env.stop)
        publisher = mock.patch.object(mod, 'publish_source_health')
        self.health_publisher = publisher.start()
        self.addCleanup(publisher.stop)

    def _market_row(self, **overrides):
        row = {
            'RECORD_ID': 'synthetic_rec_001',
            '负责人': [{'id': MARKET_USER, 'name': '示例填报别名', 'corp_name': '二十八度活水馆'}],
            '汇报时间': 46379.80833333,
            '今日工作总结': '1.合成市场部工作总结 13800138000',
            '下一步计划': '推进合成直播脚本',
            '所属项目': ['产品功能复盘', '用户体验优化'],
            '多选': ['直播', '用户体验优化'],
            '相关资料': [{'file_id': 'syn_file_1', 'name': 'synthetic.pdf'}],
        }
        row.update(overrides)
        return row

    def test_market_source_field_mapping_and_shanghai_date(self):
        plan = mod.transform_market_rows(
            [self._market_row()],
            MARKET_MAP,
            synced_at='2026-12-24T08:00:00+08:00',
        )
        self.assertEqual(plan['raw_count'], 1)
        self.assertEqual(plan['record_count'], 1)
        self.assertEqual(plan['ignored_non_target'], 0)
        self.assertEqual(plan['unknown_managers'], [])
        self.assertEqual(len(plan['fractional_dates']), 1)
        self.assertEqual(plan['date_range'], {'min': '2026-12-23', 'max': '2026-12-23'})

        record = plan['records'][0]
        self.assertEqual(record['manager_wecom_id'], 'synthetic_market_id_5')
        self.assertEqual(record['manager_name'], '示例市场经理')
        self.assertEqual(record['dept'], '市场部')
        self.assertEqual(record['report_date'], '2026-12-23')
        self.assertEqual(record['today_work'], '1.合成市场部工作总结 [手机号]')
        self.assertEqual(record['tomorrow_plan'], '推进合成直播脚本')
        # 所属项目优先 + 多选合并去重
        self.assertEqual(record['work_types'], ['产品功能复盘', '用户体验优化', '直播'])
        # 旧表销售/目标/工时/事项数/饱和度字段必须为 null，不伪造 0
        for field in (
            'self_daily_sales', 'self_mtd_sales', 'self_monthly_target',
            'estimated_hours', 'item_count', 'saturation',
        ):
            self.assertIsNone(record[field], field)

        raw = record['raw_record']
        self.assertEqual(raw, {
            'source_kind': 'market_daily_report', 'raw_date': 46379.80833333,
            'had_fractional_time': True, 'serial_floor': 46379, 'source_index': 0,
        })
        self.assertNotIn('synthetic.pdf', json.dumps(record))
        self.assertNotIn('13800138000', json.dumps(plan, ensure_ascii=False))

        # ISO UTC 时间按上海时区归日
        self.assertEqual(mod.parse_report_date('2026-12-23T16:30:00Z')['report_date'], '2026-12-24')
        self.assertEqual(mod.parse_report_date(46379.80833333)['report_date'], '2026-12-23')

    def test_market_source_only_recognizes_target_userid(self):
        rows = [
            self._market_row(),
            # 同名不同 userid 也必须忽略
            self._market_row(负责人=[{'id': 'other_user_same_name', 'name': '示例填报别名', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'synthetic_market_id_2', 'name': '示例填报人1', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'synthetic_market_id_4', 'name': '示例填报人2', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'synthetic_market_id_6', 'name': '示例填报人3', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'synthetic_market_id_7', 'name': '示例填报人4', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'synthetic_market_id_3', 'name': '示例填报人5', 'corp_name': ''}]),
            # 非目标 owner 即使日期/字段异常也不应阻断同步
            {'负责人': [{'id': 'example_owner', 'name': '示例人员'}], '汇报时间': None, '今日工作总结': None},
            # 空负责人
            {'负责人': [], '汇报时间': 46379.5},
            # 多负责人（含目标）保守忽略
            {'负责人': [{'id': MARKET_USER, 'name': '示例填报别名'}, {'id': 'other', 'name': '其他'}], '汇报时间': 46379.6},
        ]
        plan = mod.transform_market_rows(rows, MARKET_MAP)
        self.assertEqual(plan['raw_count'], len(rows))
        self.assertEqual(plan['record_count'], 1)
        self.assertEqual(plan['ignored_non_target'], len(rows) - 1)
        self.assertEqual(plan['unknown_managers'], [])
        self.assertEqual([w for w in plan['warnings'] if w.get('type') == 'unknown_manager'], [])
        self.assertEqual(plan['records'][0]['manager_wecom_id'], MARKET_USER)
        self.assertEqual(plan['records'][0]['manager_name'], '示例市场经理')

        # 按 userid 命中，源表姓名差异不改变标准显示名
        renamed = mod.transform_market_rows(
            [self._market_row(负责人=[{'id': MARKET_USER, 'name': '示例市场经理（源表）', 'corp_name': ''}])],
            MARKET_MAP,
        )
        self.assertEqual(renamed['records'][0]['manager_name'], '示例市场经理')
        self.assertNotIn('示例市场经理（源表）', json.dumps(renamed['records'][0], ensure_ascii=False))

    def test_market_same_day_merge_latest_and_idempotent(self):
        rows = [
            self._market_row(汇报时间=46379.30, 今日工作总结='早间版本', 下一步计划='早间计划'),
            self._market_row(汇报时间=46379.92, 今日工作总结='晚间订正版', 下一步计划='晚间计划', 所属项目=['直播'], 多选=[], 相关资料=None),
        ]
        plan_a = mod.transform_market_rows(rows, MARKET_MAP, synced_at='2026-12-24T08:00:00+08:00')
        plan_b = mod.transform_market_rows(list(reversed(rows)), MARKET_MAP, synced_at='2026-12-24T08:00:00+08:00')
        for plan in (plan_a, plan_b):
            self.assertEqual(plan['record_count'], 1)
            record = plan['records'][0]
            self.assertEqual(record['report_date'], '2026-12-23')
            self.assertEqual(record['today_work'], '晚间订正版')
            self.assertEqual(record['tomorrow_plan'], '晚间计划')
            self.assertEqual(record['work_types'], ['直播'])
            self.assertEqual(record['raw_record']['duplicate_count'], 2)
            self.assertEqual(record['raw_record']['merge_rule'], 'latest_by_raw_date_then_source_index')
            self.assertNotIn('merged_records', record['raw_record'])
            self.assertNotIn('早间版本', json.dumps(record, ensure_ascii=False))
            self.assertEqual(len(plan['duplicate_groups']), 1)
        # 重复运行结果一致
        self.assertEqual(
            [r for r in plan_a['records']][0]['today_work'],
            [r for r in plan_b['records']][0]['today_work'],
        )

    def test_run_sync_default_includes_both_sources_and_source_receipts(self):
        legacy_rows = [{
            '日期': 46379.9,
            '填报人': [{'id': 'wo028pEAAAjtVMIIFREOFM-shnpSGfZg', 'name': '会籍部-傅岩珂'}],
            '今日销售额': 2898,
            '月累计销售额': 111825,
            '本月目标': 170000,
            '工作类型': ['业绩追踪'],
            '预计工时': None,
            '事项数': 1,
            '饱和度': '低',
            '今日工作': '合成今日工作',
            '明日计划': '合成明日计划',
        }]
        market_rows = [
            self._market_row(),
            self._market_row(负责人=[{'id': 'other_owner', 'name': '示例填报人2', 'corp_name': ''}]),
        ]
        with (
            mock.patch.object(mod, 'query_manager_rows', return_value=legacy_rows) as q_legacy,
            mock.patch.object(mod, 'query_market_rows', return_value=market_rows) as q_market,
            mock.patch.object(mod, 'apply_via_rpc', side_effect=[
                {'upserted': 1, 'inserted': 1, 'updated': 0},
                {'upserted': 1, 'inserted': 0, 'updated': 1},
            ]) as apply_mock,
        ):
            plan, receipt = mod.run_sync(
                days=7,
                until_date=date(2026, 12, 24),
                apply=True,
                docid=LEGACY_DOC,
                market_docid=MARKET_DOC,
            )
        q_legacy.assert_called_once()
        q_market.assert_called_once()
        self.assertEqual(q_market.call_args.args[0], MARKET_DOC)
        self.assertEqual(plan['legacy_record_count'], 1)
        self.assertEqual(plan['market_record_count'], 1)
        self.assertEqual(plan['record_count'], 2)
        self.assertEqual(plan['market_ignored_non_target'], 1)
        self.assertEqual(plan['unknown_managers'], [])
        self.assertEqual(plan['sources']['market']['raw_count'], 2)
        self.assertEqual(plan['sources']['market']['record_count'], 1)
        self.assertEqual(plan['sources']['market']['ignored_non_target'], 1)
        depts = {m['dept'] for m in plan['managers_seen']}
        self.assertEqual(depts, {'市场部', '会籍部'})
        self.assertEqual(receipt['upserted'], 2)
        self.assertEqual(receipt['sources']['legacy']['upserted'], 1)
        self.assertEqual(receipt['sources']['market']['upserted'], 1)
        self.assertEqual(receipt['sources']['market']['updated'], 1)
        self.assertEqual(apply_mock.call_count, 2)
        self.assertEqual(apply_mock.call_args_list[1].args[0][0]['dept'], '市场部')

    def test_market_failure_preserves_legacy_receipt(self):
        for phase in ('read', 'write'):
            with (self.subTest(phase=phase),
                mock.patch.object(mod, 'query_manager_rows', return_value=[{
                    '日期': 46379.9,
                    '填报人': [{'id': next(iter(mod.DEFAULT_MANAGER_MAP))}],
                    '今日销售额': 10,
                }]),
                mock.patch.object(mod, 'query_market_rows',
                                  return_value=[self._market_row()],
                                  side_effect=RuntimeError('private marker') if phase == 'read' else None),
                mock.patch.object(mod, 'apply_via_rpc',
                                  side_effect=[{'upserted': 1}, RuntimeError('private marker')]) as apply_mock,
            ):
                plan, receipt = mod.run_sync(until_date=date(2026, 12, 24), apply=True,
                                             docid=LEGACY_DOC, market_docid=MARKET_DOC)
            self.assertEqual(receipt['sources']['legacy']['status'], 'applied')
            self.assertEqual(receipt['sources']['legacy']['upserted'], 1)
            self.assertEqual(plan['sources']['market']['status'], 'failed_' + phase)
            self.assertNotIn('private marker', json.dumps(plan))
            self.assertEqual(apply_mock.call_count, 1 if phase == 'read' else 2)

    def test_market_only_retry_does_not_touch_legacy(self):
        with (
            mock.patch.object(mod, 'query_manager_rows') as legacy,
            mock.patch.object(mod, 'query_market_rows', return_value=[self._market_row()]),
            mock.patch.object(mod, 'apply_via_rpc', return_value={'upserted': 1, 'updated': 1}) as write,
        ):
            _, receipt = mod.run_sync(until_date=date(2026, 12, 24), apply=True,
                                      docid=LEGACY_DOC, market_docid=MARKET_DOC, market_only=True)
        self.assertEqual(receipt['sources']['legacy']['status'], 'skipped')
        self.assertEqual(receipt['sources']['market']['status'], 'applied')
        self.assertEqual(write.call_args.args[0][0]['manager_wecom_id'], MARKET_USER)
        legacy.assert_not_called()

    def test_legacy_read_failure_does_not_block_market(self):
        with (
            mock.patch.object(mod, 'query_manager_rows', side_effect=RuntimeError('CLI timeout')),
            mock.patch.object(mod, 'query_market_rows', return_value=[self._market_row()]) as market,
            mock.patch.object(mod, 'apply_via_rpc', return_value={'upserted': 1}),
        ):
            plan, receipt = mod.run_sync(until_date=date(2026, 12, 24), apply=True,
                                         docid=LEGACY_DOC, market_docid=MARKET_DOC)
        self.assertEqual(plan['sources']['legacy']['status'], 'failed_read')
        self.assertEqual(receipt['sources']['market']['status'], 'applied')
        market.assert_called_once()
        self.assertEqual([(call.args[0], call.args[1]) for call in self.health_publisher.call_args_list],
                         [('legacy', 'failed_read'), ('market', 'ok')])

    def test_cli_offline_dual_source_summary_redacted(self):
        legacy_rows = [{
            '日期': 46379.9,
            '填报人': [{'id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w', 'name': '泳训部 冯迪 13900000002'}],
            '今日销售额': 2250,
            '今日工作': '合成泳训工作',
            '明日计划': '合成泳训计划',
        }]
        market_rows = [
            self._market_row(今日工作总结='合成市场部正文SECRET_TOKEN 13800138000'),
            self._market_row(负责人=[{'id': 'other', 'name': '示例填报人1', 'corp_name': ''}]),
            self._market_row(负责人=[{'id': 'other2', 'name': '示例填报人2', 'corp_name': ''}]),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            input_path = Path(tmp) / 'dual_input.json'
            out_path = Path(tmp) / 'plan.json'
            input_path.write_text(json.dumps({'rows': legacy_rows, 'market_rows': market_rows}, ensure_ascii=False), encoding='utf-8')
            buf = io.StringIO()
            with mock.patch('sys.stdout', buf):
                rc = mod.main(['--all', '--dry-run', '--docid', LEGACY_DOC, '--input-json', str(input_path), '--plan-out', str(out_path)])
            self.assertEqual(rc, 0)
            stdout = buf.getvalue()
            self.assertIn('市场部源：日报周报表/日报', stdout)
            self.assertIn('读取 3 行 → 归一化 1 条', stdout)
            self.assertIn('忽略非目标填报人 2 行', stdout)
            self.assertIn('示例市场经理（市场部）', stdout)
            self.assertNotIn('合成市场部正文SECRET_TOKEN', stdout)
            self.assertNotIn('13800138000', stdout)
            self.assertNotIn('13900000002', stdout)
            saved = json.loads(out_path.read_text(encoding='utf-8'))
            self.assertEqual(saved['legacy_record_count'], 1)
            self.assertEqual(saved['market_record_count'], 1)
            self.assertEqual(saved['market_ignored_non_target'], 2)
            self.assertEqual(saved['mode'], 'dry-run')
            saved_text = out_path.read_text(encoding='utf-8')
            self.assertNotIn('13800138000', saved_text)
            self.assertNotIn('13900000002', saved_text)
            market_saved = [r for r in saved['records'] if r['dept'] == '市场部']
            self.assertEqual(len(market_saved), 1)
            self.assertEqual(market_saved[0]['report_date'], '2026-12-23')

    def test_market_ignored_owner_does_not_block_apply(self):
        market_rows = [
            self._market_row(),
            self._market_row(负责人=[{'id': 'other_owner', 'name': '示例填报人3', 'corp_name': ''}]),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            market_path = Path(tmp) / 'market.json'
            market_path.write_text(json.dumps(market_rows, ensure_ascii=False), encoding='utf-8')
            legacy_path = Path(tmp) / 'legacy.json'
            legacy_path.write_text(json.dumps([], ensure_ascii=False), encoding='utf-8')
            with mock.patch.object(mod, 'apply_via_rpc', return_value={'upserted': 1, 'inserted': 1, 'updated': 0}) as apply_mock:
                plan, receipt = mod.run_sync(
                    all_rows=True,
                    docid=LEGACY_DOC,
                    input_json_path=legacy_path,
                    market_input_json_path=market_path,
                    apply=True,
                )
        self.assertEqual(plan['record_count'], 1)
        self.assertEqual(plan['market']['ignored_non_target'], 1)
        self.assertEqual(plan['market']['status'], 'offline')
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt['upserted'], 1)
        self.assertEqual(apply_mock.call_count, 1)
        self.assertEqual(apply_mock.call_args.args[0][0]['dept'], '市场部')

    def test_missing_manager_docid_fails_clearly_and_exits_nonzero(self):
        legacy_rows = [{
            '日期': 46379.9,
            '填报人': [{'id': 'wo028pEAAA_LrsdDB_CUCMbDdCmA5-2w', 'name': '泳训部 示例甲'}],
            '今日销售额': 10,
        }]
        with tempfile.TemporaryDirectory() as tmp:
            input_path = Path(tmp) / 'legacy.json'
            input_path.write_text(json.dumps({'rows': legacy_rows}, ensure_ascii=False), encoding='utf-8')
            env_clean = {'HOME': tmp, 'SALES28_ENV_FILE': str(Path(tmp) / 'missing.env')}
            with mock.patch.dict(os.environ, env_clean, clear=True):
                with self.assertRaises(RuntimeError) as raised:
                    mod.run_sync(all_rows=True, input_json_path=input_path, docid=None)
                self.assertIn('WECOM_MANAGER_REPORT_DOC_ID', str(raised.exception))
                err = io.StringIO()
                with mock.patch('sys.stderr', err):
                    rc = mod.main(['--all', '--dry-run', '--input-json', str(input_path), '--docid', ''])
                self.assertEqual(rc, 1)
                self.assertIn('WECOM_MANAGER_REPORT_DOC_ID', err.getvalue())
            # 真实子进程：缺省环境变量必须非零退出并给出配置指引
            proc_env = {
                'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
                'HOME': tmp,
                'SALES28_ENV_FILE': str(Path(tmp) / 'missing.env'),
            }
            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / 'scripts' / 'sync_manager_reports.py'), '--all', '--dry-run', '--input-json', str(input_path)],
                env=proc_env, capture_output=True, text=True, timeout=30,
            )
        self.assertNotEqual(proc.returncode, 0, '缺 WECOM_MANAGER_REPORT_DOC_ID 必须非零退出')
        self.assertIn('WECOM_MANAGER_REPORT_DOC_ID', proc.stderr)
        self.assertEqual(proc.stdout.strip(), '')

    def test_market_only_cli_succeeds_without_manager_docid(self):
        market_rows = [
            self._market_row(),
            self._market_row(负责人=[{'id': 'other2', 'name': '示例填报人2', 'corp_name': ''}]),
        ]
        with tempfile.TemporaryDirectory() as tmp:
            market_path = Path(tmp) / 'market.json'
            out_path = Path(tmp) / 'plan.json'
            market_path.write_text(json.dumps(market_rows, ensure_ascii=False), encoding='utf-8')
            env_clean = {
                'HOME': tmp,
                'SALES28_ENV_FILE': str(Path(tmp) / 'missing.env'),
                'MARKET_REPORT_MAP_JSON': json.dumps(MARKET_MAP),
            }
            with mock.patch.dict(os.environ, env_clean, clear=True):
                self.assertNotIn('WECOM_MANAGER_REPORT_DOC_ID', os.environ)
                buf = io.StringIO()
                with mock.patch('sys.stdout', buf):
                    rc = mod.main([
                        '--dry-run', '--market-only',
                        '--market-input-json', str(market_path),
                        '--market-docid', MARKET_DOC,
                        '--plan-out', str(out_path),
                    ])
            self.assertEqual(rc, 0, '--market-only 不应因缺原源 WECOM_MANAGER_REPORT_DOC_ID 而失败')
            stdout = buf.getvalue()
            self.assertIn('市场部源：日报周报表/日报（读取 2 行 → 归一化 1 条', stdout)
            saved = json.loads(out_path.read_text(encoding='utf-8'))
            self.assertEqual(saved['mode'], 'dry-run')
            self.assertEqual(saved['legacy']['status'], 'skipped')
            self.assertEqual(saved['sources']['legacy']['status'], 'skipped')
            self.assertEqual(saved['market']['status'], 'offline')
            self.assertEqual(saved['legacy_record_count'], 0)
            self.assertEqual(saved['market_record_count'], 1)
            self.assertEqual(saved['market_ignored_non_target'], 1)
            self.assertEqual(saved['records'][0]['dept'], '市场部')


if __name__ == '__main__':
    unittest.main()
