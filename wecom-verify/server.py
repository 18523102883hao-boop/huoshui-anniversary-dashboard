#!/usr/bin/env python3
"""企业微信 OAuth 第 3 步真机验收最小服务（Python 3.9+，仅标准库，零外部依赖）。

安全红线：
1. 只监听 127.0.0.1，由 28water.cn 的 nginx HTTPS 反向代理挂在 /wecom-verify/ 下；
2. state 严格遵循企微网页授权规范：仅 [0-9a-f] 小写字母数字、总长 108 字节（<=128 字节）：
   32 位随机 nonce + 12 位毫秒过期时间 + 64 位 HMAC-SHA256（域 wecom_state:v2:<nonce>:<exp>），无点号；
3. state 绑定 HttpOnly + SameSite=Lax（生产强制 Secure）Cookie，支持 TTL 过期、一次性消费与重放防护；
4. 使用 code 直连企微接口（绕过系统代理）换取成员 UserId，只有预先绑定的隔离测试员工映射才放行，
   陌生/未映射账号一律安全拒绝且不自动建号；无任何数据库、不写真实客户数据；
5. 日志与结果页绝不出现 code、state 原文、UserId、access_token、app secret 或任何密钥。
"""

import argparse
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

BASE_PATH = '/wecom-verify'
COOKIE_NAME = 'wv_state'

STATE_HMAC_DOMAIN = 'wecom_state:v2:'
STATE_NONCE_HEX_LENGTH = 32
STATE_EXP_HEX_LENGTH = 12
STATE_SIG_HEX_LENGTH = 64
STATE_HEX_LENGTH = STATE_NONCE_HEX_LENGTH + STATE_EXP_HEX_LENGTH + STATE_SIG_HEX_LENGTH
STATE_MAX_BYTES = 128
STATE_MAX_TRACKED_NONCES = 10000
STATE_SECRET_DERIVE_LABEL = b'wecom_verify_state_key:v1'

DEFAULT_PORT = 8781
DEFAULT_STATE_TTL_SECONDS = 300
MIN_STATE_TTL_SECONDS = 1
MAX_STATE_TTL_SECONDS = 900
DEFAULT_API_BASE = 'https://qyapi.weixin.qq.com'
DEFAULT_AUTHORIZE_URL = 'https://open.weixin.qq.com/connect/oauth2/authorize'
DEFAULT_REDIRECT_URI = 'https://28water.cn/wecom-verify/callback'
TOKEN_REFRESH_LEAD_SECONDS = 300
TOKEN_EXPIRED_CODES = (40014, 42001)
HTTP_TIMEOUT_MS = 8000
MAX_CODE_LENGTH = 512
MAX_RESPONSE_BYTES = 64 * 1024

# 结果页数值错误码（仅测试结论与数值，不含任何敏感原文）
RC_SUCCESS = 0
RC_STATE_MISSING = 1001
RC_STATE_MISMATCH = 1002
RC_STATE_MALFORMED = 1003
RC_STATE_SIGNATURE = 1004
RC_STATE_EXPIRED = 1005
RC_STATE_REPLAYED = 1006
RC_CODE_MISSING = 1007
RC_UNKNOWN_ACCOUNT = 2001
RC_EXTERNAL_NOT_MEMBER = 2002
RC_TOKEN_API_ERROR = 3001
RC_USERINFO_API_ERROR = 3002
RC_UPSTREAM_UNAVAILABLE = 3003

RESULT_STATUS = {'success': 200, 'rejected': 400, 'denied': 403, 'error': 502}


class ConfigError(ValueError):
    """配置错误；消息只包含变量名或原因，绝不包含任何变量值。"""


def _env_text(env, name):
    raw = env.get(name)
    if raw is None:
        return ''
    text = str(raw).strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in ('"', "'"):
        text = text[1:-1]
    return text


def _derive_state_secret(app_secret):
    return hmac.new(app_secret.encode('utf-8'), STATE_SECRET_DERIVE_LABEL, hashlib.sha256).digest()


def _valid_http_url(raw, *, allow_http_local, require_path=None):
    if not raw or any(ch.isspace() or ord(ch) < 0x20 for ch in raw):
        return None
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError:
        return None
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        return None
    host = (parsed.hostname or '').lower()
    if not host:
        return None
    if parsed.scheme == 'https':
        pass
    elif parsed.scheme == 'http' and allow_http_local and host in ('127.0.0.1', 'localhost'):
        pass
    else:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    if require_path == 'callback' and not parsed.path.endswith('/callback'):
        return None
    return parsed


