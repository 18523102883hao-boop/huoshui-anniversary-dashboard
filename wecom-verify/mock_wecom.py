#!/usr/bin/env python3
"""模拟企微端点（仅本地回环测试/演练用，零依赖，不连接真实企微）。

提供：
- GET /cgi-bin/gettoken
- GET /cgi-bin/auth/getuserinfo
- GET /connect/oauth2/authorize（模拟网页授权页，按 mock_user=known|stranger|external|api_error 回跳）

测试账号代码固定：
- mock-known    -> userid=test-user-known（应命中隔离映射）
- mock-stranger -> userid=stranger-user-x（应被陌生账号拒绝）
- mock-external -> openid=external-openid-x（应被拒绝，不建号）
- mock-api-error -> errcode=40029（模拟无效 code）
"""

import argparse
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlencode, urlsplit

DEFAULT_CORP_ID = 'ww_test_corp'
DEFAULT_APP_SECRET = 'test-app-secret'

DEFAULT_CODES = {
    'mock-known': {'errcode': 0, 'errmsg': 'ok', 'userid': 'test-user-known'},
    'mock-stranger': {'errcode': 0, 'errmsg': 'ok', 'userid': 'stranger-user-x'},
    'mock-external': {'errcode': 0, 'errmsg': 'ok', 'openid': 'external-openid-x'},
    'mock-api-error': {'errcode': 40029, 'errmsg': 'invalid code'},
}

MOCK_USER_CODES = {
    'known': 'mock-known',
    'stranger': 'mock-stranger',
    'external': 'mock-external',
    'api_error': 'mock-api-error',
}


class MockWecomState(object):
    def __init__(self, corp_id=DEFAULT_CORP_ID, app_secret=DEFAULT_APP_SECRET, *,
                 codes=None, token_errcode=0, expire_first_userinfo_token=False):
        self.corp_id = corp_id
        self.app_secret = app_secret
        self.codes = dict(DEFAULT_CODES)
        if codes:
            self.codes.update(codes)
        self.token_errcode = int(token_errcode or 0)
        self.expire_first_userinfo_token = bool(expire_first_userinfo_token)
        self.token = None
        self._token_version = 0
        self._expired_once = False
        self.gettoken_calls = 0
        self.userinfo_calls = 0
        self.authorize_calls = 0
        self._lock = threading.Lock()

    def handle_gettoken(self, corpid, corpsecret):
        with self._lock:
            self.gettoken_calls += 1
            if corpid != self.corp_id or corpsecret != self.app_secret:
                return {'errcode': 40001, 'errmsg': 'invalid credential'}
            if self.token_errcode:
                return {'errcode': self.token_errcode, 'errmsg': 'mock token error'}
            self._token_version += 1
            self.token = 'mock-access-token-%d' % self._token_version
            return {'errcode': 0, 'errmsg': 'ok', 'access_token': self.token, 'expires_in': 7200}

    def handle_userinfo(self, access_token, code):
        with self._lock:
            self.userinfo_calls += 1
            if not self.token or access_token != self.token:
                return {'errcode': 40014, 'errmsg': 'invalid access_token'}
            if self.expire_first_userinfo_token and not self._expired_once:
                self._expired_once = True
                self.token = None
                return {'errcode': 42001, 'errmsg': 'access_token expired'}
            payload = self.codes.get(code)
            if payload is None:
                return {'errcode': 40029, 'errmsg': 'invalid code'}
            return dict(payload)

    def authorize_code(self, mock_user):
        with self._lock:
            self.authorize_calls += 1
        return MOCK_USER_CODES.get(mock_user or 'known', 'mock-known')


def _first(query, name):
    values = query.get(name)
    return values[0] if values else ''


class MockWecomHandler(BaseHTTPRequestHandler):
    server_version = 'mock-wecom/1.0'
    sys_version = ''
    protocol_version = 'HTTP/1.0'

    def log_message(self, fmt, *args):
        return

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=True).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _send_text(self, status, text):
        body = text.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'text/plain; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _send_redirect(self, location):
        self.send_response(302)
        self.send_header('Location', location)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_POST(self):
        self._send_text(405, 'Method Not Allowed')

    def do_HEAD(self):
        self._send_text(405, 'Method Not Allowed')

    def do_GET(self):
        parsed = urlsplit(self.path)
        query = parse_qs(parsed.query, keep_blank_values=True)
        mock = self.server.mock_state
        if parsed.path == '/cgi-bin/gettoken':
            payload = mock.handle_gettoken(_first(query, 'corpid'), _first(query, 'corpsecret'))
            self._send_json(200, payload)
            return
        if parsed.path == '/cgi-bin/auth/getuserinfo':
            payload = mock.handle_userinfo(_first(query, 'access_token'), _first(query, 'code'))
            self._send_json(200, payload)
            return
        if parsed.path == '/connect/oauth2/authorize':
            appid = _first(query, 'appid')
            redirect_uri = _first(query, 'redirect_uri')
            response_type = _first(query, 'response_type')
            scope = _first(query, 'scope')
            state = _first(query, 'state')
            allowed_redirect = (
                redirect_uri.startswith('https://')
                or redirect_uri.startswith('http://127.0.0.1')
                or redirect_uri.startswith('http://localhost')
            )
            if (
                appid != mock.corp_id
                or response_type != 'code'
                or scope != 'snsapi_base'
                or not re.fullmatch(r'[0-9A-Za-z]{1,128}', state)
                or not allowed_redirect
            ):
                self._send_text(400, 'mock_authorize_invalid')
                return
            mock_user = _first(query, 'mock_user') or 'known'
            code = mock.authorize_code(mock_user)
            separator = '&' if '?' in redirect_uri else '?'
            location = redirect_uri + separator + urlencode({'code': code, 'state': state})
            self._send_redirect(location)
            return
        self._send_text(404, 'Not Found')


class MockWecomHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_mock_wecom(corp_id=DEFAULT_CORP_ID, app_secret=DEFAULT_APP_SECRET, *,
                     host='127.0.0.1', port=0, **state_kwargs):
    """启动回环模拟企微端点，返回 (server, base_url)；server.mock_state 保存计数与配置。"""
    mock_state = MockWecomState(corp_id, app_secret, **state_kwargs)
    server = MockWecomHTTPServer((host, port), MockWecomHandler)
    server.mock_state = mock_state
    base_url = 'http://%s:%d' % (host, server.server_address[1])
    server.base_url = base_url
    return server, base_url


def main(argv=None):
    parser = argparse.ArgumentParser(description='回环模拟企微端点（仅本地测试/演练）')
    parser.add_argument('--port', type=int, default=8782)
    parser.add_argument('--corp-id', default=os.environ.get('MOCK_CORP_ID', DEFAULT_CORP_ID))
    parser.add_argument('--app-secret', default=os.environ.get('MOCK_APP_SECRET', DEFAULT_APP_SECRET))
    args = parser.parse_args(argv)
    server, base_url = start_mock_wecom(args.corp_id, args.app_secret, port=args.port)
    print('mock wecom listening on %s (corp_id=%s)' % (base_url, args.corp_id), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
