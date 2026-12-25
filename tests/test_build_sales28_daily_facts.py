#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_sales28_daily_facts.py 第 2 阶段全量离线单元测试。"""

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

import build_sales28_daily_facts as mod  # noqa: E402


def base_fixture():
    return {
        'staff': [
            {'id': 1, 'name': '朱宇', 'role': 'sales', 'active': True, 'is_test': False},
            {'id': 2, 'name': '傅岩珂', 'role': 'sales', 'active': True, 'is_test': False},
            {'id': 4, 'name': '杨亿', 'role': 'sales', 'active': True, 'is_test': False},
            {'id': 14, 'name': '冯迪', 'role': 'coach', 'active': True, 'is_test': False},
            {'id': 17, 'name': '艾宏馨', 'role': 'coach', 'active': True, 'is_test': False},
            {'id': 21, 'name': '测试', 'role': 'sales', 'active': True, 'is_test': True},
        ],
        'targets': [
            {'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'period': '2026-12', 'target_value': 172340},
            {'scope': 'dept', 'dept': '泳训部', 'metric': '业绩', 'period': '2026-12', 'target_value': 172340},
            {'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'period': None, 'target_value': 172340},
            {'scope': 'person', 'staff_id': 1, 'metric': '业绩', 'period': '2026-12', 'target_value': 30000},
            {'scope': 'person', 'staff_id': 4, 'metric': '业绩', 'period': '2026-12', 'target_value': 30000},
            {'scope': 'person', 'staff_id': 17, 'metric': '业绩', 'period': '2026-12', 'target_value': 16000},
        ],
        'settings': [
            {'key': 'total_target', 'value': '344680'},
            {'key': 'show_deposit', 'value': 'false'},
        ],
        'wecom_sync_meta': [
            {'key': 'deals_last_sync', 'value': {'synced_at': '2026-12-21T08:00:00+08:00'}, 'updated_at': '2026-12-21T00:00:00+00:00'},
        ],
        'wecom_deals': [
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-20', 'product': '年卡', 'amount': 2898},
            {'dept': '泳训部', 'staff_name': '艾宏馨', 'deal_date': '2026-12-20', 'product': '私教课', 'amount': 2250},
            {'dept': '泳训部', 'staff_name': '艾宏馨', 'deal_date': '2026-12-17', 'product': '私教课', 'amount': 1000},
            {'dept': '会籍部', 'staff_name': '杨亿', 'deal_date': '2026-12-15', 'product': '季卡', 'amount': 1500},
            # 测试单与定金应按硬口径排除
            {'dept': '会籍部', 'staff_name': '测试', 'deal_date': '2026-12-20', 'product': '年卡', 'amount': 9999},
            {'dept': '定金', 'staff_name': '朱宇', 'deal_date': '2026-12-20', 'product': '定金', 'amount': 500},
        ],
        'report_deals': [
            # 今日未对账快报，应计入业绩并出现在未对账清单
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-21', 'product': '半年卡', 'amount_cents': 100000, 'is_reconciled': False, 'is_test': False, 'revoked_at': None},
            # 已对账快报，防双计不重复计入业绩，但参与跨日核账线索
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-19', 'product': '年卡', 'amount_cents': 289800, 'is_reconciled': True, 'is_test': False, 'revoked_at': None},
            # 已撤销单必须排除
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-21', 'product': '半年卡', 'amount_cents': 200000, 'is_reconciled': False, 'is_test': False, 'revoked_at': '2026-12-21T07:50:00+08:00'},
        ],
        'worklogs': [
            {'staff_name': '朱宇', 'log_date': '2026-12-20', 'metrics': {'资源': 25, '电话': 70, '到访': 9}},
            {'staff_name': '艾宏馨', 'log_date': '2026-12-20', 'metrics': {'资源': 1, '电话': 5, '私教课': 3}},
            {'staff_name': '杨亿', 'log_date': '2026-12-19', 'metrics': {'资源': 2, '电话': 12, '到访': 1}},
        ],
        'manager_reports': [
            {
                'manager_name': '傅岩珂',
                'dept': '会籍部',
                'report_date': '2026-12-20',
                'self_daily_sales': '2898.00',
                'self_mtd_sales': '4398.00',
                'self_monthly_target': '170000.00',
                'work_types': ['业绩追踪'],
                'today_work': '联系客户',
                'tomorrow_plan': '盘点进度',
                'saturation': '低',
                'estimated_hours': None,
                'item_count': 1,
            },
            {
                'manager_name': '冯迪',
                'dept': '泳训部',
                'report_date': '2026-12-20',
                'self_daily_sales': '2250.00',
                'self_mtd_sales': '4000.00',
                'self_monthly_target': '172300.00',
                'work_types': ['业绩追踪', '学习'],
                'today_work': '打电话',
                'tomorrow_plan': '休息',
                'saturation': '中',
                'estimated_hours': None,
                'item_count': 2,
            },
        ],
        'tasks_payload': {
            'counts': {'open': 4, 'overdue': 2, 'pendingReview': 1, 'draft': 2, 'staleDraft48h': 2, 'done7d': 5},
            'tasks': [
                {'title': '复盘 99 新客转化', 'assigneeName': '傅岩珂', 'visibility': 'team', 'status': 'open', 'dueDate': '2026-12-19', 'isOverdue': True},
                {'title': '核对 28度 教练工资明细', 'assigneeName': '张浩', 'visibility': 'director_only', 'sourceTitle': 'AI商业化赛道复盘', 'status': 'open', 'dueDate': '2026-12-22'},
                {'title': '整理教练排班表', 'assigneeName': '冯迪', 'visibility': 'team', 'status': 'pending_review', 'dueDate': '2026-12-21'},
                {'title': '跑步机维修报修跟进', 'assigneeName': '张浩', 'visibility': 'director_only', 'status': 'done', 'closedAt': '2026-12-18T10:00:00+08:00'},
                # 以下 2 条应被判定为 non_28deg 过滤，绝不透传明细
                {'title': '考察景区配套小吃铺铺位', 'assigneeName': '张浩', 'visibility': 'director_only', 'status': 'open', 'dueDate': '2026-12-15', 'isOverdue': True},
                {'title': '评估视频号同城小店代理分销', 'assigneeName': '张浩', 'visibility': 'director_only', 'sourceTitle': '餐饮项目选品会', 'status': 'draft', 'draftAgeHours': 72},
                # 团队公开任务即使含相关词也保留在 28deg
                {'title': '调研面包店异业合作', 'assigneeName': '傅岩珂', 'visibility': 'team', 'status': 'draft', 'draftAgeHours': 50},
            ],
        },
    }


class TestBuildSales28DailyFacts(unittest.TestCase):
    def test_exact_money_exclusions_bidirectional_and_cross_day_clues(self):
        facts = mod.build_daily_facts(base_fixture(), date(2026, 12, 21))

        # 1. 排除测试单、撤销单、定金，并防双计跳过已对账 report_deals
        tot = facts['sections']['performance']['total']
        self.assertEqual(tot['mtd_sales'], '8648')  # 2898 + 2250 + 1000 + 1500 + 1000(未对账)
        self.assertEqual(tot['today_sales'], '1000')
        self.assertEqual(tot['mtd_deal_count'], 5)

        ex = facts['sections']['data_freshness']['exclusions']
        self.assertEqual(ex['test_deals_excluded'], 1)
        self.assertEqual(ex['revoked_deals_excluded'], 1)
        self.assertEqual(ex['deposit_deals_excluded'], 1)
        self.assertEqual(ex['deposit_excluded_amount'], '500')

        # 2. 跨日核账线索：朱宇 年卡 2898 快报 12-19 vs 日报 12-20
        rd_recon = facts['sections']['manager_reconciliation']['report_deals_reconciliation']
        self.assertEqual(rd_recon['unreconciled_count'], 1)
        clue_types = {c['type'] for c in rd_recon['cross_day_clues']}
        self.assertIn('cross_day_date_shift', clue_types)
        self.assertIn('report_only_unmatched', clue_types)

        # 3. 经理与一线分口径 + manager_report_submission
        alerts = facts['sections']['workload_funnel']['alerts']
        for key in ('missed_yesterday', 'low_fill_rate', 'high_activity_low_sales', 'zero_deal_streak'):
            names = {x['name'] for x in alerts[key]}
            self.assertNotIn('冯迪', names)
            self.assertNotIn('傅岩珂', names)
        self.assertEqual([x['name'] for x in alerts['high_activity_low_sales']], ['朱宇'])
        self.assertIn('杨亿', {x['name'] for x in alerts['missed_yesterday']})
        self.assertIn('杨亿', {x['name'] for x in alerts['zero_deal_streak']})

        sub = {x['manager_name']: x for x in facts['sections']['manager_reconciliation']['manager_report_submission']}
        self.assertTrue(sub['冯迪']['submitted_yesterday'])
        self.assertTrue(sub['傅岩珂']['submitted_yesterday'])
        self.assertEqual(sub['冯迪']['latest_report_date'], '2026-12-20')

        # 4. 经理明日计划日期锚定（report_date=12-20 -> 对应 2026-12-21 今日）
        mgr_info = facts['sections']['manager_reconciliation']['managers']['冯迪']
        self.assertEqual(mgr_info['tomorrow_plan_target_date'], '2026-12-21')
        self.assertTrue(mgr_info['tomorrow_plan_is_today'])
        md = mod.render_markdown(facts)
        self.assertIn('对应 2026-12-21（今日）计划', md)
        self.assertNotIn('最新明日计划', md)
        self.assertNotIn('明日计划：', md)
        self.assertNotIn('万', md)

        # 5. 28 度任务过滤：仅保留 28deg，绝不透传 non_28deg 明细
        tasks = facts['sections']['meeting_tasks']
        self.assertEqual(tasks['excluded_non_28deg_count'], 2)
        self.assertEqual(tasks['counts']['overdue'], 1)  # 仅剩 复盘 99 新客转化
        self.assertEqual(tasks['counts']['open'], 2)     # 复盘 99 + 核对 28度 教练工资明细
        self.assertEqual(tasks['counts']['draft'], 1)    # 仅剩 团队公开任务调研面包店异业合作
        self.assertEqual(tasks['counts']['done_7d'], 1)  # 跑步机维修报修跟进
        dumped_json = json.dumps(facts, ensure_ascii=False)
        self.assertNotIn('小吃铺', dumped_json)
        self.assertNotIn('视频号同城小店', dumped_json)
        self.assertNotIn('小吃铺', md)
        self.assertIn('核对 28度 教练工资明细', md)

    def test_weekly_mode_and_cross_month_window(self):
        fixture = base_fixture()
        # 构造跨月日期 2026-12-03：周窗口为 [2026-11-26, 2026-12-02]
        fixture['wecom_deals'].append({'dept': '泳训部', 'staff_name': '艾宏馨', 'deal_date': '2026-11-28', 'product': '体验转正', 'amount': 4000})
        fixture['wecom_deals'].append({'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-01', 'product': '季卡', 'amount': 1200})
        fixture['worklogs'].append({'staff_name': '朱宇', 'log_date': '2026-11-30', 'metrics': {'电话': 20, '资源': 5, '到访': 2}})
        fixture['manager_reports'].append({
            'manager_name': '冯迪', 'dept': '泳训部', 'report_date': '2026-11-30',
            'self_daily_sales': '0', 'self_mtd_sales': '0', 'self_monthly_target': '172340',
            'work_types': ['会议', '业绩追踪'], 'tomorrow_plan': '盘点12月目标',
        })
        facts = mod.build_daily_facts(fixture, date(2026, 12, 3), mode='weekly')
        self.assertEqual(facts['mode'], 'weekly')
        wk = facts['sections']['weekly_review']
        self.assertEqual(wk['window'], {'from': '2026-11-26', 'to': '2026-12-02'})
        self.assertEqual(wk['total_sales'], '5200')
        self.assertEqual(wk['total_deal_count'], 2)
        self.assertEqual(len(wk['daily_breakdown']), 7)
        # 一线榜不含经理
        ranking_names = [x['name'] for x in wk['frontline_ranking']]
        self.assertNotIn('冯迪', ranking_names)
        self.assertNotIn('傅岩珂', ranking_names)
        self.assertEqual(wk['frontline_top3'][0]['name'], '艾宏馨')
        self.assertEqual([x['name'] for x in wk['frontline_zero_deal']], ['杨亿'])
        self.assertEqual(wk['frontline_process_totals']['电话'], '20')
        self.assertEqual(wk['tasks_summary']['excluded_non_28deg_count'], 2)
        # 11-30 的明日计划对应 12-01（不是今日 12-03）
        self.assertEqual(
            next(x for x in facts['sections']['manager_reconciliation']['reconciliation_items'] if x['report_date'] == '2026-11-30')['tomorrow_plan_target_date'],
            '2026-12-01',
        )
        md = mod.render_markdown(facts)
        self.assertIn('周复盘专板（2026-11-26 ~ 2026-12-02）', md)
        self.assertNotIn('万', md)

    def test_live_mode_with_env_file_has_zero_pending_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = Path(tmp) / 'task-ingester.env'
            env_path.write_text(
                'TASK_INGEST_BASE=https://mock.supabase.co\n'
                'TASK_INGEST_API_KEY=mock_api_key_abc123\n'
                'TASK_INGEST_TOKEN=mock_token_xyz789\n',
                encoding='utf-8',
            )
            called_urls = []

            def fake_http(method, url, api_key, bearer_token=None, payload=None):
                called_urls.append((method, url))
                if '/rest/v1/' in url and '/rpc/' not in url:
                    raise AssertionError(f'不得再直读 public 表（已迁移最小权限 RPC）：{url}')
                if '/rpc/assessment_sync_facts_tables' in url:
                    assert method == 'POST' and bearer_token == 'mock_token_xyz789'
                    assert payload == {'p_from': '2026-12-01', 'p_to': '2027-01-01'}, payload
                    return {
                        'staff': base_fixture()['staff'],
                        'wecom_deals': base_fixture()['wecom_deals'],
                        'worklogs': base_fixture()['worklogs'],
                        'targets': base_fixture()['targets'],
                        'settings': base_fixture()['settings'],
                        'wecom_sync_meta': base_fixture()['wecom_sync_meta'],
                    }
                if '/rpc/assessment_sales28_report_deals' in url:
                    return base_fixture()['report_deals']
                if '/rpc/assessment_director_manager_reports' in url:
                    return {'rows': base_fixture()['manager_reports']}
                if '/rpc/assessment_director_tasks_list' in url:
                    return base_fixture()['tasks_payload']
                raise AssertionError(f'意外请求: {url}')

            with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(mod, 'http_json', side_effect=fake_http):
                bundle = mod.fetch_live_bundle(date(2026, 12, 21), env_file=env_path)
            facts = mod.build_daily_facts(bundle, date(2026, 12, 21), mode='daily', manager_sync_status='ok')

            statuses = {s['name']: s['status'] for s in facts['sections']['data_freshness']['sources']}
            self.assertNotIn('pending_data', statuses.values())
            self.assertNotEqual(facts['overall_status'], '待补数')
            self.assertTrue(any('assessment_sync_facts_tables' in u for _, u in called_urls))
            self.assertTrue(any('assessment_sales28_report_deals' in u for _, u in called_urls))
            self.assertTrue(any('assessment_director_manager_reports' in u for _, u in called_urls))
            self.assertTrue(any('assessment_director_tasks_list' in u for _, u in called_urls))

    def test_show_deposit_true_and_missing_sources(self):
        fixture = base_fixture()
        fixture['settings'] = [{'key': 'total_target', 'value': '344680'}, {'key': 'show_deposit', 'value': 'true'}]
        facts = mod.build_daily_facts(fixture, date(2026, 12, 21))
        self.assertEqual(facts['sections']['performance']['total']['mtd_sales'], '9148')
        self.assertEqual(facts['sections']['data_freshness']['exclusions']['deposit_deals_excluded'], 0)

        missing = base_fixture()
        missing['manager_reports'] = None
        missing['tasks_payload'] = None
        missing['report_deals'] = None
        m_facts = mod.build_daily_facts(missing, date(2026, 12, 21))
        self.assertFalse(m_facts['is_green'])
        self.assertEqual(m_facts['overall_status'], '待补数')

    def test_cli_fixture_outputs_json_and_md(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture_path = Path(tmp) / 'fixture.json'
            out_json = Path(tmp) / 'facts.json'
            out_md = Path(tmp) / 'facts.md'
            fixture_path.write_text(json.dumps(base_fixture(), ensure_ascii=False), encoding='utf-8')
            buf = io.StringIO()
            with mock.patch('sys.stdout', buf):
                rc = mod.main([
                    '--mode', 'weekly',
                    '--date', '2026-12-21',
                    '--source', 'fixture',
                    '--fixture-path', str(fixture_path),
                    '--out-json', str(out_json),
                    '--out-md', str(out_md),
                ])
            self.assertEqual(rc, 0)
            loaded = json.loads(out_json.read_text(encoding='utf-8'))
            self.assertEqual(loaded['schema_version'], 'sales28.weekly_facts.v1')
            self.assertIn('weekly_review', loaded['sections'])

    def test_market_manager_report_is_visible_but_not_sales_reconciled(self):
        base_facts = mod.build_daily_facts(base_fixture(), date(2026, 12, 21))
        fixture = base_fixture()
        fixture['manager_reports'].append({
            'manager_name': '示例市场经理',
            'dept': '市场部',
            'report_date': '2026-12-20',
            'self_daily_sales': None,
            'self_mtd_sales': None,
            'self_monthly_target': None,
            'work_types': ['直播', '对接类'],
            'today_work': '合成市场部今日工作 13800138000',
            'tomorrow_plan': '推进合成直播脚本',
            'saturation': None,
            'estimated_hours': None,
            'item_count': None,
        })
        facts = mod.build_daily_facts(fixture, date(2026, 12, 21), mode='daily')
        sec = facts['sections']
        sec2 = sec['manager_reconciliation']

        # 市场部不得被当作会籍/泳训销售数据：业绩口径与无市场部日报时完全一致
        self.assertEqual(sec['performance']['total'], base_facts['sections']['performance']['total'])
        self.assertEqual(sec['performance']['departments'], base_facts['sections']['performance']['departments'])
        self.assertEqual(
            [x['name'] for x in sec['performance']['staff']],
            [x['name'] for x in base_facts['sections']['performance']['staff']],
        )
        self.assertNotIn('市场部', sec['performance']['departments'])
        self.assertEqual(sec2['discrepancy_count'], base_facts['sections']['manager_reconciliation']['discrepancy_count'])
        self.assertEqual(sec2['non_sales_report_count'], 1)
        self.assertEqual(sec2['sales_reconciled_report_count'], 2)

        market_item = next(x for x in sec2['reconciliation_items'] if x['dept'] == '市场部')
        self.assertEqual(market_item['manager_name'], '示例市场经理')
        self.assertFalse(market_item['sales_reconciled'])
        self.assertFalse(market_item['has_discrepancy'])
        self.assertEqual(market_item['daily_sales_check']['manager_reported'], None)
        self.assertEqual(market_item['daily_sales_check']['system_calculated'], None)
        self.assertEqual(market_item['daily_sales_check']['difference_manager_minus_system'], None)
        self.assertIsNone(market_item['daily_sales_check']['matched'])
        self.assertEqual(market_item['mtd_sales_check']['system_calculated_as_of_report_date'], None)
        self.assertEqual(market_item['monthly_target_check']['system_locked_140'], None)
        self.assertEqual(market_item['reconciliation_note'], '非销售部门，不参与销售业绩双向核账')
        self.assertEqual(market_item['tomorrow_plan_target_date'], '2026-12-21')
        self.assertTrue(market_item['tomorrow_plan_is_today'])

        sub = {x['manager_name']: x for x in sec2['manager_report_submission']}
        self.assertEqual(sub['示例市场经理']['dept'], '市场部')
        self.assertTrue(sub['示例市场经理']['submitted_yesterday'])
        self.assertEqual(sub['示例市场经理']['latest_report_date'], '2026-12-20')
        self.assertTrue(sub['冯迪']['submitted_yesterday'])
        self.assertTrue(sub['傅岩珂']['submitted_yesterday'])

        market_summary = sec2['managers']['示例市场经理']
        self.assertEqual(market_summary['dept'], '市场部')
        self.assertEqual(market_summary['total_reports'], 1)
        self.assertEqual(market_summary['latest_today_work'], '合成市场部今日工作 [手机号]')
        self.assertEqual(market_summary['latest_tomorrow_plan'], '推进合成直播脚本')
        self.assertIsNone(market_summary['latest_saturation'])
        self.assertIsNone(market_summary['latest_estimated_hours'])
        self.assertEqual(market_summary['recent_3d_work_type_distribution'], {'直播': 1, '对接类': 1})
        self.assertTrue(market_summary['tomorrow_plan_is_today'])

        md = mod.render_markdown(facts)
        self.assertIn('市场部·示例市场经理', md)
        self.assertIn('非销售部门，不参与销售核账', md)
        self.assertNotIn('市场部·示例市场经理 **⚠**', md)
        self.assertIn('非销售部门 1 条仅纳入提交与内容跟踪', md)
        self.assertNotIn('13800138000', md)
        self.assertNotIn('NaN', json.dumps(facts, ensure_ascii=False))

        # 周复盘覆盖率可见市场部，但不计算销售部门 7 日实绩/误报 0 元
        weekly = mod.build_daily_facts(fixture, date(2026, 12, 21), mode='weekly')
        wk = weekly['sections']['weekly_review']
        market_cov = next(x for x in wk['manager_coverage'] if x['dept'] == '市场部')
        self.assertEqual(market_cov['manager_name'], '示例市场经理')
        self.assertEqual(market_cov['submitted_days'], 1)
        self.assertFalse(market_cov['sales_reconciled'])
        self.assertIsNone(market_cov['dept_7d_sales'])
        self.assertIsNone(market_cov['dept_7d_deal_count'])
        market_weekly_md = mod.render_markdown(weekly)
        self.assertIn('市场部·示例市场经理 1/7', market_weekly_md)
        self.assertIn('非销售部门不参与销售核账', market_weekly_md)

    def test_market_manager_coverage_defaults_visible_before_report(self):
        facts = mod.build_daily_facts(base_fixture(), date(2026, 12, 21), mode='weekly')
        wk = facts['sections']['weekly_review']
        market_cov = next(x for x in wk['manager_coverage'] if x['dept'] == '市场部')
        self.assertEqual(market_cov['manager_name'], '市场部经理')
        self.assertEqual(market_cov['submitted_days'], 0)
        self.assertFalse(market_cov['sales_reconciled'])
        self.assertIsNone(market_cov['dept_7d_sales'])


if __name__ == '__main__':
    unittest.main()