def _parse_test_user_map(env):
    raw_map = _env_text(env, 'WECOM_TEST_USER_MAP')
    raw_ids = _env_text(env, 'WECOM_TEST_USER_IDS')
    mapping = {}
    if raw_map:
        if raw_map.startswith('{'):
            try:
                data = json.loads(raw_map)
            except ValueError:
                raise ConfigError('WECOM_TEST_USER_MAP JSON 格式不合规')
            if not isinstance(data, dict):
                raise ConfigError('WECOM_TEST_USER_MAP 必须是对象映射')
            for key, value in data.items():
                mapping[str(key).strip()] = str(value).strip()
        else:
            for index, entry in enumerate([part.strip() for part in raw_map.split(',') if part.strip()], 1):
                if '=' in entry:
                    userid, _, alias = entry.partition('=')
                    mapping[userid.strip()] = alias.strip()
                else:
                    mapping[entry] = 'test-account-%d' % index
    elif raw_ids:
        for index, userid in enumerate([part.strip() for part in raw_ids.split(',') if part.strip()], 1):
            mapping[userid] = 'test-account-%d' % index
    if not mapping:
        raise ConfigError('WECOM_TEST_USER_IDS / WECOM_TEST_USER_MAP 至少绑定一位隔离测试员工')
    for userid, alias in mapping.items():
        if not userid or len(userid) > 64 or any(ch.isspace() or ord(ch) < 0x20 for ch in userid):
            raise ConfigError('隔离测试员工 UserId 映射格式不合规')
        if not alias or len(alias) > 64 or any(ord(ch) < 0x20 for ch in alias):
            raise ConfigError('隔离测试账号别名格式不合规')
    return mapping


class Config(object):
    def __init__(self, *, corp_id, agent_id, app_secret, redirect_uri, test_user_map,
                 port, state_ttl_seconds, state_secret, api_base, authorize_url, test_mode):
        self.corp_id = corp_id
        self.agent_id = agent_id
        self.app_secret = app_secret
        self.redirect_uri = redirect_uri
        self.test_user_map = test_user_map
        self.port = port
        self.state_ttl_seconds = state_ttl_seconds
        self.state_secret = state_secret
        self.api_base = api_base
        self.authorize_url = authorize_url
        self.test_mode = test_mode

    @classmethod
    def from_env(cls, env=None, *, test_mode=False):
        env = os.environ if env is None else env
        corp_id = _env_text(env, 'WECOM_CORP_ID')
        if not re.fullmatch(r'[A-Za-z0-9_-]{4,64}', corp_id):
            raise ConfigError('WECOM_CORP_ID 缺失或格式不合规')
        agent_id = _env_text(env, 'WECOM_REPORT_AGENT_ID')
        if not re.fullmatch(r'\d{1,16}', agent_id):
            raise ConfigError('WECOM_REPORT_AGENT_ID 缺失或格式不合规')
        app_secret = _env_text(env, 'WECOM_REPORT_APP_SECRET')
        if not app_secret or any(ch.isspace() or ord(ch) < 0x20 for ch in app_secret):
            raise ConfigError('WECOM_REPORT_APP_SECRET 缺失或格式不合规')

        redirect_uri = _env_text(env, 'WECOM_OAUTH_REDIRECT_URI')
        parsed_redirect = _valid_http_url(redirect_uri, allow_http_local=test_mode, require_path='callback')
        if not parsed_redirect:
            raise ConfigError('WECOM_OAUTH_REDIRECT_URI 缺失、非 HTTPS 或路径不以 /callback 结尾')

        port_text = _env_text(env, 'PORT') or str(DEFAULT_PORT)
        if not re.fullmatch(r'\d{1,5}', port_text):
            raise ConfigError('PORT 格式不合规')
        port = int(port_text)
        if not (1 <= port <= 65535):
            raise ConfigError('PORT 超出范围')

        ttl_text = _env_text(env, 'STATE_TTL_SECONDS') or str(DEFAULT_STATE_TTL_SECONDS)
        if not re.fullmatch(r'\d{1,4}', ttl_text):
            raise ConfigError('STATE_TTL_SECONDS 格式不合规')
        state_ttl_seconds = int(ttl_text)
        if not (MIN_STATE_TTL_SECONDS <= state_ttl_seconds <= MAX_STATE_TTL_SECONDS):
            raise ConfigError('STATE_TTL_SECONDS 超出范围')

        api_base = _env_text(env, 'WECOM_API_BASE') or DEFAULT_API_BASE
        parsed_api = _valid_http_url(api_base, allow_http_local=test_mode)
        if not parsed_api:
            raise ConfigError('WECOM_API_BASE 格式不合规（仅测试模式允许回环 HTTP）')
        authorize_url = _env_text(env, 'WECOM_AUTHORIZE_URL') or DEFAULT_AUTHORIZE_URL
        parsed_authorize = _valid_http_url(authorize_url, allow_http_local=test_mode)
        if not parsed_authorize:
            raise ConfigError('WECOM_AUTHORIZE_URL 格式不合规（仅测试模式允许回环 HTTP）')

        raw_state_secret = _env_text(env, 'WECOM_STATE_SECRET')
        if raw_state_secret and any(ord(ch) < 0x20 for ch in raw_state_secret):
            raise ConfigError('WECOM_STATE_SECRET 格式不合规')
        state_secret = raw_state_secret.encode('utf-8') if raw_state_secret else _derive_state_secret(app_secret)
        test_user_map = _parse_test_user_map(env)

        return cls(
            corp_id=corp_id,
            agent_id=agent_id,
            app_secret=app_secret,
            redirect_uri=redirect_uri,
            test_user_map=test_user_map,
            port=port,
            state_ttl_seconds=state_ttl_seconds,
            state_secret=state_secret,
            api_base=api_base.rstrip('/'),
            authorize_url=authorize_url.rstrip('/'),
            test_mode=bool(test_mode),
        )

    def __repr__(self):
        parsed = urlsplit(self.redirect_uri)
        return (
            'Config(corp_id=***, agent_id=***, app_secret=***, redirect_uri=%s://%s%s, '
            'test_accounts=%d, port=%d, state_ttl_seconds=%d, test_mode=%s)'
            % (parsed.scheme, parsed.netloc, parsed.path, len(self.test_user_map),
               self.port, self.state_ttl_seconds, 'true' if self.test_mode else 'false')
        )

    __str__ = __repr__


