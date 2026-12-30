import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Loader2, Lock, Smartphone, Waves } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { formatPhoneInput, phoneDigits } from '../lib/format';
import { resolveAppRoute } from '../lib/routes';
import { CRM_WECOM_TITLE } from '../lib/crm-workbench';
import centreLogo from '../assets/logo-swimming-centre.jpg';

/** 商业化 B+ 登录页（data-ops-ui="v1"）：区分管理中枢密码登录、CRM 深链与企微免登报单入口 */
export function LoginPage() {
  const { login } = useAuth();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [shake, setShake] = useState(false);
  const shakeTimer = useRef<number | null>(null);
  const isCrmEntry = resolveAppRoute(window.location) === '/crm-pool';

  useEffect(() => () => { if (shakeTimer.current) window.clearTimeout(shakeTimer.current); }, []);

  function triggerShake() {
    setShake(true);
    if (shakeTimer.current) window.clearTimeout(shakeTimer.current);
    shakeTimer.current = window.setTimeout(() => setShake(false), 260);
  }

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    if (loading) return;
    const digits = phoneDigits(phone);
    setError('');
    if (!/^1[3-9]\d{9}$/.test(digits)) { setError('请输入正确的 11 位手机号'); triggerShake(); return; }
    if (!password) { setError('请输入密码'); triggerShake(); return; }
    setLoading(true);
    try {
      await login(digits, password);
    } catch (requestError) {
      const message = requestError instanceof ApiError ? requestError.message : '登录失败，请稍后重试';
      setError(message);
      triggerShake();
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="login-shell" data-ops-ui="v1">
      <div className="login-enter">
      <form className={`login-card${shake ? ' shake' : ''}`} onSubmit={submit} noValidate>
        <div className="login-context-pill">
          {isCrmEntry ? '企业微信 · CRM 专属入口' : '手机号 + 密码登录'}
        </div>
        <img className="login-logo" src={centreLogo} width={72} height={72} alt="" />
        <h1 className="login-title">{isCrmEntry ? CRM_WECOM_TITLE : '28° 活水泳训管理中枢'}</h1>
        <p className="login-subtitle">
          {isCrmEntry ? '登录后直达客户跟进工作台，请使用登记手机号' : '请使用登记的手机号和密码登录（非企微免登报单入口）'}
        </p>

        <div className="login-form-stack">
          <div>
            <label className="field-label" htmlFor="login-phone">手机号</label>
            <div className="login-input-wrap">
              <Smartphone size={16} className="login-input-icon" aria-hidden="true" />
              <input
                id="login-phone"
                className="input login-input"
                inputMode="numeric"
                autoComplete="username"
                placeholder="138 0013 8000"
                value={phone}
                onChange={(event) => setPhone(formatPhoneInput(event.target.value))}
                onPaste={(event) => {
                  event.preventDefault();
                  setPhone(formatPhoneInput(event.clipboardData.getData('text')));
                }}
              />
            </div>
          </div>

          <div>
            <label className="field-label" htmlFor="login-password">密码</label>
            <div className="pw-wrap login-input-wrap">
              <Lock size={16} className="login-input-icon" aria-hidden="true" />
              <input
                id="login-password"
                className="input login-input has-toggle"
                type={visible ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="请输入密码（初始密码为手机号后 6 位）"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <button type="button" className="pw-toggle" onClick={() => setVisible((value) => !value)} aria-label={visible ? '隐藏密码' : '显示密码'}>
                {visible ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>

          {error ? <div className="login-error" role="alert">{error}</div> : null}

          <button type="submit" className="btn btn-primary btn-block btn-lg login-submit" disabled={loading}>
            {loading ? <Loader2 size={18} className="spin" /> : <Waves size={18} />}
            {loading ? '登录中…' : '登录'}
          </button>
        </div>

        <div className="login-foot">
          <p>忘记密码请联系总监或经理在「教练团队」中重置</p>
          <p className="login-wecom-note">
            一线成交快报：<a href="/assessment/report">企微业绩上报入口</a>
          </p>
        </div>
      </form>
      </div>
    </div>
  );
}
