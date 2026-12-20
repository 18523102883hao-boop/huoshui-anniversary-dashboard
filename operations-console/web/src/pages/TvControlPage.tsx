import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, ExternalLink, Monitor, Plus, RefreshCw, ShieldAlert, Sparkles, Tv } from 'lucide-react';
import { PageHeader } from '../components/AppLayout';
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

function statusMeta(status: TvDeviceStatus): { label: string; bg: string; color: string; border: string } {
  switch (status) {
    case 'paired':
      return { label: '已配对', bg: 'var(--status-success-bg)', color: 'var(--status-success)', border: 'var(--status-success-border)' };
    case 'pending':
      return { label: '待配对', bg: 'var(--status-warning-bg)', color: 'var(--status-warning)', border: 'var(--status-warning-border)' };
    case 'revoked':
      return { label: '已撤销', bg: 'var(--status-danger-bg)', color: 'var(--status-danger)', border: 'var(--status-danger-border)' };
    default:
      return { label: '已过期', bg: 'rgba(148,163,184,0.14)', color: 'var(--text-secondary)', border: 'rgba(148,163,184,0.3)' };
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
    <div style={{ maxWidth: 1120, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
      <PageHeader
        title="电视大屏"
        subtitle="办公室 1080p 实时业绩电视大屏入口、隔离测试喜报发射与设备一次性配对管理（统一经理口径：双部门业绩目标 344,680 / 每部门 172,340）"
      />

      {/* 1. 电视入口卡片 */}
      <section className="card" aria-labelledby="tv-entry-title">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Tv size={20} color="var(--accent-blue)" />
            <h2 id="tv-entry-title" className="h2">办公室电视入口</h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <a
              href="/assessment/tv/"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-primary"
            >
              <ExternalLink size={16} />
              <span>打开实时电视大屏</span>
            </a>
            <a
              href="/assessment/tv/?shader=0"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary"
            >
              <Monitor size={16} />
              <span>低配节能模式 (?shader=0)</span>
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
        <div className="muted" style={{ fontSize: 13, lineHeight: 1.7 }}>
          <div>• 大屏固定按 1920×1080 等比缩放，默认每 15 分钟自动轮换「经典版 / 新版」双皮肤，内置 8 首开单 BGM 与 6 套随机灯光动效。</div>
          <div>• 如办公室电视机顶盒 GPU 性能较低，可在地址后附加 <code>?shader=0</code> 关闭 WebGL 流光背景，切为轻量纯 CSS 渐变（大屏右下角亦可随时用遥控器切换）。</div>
          <div style={{ marginTop: 6, color: 'var(--text-tertiary)', fontSize: 12 }}>
            大屏地址：{tvUrl} ｜ 低配地址：{tvLowPowerUrl}
          </div>
        </div>
      </section>

      {/* 2. 发送测试喜报卡片（总监 & 经理均可用） */}
      <section className="card" aria-labelledby="tv-test-title">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Sparkles size={20} color="var(--brand-gold)" />
            <h2 id="tv-test-title" className="h2">发送测试喜报</h2>
          </div>
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 12px', borderRadius: 999,
            background: 'var(--status-warning-bg)', border: '1px solid var(--status-warning-border)',
            color: 'var(--status-warning)', fontSize: 12, fontWeight: 600
          }}>
            仅触发大屏动效与音乐，绝不计入正式业绩
          </span>
        </div>

        <form onSubmit={(e) => void handleEmitTest(e)} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 14, alignItems: 'end' }}>
          <div>
            <label htmlFor="tvTestDept" className="caption" style={{ display: 'block', marginBottom: 6 }}>部门</label>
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
            <label htmlFor="tvTestStaff" className="caption" style={{ display: 'block', marginBottom: 6 }}>员工姓名</label>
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
            <label htmlFor="tvTestProduct" className="caption" style={{ display: 'block', marginBottom: 6 }}>产品名称</label>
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
            <label htmlFor="tvTestType" className="caption" style={{ display: 'block', marginBottom: 6 }}>类型</label>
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
            <label htmlFor="tvTestAmount" className="caption" style={{ display: 'block', marginBottom: 6 }}>演练金额（元）</label>
            <input
              id="tvTestAmount"
              type="number"
              min="1"
              step="1"
              className="input"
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
          <div style={{
            marginTop: 14, padding: '10px 14px', borderRadius: 10,
            background: 'var(--status-success-bg)', border: '1px solid var(--status-success-border)',
            color: 'var(--status-success)', fontSize: 13
          }}>
            已发送测试喜报队列 <strong>seq #{lastEmitted.seq}</strong>（{formatTime(lastEmitted.createdAt)}），大屏弹窗将挂「测试单 · 不计入统计」角标，且绝不改变任何业绩数字。
          </div>
        ) : null}
      </section>

      {/* 3. 电视设备配对与授权（仅总监可见） */}
      {isAdmin ? (
        <section className="card" aria-labelledby="tv-devices-title">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <ShieldAlert size={20} color="var(--accent-blue)" />
              <h2 id="tv-devices-title" className="h2">电视设备配对与授权</h2>
            </div>
            <button type="button" className="btn btn-secondary" onClick={() => void loadDevices()} disabled={devicesLoading}>
              <RefreshCw size={15} />
              <span>刷新列表</span>
            </button>
          </div>

          <form onSubmit={(e) => void handleCreateDevice(e)} style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 18 }}>
            <div style={{ flex: '1 1 260px' }}>
              <label htmlFor="tvDeviceLabel" className="caption" style={{ display: 'block', marginBottom: 6 }}>新设备备注</label>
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
            <div style={{
              marginBottom: 20, padding: '18px 20px', borderRadius: 14,
              background: 'linear-gradient(135deg, rgba(34,211,238,0.14), rgba(16,35,68,0.9))',
              border: '1px solid var(--border-glow)',
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 18, flexWrap: 'wrap'
            }}>
              <div>
                <div className="caption" style={{ marginBottom: 4 }}>
                  设备「{issuedPair.device.label}」一次性配对码（核销即失效）
                </div>
                <div
                  data-testid="tv-pair-code"
                  className="tabular"
                  style={{ fontSize: 38, fontWeight: 800, letterSpacing: 8, color: 'var(--brand-gold-bright)', lineHeight: 1.15 }}
                >
                  {issuedPair.pairCode}
                </div>
                <div className="caption" style={{ marginTop: 6, color: 'var(--accent-blue)' }}>
                  {formatCountdown(issuedPair.pairExpiresAt, nowMs)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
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

          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ width: '100%' }}>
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
                    <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '24px 12px' }}>
                      {devicesLoading ? '正在加载电视设备…' : '暂未生成电视配对设备，请在上方输入设备备注并生成 6 位配对码'}
                    </td>
                  </tr>
                ) : devices.map((device) => {
                  const st = statusMeta(device.status);
                  const canRevoke = device.status !== 'revoked';
                  return (
                    <tr key={device.id} data-device-id={device.id}>
                      <td style={{ fontWeight: 600 }}>{device.label}</td>
                      <td>
                        <span style={{
                          display: 'inline-block', padding: '2px 10px', borderRadius: 999, fontSize: 12, fontWeight: 600,
                          background: st.bg, color: st.color, border: `1px solid ${st.border}`
                        }}>
                          {st.label}
                        </span>
                      </td>
                      <td className="tabular muted">{formatTime(device.last_seen_at)}</td>
                      <td className="tabular muted">{formatTime(device.created_at)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {canRevoke ? (
                          <button
                            type="button"
                            className="btn btn-danger-ghost"
                            style={{ height: 32, padding: '0 12px', fontSize: 12.5 }}
                            disabled={revokingId === device.id}
                            onClick={() => void handleRevoke(device)}
                          >
                            {revokingId === device.id ? '撤销中…' : '一键撤销'}
                          </button>
                        ) : (
                          <span className="faint" style={{ fontSize: 12 }}>已撤销</span>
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
    </div>
  );
}