class IssuedState(object):
    def __init__(self, state, nonce, iat, exp):
        self.state = state
        self.nonce = nonce
        self.iat = iat
        self.exp = exp

    def __repr__(self):
        return 'IssuedState(nonce=***, iat=%d, exp=%d)' % (self.iat, self.exp)


def _safe_equal(left, right):
    if not isinstance(left, str) or not isinstance(right, str):
        return False
    a = left.encode('utf-8', 'surrogateescape')
    b = right.encode('utf-8', 'surrogateescape')
    if not a or len(a) != len(b):
        return False
    return hmac.compare_digest(a, b)


def sign_state(nonce, exp_hex, secret):
    """state 签名：HMAC-SHA256(secret, 'wecom_state:v2:<nonce>:<exp_hex>') -> 64 位小写 hex。"""
    message = ('%s%s:%s' % (STATE_HMAC_DOMAIN, nonce, exp_hex)).encode('ascii')
    return hmac.new(secret, message, hashlib.sha256).hexdigest()


class StateManager(object):
    """合规 state 签发/校验：108 位小写 hex（32 nonce + 12 exp + 64 HMAC），一次性、防重放、防 CSRF。"""

    def __init__(self, secret, ttl_seconds, now_ms=None):
        if not isinstance(secret, (bytes, bytearray)) or not secret:
            raise ValueError('state secret is required')
        self._secret = bytes(secret)
        self._ttl_ms = int(ttl_seconds) * 1000
        self._now_ms = now_ms if now_ms is not None else (lambda: int(time.time() * 1000))
        self._used = {}
        self._lock = threading.Lock()

    def issue(self):
        iat = int(self._now_ms())
        exp = iat + self._ttl_ms
        if exp < 0 or exp > 0xFFFFFFFFFFFF:
            raise ValueError('state expiry out of range')
        nonce = secrets.token_hex(STATE_NONCE_HEX_LENGTH // 2)
        exp_hex = format(exp, '012x')
        state = nonce + exp_hex + sign_state(nonce, exp_hex, self._secret)
        return IssuedState(state=state, nonce=nonce, iat=iat, exp=exp)

    def _sweep(self, current):
        for nonce in [key for key, exp in self._used.items() if exp <= current]:
            del self._used[nonce]
        while len(self._used) >= STATE_MAX_TRACKED_NONCES:
            oldest = next(iter(self._used))
            del self._used[oldest]

    def verify(self, query_state=None, cookie_state=None):
        """返回 (valid, reason, nonce)；失败校验不消耗 state，成功后立即一次性消费 nonce。"""
        if not isinstance(query_state, str) or not isinstance(cookie_state, str) or not query_state or not cookie_state:
            return False, 'missing', None
        if not _safe_equal(query_state, cookie_state):
            return False, 'mismatch', None
        if (
            len(query_state.encode('utf-8', 'surrogateescape')) > STATE_MAX_BYTES
            or len(query_state) != STATE_HEX_LENGTH
            or not re.fullmatch(r'[0-9a-f]+', query_state)
        ):
            return False, 'malformed', None
        exp_end = STATE_NONCE_HEX_LENGTH + STATE_EXP_HEX_LENGTH
        nonce = query_state[:STATE_NONCE_HEX_LENGTH]
        exp_hex = query_state[STATE_NONCE_HEX_LENGTH:exp_end]
        signature = query_state[exp_end:]
        expected = sign_state(nonce, exp_hex, self._secret)
        if not _safe_equal(signature, expected):
            return False, 'signature', None
        exp = int(exp_hex, 16)
        current = int(self._now_ms())
        if exp <= current:
            return False, 'expired', None
        with self._lock:
            self._sweep(current)
            if nonce in self._used:
                return False, 'replayed', None
            self._used[nonce] = exp
        return True, 'ok', nonce


def build_state_cookie(state, *, secure, max_age_seconds, path=BASE_PATH):
    secure_part = '; Secure' if secure else ''
    return '%s=%s; Path=%s; HttpOnly; SameSite=Lax; Max-Age=%d%s' % (
        COOKIE_NAME, state, path, int(max_age_seconds), secure_part)


def build_cleared_state_cookie(*, secure, path=BASE_PATH):
    secure_part = '; Secure' if secure else ''
    return '%s=; Path=%s; HttpOnly; SameSite=Lax; Max-Age=0%s' % (COOKIE_NAME, path, secure_part)


class WecomError(Exception):
    """企微接口错误；只保留阶段与数值错误码，绝不携带 URL、code、token 或密钥。"""

    def __init__(self, stage, errcode=None):
        Exception.__init__(self, stage)
        self.stage = stage
        self.errcode = errcode if isinstance(errcode, int) and not isinstance(errcode, bool) else None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class WecomClient(object):
    """直连企微 API（ProxyHandler({}) 绕过系统/环境变量代理），token 仅驻留内存且绝不写日志。"""

    def __init__(self, api_base, corp_id, app_secret, *, timeout_ms=HTTP_TIMEOUT_MS, monotonic=time.monotonic):
        self._api_base = api_base.rstrip('/')
        self._corp_id = corp_id
        self._app_secret = app_secret
        self._timeout_seconds = max(0.1, float(timeout_ms) / 1000.0)
        self._monotonic = monotonic
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        self._token = None
        self._token_expires_at = 0.0
        self._lock = threading.Lock()

    def _get_json(self, path, params, stage):
        query = urllib.parse.urlencode(params)
        request = urllib.request.Request(
            '%s%s?%s' % (self._api_base, path, query),
            method='GET',
            headers={'Accept': 'application/json', 'User-Agent': 'wecom-verify/1.0'},
        )
        try:
            with self._opener.open(request, timeout=self._timeout_seconds) as response:
                status = getattr(response, 'status', 200)
                body = response.read(MAX_RESPONSE_BYTES + 1)
        except Exception:
            raise WecomError('unavailable')
        if status != 200 or len(body) > MAX_RESPONSE_BYTES:
            raise WecomError('unavailable')
        try:
            data = json.loads(body.decode('utf-8'))
        except Exception:
            raise WecomError('unavailable')
        if not isinstance(data, dict):
            raise WecomError('unavailable')
        errcode = data.get('errcode', 0)
        if isinstance(errcode, bool) or not isinstance(errcode, int):
            raise WecomError('unavailable')
        if errcode != 0:
            raise WecomError(stage, errcode)
        return data

    def invalidate_token(self):
        with self._lock:
            self._token = None
            self._token_expires_at = 0.0

    def _get_token(self):
        with self._lock:
            now = self._monotonic()
            if self._token and now < self._token_expires_at:
                return self._token
            data = self._get_json('/cgi-bin/gettoken', {'corpid': self._corp_id, 'corpsecret': self._app_secret}, 'token')
            token = data.get('access_token')
            if not isinstance(token, str) or not token:
                raise WecomError('token')
            expires_in = data.get('expires_in', 7200)
            if isinstance(expires_in, bool) or not isinstance(expires_in, int):
                expires_in = 7200
            ttl = max(0, expires_in - TOKEN_REFRESH_LEAD_SECONDS)
            self._token = token
            self._token_expires_at = now + ttl
            return token

    def get_user_info(self, code):
        for attempt in (0, 1):
            token = self._get_token()
            try:
                return self._get_json(
                    '/cgi-bin/auth/getuserinfo', {'access_token': token, 'code': code}, 'userinfo')
            except WecomError as err:
                if err.stage == 'userinfo' and err.errcode in TOKEN_EXPIRED_CODES and attempt == 0:
                    self.invalidate_token()
                    continue
                raise


def emit(logger, event, **fields):
    """安全结构化日志：只允许事件名、枚举、布尔、整数与短标识，绝不输出原始请求/响应/密钥。"""
    parts = ['event=%s' % event]
    for key, value in fields.items():
        if value is None:
            continue
        if isinstance(value, bool):
            rendered = 'true' if value else 'false'
        elif isinstance(value, int):
            rendered = str(value)
        elif isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:/-]{1,64}', value):
            rendered = value
        else:
            rendered = 'redacted'
        parts.append('%s=%s' % (key, rendered))
    logger.info(' '.join(parts))


