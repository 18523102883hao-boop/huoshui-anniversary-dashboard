#!/usr/bin/env python3
"""企微 OAuth 第 3 步验收最小服务回环测试（仅标准库 unittest，随机本地端口）。"""

import http.client
import json
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
import unittest
from urllib.parse import parse_qs, quote, urlencode, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import mock_wecom  # noqa: E402
import server as wv  # noqa: E402

CORP_ID = 'ww_test_corp_123'
AGENT_ID = '1000017'
APP_SECRET = 'unit-test-app-secret-not-real'
KNOWN_USERID = 'test-user-known'
UNKNOWN_USERID = 'stranger-user-x'
EXTERNAL_OPENID = 'external-openid-x'
MOCK_TOKEN_PREFIX = 'mock-access-token-'
TEST_ALIAS = 'test-account-A1'
SERVER_PATH = os.path.join(HERE, 'server.py')


def free_port():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def visible_text(body):
    return re.sub(r'<[^>]+>', '', body)


class LogCapture(object):
    def __init__(self):
        self.records = []
        self.logger = logging.getLogger('wecom_verify_test_%d' % id(self))
        self.logger.setLevel(logging.INFO)
        self.logger.propagate = False
        handler = logging.Handler()
        handler.emit = lambda record: self.records.append(record.getMessage())
        self.logger.addHandler(handler)

    @property
    def text(self):
        return '\n'.join(self.records)


class HttpResponse(object):
    def __init__(self, status, headers, set_cookies, body):
        self.status = status
        self.headers = headers
        self.set_cookies = set_cookies
        self.body = body


def http_request(port, path, method='GET', headers=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        conn.request(method, path, headers=headers or {})
        resp = conn.getresponse()
        body = resp.read().decode('utf-8', 'replace')
        hdrs = {}
        for key, value in resp.getheaders():
            key = key.lower()
            hdrs[key] = value if key not in hdrs else hdrs[key] + ', ' + value
        set_cookies = resp.headers.get_all('Set-Cookie') or []
        return HttpResponse(resp.status, hdrs, set_cookies, body)
    finally:
        conn.close()


class Harness(object):
    def __init__(self, *, ttl=300, live=False, dead_upstream=False,
                 mock_kwargs=None, env_overrides=None):
        self.port = free_port()
        self.capture = LogCapture()
        self.mock_server = None
        self.httpd = None
        self._threads = []
        if live:
            self.mock_base = None
            env = {
                'WECOM_CORP_ID': CORP_ID,
                'WECOM_REPORT_AGENT_ID': AGENT_ID,
                'WECOM_REPORT_APP_SECRET': APP_SECRET,
                'WECOM_OAUTH_REDIRECT_URI': 'https://28water.cn/wecom-verify/callback',
                'WECOM_TEST_USER_MAP': '%s=%s' % (KNOWN_USERID, TEST_ALIAS),
                'PORT': str(self.port),
                'STATE_TTL_SECONDS': str(ttl),
            }
            test_mode = False
        else:
            self.mock_server, mock_base = mock_wecom.start_mock_wecom(
                CORP_ID, APP_SECRET, **(mock_kwargs or {}))
            self.mock_base = mock_base
            if dead_upstream:
                self.mock_server.server_close()
                self.mock_server = None
            else:
                thread = threading.Thread(
                    target=self.mock_server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
                thread.start()
                self._threads.append(thread)
            env = {
                'WECOM_CORP_ID': CORP_ID,
                'WECOM_REPORT_AGENT_ID': AGENT_ID,
                'WECOM_REPORT_APP_SECRET': APP_SECRET,
                'WECOM_OAUTH_REDIRECT_URI': 'http://127.0.0.1:%d/wecom-verify/callback' % self.port,
                'WECOM_TEST_USER_MAP': '%s=%s' % (KNOWN_USERID, TEST_ALIAS),
                'PORT': str(self.port),
                'STATE_TTL_SECONDS': str(ttl),
                'WECOM_API_BASE': mock_base,
                'WECOM_AUTHORIZE_URL': mock_base + '/connect/oauth2/authorize',
            }
            test_mode = True
        if env_overrides:
            for key, value in env_overrides.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value
        self.config = wv.Config.from_env(env, test_mode=test_mode)
        self.config.port = self.port
        self.httpd = wv.make_server(self.config, logger=self.capture.logger)
        thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True)
        thread.start()
        self._threads.append(thread)
        self._wait_ready()

    def _wait_ready(self):
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            try:
                if self.request('/wecom-verify/healthz').status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.01)
        raise RuntimeError('server did not become ready')

    def request(self, path, method='GET', headers=None):
        return http_request(self.port, path, method=method, headers=headers)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close()
        return False

    def close(self):
        if self.httpd is not None:
            try:
                self.httpd.shutdown()
            finally:
                self.httpd.server_close()
            self.httpd = None
        if self.mock_server is not None:
            try:
                self.mock_server.shutdown()
            finally:
                self.mock_server.server_close()
            self.mock_server = None


