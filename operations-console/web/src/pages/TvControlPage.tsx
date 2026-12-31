import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, ExternalLink, Monitor, Plus, RefreshCw, ShieldAlert, Sparkles, Tv } from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
import { ModalDialog } from '../components/ModalDialog';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../components/Toast';
import { ApiError, tvApi } from '../lib/api';
import type { TvCreateDeviceResponse, TvDeviceItem, TvDeviceStatus } from '../lib/types';

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function statusTone(status: TvDeviceStatus): { label: string; cls: string } {
  switch (status) {
    case 'paired':
      return { label: '已配对', cls: 'is-ok' };
    case 'pending':
      return { label: '待配对', cls: 'is-warn' };
    case 'revoked':
      return { label: '已撤销', cls: 'is-danger' };
    default:
      return { label: '已过期', cls: 'is-neutral' };
  }
}

function formatCountdown(expiresAt: string | null, nowMs: number): string {
  if (!expiresAt) return '';
  const diff = Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000));
  if (diff <= 0) return '已过期';
  const mins = Math.floor(diff / 60);
  const secs = diff % 60;
  return `${mins} 分 ${String(secs).padStart(2, '0')} 秒后过期`;
}

/**
 * 办公室实时电视大屏控制页（/tv-control）：
 * 1. 电视大屏快捷入口与低配模式说明（总监 & 经理可见）；
 * 2. 隔离测试喜报发射台（总监 & 经理可用，绝不写入正式业绩）；
 * 3. 电视设备一次性配对码与授权管理（严格仅总监可见）。
 */