class VerifyResult(object):
    def __init__(self, kind, result_code, verdict, conclusion, *,
                 wecom_errcode=None, account_label=None, log_reason='unknown'):
        self.kind = kind
        self.result_code = result_code
        self.verdict = verdict
        self.conclusion = conclusion
        self.wecom_errcode = wecom_errcode
        self.account_label = account_label
        self.log_reason = log_reason


STATE_REJECTIONS = {
    'missing': ('rejected', RC_STATE_MISSING, '登录失败：缺少 state 或 Cookie',
                '缺少 state 参数或 state Cookie，已安全拒绝。'),
    'mismatch': ('rejected', RC_STATE_MISMATCH, '登录失败：Cookie 与 state 不一致',
                 'state 防伪校验未通过（CSRF 防护），已安全拒绝。'),
    'malformed': ('rejected', RC_STATE_MALFORMED, '登录失败：state 不合规',
                  'state 不符合仅字母数字且不超过 128 字节的规范，已安全拒绝。'),
    'signature': ('rejected', RC_STATE_SIGNATURE, '登录失败：state 签名无效',
                  'state 签名校验未通过（可能被篡改），已安全拒绝。'),
    'expired': ('rejected', RC_STATE_EXPIRED, '过期拒绝',
                '授权已超过有效期，已安全拒绝，请重新发起测试。'),
    'replayed': ('rejected', RC_STATE_REPLAYED, '重放拒绝',
                 '该 state 已使用过（一次性消费），重放请求已安全拒绝。'),
}


