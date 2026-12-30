import { useEffect, useState } from 'react';
import { Eye, EyeOff, Loader2, ShieldCheck } from 'lucide-react';
import { ModalDialog } from './ModalDialog';
import { useToast } from './Toast';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';

/** 修改本人密码：8~32 位且同时包含字母与数字，成功后其他设备立即下线 */
export function ChangePasswordModal({ open, onClose, forced = false }: { open: boolean; onClose: () => void; forced?: boolean }) {
  const { user, setUser, logout } = useAuth();
  const toast = useToast();
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [confirmPassword, setConfirm] = useState('');
  const [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) { setCurrent(''); setNew(''); setConfirm(''); setError(''); setVisible(false); setSaving(false); }
  }, [open]);

  async function submit() {
    setError('');
    if (!currentPassword) { setError('请输入当前密码'); return; }
    if (newPassword.length < 8 || newPassword.length > 32) { setError('新密码长度需为 8~32 位'); return; }
    if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) { setError('新密码需同时包含英文字母与数字'); return; }
    if (newPassword !== confirmPassword) { setError('两次输入的新密码不一致'); return; }
    setSaving(true);
    try {
      await api.post('/api/auth/change-password', { currentPassword, newPassword });
      if (user) setUser({ ...user, isDefaultPassword: false });
      toast('密码已更新，其他设备已自动下线', 'success');
      onClose();
    } catch (requestError) {
      setError(requestError instanceof ApiError ? requestError.message : '密码修改失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalDialog
      open={open}
      title="修改登录密码"
      description={forced ? '首次登录必须修改初始密码后才能进入管理中枢。' : '为保障账号安全，建议使用 8 位以上、同时包含字母与数字的密码。'}
      onClose={onClose}
      width={440}
      dismissible={!forced}
      footer={
        <>
          {forced ? <button className="btn btn-secondary" type="button" disabled={saving} onClick={() => void logout()}>退出登录</button> : <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>取消</button>}
          <button type="button" className="btn btn-primary" onClick={submit} disabled={saving}>
            {saving ? <Loader2 size={16} className="spin" /> : <ShieldCheck size={16} />}
            {saving ? '保存中…' : forced ? '修改并进入' : '确认修改'}
          </button>
        </>
      }
    >
      <div className="pw-form-stack" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="pw-policy-note">
          密码规则：8~32 位，需同时包含英文字母与数字；修改后其他已登录设备将自动下线。
        </div>
        <div>
          <label className="field-label" htmlFor="current-password">当前密码</label>
          <input id="current-password" className="input" type={visible ? 'text' : 'password'} value={currentPassword} onChange={(event) => setCurrent(event.target.value)} placeholder="请输入当前密码" autoComplete="current-password" />
        </div>
        <div>
          <label className="field-label" htmlFor="new-password">新密码</label>
          <div className="pw-wrap">
            <input id="new-password" className="input" style={{ paddingRight: 46 }} type={visible ? 'text' : 'password'} value={newPassword} onChange={(event) => setNew(event.target.value)} placeholder="8~32 位，需含字母与数字" autoComplete="new-password" />
            <button type="button" className="pw-toggle" onClick={() => setVisible((value) => !value)} aria-label={visible ? '隐藏密码' : '显示密码'}>
              {visible ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="confirm-password">确认新密码</label>
          <input id="confirm-password" className="input" type={visible ? 'text' : 'password'} value={confirmPassword} onChange={(event) => setConfirm(event.target.value)} placeholder="请再次输入新密码" autoComplete="new-password" onKeyDown={(event) => { if (event.key === 'Enter') void submit(); }} />
        </div>
        {error ? <div className="field-error pw-error-box" role="alert">{error}</div> : null}
      </div>
    </ModalDialog>
  );
}
