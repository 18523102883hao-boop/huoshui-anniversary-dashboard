import importlib.util
from pathlib import Path
import unittest
from unittest import mock
import sys
from decimal import Decimal

MODULE = Path(__file__).resolve().parents[1] / 'scripts/targets2027/extract.py'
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

        with mock.patch.object(extractor.openpyxl, 'load_workbook', side_effect=lambda *a, **kw: Guard(real_load(*a, **kw))):
            result = extractor.extract()
        self.assertEqual(len(result['rows']), 480)
        rows = {(r['scope'], r['department'], r['tier'], r['month']): r['amount_yuan'] for r in result['rows']}
        self.assertNotEqual(rows['director', 'fitness', 140, 2], rows['manager', 'fitness', 140, 2])
        tiers = [dict(row, target_year=2027) for row in result['rows']]
        departments, totals, settings_total, _ = daily._extract_dept_targets([], '2027-02', {'total_target': '999'}, tiers)
        self.assertEqual(departments['会籍部'][140], Decimal(rows['manager', 'sales', 140, 2]))
        self.assertEqual(departments['泳训部'][130], Decimal(rows['manager', 'coach', 130, 2]))
        self.assertEqual(departments['会籍部'][110], Decimal(rows['manager', 'sales', 110, 2]))
        self.assertEqual(totals[140], sum(Decimal(rows['manager', dept, 140, 2]) for dept in ('sales', 'coach')))
        self.assertIsNone(settings_total)
        missing, _, _, _ = daily._extract_dept_targets([{'scope': 'dept', 'dept': '会籍部', 'metric': '业绩', 'target_value': 999}], '2027-02', {}, [])
        self.assertIsNone(missing['会籍部'][140])

    def test_another_workbook_cannot_be_substituted(self):
        with self.assertRaisesRegex(ValueError, '仅允许指定的执行源'):
            extractor.extract('/tmp/not-the-approved-source.xlsx')


if __name__ == '__main__':
    unittest.main()