def start_flow(harness, *, forwarded_https=False):
    headers = {'X-Forwarded-Proto': 'https'} if forwarded_https else None
    response = harness.request('/wecom-verify/start', headers=headers)
    assert response.status == 302, response.status
    location = response.headers.get('location', '')
    query = parse_qs(urlsplit(location).query, keep_blank_values=True)
    state = query.get('state', [''])[0]
    cookie_pair = response.set_cookies[0].split(';', 1)[0] if response.set_cookies else ''
    return response, location, query, state, cookie_pair


def callback_request(harness, state, cookie_pair, *, code='mock-known', headers=None):
    query = urlencode({'code': code, 'state': state})
    merged = dict(headers or {})
    if cookie_pair:
        merged['Cookie'] = cookie_pair
    return harness.request('/wecom-verify/callback?' + query, headers=merged)


def base_config_env():
    return {
        'WECOM_CORP_ID': CORP_ID,
        'WECOM_REPORT_AGENT_ID': AGENT_ID,
        'WECOM_REPORT_APP_SECRET': APP_SECRET,
        'WECOM_OAUTH_REDIRECT_URI': 'https://28water.cn/wecom-verify/callback',
        'WECOM_TEST_USER_MAP': '%s=%s' % (KNOWN_USERID, TEST_ALIAS),
        'PORT': '8781',
        'STATE_TTL_SECONDS': '300',
    }


class ConfigTests(unittest.TestCase):
    def test_valid_config_and_redacted_repr(self):
        env = base_config_env()
        config = wv.Config.from_env(env, test_mode=False)
        self.assertEqual(config.corp_id, CORP_ID)
        self.assertEqual(config.agent_id, AGENT_ID)
        self.assertEqual(config.redirect_uri, 'https://28water.cn/wecom-verify/callback')
        self.assertEqual(config.test_user_map, {KNOWN_USERID: TEST_ALIAS})
        self.assertEqual(config.port, 8781)
        self.assertEqual(config.state_ttl_seconds, 300)
        self.assertEqual(config.api_base, wv.DEFAULT_API_BASE)
        self.assertEqual(config.authorize_url, wv.DEFAULT_AUTHORIZE_URL)
        self.assertEqual(config.state_secret, wv._derive_state_secret(APP_SECRET))
        self.assertNotEqual(config.state_secret, APP_SECRET.encode('utf-8'))
        rendered = repr(config) + str(config)
        for forbidden in (APP_SECRET, CORP_ID, AGENT_ID, KNOWN_USERID, TEST_ALIAS):
            self.assertNotIn(forbidden, rendered)

    def test_invalid_config_values_rejected(self):
        cases = [
            ('WECOM_CORP_ID', ''),
            ('WECOM_CORP_ID', 'bad id!'),
            ('WECOM_REPORT_AGENT_ID', ''),
            ('WECOM_REPORT_AGENT_ID', 'abc'),
            ('WECOM_REPORT_APP_SECRET', ''),
            ('WECOM_OAUTH_REDIRECT_URI', ''),
            ('WECOM_OAUTH_REDIRECT_URI', 'http://28water.cn/wecom-verify/callback'),
            ('WECOM_OAUTH_REDIRECT_URI', 'https://28water.cn/wecom-verify/other'),
            ('WECOM_OAUTH_REDIRECT_URI', 'https://user:pw@28water.cn/wecom-verify/callback'),
            ('PORT', '0'),
            ('PORT', '70000'),
            ('PORT', 'abc'),
            ('STATE_TTL_SECONDS', '0'),
            ('STATE_TTL_SECONDS', '901'),
            ('STATE_TTL_SECONDS', 'abc'),
            ('WECOM_API_BASE', 'http://qyapi.weixin.qq.com'),
            ('WECOM_AUTHORIZE_URL', 'http://open.weixin.qq.com/connect/oauth2/authorize'),
        ]
        for key, value in cases:
            with self.subTest(key=key, value=value):
                env = base_config_env()
                env[key] = value
                with self.assertRaises(wv.ConfigError) as ctx:
                    wv.Config.from_env(env, test_mode=False)
                self.assertNotIn(APP_SECRET, str(ctx.exception))
        no_mapping = base_config_env()
        no_mapping.pop('WECOM_TEST_USER_MAP')
        with self.assertRaises(wv.ConfigError):
            wv.Config.from_env(no_mapping, test_mode=False)
        bad_json = base_config_env()
        bad_json['WECOM_TEST_USER_MAP'] = '{bad json'
        with self.assertRaises(wv.ConfigError):
            wv.Config.from_env(bad_json, test_mode=False)
        empty_json = base_config_env()
        empty_json['WECOM_TEST_USER_MAP'] = '{}'
        with self.assertRaises(wv.ConfigError):
            wv.Config.from_env(empty_json, test_mode=False)

    def test_test_user_map_formats(self):
        env = base_config_env()
        env['WECOM_TEST_USER_MAP'] = ''
        env['WECOM_TEST_USER_IDS'] = 'userA, userB'
        config = wv.Config.from_env(env, test_mode=False)
        self.assertEqual(config.test_user_map, {'userA': 'test-account-1', 'userB': 'test-account-2'})

        env = base_config_env()
        env['WECOM_TEST_USER_MAP'] = 'userA=A1, userB=A2'
        config = wv.Config.from_env(env, test_mode=False)
        self.assertEqual(config.test_user_map, {'userA': 'A1', 'userB': 'A2'})

        env = base_config_env()
        env['WECOM_TEST_USER_MAP'] = json.dumps({'userA': 'A1'})
        config = wv.Config.from_env(env, test_mode=False)
        self.assertEqual(config.test_user_map, {'userA': 'A1'})

        env = base_config_env()
        env['WECOM_TEST_USER_MAP'] = '"userA=A1,userB=A2"'
        config = wv.Config.from_env(env, test_mode=False)
        self.assertEqual(config.test_user_map, {'userA': 'A1', 'userB': 'A2'})

    def test_mode_url_rules(self):
        env = base_config_env()
        env['WECOM_OAUTH_REDIRECT_URI'] = 'http://127.0.0.1:8781/wecom-verify/callback'
        env['WECOM_API_BASE'] = 'http://127.0.0.1:8782'
        env['WECOM_AUTHORIZE_URL'] = 'http://127.0.0.1:8782/connect/oauth2/authorize'
        with self.assertRaises(wv.ConfigError):
            wv.Config.from_env(env, test_mode=False)
        config = wv.Config.from_env(env, test_mode=True)
        self.assertTrue(config.test_mode)
        self.assertEqual(config.api_base, 'http://127.0.0.1:8782')
        self.assertEqual(config.state_ttl_seconds, 300)
        env['WECOM_STATE_SECRET'] = 'explicit-state-secret'
        config = wv.Config.from_env(env, test_mode=True)
        self.assertEqual(config.state_secret, b'explicit-state-secret')


