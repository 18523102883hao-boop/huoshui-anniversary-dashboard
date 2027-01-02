import importlib.util
from datetime import date
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock
import sys
from decimal import Decimal

MODULE = Path(__file__).resolve().parents[1] / 'scripts/targets2027/extract.py'
RENDER_SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/targets2027/render_sql.py'
spec = importlib.util.spec_from_file_location('targets2027_extract', MODULE)
extractor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extractor)
sys.path.insert(0, str(MODULE.parents[1]))
import build_sales28_daily_facts as daily


@unittest.skipUnless(extractor.SOURCE.is_file(), 'the approved workbook is not available')
class SourceExtractionTest(unittest.TestCase):
    def test_only_execution_sheets_are_read_and_monthly_values_reconcile(self):
        real_load = extractor.openpyxl.load_workbook

        class Guard:
            def __init__(self, workbook):
                self.workbook = workbook

            def __getitem__(self, key):
                if key not in ('总监五档', '经理执行档'):
                    raise AssertionError('unexpected sheet access')
                return self.workbook[key]

            def close(self):
                return self.workbook.close()

        with mock.patch.object(extractor.openpyxl, 'load_workbook', side_effect=lambda *a, **kw: Guard(real_load(*a, **kw))):
            result = extractor.extract()
        self.assertEqual(len(result['rows']), 480)
        rows = {(r['scope'], r['department'], r['tier'], r['month']): r['amount_yuan'] for r in result['rows']}
        self.assertNotEqual(rows['director', 'fitness', 140, 2], rows['manager', 'fitness', 140, 2])
        self.assertEqual(rows['director', 'sales', 140, 1], rows['manager', 'sales', 130, 1])
        self.assertEqual(rows['director', 'coach', 140, 1], rows['manager', 'coach', 130, 1])
        # 验证显式五档非反算（2027-01 经理 110% 会籍 76,000 + 泳训 85,000 = 161,000）
        tiers = [dict(row, target_year=2027) for row in result['rows']]
        departments, totals, settings_total, _ = daily._extract_dept_targets([], '2027-02', {'total_target': '999'}, tiers)
        self.assertEqual(departments['会籍部'][140], Decimal(rows['manager', 'sales', 140, 2]))
        self.assertEqual(departments['泳训部'][130], Decimal(rows['manager', 'coach', 130, 2]))
        self.assertEqual(departments['会籍部'][110], Decimal(rows['manager', 'sales', 110, 2]))
        self.assertEqual(totals[140], sum(Decimal(rows['manager', dept, 140, 2]) for dept in ('sales', 'coach')))
        self.assertIsNone(settings_total)
        # 端到端 build_daily_facts（2027-01 与 2027-02）含经理日报分部门核对与 targets_2027 三部合计
        bundle = {
            'staff': [
                {'id': '1', 'name': '合成顾问', 'role': 'sales', 'active': True, 'is_test': False},
                {'id': '2', 'name': '合成教练', 'role': 'coach', 'active': True, 'is_test': False},
            ],
            'wecom_deals': [
                {'dept': '会籍部', 'staff_name': '合成顾问', 'deal_date': '2027-01-02', 'product': '年卡', 'amount': '10000'},
                {'dept': '泳训部', 'staff_name': '合成教练', 'deal_date': '2027-01-02', 'product': '私教课', 'amount': '12000'},
            ],
            'worklogs': [],
            'targets': [{'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'period': None, 'target_value': 999999}],
            'target_tiers': tiers,
            'settings': [{'key': 'total_target', 'value': '999999'}],
            'wecom_sync_meta': [{'key': 'deals_last_sync', 'value': {'synced_at': '2027-01-02T08:00:00+08:00'}}],
            'manager_reports': [
                {'manager_name': '傅岩珂', 'dept': '会籍部', 'report_date': '2027-01-02', 'self_daily_sales': '10000', 'self_mtd_sales': '10000', 'self_monthly_target': '97000'},
                {'manager_name': '冯迪', 'dept': '泳训部', 'report_date': '2027-01-02', 'self_daily_sales': '12000', 'self_mtd_sales': '12000', 'self_monthly_target': '100000'},
            ],
        }
        jan_facts = daily.build_daily_facts(bundle, date(2027, 1, 2))
        perf_jan = jan_facts['sections']['performance']
        self.assertIsNone(perf_jan['settings_total_target'])
        self.assertEqual(perf_jan['targets_2027']['director']['three_dept_total']['140'], '200000')
        self.assertEqual(perf_jan['targets_2027']['manager']['three_dept_total']['140'], '215000')
        self.assertEqual(perf_jan['departments']['会籍部']['tiers']['140']['target'], '97000')
        self.assertEqual(perf_jan['departments']['泳训部']['tiers']['140']['target'], '108000')
        self.assertEqual(jan_facts['sections']['manager_reconciliation']['discrepancy_count'], 1)
        recon_by_dept = {x['dept']: x for x in jan_facts['sections']['manager_reconciliation']['reconciliation_items']}
        self.assertEqual(recon_by_dept['会籍部']['monthly_target_check']['difference_vs_locked_140'], '0')
        self.assertEqual(recon_by_dept['泳训部']['monthly_target_check']['difference_vs_locked_140'], '-8000')
        self.assertIn('2027-01-02', daily.render_markdown(jan_facts))
        # 缺目标 fail-closed：绝不回退旧表 999 或 123,100
        missing_bundle = dict(bundle, target_tiers=[])
        missing_facts = daily.build_daily_facts(missing_bundle, date(2027, 2, 2))
        self.assertIsNone(missing_facts['sections']['performance']['departments']['会籍部']['tiers']['140']['target'])
        self.assertIsNone(missing_facts['sections']['performance']['targets_2027'])
        missing, _, _, _ = daily._extract_dept_targets([{'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'target_value': 999}], '2027-02', {}, [])
        self.assertIsNone(missing['会籍部'][140])

    def test_render_sql_generates_dryrun_and_commit_scripts(self):
        with tempfile.TemporaryDirectory() as tmp:
            dry_path = Path(tmp) / 'dryrun.sql'
            commit_path = Path(tmp) / 'commit.sql'
            subprocess.run([sys.executable, str(RENDER_SCRIPT), '--output', str(dry_path)], check=True, capture_output=True)
            subprocess.run([sys.executable, str(RENDER_SCRIPT), '--commit', '--output', str(commit_path)], check=True, capture_output=True)
            dry_sql = dry_path.read_text(encoding='utf-8')
            commit_sql = commit_path.read_text(encoding='utf-8')
            self.assertTrue(dry_sql.endswith('ROLLBACK;\n'))
            self.assertTrue(commit_sql.endswith('COMMIT;\n'))
            self.assertIn('assessment_private.apply_department_targets_2027', dry_sql)
            self.assertEqual(dry_path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(commit_path.stat().st_mode & 0o777, 0o600)

    def test_another_workbook_cannot_be_substituted(self):
        with self.assertRaisesRegex(ValueError, '仅允许指定的执行源'):
            extractor.extract('/tmp/not-the-approved-source.xlsx')


if __name__ == '__main__':
    unittest.main()
