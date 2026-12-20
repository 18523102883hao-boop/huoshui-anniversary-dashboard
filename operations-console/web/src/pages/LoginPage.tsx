import { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Loader2, Lock, Smartphone, Waves } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ApiError } from '../lib/api';
import { formatPhoneInput, phoneDigits } from '../lib/format';
import centreLogo from '../assets/logo-swimming-centre.jpg';

/** 深蓝科技大屏风登录页：暗夜网格光晕 + 420px 深蓝指挥舱卡片 */
export function LoginPage() {
  const { login } = useAuth();
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [shake, setShake] = useState(false);
  const shakeTimer = useRef<number | null>(null);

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
    <div className="login-shell">
      <div className="login-enter">
      <form className={`login-card${shake ? ' shake' : ''}`} onSubmit={submit} noValidate>
        <img className="login-logo" src={centreLogo} width={96} height={96} alt="" />
        <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em', textAlign: 'center', margin: 0 }}>28° 活水泳训管理中枢</h1>
        <p className="muted" style={{ textAlign: 'center', margin: '8px 0 26px', fontSize: 13 }}>请使用登记的手机号登录</p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <label className="field-label" htmlFor="login-phone">手机号</label>
            <div style={{ position: 'relative' }}>
              <Smartphone size={16} style={{ position: 'absolute', left: 18, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)' }} />
              <input
                id="login-phone"
                className="input"
                style={{ paddingLeft: 44, letterSpacing: '0.02em' }}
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
            <div className="pw-wrap">
              <Lock size={16} style={{ position: 'absolute', left: 18, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-tertiary)', zIndex: 1 }} />
              <input
                id="login-password"
                className="input"
                style={{ paddingLeft: 44, paddingRight: 46 }}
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

          {error ? <div className="field-error" role="alert" style={{ marginTop: -4 }}>{error}</div> : null}

          <button type="submit" className="btn btn-primary btn-block btn-lg" disabled={loading} style={{ marginTop: 4 }}>
            {loading ? <Loader2 size={18} className="spin" /> : <Waves size={18} />}
            {loading ? '登录中…' : '登录'}
          </button>
        </div>

        <p className="faint" style={{ textAlign: 'center', margin: '22px 0 0', fontSize: 12, lineHeight: 1.7 }}>
          忘记密码请联系总监或经理在「教练团队」中重置
        </p>
      </form>
      </div>
    </div>
  );
}