class StateTests(unittest.TestCase):
    SECRET = b'unit-test-state-secret'

    def test_state_format_alphanumeric_length_and_uniqueness(self):
        now = 1_700_000_000_000
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: now)
        issued = [manager.issue() for _ in range(256)]
        self.assertEqual(len({item.state for item in issued}), 256)
        self.assertEqual(len({item.nonce for item in issued}), 256)
        for item in issued:
            self.assertRegex(item.state, r'^[0-9a-zA-Z]{1,128}$')
            self.assertRegex(item.state, r'^[0-9a-f]{108}$')
            self.assertEqual(len(item.state), 108)
            self.assertLessEqual(len(item.state.encode('utf-8')), 128)
            self.assertNotIn('.', item.state)
            self.assertEqual(quote(item.state, safe=''), item.state)
            self.assertEqual(item.state[:32], item.nonce)
            self.assertRegex(item.nonce, r'^[0-9a-f]{32}$')
            self.assertEqual(item.iat, now)
            self.assertEqual(item.exp, now + 300 * 1000)
            self.assertNotIn(item.state, repr(item))

    def test_first_use_succeeds_then_replay_rejected(self):
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: 1_700_000_000_000)
        issued = manager.issue()
        valid, reason, nonce = manager.verify(issued.state, issued.state)
        self.assertTrue(valid)
        self.assertEqual(reason, 'ok')
        self.assertEqual(nonce, issued.nonce)
        valid, reason, nonce = manager.verify(issued.state, issued.state)
        self.assertFalse(valid)
        self.assertEqual(reason, 'replayed')
        self.assertIsNone(nonce)

    def test_failed_verify_does_not_consume_state(self):
        now = [1_700_000_000_000]
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: now[0])
        issued = manager.issue()
        other = manager.issue()
        self.assertEqual(manager.verify(issued.state, issued.state + 'x')[1], 'mismatch')
        self.assertEqual(manager.verify(issued.state, '')[1], 'missing')
        self.assertEqual(manager.verify('', issued.state)[1], 'missing')
        self.assertEqual(manager.verify(issued.state, other.state)[1], 'mismatch')
        tampered = issued.state[:-1] + ('0' if issued.state[-1] != '0' else '1')
        self.assertEqual(manager.verify(tampered, tampered)[1], 'signature')
        self.assertEqual(manager.verify(issued.state, issued.state)[0], True)
        self.assertEqual(manager.verify(other.state, other.state)[0], True)

    def test_tampered_and_noncompliant_states_rejected(self):
        now = 1_700_000_000_000
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: now)
        issued = manager.issue()

        def flip(index):
            replacement = '1' if issued.state[index] == '0' else '0'
            return issued.state[:index] + replacement + issued.state[index + 1:]

        for label, candidate in (
            ('nonce', flip(0)),
            ('expiry', flip(32)),
            ('signature', flip(64)),
            ('unknown', '0123456789abcdef' * 6 + '0123456789ab'),
        ):
            with self.subTest(case=label):
                self.assertEqual(manager.verify(candidate, candidate), (False, 'signature', None))
        legacy = 'eyJ2IjoxLCJuIjoiYWJjIn0.' + 'A' * 43
        self.assertEqual(manager.verify(legacy, legacy)[1], 'malformed')
        self.assertEqual(manager.verify('a' * 107 + '!', 'a' * 107 + '!')[1], 'malformed')
        self.assertEqual(manager.verify('a' * 129, 'a' * 129)[1], 'malformed')
        self.assertEqual(manager.verify('A' * 108, 'A' * 108)[1], 'malformed')
        self.assertEqual(manager.verify('a' * 107, 'a' * 107)[1], 'malformed')
        # 失败校验不消耗：正确 state 仍可首验通过
        self.assertEqual(manager.verify(issued.state, issued.state)[0], True)

    def test_expiry_boundary(self):
        clock = [1_700_000_000_000]
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: clock[0])
        almost = manager.issue()
        clock[0] += 300 * 1000 - 1
        self.assertEqual(manager.verify(almost.state, almost.state)[0], True)

        at_boundary = manager.issue()
        clock[0] = at_boundary.exp
        self.assertEqual(manager.verify(at_boundary.state, at_boundary.state), (False, 'expired', None))

        past = manager.issue()
        clock[0] = past.exp + 1
        self.assertEqual(manager.verify(past.state, past.state), (False, 'expired', None))

    def test_concurrent_replay_only_one_wins(self):
        manager = wv.StateManager(self.SECRET, 300, now_ms=lambda: 1_700_000_000_000)
        issued = manager.issue()
        workers = 16
        barrier = threading.Barrier(workers)
        results = []
        lock = threading.Lock()

        def worker():
            barrier.wait()
            outcome = manager.verify(issued.state, issued.state)
            with lock:
                results.append(outcome)

        threads = [threading.Thread(target=worker) for _ in range(workers)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(len(results), workers)
        self.assertEqual(sum(1 for item in results if item[0]), 1)
        self.assertEqual(sum(1 for item in results if item[1] == 'replayed'), workers - 1)


class HttpFlowTests(unittest.TestCase):
    def test_start_redirect_contract_and_cookie_attributes(self):
        with Harness() as h:
            response, location, query, state, cookie_pair = start_flow(h)
            parsed = urlsplit(location)
            self.assertEqual(
                parsed.scheme + '://' + parsed.netloc + parsed.path,
                h.mock_base + '/connect/oauth2/authorize')
            self.assertEqual(parsed.fragment, 'wechat_redirect')
            self.assertEqual(query.get('appid'), [CORP_ID])
            self.assertEqual(
                query.get('redirect_uri'),
                ['http://127.0.0.1:%d/wecom-verify/callback' % h.port])
            self.assertEqual(query.get('response_type'), ['code'])
            self.assertEqual(query.get('scope'), ['snsapi_base'])
            self.assertEqual(query.get('state'), [state])
            self.assertRegex(state, r'^[0-9a-zA-Z]{1,128}$')
            self.assertRegex(state, r'^[0-9a-f]{108}$')
            self.assertNotIn('.', state)
            self.assertEqual(cookie_pair, 'wv_state=' + state)
            cookie_text = response.set_cookies[0]
            self.assertIn('wv_state=' + state, cookie_text)
            for attr in ('Path=/wecom-verify', 'HttpOnly', 'SameSite=Lax', 'Max-Age=300'):
                self.assertIn(attr, cookie_text)
            self.assertNotIn('Secure', cookie_text)
            self.assertEqual(response.headers.get('cache-control'), 'no-store')
            self.assertEqual(response.headers.get('referrer-policy'), 'no-referrer')
            self.assertNotIn(state, h.capture.text)

    def test_secure_cookie_follows_forwarded_proto_in_test_mode(self):
        with Harness() as h:
            response, _location, _query, state, cookie_pair = start_flow(h, forwarded_https=True)
            self.assertIn('Secure', response.set_cookies[0])
            self.assertIn('HttpOnly', response.set_cookies[0])
            self.assertIn('SameSite=Lax', response.set_cookies[0])
            cleared = callback_request(
                h, state, cookie_pair, headers={'X-Forwarded-Proto': 'https'})
            self.assertEqual(cleared.status, 200)
            clear_cookie = cleared.set_cookies[0]
            self.assertIn('wv_state=;', clear_cookie)
            for attr in ('Path=/wecom-verify', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', 'Secure'):
                self.assertIn(attr, clear_cookie)

    def test_full_authorize_redirect_flow_success(self):
        with Harness() as h:
            _response, location, _query, state, cookie_pair = start_flow(h)
            parsed = urlsplit(location)
            mock_path = parsed.path + '?' + parsed.query + '&mock_user=known'
            authorize = http_request(parsed.port, mock_path)
            self.assertEqual(authorize.status, 302)
            callback_url = urlsplit(authorize.headers['location'])
            self.assertEqual(callback_url.port, h.port)
            self.assertEqual(callback_url.path, '/wecom-verify/callback')
            callback = h.request(
                callback_url.path + '?' + callback_url.query, headers={'Cookie': cookie_pair})
            self.assertEqual(callback.status, 200)
            visible = visible_text(callback.body)
            self.assertIn('登录成功', visible)
            self.assertIn('错误码：0', visible)
            self.assertIn('映射测试账号：' + TEST_ALIAS, visible)
            for hidden in (KNOWN_USERID, state, 'mock-known', APP_SECRET, MOCK_TOKEN_PREFIX):
                self.assertNotIn(hidden, callback.body)
            self.assertEqual(callback.headers.get('cache-control'), 'no-store')
            self.assertEqual(callback.headers.get('referrer-policy'), 'no-referrer')
            self.assertIn("default-src 'none'", callback.headers.get('content-security-policy', ''))
            self.assertIn('Max-Age=0', callback.set_cookies[0])
            self.assertEqual(h.mock_server.mock_state.gettoken_calls, 1)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 1)

    def test_direct_success_maps_test_account(self):
        with Harness() as h:
            _response, _location, _query, state, cookie_pair = start_flow(h)
            callback = callback_request(h, state, cookie_pair)
            self.assertEqual(callback.status, 200)
            visible = visible_text(callback.body)
            self.assertIn('登录成功', visible)
            self.assertIn('映射测试账号：' + TEST_ALIAS, visible)
            self.assertIn('错误码：0', visible)
            self.assertNotIn(KNOWN_USERID, callback.body)
            self.assertNotIn(state, callback.body)

    def test_replay_same_state_rejected(self):
        with Harness() as h:
            _response, _location, _query, state, cookie_pair = start_flow(h)
            first = callback_request(h, state, cookie_pair)
            self.assertEqual(first.status, 200)
            calls_after_first = h.mock_server.mock_state.userinfo_calls
            replay = callback_request(h, state, cookie_pair)
            self.assertEqual(replay.status, 400)
            visible = visible_text(replay.body)
            self.assertIn('重放拒绝', visible)
            self.assertIn('错误码：1006', visible)
            self.assertNotIn('登录成功', visible)
            self.assertNotIn(TEST_ALIAS, replay.body)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, calls_after_first)

    def test_expired_state_rejected(self):
        with Harness(ttl=1) as h:
            _response, _location, _query, state, cookie_pair = start_flow(h)
            time.sleep(1.15)
            response = callback_request(h, state, cookie_pair)
            self.assertEqual(response.status, 400)
            visible = visible_text(response.body)
            self.assertIn('过期拒绝', visible)
            self.assertIn('错误码：1005', visible)
            self.assertNotIn('登录成功', visible)
            self.assertNotIn(state, response.body)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 0)

    def test_cookie_mismatch_and_missing_rejected(self):
        with Harness() as h:
            _r, _l, _q, state_a, cookie_a = start_flow(h)
            _r, _l, _q, state_b, cookie_b = start_flow(h)
            mismatch = callback_request(h, state_a, cookie_b)
            self.assertEqual(mismatch.status, 400)
            visible = visible_text(mismatch.body)
            self.assertIn('Cookie 与 state 不一致', visible)
            self.assertIn('错误码：1002', visible)
            # 失败校验未消耗 state_a：正确 Cookie 首次仍成功
            success = callback_request(h, state_a, cookie_a)
            self.assertEqual(success.status, 200)
            self.assertIn('登录成功', visible_text(success.body))
            self.assertNotEqual(state_a, state_b)

            _r, _l, _q, state_c, cookie_c = start_flow(h)
            missing_cookie = callback_request(h, state_c, '')
            self.assertEqual(missing_cookie.status, 400)
            self.assertIn('缺少 state 或 Cookie', visible_text(missing_cookie.body))
            self.assertIn('错误码：1001', visible_text(missing_cookie.body))
            success_c = callback_request(h, state_c, cookie_c)
            self.assertEqual(success_c.status, 200)

            missing_query = h.request(
                '/wecom-verify/callback?code=mock-known', headers={'Cookie': cookie_c})
            self.assertEqual(missing_query.status, 400)
            self.assertIn('错误码：1001', visible_text(missing_query.body))

    def test_malformed_state_rejected(self):
        with Harness() as h:
            legacy = 'eyJ2IjoxLCJuIjoiYWJjIn0.' + 'A' * 43
            candidates = [
                legacy,
                'a' * 107 + '!',
                'a' * 129,
                'A' * 108,
                'a' * 107,
            ]
            for candidate in candidates:
                with self.subTest(candidate=candidate[:16]):
                    response = callback_request(
                        h, candidate, 'wv_state=' + candidate)
                    self.assertEqual(response.status, 400)
                    visible = visible_text(response.body)
                    self.assertIn('state 不合规', visible)
                    self.assertIn('错误码：1003', visible)
                    self.assertNotIn('登录成功', visible)
                    self.assertNotIn(candidate, response.body)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 0)

    def test_missing_code_rejected_and_consumes_state(self):
        with Harness() as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            missing = callback_request(h, state, cookie_pair, code='')
            self.assertEqual(missing.status, 400)
            visible = visible_text(missing.body)
            self.assertIn('缺少授权 code', visible)
            self.assertIn('错误码：1007', visible)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 0)
            retry = callback_request(h, state, cookie_pair, code='mock-known')
            self.assertEqual(retry.status, 400)
            self.assertIn('重放拒绝', visible_text(retry.body))
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 0)

    def test_unknown_and_external_account_rejected_no_auto_create(self):
        with Harness() as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            stranger = callback_request(h, state, cookie_pair, code='mock-stranger')
            self.assertEqual(stranger.status, 403)
            visible = visible_text(stranger.body)
            self.assertIn('陌生账号拒绝', visible)
            self.assertIn('错误码：2001', visible)
            self.assertNotIn('登录成功', visible)
            self.assertNotIn(UNKNOWN_USERID, stranger.body)
            self.assertNotIn(KNOWN_USERID, stranger.body)
            # 再次发起仍拒绝，不存在自动建号/持久化放行
            _r, _l, _q, state2, cookie2 = start_flow(h)
            again = callback_request(h, state2, cookie2, code='mock-stranger')
            self.assertEqual(again.status, 403)
            self.assertIn('错误码：2001', visible_text(again.body))
            # 外部联系人仅返回 openid，无 userid：同样拒绝
            _r, _l, _q, state3, cookie3 = start_flow(h)
            external = callback_request(h, state3, cookie3, code='mock-external')
            self.assertEqual(external.status, 403)
            self.assertIn('陌生账号拒绝', visible_text(external.body))
            self.assertIn('错误码：2002', visible_text(external.body))
            self.assertNotIn(EXTERNAL_OPENID, external.body)
            self.assertNotIn('登录成功', visible_text(external.body))

    def test_wecom_api_error_reports_numeric_errcode(self):
        with Harness() as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            response = callback_request(
                h, state, cookie_pair, code='mock-invalid-code')
            self.assertEqual(response.status, 502)
            visible = visible_text(response.body)
            self.assertIn('企微用户信息接口返回错误', visible)
            self.assertIn('错误码：3002', visible)
            self.assertIn('企微 errcode：40029', visible)
            for hidden in ('mock-invalid-code', state, APP_SECRET, MOCK_TOKEN_PREFIX):
                self.assertNotIn(hidden, response.body)

    def test_token_api_error_reports_numeric_errcode(self):
        with Harness(mock_kwargs={'token_errcode': 40013}) as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            response = callback_request(h, state, cookie_pair)
            self.assertEqual(response.status, 502)
            visible = visible_text(response.body)
            self.assertIn('获取企微凭证失败', visible)
            self.assertIn('错误码：3001', visible)
            self.assertIn('企微 errcode：40013', visible)
            self.assertNotIn(APP_SECRET, response.body)
            self.assertNotIn(MOCK_TOKEN_PREFIX, response.body)

    def test_upstream_unavailable_reports_3003(self):
        with Harness(dead_upstream=True) as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            response = callback_request(h, state, cookie_pair)
            self.assertEqual(response.status, 502)
            visible = visible_text(response.body)
            self.assertIn('企微接口不可达', visible)
            self.assertIn('错误码：3003', visible)
            self.assertNotIn('企微 errcode', visible)
            self.assertNotIn(APP_SECRET, response.body)
            self.assertNotIn(state, response.body)

    def test_token_expired_retries_once(self):
        with Harness(mock_kwargs={'expire_first_userinfo_token': True}) as h:
            _r, _l, _q, state, cookie_pair = start_flow(h)
            response = callback_request(h, state, cookie_pair)
            self.assertEqual(response.status, 200)
            self.assertIn('登录成功', visible_text(response.body))
            self.assertEqual(h.mock_server.mock_state.gettoken_calls, 2)
            self.assertEqual(h.mock_server.mock_state.userinfo_calls, 2)

    def test_mock_authorize_flow_scenarios(self):
        with Harness() as h:
            expectations = [
                ('known', 200, '登录成功'),
                ('stranger', 403, '错误码：2001'),
                ('external', 403, '错误码：2002'),
                ('api_error', 502, '企微 errcode：40029'),
            ]
            for scenario, expected_status, expected_text in expectations:
                with self.subTest(scenario=scenario):
                    _r, location, _q, _state, cookie_pair = start_flow(h)
                    parsed = urlsplit(location)
                    authorize = http_request(
                        parsed.port, parsed.path + '?' + parsed.query + '&mock_user=' + scenario)
                    self.assertEqual(authorize.status, 302)
                    callback_url = urlsplit(authorize.headers['location'])
                    response = h.request(
                        callback_url.path + '?' + callback_url.query,
                        headers={'Cookie': cookie_pair})
                    self.assertEqual(response.status, expected_status)
                    self.assertIn(expected_text, visible_text(response.body))
            parsed = urlsplit(start_flow(h)[1])
            bad_scope = http_request(
                parsed.port,
                parsed.path + '?' + parsed.query.replace('snsapi_base', 'snsapi_userinfo'))
            self.assertEqual(bad_scope.status, 400)
            self.assertIn('mock_authorize_invalid', bad_scope.body)

    def test_health_landing_and_route_errors(self):
        with Harness() as h:
            health = h.request('/wecom-verify/healthz')
            self.assertEqual(health.status, 200)
            self.assertEqual(json.loads(health.body), {
                'status': 'ok',
                'service': 'wecom-verify',
                'mode': 'test',
                'state_ttl_seconds': 300,
                'mapped_test_accounts': 1,
            })
            self.assertIn('application/json', health.headers.get('content-type', ''))
            self.assertEqual(health.headers.get('cache-control'), 'no-store')
            self.assertNotIn(APP_SECRET, health.body)
            self.assertNotIn(KNOWN_USERID, health.body)
            for path in ('/wecom-verify', '/wecom-verify/'):
                landing = h.request(path)
                self.assertEqual(landing.status, 200)
                self.assertIn('/wecom-verify/start', landing.body)
                self.assertIn("default-src 'none'", landing.headers.get('content-security-policy', ''))
                self.assertEqual(landing.headers.get('referrer-policy'), 'no-referrer')
            for path in ('/', '/wecom-verify/nope', '/wecom-verify/healthz/extra'):
                self.assertEqual(h.request(path).status, 404)
            post = h.request('/wecom-verify/start', method='POST')
            self.assertEqual(post.status, 405)
            self.assertEqual(post.headers.get('allow'), 'GET, HEAD')
            self.assertEqual(h.request('/wecom-verify/callback', method='DELETE').status, 405)
            self.assertEqual(h.request('/wecom-verify/start', method='OPTIONS').status, 405)
            head = h.request('/wecom-verify/healthz', method='HEAD')
            self.assertEqual(head.status, 200)
            self.assertEqual(head.body, '')

    def test_privacy_logs_and_pages_no_secrets(self):
        with Harness() as h:
            _r, _l, _q, state1, cookie1 = start_flow(h)
            success = callback_request(h, state1, cookie1)
            self.assertEqual(success.status, 200)
            replay = callback_request(h, state1, cookie1)
            self.assertEqual(replay.status, 400)
            _r, _l, _q, state2, cookie2 = start_flow(h)
            stranger = callback_request(h, state2, cookie2, code='mock-stranger')
            self.assertEqual(stranger.status, 403)
            logs = h.capture.text
            self.assertIn('event=start', logs)
            self.assertIn('event=callback', logs)
            self.assertIn('result=ok', logs)
            self.assertIn('result=state_replayed', logs)
            self.assertIn('result=unknown_account', logs)
            sensitive = [
                state1, state2, 'mock-known', 'mock-stranger', KNOWN_USERID,
                UNKNOWN_USERID, APP_SECRET, MOCK_TOKEN_PREFIX, 'mock-access-token',
            ]
            for value in sensitive:
                self.assertNotIn(value, logs)
                for body in (success.body, replay.body, stranger.body):
                    self.assertNotIn(value, body)
            self.assertNotIn('state=', logs)
            self.assertNotIn('access_token', logs)
            self.assertNotIn('userid', logs.lower())
            self.assertNotIn('secret', logs.lower())


