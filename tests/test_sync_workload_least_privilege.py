#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sync_workload.py 最小权限迁移测试：只调用 ingester RPC，不直读/写 public 表，不回退匿名 key。"""

import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeResponse:
    def __init__(self, payload):
        self._data = json.dumps(payload, ensure_ascii=False).encode('utf-8')

    def read(self):
        return self._data

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class TestSyncWorkloadLeastPrivilege(unittest.TestCase):
    def _env_file(self, tmp, extra='TASK_INGEST_TOKEN=token_synthetic_123456\n'):
        p = Path(tmp) / 'task-ingester.env'
        p.write_text(
            'TASK_INGEST_BASE=https://mock.supabase.co\n'
            'TASK_INGEST_API_KEY=api_key_synthetic_123\n' + extra,
            encoding='utf-8',
        )
        return p

    def test_root_and_local_candidates_use_rpc_only(self):
        candidates = [REPO_ROOT / 'sync_workload.py', REPO_ROOT / 'operations-sync' / 'sync_workload.py']
        local_copy = Path.home() / '.local/share/huoshui-sync/sync_workload.py'
        if local_copy.is_file():
            candidates.append(local_copy)
        for index, path in enumerate(candidates):
            with self.subTest(path=str(path)), tempfile.TemporaryDirectory() as tmp:
                mod = load_module(path, f'sync_workload_candidate_{index}')
                env_file = self._env_file(tmp)
                requests = []

                def fake_urlopen(req, timeout=60):
                    requests.append(req)
                    if '/rpc/assessment_sync_staff_roster' in req.full_url:
                        return FakeResponse([
                            {'id': '1', 'name': '合成甲', 'role': 'sales', 'active': True, 'is_test': False},
                            {'id': '2', 'name': '合成乙', 'role': 'coach', 'active': True, 'is_test': False},
                        ])
                    if '/rpc/assessment_sync_workload_upsert' in req.full_url:
                        body = json.loads(req.data.decode('utf-8'))
                        return FakeResponse({'count': len(body['p_records'])})
                    raise AssertionError(f'不得再直读/直写 public 表: {req.full_url}')

                env_patch = {'SALES28_ENV_FILE': str(env_file), 'OPERATIONS_SUPABASE_URL': 'https://mock.supabase.co',
                             'OPERATIONS_SUPABASE_KEY': 'api_key_synthetic_123', 'TASK_INGEST_TOKEN': 'token_synthetic_123456'} if 'operations-sync' in str(path) else {'SALES28_ENV_FILE': str(env_file)}
                clean_env = {k: v for k, v in os.environ.items() if not k.startswith(('TASK_INGEST_', 'OPERATIONS_SUPABASE_', 'SUPABASE_', 'SALES28_'))}
                clean_env.update(env_patch)
                with (
                    mock.patch.dict(os.environ, clean_env, clear=True),
                    mock.patch.object(mod, 'urlopen', side_effect=fake_urlopen),
                    mock.patch('sys.stdout', io.StringIO()) as out,
                ):
                    records = [
                        {'name': '合成甲', 'date': '2026-12-20', 'role': 'sales', 'metrics': {'电话': 3}},
                        {'name': '合成乙', 'date': '2026-12-20', 'role': 'coach', 'metrics': {'私教课': 1}},
                    ]
                    mod.apply_records(records)
                self.assertEqual(len(requests), 2, str(path))
                self.assertIn('/rpc/assessment_sync_staff_roster', requests[0].full_url)
                self.assertIn('/rpc/assessment_sync_workload_upsert', requests[1].full_url)
                for req in requests:
                    self.assertNotIn('/rest/v1/staff?', req.full_url)
                    self.assertNotIn('/rest/v1/worklogs?', req.full_url)
                    headers = {k.lower(): v for k, v in req.header_items()}
                    self.assertEqual(headers.get('authorization'), 'Bearer token_synthetic_123456')
                    self.assertEqual(headers.get('apikey'), 'api_key_synthetic_123')
                upsert_body = json.loads(requests[1].data.decode('utf-8'))
                self.assertEqual(upsert_body['p_records'][0], {
                    'staff_name': '合成甲', 'log_date': '2026-12-20', 'role': 'sales', 'metrics': {'电话': 3}
                })
                self.assertIn('已通过最小权限 RPC 幂等写入 2 条日报', out.getvalue())

    def test_roster_mismatch_rejects_before_upsert(self):
        mod = load_module(REPO_ROOT / 'sync_workload.py', 'sync_workload_root_mismatch')
        with tempfile.TemporaryDirectory() as tmp:
            env_file = self._env_file(tmp)
            requests = []

            def fake_urlopen(req, timeout=60):
                requests.append(req)
                return FakeResponse([{'id': '1', 'name': '合成甲', 'role': 'sales', 'active': False, 'is_test': False}])

            clean_env = {k: v for k, v in os.environ.items() if not k.startswith(('TASK_INGEST_', 'OPERATIONS_SUPABASE_', 'SUPABASE_', 'SALES28_'))}
            clean_env['SALES28_ENV_FILE'] = str(env_file)
            with mock.patch.dict(os.environ, clean_env, clear=True), mock.patch.object(mod, 'urlopen', side_effect=fake_urlopen):
                with self.assertRaisesRegex(RuntimeError, '员工或部门映射不匹配'):
                    mod.apply_records([{'name': '合成甲', 'date': '2026-12-20', 'role': 'sales', 'metrics': {}}])
            self.assertEqual(len(requests), 1)
            self.assertIn('/rpc/assessment_sync_staff_roster', requests[0].full_url)

    def test_missing_ingester_token_raises_even_with_legacy_admin_token(self):
        mod = load_module(REPO_ROOT / 'sync_workload.py', 'sync_workload_root_no_token')
        with tempfile.TemporaryDirectory() as tmp:
            env_file = self._env_file(tmp, extra='')
            clean_env = {k: v for k, v in os.environ.items() if not k.startswith(('TASK_INGEST_', 'OPERATIONS_SUPABASE_', 'SUPABASE_', 'SALES28_'))}
            clean_env.update({'SALES28_ENV_FILE': str(env_file), 'SUPABASE_ACCESS_TOKEN': 'legacy_admin_token_should_not_be_used'})
            with mock.patch.dict(os.environ, clean_env, clear=True):
                with self.assertRaisesRegex(RuntimeError, '缺少最小权限同步配置'):
                    mod.apply_records([{'name': '合成甲', 'date': '2026-12-20', 'role': 'sales', 'metrics': {}}])

    def test_operations_sync_deals_reads_roster_via_rpc(self):
        text = (REPO_ROOT / 'operations-sync' / 'sync_deals.py').read_text(encoding='utf-8')
        self.assertIn("'/rest/v1/rpc/assessment_sync_staff_roster'", text)
        self.assertNotIn("'/rest/v1/staff?select=name,role,active,is_test&limit=1000'", text)


if __name__ == '__main__':
    unittest.main()
