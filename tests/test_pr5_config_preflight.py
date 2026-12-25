import subprocess
import tempfile
import unittest
from pathlib import Path


PREFLIGHT = Path(__file__).resolve().parents[1] / 'operations-console/deploy/s4-prod/check-pr5-config.py'


class Pr5ConfigPreflightTests(unittest.TestCase):
    def test_valid_legacy_formats_and_invalid_or_conflicting_mappings(self):
        cases = [
            ('valid normalized legacy', '+86 13800000006: LEGACY_SLOT', '13800000006=legacy_slot', True),
            ('invalid short number', '1=legacy_slot', '1=legacy_slot', False),
            ('mixed invalid previous', '1=legacy_slot,13800000006=legacy_slot', '13800000006=legacy_slot', False),
            ('mixed invalid candidate', '13800000006=legacy_slot', '13800000006=legacy_slot,broken', False),
            ('unsafe slot', '13800000006=legacy_slot', '13800000006=legacy_slot,13800000005=../unsafe', False),
            ('normalized conflict', '+8613800000006=other_slot,13800000006=legacy_slot', '13800000006=legacy_slot', False),
            ('lost mapping', '13800000006=legacy_slot,13800000005=other_slot', '13800000006=legacy_slot', False),
        ]
        for label, previous, candidate, valid in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                data = {
                    'previous-bff': f'DOUYIN_ACCOUNT_MAP={previous}\n',
                    'bff': f'DOUYIN_ACCOUNT_MAP={candidate}\n'
                           'DOUYIN_BRIDGE_URL=http://127.0.0.1:18881\n'
                           'MARKETING_AI_BRIDGE_URL=http://127.0.0.1:18883\n'
                           'MARKETING_AI_EGRESS_APPROVED=true\n'
                           'MARKETING_AI_BRIDGE_TOKEN=synthetic-private-value\n',
                    'douyin': 'DOUYIN_ALLOWED_SLOTS=legacy_slot,other_slot\nDOUYIN_DEFAULT_SLOT=legacy_slot\n',
                    'ai-bridge': 'MARKETING_AI_UPSTREAM_URL=https://example.invalid/model\n'
                                 'MARKETING_AI_EGRESS_APPROVED=true\n'
                                 'MARKETING_AI_BRIDGE_TOKEN=synthetic-private-value\n',
                    'sync': 'WECOM_MARKET_REPORT_DOC_ID=synthetic-doc\n'
                            'MARKET_REPORT_MAP_JSON={"synthetic-id":{"manager_name":"合成经理","dept":"市场部"}}\n',
                }
                args = []
                for key, value in data.items():
                    path = root / key
                    path.write_text(value, encoding='utf-8')
                    args.extend(('--' + key, str(path)))
                process = subprocess.run(['python3', str(PREFLIGHT), *args], capture_output=True, text=True, timeout=10)
                self.assertEqual(process.returncode, 0 if valid else 1)
                self.assertEqual(process.stdout.splitlines(), [
                    'douyin_slots=' + ('ok' if valid else 'blocked'), 'market_reports=ok', 'marketing_ai=ok',
                ])
                self.assertEqual(process.stderr, '')