class CliAndLiveTests(unittest.TestCase):
    @staticmethod
    def _subprocess_env(extra):
        env = {
            'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
            'PYTHONIOENCODING': 'utf-8',
        }
        env.update(extra)
        return env

    def test_cli_check_config_valid_and_invalid(self):
        env = base_config_env()
        env.update({
            'WECOM_OAUTH_REDIRECT_URI': 'http://127.0.0.1:8781/wecom-verify/callback',
            'WECOM_API_BASE': 'http://127.0.0.1:8782',
            'WECOM_AUTHORIZE_URL': 'http://127.0.0.1:8782/connect/oauth2/authorize',
        })
        result = subprocess.run(
            [sys.executable, SERVER_PATH, '--check-config', '--test-mode'],
            env=self._subprocess_env(env), capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(result.stdout)
        self.assertEqual(summary, {
            'ok': True,
            'mode': 'test',
            'bind': '127.0.0.1',
            'port': 8781,
            'state_ttl_seconds': 300,
            'test_accounts': 1,
            'redirect_host': '127.0.0.1',
            'redirect_path': '/wecom-verify/callback',
        })
        combined = result.stdout + result.stderr
        for hidden in (APP_SECRET, KNOWN_USERID, TEST_ALIAS):
            self.assertNotIn(hidden, combined)

        invalid_env = base_config_env()
        invalid_env['WECOM_REPORT_APP_SECRET'] = ''
        result = subprocess.run(
            [sys.executable, SERVER_PATH, '--check-config'],
            env=self._subprocess_env(invalid_env), capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 2)
        self.assertIn('config_error', result.stderr)

        live_env = base_config_env()
        result = subprocess.run(
            [sys.executable, SERVER_PATH, '--check-config'],
            env=self._subprocess_env(live_env), capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        live_summary = json.loads(result.stdout)
        self.assertEqual(live_summary['mode'], 'live')
        self.assertEqual(live_summary['redirect_host'], '28water.cn')
        self.assertEqual(live_summary['redirect_path'], '/wecom-verify/callback')

    def test_cli_server_starts_and_serves_healthz(self):
        port = free_port()
        env = base_config_env()
        env.update({
            'PORT': str(port),
            'WECOM_OAUTH_REDIRECT_URI': 'http://127.0.0.1:%d/wecom-verify/callback' % port,
            'WECOM_API_BASE': 'http://127.0.0.1:9',
            'WECOM_AUTHORIZE_URL': 'http://127.0.0.1:9/connect/oauth2/authorize',
        })
        proc = subprocess.Popen(
            [sys.executable, SERVER_PATH, '--test-mode'],
            env=self._subprocess_env(env),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 4.0
            health = None
            while time.monotonic() < deadline:
                try:
                    health = http_request(port, '/wecom-verify/healthz')
                    if health.status == 200:
                        break
                except OSError:
                    time.sleep(0.03)
            self.assertIsNotNone(health)
            self.assertEqual(health.status, 200)
            self.assertEqual(json.loads(health.body)['status'], 'ok')
            start = http_request(port, '/wecom-verify/start')
            self.assertEqual(start.status, 302)
            self.assertIn('HttpOnly', start.set_cookies[0])
            self.assertIn('SameSite=Lax', start.set_cookies[0])
        finally:
            proc.terminate()
            try:
                _out, err = proc.communicate(timeout=4)
            except subprocess.TimeoutExpired:
                proc.kill()
                _out, err = proc.communicate()
        state = parse_qs(urlsplit(start.headers.get('location', '')).query).get('state', [''])[0]
        self.assertRegex(state, r'^[0-9a-f]{108}$')
        self.assertNotIn(state, err)
        self.assertNotIn(APP_SECRET, err)
        self.assertNotIn(KNOWN_USERID, err)
        self.assertIn('event=start', err)

    def test_live_mode_start_contract_https_and_secure_cookie(self):
        with Harness(live=True) as h:
            response, location, query, state, _cookie_pair = start_flow(h)
            parsed = urlsplit(location)
            self.assertEqual(
                parsed.scheme + '://' + parsed.netloc + parsed.path,
                'https://open.weixin.qq.com/connect/oauth2/authorize')
            self.assertEqual(parsed.fragment, 'wechat_redirect')
            self.assertEqual(query.get('appid'), [CORP_ID])
            self.assertEqual(query.get('redirect_uri'), ['https://28water.cn/wecom-verify/callback'])
            self.assertEqual(query.get('response_type'), ['code'])
            self.assertEqual(query.get('scope'), ['snsapi_base'])
            self.assertRegex(state, r'^[0-9a-zA-Z]{1,128}$')
            self.assertEqual(len(state), 108)
            cookie_text = response.set_cookies[0]
            for attr in ('Path=/wecom-verify', 'HttpOnly', 'SameSite=Lax', 'Secure', 'Max-Age=300'):
                self.assertIn(attr, cookie_text)
            health = json.loads(h.request('/wecom-verify/healthz').body)
            self.assertEqual(health['mode'], 'live')
            self.assertEqual(health['state_ttl_seconds'], 300)
            self.assertEqual(health['mapped_test_accounts'], 1)
            bad = h.request(
                '/wecom-verify/callback?state=bad&code=x',
                headers={'Cookie': 'wv_state=bad'})
            self.assertEqual(bad.status, 400)
            self.assertIn('错误码：1003', visible_text(bad.body))
            self.assertIn('Secure', bad.set_cookies[0])
            self.assertIn('Max-Age=0', bad.set_cookies[0])
            self.assertNotIn('登录成功', visible_text(bad.body))


if __name__ == '__main__':
    unittest.main(verbosity=2)