class VerifyService(object):
    def __init__(self, config, *, state_manager=None, wecom_client=None, logger=None):
        self.config = config
        self.logger = logger if logger is not None else logging.getLogger('wecom_verify')
        self.state_manager = state_manager if state_manager is not None else StateManager(
            config.state_secret, config.state_ttl_seconds)
        self.wecom = wecom_client if wecom_client is not None else WecomClient(
            config.api_base, config.corp_id, config.app_secret)

    def log(self, event, **fields):
        emit(self.logger, event, **fields)

    def build_authorize_url(self, state):
        params = [
            ('appid', self.config.corp_id),
            ('redirect_uri', self.config.redirect_uri),
            ('response_type', 'code'),
            ('scope', 'snsapi_base'),
            ('state', state),
        ]
        return '%s?%s#wechat_redirect' % (self.config.authorize_url, urllib.parse.urlencode(params))

    def handle_callback(self, *, query_state, cookie_state, code):
        valid, reason, _nonce = self.state_manager.verify(query_state=query_state, cookie_state=cookie_state)
        if not valid:
            kind, rc, verdict, conclusion = STATE_REJECTIONS.get(
                reason, STATE_REJECTIONS['malformed'])
            return VerifyResult(kind, rc, verdict, conclusion, log_reason='state_' + str(reason))
        if not _valid_code(code):
            return VerifyResult('rejected', RC_CODE_MISSING, '登录失败：缺少授权 code',
                                '回调缺少有效 code，未调用企微接口。', log_reason='code_missing')
        try:
            data = self.wecom.get_user_info(code)
        except WecomError as err:
            if err.stage == 'token':
                return VerifyResult('error', RC_TOKEN_API_ERROR, '登录失败：获取企微凭证失败',
                                    '企微 access_token 接口返回错误。', wecom_errcode=err.errcode,
                                    log_reason='token_error')
            if err.stage == 'userinfo':
                return VerifyResult('error', RC_USERINFO_API_ERROR, '登录失败：企微用户信息接口返回错误',
                                    '授权 code 换取成员身份失败。', wecom_errcode=err.errcode,
                                    log_reason='userinfo_error')
            return VerifyResult('error', RC_UPSTREAM_UNAVAILABLE, '登录失败：企微接口不可达',
                                '无法连接企微接口或响应异常，请稍后重试。', log_reason='upstream_unavailable')
        raw_userid = data.get('userid')
        if not isinstance(raw_userid, str) or not raw_userid.strip():
            # 兼容旧版 cgi-bin/user/getuserinfo 的大写 UserId 字段
            raw_userid = data.get('UserId')
        userid = raw_userid.strip() if isinstance(raw_userid, str) else ''
        if not userid:
            return VerifyResult('denied', RC_EXTERNAL_NOT_MEMBER, '陌生账号拒绝',
                                '未返回企业成员身份（可能是外部联系人），未创建任何账号，已安全拒绝。',
                                log_reason='external_not_member')
        alias = self.config.test_user_map.get(userid)
        if not alias:
            return VerifyResult('denied', RC_UNKNOWN_ACCOUNT, '陌生账号拒绝',
                                '该企微成员不在预先绑定的隔离测试员工映射中，未创建任何账号，已安全拒绝。',
                                log_reason='unknown_account')
        return VerifyResult('success', RC_SUCCESS, '登录成功',
                            '企微授权成功，已映射到预绑定的隔离测试账号。',
                            account_label=alias, log_reason='ok')


