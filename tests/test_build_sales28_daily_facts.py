#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build_sales28_daily_facts.py 离线单元测试。"""

from datetime import date
import io
import json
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
            {'id': 14, 'name': '冯迪', 'role': 'coach', 'active': True, 'is_test': False},
            {'id': 17, 'name': '艾宏馨', 'role': 'coach', 'active': True, 'is_test': False},
            {'id': 21, 'name': '测试', 'role': 'sales', 'active': True, 'is_test': True},
        ],
        'targets': [
            {'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'period': '2026-12', 'target_value': 172340},
            {'scope': 'dept', 'dept': '泳训部', 'metric': '业绩', 'period': '2026-12', 'target_value': 172340},
            # 模拟线上同时存在的 NULL period 重复行，绝不可双倍叠加
            {'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'period': None, 'target_value': 172340},
            {'scope': 'person', 'staff_id': 1, 'metric': '业绩', 'period': '2026-12', 'target_value': 30000},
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
            # 测试单与定金应按硬口径排除
            {'dept': '会籍部', 'staff_name': '测试', 'deal_date': '2026-12-20', 'product': '年卡', 'amount': 9999},
            {'dept': '定金', 'staff_name': '朱宇', 'deal_date': '2026-12-20', 'product': '定金', 'amount': 500},
        ],
        'report_deals': [
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-21', 'product': '半年卡', 'amount': 1000, 'is_test': False, 'revoked_at': None},
            # 已撤销单必须排除
            {'dept': '会籍部', 'staff_name': '朱宇', 'deal_date': '2026-12-21', 'product': '半年卡', 'amount': 2000, 'is_test': False, 'revoked_at': '2026-12-21T07:50:00+08:00'},
        ],
        'report_pending_days': [],
        'worklogs': [
            {'staff_name': '朱宇', 'log_date': '2026-12-20', 'metrics': {'资源': 25, '电话': 70, '到访': 9}},
            {'staff_name': '艾宏馨', 'log_date': '2026-12-20', 'metrics': {'资源': 1, '电话': 5, '私教课': 3}},
        ],
        'manager_reports': [
            {
                'manager_name': '傅岩珂',
                'dept': '会籍部',
                'report_date': '2026-12-20',
                'self_daily_sales': '2898.00',
                'self_mtd_sales': '2898.00',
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
                'self_mtd_sales': '4000.00',  # 系统实绩 3250，正差 750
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
            'counts': {'open': 2, 'overdue': 1, 'pendingReview': 1, 'draft': 1, 'staleDraft48h': 1, 'done7d': 3},
            'tasks': [
                {'title': '复盘 99 新客转化', 'assigneeName': '傅岩珂', 'status': 'open', 'dueDate': '2026-12-19', 'isOverdue': True},
                {'title': '整理教练排班表', 'assigneeName': '冯迪', 'status': 'pending_review', 'dueDate': '2026-12-21'},
                {'title': '待审会议草稿', 'assigneeName': '张浩', 'status': 'draft', 'dueDate': '2026-12-22', 'draftAgeHours': 60},
            ],
        },
    }


class TestBuildSales28DailyFacts(unittest.TestCase):
    def test_exact_money_and_exclusions_and_bidirectional_checks(self):
        fixture = base_fixture()
        facts = mod.build_daily_facts(fixture, date(2026, 12, 21))

        # 1. 业绩排除测试单、撤销单、定金，并包含有效 report_deals
        tot = facts['sections']['performance']['total']
        self.assertEqual(tot['mtd_sales'], '7148')  # 2898 + 2250 + 1000 + 1000
        self.assertEqual(tot['today_sales'], '1000')
        self.assertEqual(tot['mtd_deal_count'], 4)
        self.assertEqual(facts['sections']['performance']['remaining_days_inclusive'], 11)

        ex = facts['sections']['data_freshness']['exclusions']
        self.assertEqual(ex['test_deals_excluded'], 1)
        self.assertEqual(ex['revoked_deals_excluded'], 1)
        self.assertEqual(ex['deposit_deals_excluded'], 1)
        self.assertEqual(ex['deposit_excluded_amount'], '500')

        # 2. 双向复核：目标差额、月累差额精准保留不覆盖
        rec = facts['sections']['manager_reconciliation']
        self.assertEqual(rec['discrepancy_count'], 2)
        by_mgr = {x['manager_name']: x for x in rec['reconciliation_items']}
        self.assertEqual(by_mgr['傅岩珂']['daily_sales_check']['difference_manager_minus_system'], '0')
        self.assertEqual(by_mgr['傅岩珂']['monthly_target_check']['difference_vs_locked_140'], '-2340')
        self.assertEqual(by_mgr['冯迪']['mtd_sales_check']['manager_reported'], '4000')
        self.assertEqual(by_mgr['冯迪']['mtd_sales_check']['system_calculated_as_of_report_date'], '3250')
        self.assertEqual(by_mgr['冯迪']['mtd_sales_check']['difference_manager_minus_system'], '750')
        self.assertEqual(by_mgr['冯迪']['monthly_target_check']['difference_vs_locked_140'], '-40')

        # 3. 过程漏斗告警（朱宇高过程低成交，冯迪/傅岩珂昨日漏填员工日报）
        alerts = facts['sections']['workload_funnel']['alerts']
        self.assertEqual([x['name'] for x in alerts['high_activity_low_sales']], ['朱宇'])
        missed_names = {x['name'] for x in alerts['missed_yesterday']}
        self.assertEqual(missed_names, {'冯迪', '傅岩珂'})

        # 4. 会议任务摘要正常统计
        tasks = facts['sections']['meeting_tasks']
        self.assertEqual(tasks['status'], 'ok')
        self.assertEqual(tasks['counts']['overdue'], 1)
        self.assertEqual(tasks['counts']['pending_review'], 1)

        # 5. 因双向复核存在差额，绝不报绿色
        self.assertFalse(facts['is_green'])
        self.assertEqual(facts['overall_status'], '需核对')

        # 6. Markdown 严禁「万」缩写
        md = mod.render_markdown(facts)
        self.assertNotIn('万', md)
        self.assertIn('344,680', md)
        self.assertIn('172,340', md)

    def test_show_deposit_true_includes_deposit(self):
        fixture = base_fixture()
        fixture['settings'] = [{'key': 'total_target', 'value': '344680'}, {'key': 'show_deposit', 'value': 'true'}]
        facts = mod.build_daily_facts(fixture, date(2026, 12, 21))
        self.assertEqual(facts['sections']['performance']['total']['mtd_sales'], '7648')
        self.assertEqual(facts['sections']['data_freshness']['exclusions']['deposit_deals_excluded'], 0)

    def test_missing_sources_never_report_green(self):
        fixture = base_fixture()
        fixture['manager_reports'] = None
        fixture['tasks_payload'] = None
        fixture['report_deals'] = None
        facts = mod.build_daily_facts(fixture, date(2026, 12, 21))
        self.assertFalse(facts['is_green'])
        self.assertEqual(facts['overall_status'], '待补数')
        self.assertEqual(facts['sections']['manager_reconciliation']['status'], 'pending_data')
        self.assertEqual(facts['sections']['meeting_tasks']['status'], 'pending_data')

    def test_cli_fixture_outputs_json_and_md(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture_path = Path(tmp) / 'fixture.json'
            out_json = Path(tmp) / 'facts.json'
            out_md = Path(tmp) / 'facts.md'
            fixture_path.write_text(json.dumps(base_fixture(), ensure_ascii=False), encoding='utf-8')
            buf = io.StringIO()
            with mock.patch('sys.stdout', buf):
                rc = mod.main([
                    '--date', '2026-12-21',
                    '--source', 'fixture',
                    '--fixture-path', str(fixture_path),
                    '--out-json', str(out_json),
                    '--out-md', str(out_md),
                ])
            self.assertEqual(rc, 0)
            self.assertTrue(out_json.is_file())
            self.assertTrue(out_md.is_file())
            loaded = json.loads(out_json.read_text(encoding='utf-8'))
            self.assertEqual(loaded['schema_version'], 'sales28.daily_facts.v1')


if __name__ == '__main__':
    unittest.main()
