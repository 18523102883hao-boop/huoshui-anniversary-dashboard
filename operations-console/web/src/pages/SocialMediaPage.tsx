import { useEffect, useRef, useState } from 'react';
import type { ClipboardEvent } from 'react';
import { AlertTriangle, ArrowLeft, Copy, ExternalLink, Link2, Monitor, RefreshCw, Trash2, X } from 'lucide-react';
import { buildSocialEmbedUrl, probeSocialService, socialStorageKey, validSocialLink } from '../lib/social-link';
import { useToast } from '../components/Toast';

const PHONE_VIEW = '(max-width: 767px)';
const DESKTOP_GUIDE_URL = 'https://www.cqbuddy.com/assessment/social-media';
const DESKTOP_GUIDE_TEXT = `社媒管理（麦田）请在电脑端 Chrome 打开：${DESKTOP_GUIDE_URL}\n打开前请先在本机启动麦田社媒服务（127.0.0.1:8787）；如 Chrome 弹出本地网络权限，请选择「允许」。`;

type ProbeStatus = '未配置' | '探测中' | '本机服务有响应' | '状态未知';

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 降级到 execCommand */ }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', 'true');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(helper);
    return ok;
  } catch {
    return false;
  }
}

function readValidSavedLink(storageKey: string): string | null {
  try {
    const value = localStorage.getItem(storageKey) ?? '';
    return validSocialLink(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 社媒管理页：
 * - 桌面端（> 767px）：保存有效本机链接后，顶部超薄深蓝工具条 + 全宽全高内嵌麦田（embed=1）；
 *   未保存或点击「更换链接」时，在深蓝画布居中展示无明文回显的粘贴配置卡片。
 * - 手机端（<= 767px）：不渲染本机 127.0.0.1 iframe，展示深蓝引导卡片并保留链接管理能力。
 */
export function SocialMediaPage({ accountId }: { accountId: string }) {
  const toast = useToast();
  const storageKey = socialStorageKey(accountId);
  const [mobile, setMobile] = useState(() => window.matchMedia(PHONE_VIEW).matches);
  const [savedLink, setSavedLink] = useState<string | null>(() => readValidSavedLink(storageKey));
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<ProbeStatus>('未配置');
  const [message, setMessage] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const manualProbeRef = useRef(false);
  const [hintDismissed, setHintDismissed] = useState(false);

  useEffect(() => {
    const breakpoint = window.matchMedia(PHONE_VIEW);
    function update() { setMobile(breakpoint.matches); }
    breakpoint.addEventListener('change', update);
    update();
    return () => breakpoint.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    function refreshSaved() {
      const next = readValidSavedLink(storageKey);
      setSavedLink(next);
      if (!next) setEditing(false);
    }
    refreshSaved();
    window.addEventListener('storage', refreshSaved);
    return () => window.removeEventListener('storage', refreshSaved);
  }, [storageKey]);

  useEffect(() => {
    const manualProbe = manualProbeRef.current;
    manualProbeRef.current = false;
    if (mobile || (!savedLink && !manualProbe)) {
      setStatus('未配置');
      return;
    }
    setStatus('探测中');
    const signal = new AbortController();
    const timer = window.setTimeout(() => signal.abort('timeout'), 1500);
    void probeSocialService(signal.signal).then((reachable) => {
      window.clearTimeout(timer);
      if (!signal.signal.aborted || signal.signal.reason === 'timeout') {
        setStatus(reachable ? '本机服务有响应' : '状态未知');
      }
    });
    return () => {
      window.clearTimeout(timer);
      signal.abort();
    };
  }, [mobile, savedLink, storageKey, refreshKey]);

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const link = event.clipboardData.getData('text/plain');
    if (!validSocialLink(link)) {
      setMessage('链接格式无效。请粘贴指向 127.0.0.1:8787 根路径且仅含 key 参数的 HTTP 链接。');
      return;
    }
    try {
      localStorage.setItem(storageKey, link);
      setSavedLink(link);
      setEditing(false);
      setHintDismissed(false);
      setMessage('已保存到此浏览器。');
    } catch {
      setMessage('浏览器存储不可用。');
    }
  }

  function handleClear() {
    try {
      localStorage.removeItem(storageKey);
      setSavedLink(null);
      setEditing(false);
      setMessage('已清除链接。');
    } catch {
      setMessage('浏览器存储不可用。');
    }
  }

  function handleOpen() {
    try {
      const link = localStorage.getItem(storageKey);
      if (link && validSocialLink(link)) {
        window.open(link, '_blank', 'noopener,noreferrer');
        return;
      }
      setSavedLink(null);
      setEditing(false);
      setMessage('请先粘贴有效链接。');
    } catch {
      setMessage('无法打开本机服务。');
    }
  }

  function handleRefresh() {
    manualProbeRef.current = true;
    setHintDismissed(false);
    setRefreshKey((value) => value + 1);
  }

  function handleStartEdit() {
    setMessage('');
    setEditing(true);
  }

  function handleCancelEdit() {
    setMessage('');
    setEditing(false);
  }

  /** P2-4：手机端复制电脑端访问指引（含正式地址与本机启动麦田服务提示） */
  async function handleCopyGuide() {
    const ok = await copyToClipboard(DESKTOP_GUIDE_TEXT);
    toast(ok ? '已复制电脑端访问指引，请在电脑上粘贴打开' : `复制失败，请长按手动复制：${DESKTOP_GUIDE_TEXT}`, ok ? 'success' : 'error');
  }

  const hasSaved = Boolean(savedLink);
  const embedUrl = !mobile && savedLink && !editing ? buildSocialEmbedUrl(savedLink) : null;
  const statusBadgeClass = status === '本机服务有响应'
    ? 'badge-success'
    : status === '状态未知'
      ? 'badge-warning'
      : 'badge-info';

  if (embedUrl) {
    return (
      <div className="social-shell">
        <header className="social-toolbar">
          <div className="social-toolbar-left">
            <h1 className="social-toolbar-title">社媒管理</h1>
            <span className={`badge ${statusBadgeClass}`}>{status}</span>
          </div>
          <div className="social-toolbar-actions">
            <button className="btn btn-secondary social-toolbar-btn" type="button" onClick={handleRefresh}>
              <RefreshCw size={14} className={status === '探测中' ? 'spin' : undefined} />
              <span>刷新</span>
            </button>
            <button className="btn btn-soft social-toolbar-btn" type="button" onClick={handleOpen}>
              <ExternalLink size={14} />
              <span>新标签打开</span>
            </button>
            <button className="btn btn-secondary social-toolbar-btn" type="button" onClick={handleStartEdit}>
              <Link2 size={14} />
              <span>更换链接</span>
            </button>
            <button className="btn btn-danger-ghost social-toolbar-btn" type="button" onClick={handleClear}>
              <Trash2 size={14} />
              <span>清除链接</span>
            </button>
          </div>
        </header>

        {status === '状态未知' && !hintDismissed ? (
          <div className="social-hint-bar" role="status">
            <AlertTriangle size={15} className="social-hint-icon" />
            <span className="social-hint-text">
              未探测到本机麦田服务：请确认电脑本机麦田服务已启动，Chrome 首次弹窗请点「允许访问本地网络」，或点右侧「新标签打开」兜底。
            </span>
            <button
              type="button"
              className="icon-btn social-hint-close"
              aria-label="关闭提示"
              onClick={() => setHintDismissed(true)}
            >
              <X size={15} />
            </button>
          </div>
        ) : null}

        <iframe
          key={refreshKey}
          className="social-embed-frame"
          title="社媒管理（麦田）"
          src={embedUrl}
          allow="loopback-network; local-network-access"
          referrerPolicy="no-referrer"
        />
      </div>
    );
  }

  const managementBlocks = (
    <>
      <div className="social-form-block">
        <label className="field-label" htmlFor="social-paste">粘贴本机服务链接</label>
        <input
          id="social-paste"
          className="input"
          type="password"
          value=""
          onChange={() => {}}
          onPaste={handlePaste}
          onDrop={(event) => event.preventDefault()}
          autoComplete="off"
          spellCheck={false}
          placeholder="在此粘贴本机社媒工具链接（不回显明文）"
        />
        <p className="caption social-status-caption" aria-live="polite">
          {message || (hasSaved ? '已保存链接' : '尚未保存链接')}
        </p>
      </div>

      {status === '状态未知' ? (
        <div className="social-disconnect-guide" role="note">
          <strong>断连排查步骤</strong>
          <ol>
            <li>确认当前电脑本机麦田服务已启动并监听 <code>127.0.0.1:8787</code>；</li>
            <li>首次在 Chrome 打开时，如出现本地网络权限弹窗请选择「允许」；</li>
            <li>若仍无法内嵌展示，保存有效链接后可点「新标签打开」兜底。</li>
          </ol>
        </div>
      ) : null}

      <div className="social-card-actions">
        {!mobile && !hasSaved ? (
          <button className="btn btn-secondary" type="button" onClick={handleRefresh}>
            <RefreshCw size={15} />
            <span>检测连接</span>
          </button>
        ) : null}
        {!mobile && editing && hasSaved ? (
          <button className="btn btn-primary" type="button" onClick={handleCancelEdit}>
            取消
          </button>
        ) : null}
        <button
          className={`btn ${!mobile && editing && hasSaved ? 'btn-soft' : 'btn-primary'}`}
          type="button"
          onClick={handleOpen}
          disabled={!hasSaved}
        >
          <ExternalLink size={15} />
          <span>新标签打开</span>
        </button>
        <button
          className="btn btn-secondary"
          type="button"
          onClick={handleClear}
          disabled={!hasSaved}
        >
          <Trash2 size={15} />
          <span>清除链接</span>
        </button>
      </div>
    </>
  );

  return (
    <div className="social-shell social-shell-setup">
      <div className={`social-setup-stage${mobile ? ' is-mobile' : ''}`}>
        <section className="card social-setup-card">
          <header className="social-card-header">
            <div className="social-card-title-row">
              <h1 className="h1 page-header-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>社媒管理</h1>
              {mobile ? (
                <span className="badge social-tool-badge">电脑端工具</span>
              ) : (
                <span className={`badge ${statusBadgeClass}`}>本机服务 · {status}</span>
              )}
            </div>
            <p className="muted social-card-subtitle">
              {mobile
                ? '社媒管理为电脑端工具，手机端不加载电脑本地内嵌画面；可先返回宣传任务，或复制指引到电脑端打开。'
                : editing && hasSaved
                  ? '粘贴新的麦田本机链接以替换当前内嵌地址，保存后将自动返回全宽视图。'
                  : '粘贴电脑本机麦田服务链接后，将自动在本页面全宽内嵌展示（密钥仅保存在当前浏览器，不回显明文）。'}
            </p>
          </header>

          {mobile ? (
            <>
              <div className="social-mobile-notice" role="note">
                <Monitor size={18} className="social-mobile-notice-icon" />
                <div className="social-mobile-notice-body">
                  <div className="social-mobile-notice-title">请在电脑端 Chrome 查看页内大屏</div>
                  <p className="social-mobile-notice-desc">
                    麦田社媒服务运行在电脑本机（127.0.0.1:8787），请在电脑端 Chrome 查看页内大屏。
                  </p>
                </div>
              </div>

              {/* P2-4：手机端主操作——返回宣传任务 / 复制电脑端访问指引（均 >=44px） */}
              <div className="social-mobile-primary-actions">
                <a className="btn btn-primary social-mobile-primary-btn" href="/assessment/marketing?tab=tasks" data-testid="social-mobile-back-tasks">
                  <ArrowLeft size={15} />
                  <span>返回宣传任务</span>
                </a>
                <button
                  className="btn btn-secondary social-mobile-primary-btn"
                  type="button"
                  data-testid="social-mobile-copy-guide"
                  onClick={() => void handleCopyGuide()}
                >
                  <Copy size={15} />
                  <span>复制电脑端访问指引</span>
                </button>
              </div>

              {/* 本机链接备用管理：弱化权重但完整保留粘贴框 / 断连排查 / 新标签打开 / 清除链接 */}
              <section className="social-mobile-backup" aria-label="本机链接备用管理（换机 / 调试用）">
                <h2 className="social-mobile-backup-title">本机链接备用管理（换机 / 调试用）</h2>
                {managementBlocks}
              </section>
            </>
          ) : managementBlocks}
        </section>
      </div>
    </div>
  );
}