def _valid_code(code):
    if not isinstance(code, str) or not (1 <= len(code) <= MAX_CODE_LENGTH):
        return False
    return all(33 <= ord(ch) <= 126 for ch in code)


_PAGE_STYLE = (
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;'
    'margin:0;padding:24px;background:#f5f6f8;color:#1f2329}'
    'main{max-width:520px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;'
    'box-shadow:0 1px 3px rgba(0,0,0,.08)}'
    'h1{font-size:18px;margin:0 0 16px}.verdict{font-size:22px;font-weight:700;margin:0 0 12px}'
    '.ok{color:#1a7f37}.bad{color:#b42318}p{line-height:1.6;margin:8px 0}'
    '.note{font-size:12px;color:#6b7280;margin-top:20px}a{color:#0b5fff;font-weight:600}'
)


def render_result_html(result):
    verdict_class = 'ok' if result.kind == 'success' else 'bad'
    parts = [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        '<meta name="referrer" content="no-referrer">',
        '<title>企微 OAuth 验收结果</title><style>%s</style></head><body><main>' % _PAGE_STYLE,
        '<h1>企微 OAuth 第3步验收（隔离测试）</h1>',
        '<p class="verdict %s">%s</p>' % (verdict_class, html.escape(result.verdict)),
        '<p>结论：%s</p>' % html.escape(result.conclusion),
        '<p>错误码：<strong>%d</strong></p>' % int(result.result_code),
    ]
    if result.wecom_errcode is not None:
        parts.append('<p>企微 errcode：<strong>%d</strong></p>' % int(result.wecom_errcode))
    if result.account_label:
        parts.append('<p>映射测试账号：<strong>%s</strong></p>' % html.escape(result.account_label))
    parts.append('<p class="note">本页仅用于隔离测试员工验收：不显示 code、state、UserId、Token 或任何密钥，不写入任何真实客户数据。</p>')
    parts.append('<p><a href="%s/start">重新发起测试</a></p>' % BASE_PATH)
    parts.append('</main></body></html>')
    return ''.join(parts)