export function TvControlPage() {
  const { user } = useAuth();
  const toast = useToast();
  const isAdmin = user?.role === 'admin';

  const origin = window.location.origin;
  const tvUrl = `${origin}/assessment/tv/`;
  const tvLowPowerUrl = `${origin}/assessment/tv/?shader=0`;
  const pairBaseUrl = `${origin}/assessment/tv/pair`;

  // 测试喜报状态
  const [staffOptions, setStaffOptions] = useState<{ name: string; role: string }[]>([]);
  const [dept, setDept] = useState<'会籍部' | '泳训部'>('会籍部');
  const [staffName, setStaffName] = useState('傅岩珂');
  const [productName, setProductName] = useState('家庭年卡（测试演练）');
  const [dealType, setDealType] = useState<'new' | 'renewal'>('new');
  const [amount, setAmount] = useState('3000');
  const [sendingTest, setSendingTest] = useState(false);
  const [lastEmitted, setLastEmitted] = useState<{ seq: number; createdAt: string } | null>(null);

  // 总监设备管理状态
  const [devices, setDevices] = useState<TvDeviceItem[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('办公室主电视');
  const [creatingDevice, setCreatingDevice] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<TvDeviceItem | null>(null);
  const [issuedPair, setIssuedPair] = useState<TvCreateDeviceResponse | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadSnapshotStaff = useCallback(async () => {
    try {
      const snap = await tvApi.snapshot();
      const active = (snap.staff || []).filter((item) => !item.is_test && item.active);
      setStaffOptions(active.map((item) => ({ name: item.name, role: item.role })));
    } catch {
      // 快照暂不可用时不阻塞控制页基本展示
    }
  }, []);

  const loadDevices = useCallback(async () => {
    if (!isAdmin) return;
    setDevicesLoading(true);
    try {
      const res = await tvApi.listDevices();
      setDevices(res.devices || []);
    } catch (error) {
      toast(error instanceof ApiError ? error.message : '读取电视设备列表失败', 'error');
    } finally {
      setDevicesLoading(false);
    }
  }, [isAdmin, toast]);

  useEffect(() => {
    void loadSnapshotStaff();
    void loadDevices();
  }, [loadSnapshotStaff, loadDevices]);

  useEffect(() => {
    if (!issuedPair) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [issuedPair]);

  const deptStaff = useMemo(() => {
    const targetRole = dept === '泳训部' ? 'coach' : 'sales';
    const matched = staffOptions.filter((item) => item.role === targetRole);
    return matched.length ? matched : staffOptions;
  }, [dept, staffOptions]);

  useEffect(() => {
    if (deptStaff.length && !deptStaff.some((item) => item.name === staffName)) {
      setStaffName(deptStaff[0].name);
    }
  }, [deptStaff, staffName]);

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(`已复制${label}`, 'success');
    } catch {
      toast('浏览器限制自动复制，请手动选择复制', 'error');
    }
  }

  async function handleEmitTest(event: React.FormEvent) {
    event.preventDefault();
    const numericAmount = Number(amount);
    if (!staffName.trim()) {
      toast('请填写或选择员工姓名', 'error');
      return;
    }
    if (!productName.trim()) {
      toast('请填写产品名称', 'error');
      return;
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      toast('请输入大于 0 的测试金额', 'error');
      return;
    }
    setSendingTest(true);
    try {
      const res = await tvApi.emitTestCelebration({
        dept,
        staffName: staffName.trim(),
        productName: productName.trim(),
        category: dept === '泳训部' ? '泳训课' : '会籍卡',
        dealType,
        amount: numericAmount
      });
      setLastEmitted({ seq: res.seq, createdAt: res.created_at });
      toast(`测试喜报已发送（队列 #${res.seq}），大屏将在 4 秒内弹出`, 'success');
    } catch (error) {
      toast(error instanceof ApiError ? error.message : '发送测试喜报失败', 'error');
    } finally {
      setSendingTest(false);
    }
  }

  async function handleCreateDevice(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = deviceLabel.trim();
    if (!trimmed) {
      toast('请填写设备备注名称', 'error');
      return;
    }
    setCreatingDevice(true);
    try {
      const res = await tvApi.createDevice(trimmed);
      setIssuedPair(res);
      setNowMs(Date.now());
      toast('已生成 6 位一次性配对码（10 分钟内有效）', 'success');
      await loadDevices();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : '生成配对码失败', 'error');
    } finally {
      setCreatingDevice(false);
    }
  }

  async function handleRevoke(device: TvDeviceItem) {
    setRevokingId(device.id);
    try {
      await tvApi.revokeDevice(device.id);
      toast(`已撤销「${device.label}」的大屏授权`, 'success');
      if (issuedPair?.device.id === device.id) setIssuedPair(null);
      await loadDevices();
    } catch (error) {
      toast(error instanceof ApiError ? error.message : '撤销授权失败', 'error');
    } finally {
      setRevokingId(null);
    }
  }

  const shortcutPairUrl = issuedPair ? `${pairBaseUrl}?code=${issuedPair.pairCode}` : '';

  return (
    <div className="tv-ctrl-page">
      <PageHeader
        title="电视大屏"
        subtitle="办公室 1080p 实时业绩电视大屏入口、测试喜报演练与设备配对管理（实时读取当期目标）"
      />

      {/* 1. 电视入口卡片 */}
      <section className="card tv-ctrl-card" aria-labelledby="tv-entry-title">
        <div className="tv-ctrl-head">
          <div className="tv-ctrl-title-row">
            <Tv size={19} className="tv-ctrl-icon-accent" />
            <h2 id="tv-entry-title" className="h2">办公室电视入口</h2>
          </div>
          <div className="tv-ctrl-actions">
            <a
              href="/assessment/tv/"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary"
            >
              <ExternalLink size={16} />
              <span>打开实时电视大屏</span>
            </a>
            <button
              type="button"
              className="btn btn-soft"
              onClick={() => void copyText(pairBaseUrl, '配对页链接')}
            >
              <Copy size={15} />
              <span>复制配对页链接</span>
            </button>
          </div>
        </div>
        <div className="tv-ctrl-notes">
          <div>• 大屏固定按 1920×1080 等比缩放，固定采用现代单版布局，内置 8 首真实成交播报 BGM 与灯光动效。</div>
          <div className="tv-ctrl-url-line">
            大屏地址：{tvUrl}
          </div>
          <details className="tv-ctrl-details" data-testid="tv-low-power-details">
            <summary>低配设备与节能说明</summary>
            <div className="tv-ctrl-details-body">
              <p>如办公室电视机顶盒 GPU 性能较低，可在地址后附加 <code>?shader=0</code> 关闭 WebGL 流光背景，切为轻量纯 CSS 渐变（大屏右下角亦可随时用遥控器切换）。</p>
              <div className="tv-ctrl-details-row">
                <a
                  href="/assessment/tv/?shader=0"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary tv-ctrl-details-btn"
                >
                  <Monitor size={15} />
                  <span>低配节能模式 (?shader=0)</span>
                </a>
                <span className="tv-ctrl-url-line" style={{ marginTop: 0 }}>低配地址：{tvLowPowerUrl}</span>
              </div>
            </div>
          </details>
        </div>
      </section>

      {/* 2. 发送测试喜报卡片（总监 & 经理均可用） */}
      <section className="card tv-ctrl-card" aria-labelledby="tv-test-title">
        <div className="tv-ctrl-head">
          <div className="tv-ctrl-title-row">
            <Sparkles size={19} className="tv-ctrl-icon-warn" />
            <h2 id="tv-test-title" className="h2">发送测试喜报</h2>
          </div>
          <span className="tv-ctrl-warn-pill">
            仅演示大屏动效（测试单当前静音），绝不计入正式业绩
          </span>
        </div>

        <form onSubmit={(e) => void handleEmitTest(e)} className="tv-ctrl-test-grid">
          <div>
            <label htmlFor="tvTestDept" className="field-label">部门</label>
            <select
              id="tvTestDept"
              className="input"
              value={dept}
              onChange={(e) => {
                const nextDept = e.target.value === '泳训部' ? '泳训部' : '会籍部';
                setDept(nextDept);
                setProductName(nextDept === '泳训部' ? '少儿泳训私教 20 节（测试）' : '家庭年卡（测试演练）');
              }}
            >
              <option value="会籍部">会籍部</option>
              <option value="泳训部">泳训部</option>
            </select>
          </div>

          <div>
            <label htmlFor="tvTestStaff" className="field-label">员工姓名</label>
            {deptStaff.length > 0 ? (
              <select
                id="tvTestStaff"
                className="input"
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
              >
                {deptStaff.map((person) => (
                  <option key={person.name} value={person.name}>{person.name}</option>
                ))}
              </select>
            ) : (
              <input
                id="tvTestStaff"
                className="input"
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
                placeholder="输入员工姓名"
                maxLength={60}
              />
            )}
          </div>

          <div>
            <label htmlFor="tvTestProduct" className="field-label">产品名称</label>
            <input
              id="tvTestProduct"
              className="input"
              value={productName}
              onChange={(e) => setProductName(e.target.value)}
              placeholder="如：家庭年卡"
              maxLength={120}
            />
          </div>

          <div>
            <label htmlFor="tvTestType" className="field-label">类型</label>
            <select
              id="tvTestType"
              className="input"
              value={dealType}
              onChange={(e) => setDealType(e.target.value === 'renewal' ? 'renewal' : 'new')}
            >
              <option value="new">新购</option>
              <option value="renewal">续费</option>
            </select>
          </div>

          <div>
            <label htmlFor="tvTestAmount" className="field-label">演练金额（元）</label>
            <input
              id="tvTestAmount"
              type="number"
              min="1"
              step="1"
              className="input tabular"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>

          <div>
            <button type="submit" className="btn btn-primary btn-block" disabled={sendingTest}>
              <Sparkles size={16} />
              <span>{sendingTest ? '正在发射…' : '发射测试喜报'}</span>
            </button>
          </div>
        </form>

        {lastEmitted ? (
          <div className="tv-ctrl-emitted-box">
            已发送测试喜报队列 <strong className="tabular">seq #{lastEmitted.seq}</strong>（<span className="tabular">{formatTime(lastEmitted.createdAt)}</span>），大屏弹窗将挂「测试单 · 不计入统计」角标，且绝不改变任何业绩数字。
          </div>
        ) : null}
      </section>

      {/* 3. 电视设备配对与授权（仅总监可见） */}
      {isAdmin ? (
        <section className="card tv-ctrl-card" aria-labelledby="tv-devices-title">
          <div className="tv-ctrl-head">
            <div className="tv-ctrl-title-row">
              <ShieldAlert size={19} className="tv-ctrl-icon-accent" />
              <h2 id="tv-devices-title" className="h2">电视设备配对与授权</h2>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => void loadDevices()} disabled={devicesLoading}>
              <RefreshCw size={15} />
              <span>刷新列表</span>
            </button>
          </div>

          <form onSubmit={(e) => void handleCreateDevice(e)} className="tv-ctrl-device-form">
            <div className="tv-ctrl-device-input">
              <label htmlFor="tvDeviceLabel" className="field-label">新设备备注</label>
              <input
                id="tvDeviceLabel"
                className="input"
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                placeholder="例如：办公室主电视 / 前台展示屏"
                maxLength={80}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={creatingDevice}>
              <Plus size={16} />
              <span>{creatingDevice ? '生成中…' : '生成 6 位配对码'}</span>
            </button>
          </form>

          {issuedPair ? (
            <div className="tv-ctrl-pair-card">
              <div>
                <div className="tv-ctrl-pair-label">
                  设备「{issuedPair.device.label}」一次性配对码（核销即失效）
                </div>
                <div data-testid="tv-pair-code" className="tv-ctrl-pair-code tabular">
                  {issuedPair.pairCode}
                </div>
                <div className="tv-ctrl-pair-countdown tabular">
                  {formatCountdown(issuedPair.pairExpiresAt, nowMs)}
                </div>
              </div>
              <div className="tv-ctrl-actions">
                <button type="button" className="btn btn-secondary" onClick={() => void copyText(issuedPair.pairCode, '6 位配对码')}>
                  <Copy size={15} />
                  <span>复制配对码</span>
                </button>
                <button type="button" className="btn btn-soft" onClick={() => void copyText(shortcutPairUrl, '快捷配对链接')}>
                  <Copy size={15} />
                  <span>复制快捷配对链接</span>
                </button>
              </div>
            </div>
          ) : null}

          <div className="table-wrap">
            <table className="table tv-ctrl-table">
              <thead>
                <tr>
                  <th>设备名称</th>
                  <th>授权状态</th>
                  <th>最近活跃</th>
                  <th>创建时间</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {devices.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="tv-ctrl-empty-cell">
                      {devicesLoading ? '正在加载电视设备…' : '暂未生成电视配对设备，请在上方输入设备备注并生成 6 位配对码'}
                    </td>
                  </tr>
                ) : devices.map((device) => {
                  const st = statusTone(device.status);
                  const canRevoke = device.status !== 'revoked';
                  return (
                    <tr key={device.id} data-device-id={device.id}>
                      <td style={{ fontWeight: 600 }}>{device.label}</td>
                      <td>
                        <span className={`tv-ctrl-status ${st.cls}`}>{st.label}</span>
                      </td>
                      <td className="tabular muted">{formatTime(device.last_seen_at)}</td>
                      <td className="tabular muted">{formatTime(device.created_at)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {canRevoke ? (
                          <button
                            type="button"
                            className="btn btn-danger-ghost tv-ctrl-revoke-btn"
                            disabled={revokingId === device.id}
                            onClick={() => setRevokeTarget(device)}
                          >
                            {revokingId === device.id ? '撤销中…' : '一键撤销'}
                          </button>
                        ) : (
                          <span className="tv-ctrl-revoked-text">已撤销</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* 撤销设备授权二次确认：明确点名具体设备，确认后才调用接口 */}
      <ModalDialog
        open={Boolean(revokeTarget)}
        title="确认撤销设备授权"
        description={revokeTarget ? `即将撤销设备「${revokeTarget.label}」的大屏授权，请确认不是误触。` : undefined}
        onClose={() => { if (!revokingId) setRevokeTarget(null); }}
        width={460}
        testId="tv-revoke-confirm-modal"
        footer={
          <>
            <button type="button" className="btn btn-secondary" disabled={Boolean(revokingId)} onClick={() => setRevokeTarget(null)}>取消</button>
            <button
              type="button"
              className="btn btn-danger"
              data-testid="tv-revoke-confirm-btn"
              disabled={Boolean(revokingId)}
              onClick={() => {
                if (!revokeTarget) return;
                const target = revokeTarget;
                setRevokeTarget(null);
                void handleRevoke(target);
              }}
            >
              <ShieldAlert size={15} />确认撤销
            </button>
          </>
        }
      >
        {revokeTarget ? (
          <div className="tv-ctrl-revoke-confirm">
            <div className="tv-ctrl-revoke-confirm-row">
              <span>设备名称</span>
              <strong>{revokeTarget.label}</strong>
            </div>
            <div className="tv-ctrl-revoke-confirm-row">
              <span>当前状态</span>
              <strong>{statusTone(revokeTarget.status).label}</strong>
            </div>
            <p className="caption">撤销后设备「{revokeTarget.label}」将立即失去电视大屏访问权限，需要重新输入一次性配对码才能再次配对；不影响任何已上报业绩数据。</p>
          </div>
        ) : null}
      </ModalDialog>
    </div>
  );
}