def render_landing_html():
    return (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta name="referrer" content="no-referrer"><title>企微 OAuth 第3步验收</title>'
        '<style>%s</style></head><body><main>'
        '<h1>企微 OAuth 第3步验收</h1>'
        '<p>本页仅用于隔离测试员工验证企业对内应用网页授权（snsapi_base）与账号映射。</p>'
        '<p><a href="%s/start">开始企微授权验收</a></p>'
        '<p class="note">结果页只显示测试结论与数值错误码；不记录或显示 code、state 原文、UserId、Token 或密钥，不写入真实客户数据。</p>'
        '</main></body></html>' % (_PAGE_STYLE, BASE_PATH)
    )


def read_cookie_value(cookie_header, name):
    if not cookie_header:
        return ''
    for part in str(cookie_header).split(';'):
        key, sep, value = part.strip().partition('=')
        if sep and key.strip() == name:
            value = value.strip()
            if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
                value = value[1:-1]
            return value
    return ''


def first_param(query, name):
    values = query.get(name)
    if not values:
        return ''
    return values[0]


class VerifyHTTPHandler(BaseHTTPRequestHandler):
    server_version = 'wecom-verify/1.0'
    sys_version = ''
    protocol_version = 'HTTP/1.1'

    def version_string(self):
        return 'wecom-verify'

    def log_message(self, fmt, *args):
        # 关闭 BaseHTTPRequestHandler 默认访问日志（其会记录含 code/state 的完整请求行）
        return

    @property
    def service(self):
        return self.server.service

    def _is_secure_request(self):
        # 生产（非测试模式）始终带 Secure；测试模式按反向代理传入的 X-Forwarded-Proto 判定
        if not self.service.config.test_mode:
            return True
        proto = self.headers.get('X-Forwarded-Proto', '')
        first = proto.split(',')[0].strip().lower() if proto else ''
        return first == 'https'

    def _send_bytes(self, status, body, content_type, *, extra=None, head_only=False):
        if isinstance(body, str):
            body = body.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Pragma', 'no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        if extra:
            for key, value in extra.items():
                self.send_header(key, value)
        self.end_headers()
        if not head_only and self.command != 'HEAD' and body:
            self.wfile.write(body)

    def _send_html(self, status, body, *, extra=None, head_only=False):
        headers = {
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        }
        if extra:
            headers.update(extra)
        self._send_bytes(status, body, 'text/html; charset=utf-8', extra=headers, head_only=head_only)

    def _send_plain(self, status, text, *, extra=None, head_only=False):
        self._send_bytes(status, text, 'text/plain; charset=utf-8', extra=extra, head_only=head_only)

    def _send_json(self, status, payload, *, head_only=False):
        body = json.dumps(payload, ensure_ascii=True, separators=(',', ':'))
        self._send_bytes(status, body, 'application/json; charset=utf-8', head_only=head_only)

    def _send_redirect(self, location, cookie, *, head_only=False):
        self.send_response(302)
        self.send_header('Location', location)
        self.send_header('Set-Cookie', cookie)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Pragma', 'no-cache')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        self._handle('GET')

    def do_HEAD(self):
        self._handle('HEAD')

    def do_POST(self):
        self._handle('POST')

    def do_PUT(self):
        self._handle('PUT')

    def do_DELETE(self):
        self._handle('DELETE')

    def do_PATCH(self):
        self._handle('PATCH')

    def do_OPTIONS(self):
        self._handle('OPTIONS')

    def _handle(self, method):
        try:
            self._route(method)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            self.service.log('internal_error', status=500)
            try:
                self._send_plain(500, '服务内部错误', head_only=(method == 'HEAD'))
            except Exception:
                pass

    def _route(self, method):
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parse_qs(parsed.query, keep_blank_values=True)
        if not (path == BASE_PATH or path.startswith(BASE_PATH + '/')):
            self._send_plain(404, 'Not Found', head_only=(method == 'HEAD'))
            return
        if method not in ('GET', 'HEAD'):
            self.service.log('method_rejected', method=method, status=405)
            self._send_plain(405, 'Method Not Allowed', extra={'Allow': 'GET, HEAD'})
            return
        head_only = method == 'HEAD'

        if path in (BASE_PATH, BASE_PATH + '/'):
            self._send_html(200, render_landing_html(), head_only=head_only)
            return
        if path == BASE_PATH + '/healthz':
            config = self.service.config
            self._send_json(200, {
                'status': 'ok',
                'service': 'wecom-verify',
                'mode': 'test' if config.test_mode else 'live',
                'state_ttl_seconds': config.state_ttl_seconds,
                'mapped_test_accounts': len(config.test_user_map),
            }, head_only=head_only)
            return
        if path == BASE_PATH + '/start':
            issued = self.service.state_manager.issue()
            location = self.service.build_authorize_url(issued.state)
            secure = self._is_secure_request()
            cookie = build_state_cookie(
                issued.state, secure=secure, max_age_seconds=self.service.config.state_ttl_seconds)
            self.service.log('start', secure_cookie=secure, status=302)
            self._send_redirect(location, cookie, head_only=head_only)
            return
        if path == BASE_PATH + '/callback':
            cookie_state = read_cookie_value(self.headers.get('Cookie', ''), COOKIE_NAME)
            query_state = first_param(query, 'state')
            code = first_param(query, 'code')
            result = self.service.handle_callback(
                query_state=query_state, cookie_state=cookie_state, code=code)
            secure = self._is_secure_request()
            cleared = build_cleared_state_cookie(secure=secure)
            status = RESULT_STATUS.get(result.kind, 500)
            fields = {'result': result.log_reason, 'result_code': result.result_code, 'status': status}
            if result.wecom_errcode is not None:
                fields['wecom_errcode'] = result.wecom_errcode
            self.service.log('callback', **fields)
            self._send_html(status, render_result_html(result),
                            extra={'Set-Cookie': cleared}, head_only=head_only)
            return
        self._send_plain(404, 'Not Found', head_only=head_only)


class VerifyHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_server(config, *, logger=None, port=None):
    """创建只监听 127.0.0.1 的单进程多线程 HTTP 服务。"""
    service = VerifyService(config, logger=logger)
    server = VerifyHTTPServer(('127.0.0.1', config.port if port is None else int(port)), VerifyHTTPHandler)
    server.service = service
    return server


def configure_logging():
    logger = logging.getLogger('wecom_verify')
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        handler = logging.StreamHandler(sys.stderr)
        handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
        logger.addHandler(handler)
    logger.propagate = False
    return logger


def _summary_json(config):
    parsed = urlsplit(config.redirect_uri)
    return {
        'ok': True,
        'mode': 'test' if config.test_mode else 'live',
        'bind': '127.0.0.1',
        'port': config.port,
        'state_ttl_seconds': config.state_ttl_seconds,
        'test_accounts': len(config.test_user_map),
        'redirect_host': parsed.hostname,
        'redirect_path': parsed.path,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description='企微 OAuth 第3步真机验收最小服务（仅监听 127.0.0.1）')
    parser.add_argument('--check-config', action='store_true', help='仅校验环境变量并输出脱敏摘要')
    parser.add_argument('--test-mode', action='store_true', help='本地回环/模拟端点测试模式（生产禁用）')
    parser.add_argument('--port', type=int, default=None, help='临时覆盖 PORT（真机部署请写在 600 env 文件）')
    args = parser.parse_args(argv)
    env = dict(os.environ)
    env_test_mode = _env_text(env, 'WECOM_VERIFY_TEST_MODE') == '1'
    test_mode = bool(args.test_mode or env_test_mode)
    try:
        config = Config.from_env(env, test_mode=test_mode)
    except ConfigError as exc:
        print('config_error: %s' % exc, file=sys.stderr)
        return 2
    if args.port is not None:
        if not (1 <= args.port <= 65535):
            print('config_error: PORT 超出范围', file=sys.stderr)
            return 2
        config.port = args.port
    if args.check_config:
        print(json.dumps(_summary_json(config), ensure_ascii=True, separators=(',', ':')))
        return 0
    logger = configure_logging()
    server = make_server(config, logger=logger)
    emit(logger, 'start', bind='127.0.0.1', port=config.port,
         mode='test' if config.test_mode else 'live',
         ttl_seconds=config.state_ttl_seconds, test_accounts=len(config.test_user_map))
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
