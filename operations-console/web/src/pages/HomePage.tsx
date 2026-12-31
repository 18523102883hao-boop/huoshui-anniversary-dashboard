import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronRight, RefreshCw } from 'lucide-react';
import { ApiError, performanceApi, tasksApi } from '../lib/api';
import {
  buildS4Model, buildS4Selection, compareMoney, formatBjTimestamp, formatVarianceDirection, getScopeLabel, missingBig, percentText, rateBig, resolveDepartmentFilter
} from '../lib/s4-model';
import type { PerfSnapshot, S4Model, S4StaffRow } from '../lib/s4-model';
import { useAuth } from '../context/AuthContext';
import { ProductStructureChart, TrendCharts, YesterdayComparisonChart } from '../components/S4Charts';
import { S4Sheet } from '../components/s4/S4Sheet';
import type {
  AdvisorEvidenceRef, AdvisorPreviewAction, DirectorTasksResponse, ManagerTasksResponse, TasksResponse
} from '../lib/types';

const Sales28Panel = lazy(() => import('../components/s4/Sales28Panel'));

type ViewKey = 'month' | 'year';
type RangeKey = 'month' | 'week' | 'yesterday';
type MobileTabKey = 'home' | 'sales28' | 'todos' | 'alerts' | 'more';

interface SheetState {
  kind: 'staff' | 'dept' | 'day' | 'product' | 'tier' | 'audit' | 'nodays';
  param?: string;
}

interface DraftTarget {
  action: AdvisorPreviewAction;
  sourceLabel: string;
}

function readInitialQuery(): { view: ViewKey; range: RangeKey; dept: string; tab: MobileTabKey } {
  const params = new URLSearchParams(window.location.search);
  const view: ViewKey = params.get('view') === 'year' ? 'year' : 'month';
  const rawRange = params.get('range') || 'month';
  const range: RangeKey = ['month', 'week', 'yesterday'].includes(rawRange) ? rawRange as RangeKey : 'month';
  const dept = params.get('dept') || '';
  const rawTab = params.get('tab') || 'home';
  const tab: MobileTabKey = ['home', 'sales28', 'todos', 'alerts', 'more'].includes(rawTab) ? rawTab as MobileTabKey : 'home';
  return { view, range, dept, tab };
}

function useCountdown(endIso: string): string {
  const [text, setText] = useState('计算中…');
  useEffect(() => {
    const tick = () => {
      const diff = Date.parse(endIso) - Date.now();
      if (!Number.isFinite(diff)) { setText('—'); return; }
      if (diff <= 0) { setText('本期已结束'); return; }
      const days = Math.floor(diff / 86400000);
      const hours = Math.floor((diff % 86400000) / 3600000);
      setText(`余 ${days}天${String(hours).padStart(2, '0')}时`);
    };
    tick();
    const timer = window.setInterval(tick, 30000);
    return () => window.clearInterval(timer);
  }, [endIso]);
  return text;
}

function monthEndIso(today: string): string {
  const [y, m] = today.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1));
  return `${next.toISOString().slice(0, 10)}T00:00:00+08:00`;
}

function resolveTierParam(ev: AdvisorEvidenceRef): string {
  return String(ev.pct ?? 100);
}

/**
 * P0-5：逐单快照同步陈旧判定（Asia/Shanghai 时区）
 * 1) synced_at 为空或不可解析；
 * 2) 同步时间所在上海自然日早于今日，且当前北京时间已过 08:30；
 * 3) 距当前超过 24 小时。
 * 任一命中即视为「同步陈旧/未更新」，与业务差额（home-verify-pill）明确区分。
 */
function isSnapshotStale(syncedAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!syncedAt) return true;
  const syncedMs = Date.parse(syncedAt);
  if (!Number.isFinite(syncedMs)) return true;
  const nowMs = now.getTime();
  if (nowMs - syncedMs > 24 * 3600 * 1000) return true;
  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  const syncedDay = dayFmt.format(new Date(syncedMs));
  const today = dayFmt.format(now);
  if (syncedDay < today) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(now);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    if (hour * 60 + minute >= 8 * 60 + 30) return true;
  }
  return false;
}

function DealsTable({ model, deals }: { model: S4Model; deals: PerfSnapshot['deals'] }) {
  if (!deals || deals.length === 0) return <div className="s4-empty">当前筛选条件下暂无成交记录。</div>;
  return (
    <div className="table-wrap">
      <table className="data-table">
        <thead><tr><th>日期</th><th>员工</th><th>部门</th><th>产品 / 卡型</th><th className="num">金额</th></tr></thead>
        <tbody>
          {deals.slice(0, 80).map((deal, index) => (
            <tr key={`${deal.deal_date}-${deal.staff_name}-${index}`}>
              <td className="mono">{deal.deal_date}</td>
              <td>{deal.staff_name}</td>
              <td>{deal.dept}</td>
              <td>{deal.product || deal.card_type || '—'}</td>
              <td className="num mono">{model.decimal.currency(model.decimal.parse(deal.amount))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {deals.length > 80 ? <div className="s4-caption" style={{ marginTop: 8 }}>仅展示前 80 笔，共 {deals.length} 笔。</div> : null}
    </div>
  );
}

function DrilldownContent({ model, sheet, deptFilter, onStaff }: { model: S4Model; sheet: SheetState; deptFilter: string; onStaff: (name: string) => void }) {
  const d = model.decimal;
  if (sheet.kind === 'staff') {
    const name = sheet.param || '';
    const person = model.ranking.find((p) => p.name === name);
    if (!person) return <div className="s4-empty">当前权限或筛选下无该员工记录，已按权限隔离规则隐藏不可见详情。</div>;
    const pRate = rateBig(person.actual, person.goal);
    const pGap = missingBig(person.actual, person.goal);
    const roleKey = person.dept?.role || person.role;
    const labels = Array.isArray(model.workloadMetrics?.[roleKey]) ? model.workloadMetrics[roleKey] : [];
    const deals = model.deals.filter((x) => x.staff_name === person.name);
    return (
      <>
        <div className="s4-kpi-grid">
          <div className="s4-kpi"><span>个人实绩（含定金）</span><strong>{d.currency(person.actual)}</strong></div>
          <div className="s4-kpi"><span>区间目标</span><strong>{person.goal == null ? '待配置' : d.currency(person.goal)}</strong></div>
          <div className="s4-kpi"><span>完成率</span><strong>{percentText(pRate)}</strong></div>
          <div className="s4-kpi"><span>当前欠额</span><strong>{pGap == null ? '待配置' : d.currency(pGap)}</strong></div>
        </div>
        <h4>工作量日志（{person.work?.days ? `已填 ${person.work.days} 天` : '区间未填报'}）</h4>
        <div className="s4-kv-grid">
          {labels.length === 0 ? <div className="s4-empty">暂无工作量指标配置。</div> : labels.map((label) => {
            const val = person.work?.metrics.get(label);
            return <div key={label} className="s4-kv"><span>{label}</span><strong>{val == null ? '未填' : val}</strong></div>;
          })}
        </div>
        <h4>成交明细（共 {deals.length} 笔，其中个人定金 {d.currency(person.depAmt)}）</h4>
        <DealsTable model={model} deals={deals} />
      </>
    );
  }
  if (sheet.kind === 'product') {
    const param = sheet.param || '';
    const deals = model.deals.filter((x) => (x.product || x.card_type || '') === param);
    const total = deals.reduce((acc, x) => acc + d.parse(x.amount), 0n);
    return (
      <>
        <div className="s4-kpi-grid">
          <div className="s4-kpi"><span>结构合计</span><strong>{d.currency(total)}</strong></div>
          <div className="s4-kpi"><span>成交笔数</span><strong>{deals.length} 笔</strong></div>
        </div>
        <DealsTable model={model} deals={deals} />
      </>
    );
  }
  if (sheet.kind === 'day') {
    const day = sheet.param || model.yesterday;
    const deals = model.deals.filter((x) => x.deal_date === day);
    const total = deals.reduce((acc, x) => acc + d.parse(x.amount), 0n);
    return (
      <>
        <div className="s4-kpi-grid">
          <div className="s4-kpi"><span>当日实绩</span><strong>{d.currency(total)}</strong></div>
          <div className="s4-kpi"><span>成交笔数</span><strong>{deals.length} 笔</strong></div>
        </div>
        <DealsTable model={model} deals={deals} />
      </>
    );
  }
  if (sheet.kind === 'dept') {
    const dept = model.summaries.find((x) => x.name === sheet.param) || model.summaries[0];
    if (!dept) return <div className="s4-empty">当前范围无部门数据。</div>;
    const deals = model.deals.filter((x) => x.dept === dept.name);
    const ySlot = model.yesterdaySummary.byDept.get(dept.name);
    return (
      <>
        <div className="s4-kpi-grid">
          <div className="s4-kpi"><span>部门实绩</span><strong>{d.currency(dept.actual)}</strong></div>
          <div className="s4-kpi"><span>完成率</span><strong>{percentText(rateBig(dept.actual, dept.goal))}</strong></div>
          <div className="s4-kpi"><span>昨日实绩</span><strong>{d.currency(ySlot?.actual ?? 0n)}</strong></div>
          <div className="s4-kpi"><span>成交笔数</span><strong>{dept.count} 笔</strong></div>
        </div>
        <DealsTable model={model} deals={deals} />
      </>
    );
  }
  if (sheet.kind === 'tier') {
    const targetPct = Number(sheet.param || 100);
    return (
      <>
        <p className="s4-muted" style={{ marginTop: 0 }}>剩余 {model.remainDays} 天 · 线型折算口径；定金计入全馆与个人实绩、不计入部门卡片。</p>
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>口径组</th><th className="num">目标</th><th className="num">缺口</th><th className="num">日需</th></tr></thead>
            <tbody>
              {model.tierGroups.map((group) => {
                if (group.annual) {
                  const level = (group.levels || []).find((x) => x.tier === targetPct) || (group.levels || [])[0];
                  if (!level) return null;
                  return (
                    <tr key={group.name}>
                      <td><strong>{group.name}</strong></td>
                      <td className="num mono">{level.total == null ? '待配置' : d.currency(level.total)}</td>
                      <td className="num mono">{level.gap == null ? '—' : d.currency(level.gap)}</td>
                      <td className="num mono">{level.daily == null ? '—' : `¥${level.daily.toLocaleString('zh-CN')}/天`}</td>
                    </tr>
                  );
                }
                const row = (group.rows || []).find((r) => r.tier === targetPct) || (group.rows || [])[0];
                if (!row) return null;
                return (
                  <tr key={group.name}>
                    <td><strong>{group.name}</strong></td>
                    <td className="num mono">{row.target == null ? '待配置' : d.currency(row.target)}</td>
                    <td className="num mono">{row.hit ? '已达标' : row.gap == null ? '—' : d.currency(row.gap)}</td>
                    <td className="num mono">{row.daily == null ? '—' : row.hit ? '¥0/天' : `¥${row.daily.toLocaleString('zh-CN')}/天`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </>
    );
  }
  if (sheet.kind === 'audit') {
    const vars = model.variances;
    return (
      <>
        <div className="s4-kpi-grid">
          <div className="s4-kpi"><span>核验状态</span><strong>{model.verifyStatus}</strong></div>
          <div className="s4-kpi"><span>差额条数</span><strong>{vars.length} 条</strong></div>
          <div className="s4-kpi"><span>金额配平</span><strong>{model.balance.moneyOk ? '通过' : '待核'}</strong></div>
          <div className="s4-kpi"><span>笔数配平</span><strong>{model.balance.countOk ? '通过' : '待核'}</strong></div>
        </div>
        <p className="s4-muted">截至 {formatBjTimestamp(model.meta?.synced_at).slice(0, 16)} · 核账待核优先于部门互差；差额只读标方向，不推断原因。</p>
        {vars.length === 0 ? <div className="s4-empty">当前快照核验通过，0 条待核差额。</div> : (
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>日期</th><th>对象</th><th>方向（只读）</th><th className="num">差额</th></tr></thead>
              <tbody>
                {vars.map((v, index) => {
                  const info = formatVarianceDirection(d, v.difference ?? '0');
                  return (
                    <tr key={`${v.date}-${v.staff_name}-${index}`}>
                      <td className="mono">{v.date || '—'}</td>
                      <td>{v.dept || ''}{v.staff_name ? ` · ${v.staff_name}` : ''}</td>
                      <td><span className="s4-badge s4-badge-warn">{info.dir}</span></td>
                      <td className="num mono">{info.signText}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </>
    );
  }
  // nodays
  const list = model.idleSorted.filter((p) => deptFilter === 'all' || p.dept?.name === deptFilter);
  return (
    <>
      <p className="s4-muted" style={{ marginTop: 0 }}>当前可见范围共 {list.length} 人；连续 ≥2 天未开单进入预警，≥4 天标红优先复盘。</p>
      <div className="table-wrap">
        <table className="data-table">
          <thead><tr><th>员工</th><th>部门</th><th className="num">未开单</th><th className="num">完成率</th><th>最近成交</th></tr></thead>
          <tbody>
            {list.map((p) => (
              <tr key={p.name} className="is-clickable" onClick={() => onStaff(p.name)}>
                <td><strong>{p.name}</strong></td>
                <td>{p.dept?.name || '—'}</td>
                <td className="num mono">{p.daysSince >= 2 ? `连续 ${p.daysSince} 天` : `${p.daysSince} 天`}</td>
                <td className="num mono">{percentText(rateBig(p.actual, p.goal))}</td>
                <td className="mono">{p.lastDeal || '区间无成交'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export default function HomePage() {
  const { user } = useAuth();
  const initial = useMemo(readInitialQuery, []);
  const [view, setView] = useState<ViewKey>(initial.view);
  const [range, setRange] = useState<RangeKey>(initial.range);
  const [deptFilter, setDeptFilter] = useState(initial.dept);
  const [mobileTab, setMobileTab] = useState<MobileTabKey>(initial.tab);
  const [snapshot, setSnapshot] = useState<PerfSnapshot | null>(null);
  const [model, setModel] = useState<S4Model | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [tasksData, setTasksData] = useState<TasksResponse | null>(null);
  const [tasksError, setTasksError] = useState('');
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [draftTarget, setDraftTarget] = useState<DraftTarget | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [draftNotice, setDraftNotice] = useState<{ deduped: boolean; title: string; text: string } | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const aliveRef = useRef(true);
  const confirmBusyRef = useRef(false);
  const modelRef = useRef<S4Model | null>(null);
  const snapshotReqSeqRef = useRef(0);
  modelRef.current = model;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const scope: 'director' | 'manager' = snapshot?.scope === 'manager' ? 'manager' : 'director';
  const isDirector = scope === 'director';

  const loadSnapshot = useCallback(async (silent: boolean) => {
    const seq = snapshotReqSeqRef.current + 1;
    snapshotReqSeqRef.current = seq;
    if (silent || modelRef.current) setRefreshing(true); else setLoading(true);
    setError('');
    try {
      const data = await performanceApi.snapshot(view, range);
      if (!aliveRef.current || seq !== snapshotReqSeqRef.current) return;
      const built = buildS4Model(data, view, range);
      setSnapshot(data);
      setModel(built);
    } catch (requestError) {
      if (!aliveRef.current || seq !== snapshotReqSeqRef.current) return;
      setError(requestError instanceof ApiError ? requestError.message : '经营首页数据加载失败，请稍后重试');
    } finally {
      if (aliveRef.current && seq === snapshotReqSeqRef.current) { setLoading(false); setRefreshing(false); }
    }
  }, [view, range]);

  useEffect(() => {
    void loadSnapshot(Boolean(modelRef.current));
  }, [loadSnapshot, refreshToken]);

  const loadTasks = useCallback(async () => {
    try {
      const data = await tasksApi.list();
      if (!aliveRef.current) return;
      setTasksData(data);
      setTasksError('');
    } catch (requestError) {
      if (!aliveRef.current) return;
      setTasksData(null);
      setTasksError(requestError instanceof ApiError ? requestError.message : '任务数据暂不可用');
    }
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, refreshToken]);

  useEffect(() => {
    if (!model) return;
    // 经理默认本部（只能再切全部）；张浩默认全部、可切会籍/泳训（不含市场）；非法/越权参数回落默认值。
    const resolved = resolveDepartmentFilter(model, user, deptFilter);
    if (resolved !== deptFilter) setDeptFilter(resolved);
    if (model.scope === 'manager' && mobileTab === 'sales28') setMobileTab('alerts');
  }, [model, user, deptFilter, mobileTab]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (view === 'month') params.delete('view'); else params.set('view', view);
    if (range === 'month') params.delete('range'); else params.set('range', range);
    // 总监默认「全部」不写入 URL；经理的「本部」与「全部」都写入 dept，刷新/收藏后保持选择（日期同理保留）
    if (!deptFilter || (deptFilter === 'all' && model?.scope !== 'manager')) params.delete('dept');
    else params.set('dept', deptFilter);
    if (mobileTab === 'home') params.delete('tab'); else params.set('tab', mobileTab);
    const qs = params.toString();
    const next = window.location.pathname.replace(/\/$/, '/') + (qs ? `?${qs}` : '') + window.location.hash;
    window.history.replaceState(null, '', next);
  }, [view, range, deptFilter, mobileTab, model?.scope]);

  const selection = useMemo(() => (model ? buildS4Selection(model, user, deptFilter) : null), [model, user, deptFilter]);

  useEffect(() => {
    if (!model || !selection) return;
    const d = model.decimal;
    const audit = {
      scope: model.scope, view: model.view, range: model.range, deptFilter: selection.key,
      isGreen: model.isGreen, isMobile: window.innerWidth < 768, mobileTab,
      verifyStatus: model.verifyStatus, varianceCount: model.variances.length,
      tierGroupNames: model.tierGroups.map((g) => g.name), tierGroupCount: model.tierGroups.length,
      workloadMetricCount: (model.workloadMetrics?.coach || []).length,
      maxDeficitName: model.maxGaps.staffDeficit?.name || null,
      minRateName: model.maxGaps.minRateStaff?.name || null,
      depositTotal: d.text(model.depositTotal), allActual: d.text(model.allActual),
      allGoal: model.allGoal == null ? null : d.text(model.allGoal),
      completion: model.completion == null ? null : Number((model.completion * 100).toFixed(1)),
      elapsedDays: model.elapsedDays, remainDays: model.remainDays,
      timeProgress: Number((model.timeProgress * 100).toFixed(1)),
      staffCount: selection.ranking.length, staffNames: selection.ranking.map((p) => p.name),
      yesterdayTotal: d.text(model.yesterdaySummary.total), yesterdayCount: model.yesterdaySummary.count,
      balance: model.balance,
      departmentOptions: selection.options.map((option) => option.key),
      departmentLabels: selection.options.map((option) => option.label),
      defaultDepartment: selection.defaultKey,
      selectedActual: d.text(selection.actual),
      selectedGoal: selection.goal == null ? null : d.text(selection.goal),
      selectedGap: selection.gap == null ? null : d.text(selection.gap),
      selectedDaily: selection.daily,
      selectedCompletion: selection.completion == null ? null : Number((selection.completion * 100).toFixed(1)),
      selectedTrendDaily: selection.trend.daily,
      selectedTrendCum: selection.trend.cum,
      selectedYesterdayTotal: d.text(selection.yesterday.total)
    };
    (window as unknown as { __S4_AUDIT__?: typeof audit }).__S4_AUDIT__ = audit;
  }, [model, selection, mobileTab]);

  const monthEnd = model ? monthEndIso(model.today) : monthEndIso(new Date().toISOString().slice(0, 10));
  const countdown = useCountdown(monthEnd);

  const staffList = useMemo(() => {
    if (!selection) return [];
    return selection.ranking.map((p) => ({ ...p, pRate: rateBig(p.actual, p.goal), pGap: missingBig(p.actual, p.goal) }));
  }, [selection]);

  const idleList = useMemo(() => {
    if (!selection) return [];
    return selection.ranking.filter((p) => p.daysSince >= 2);
  }, [selection]);

  const tierInfo = useMemo(() => {
    if (!selection) return { label: '—', rows: [] };
    return { label: selection.tierLabel, rows: selection.tierRows };
  }, [selection]);

  const radarItems = useMemo(() => {
    if (!model || !selection) return [];
    const d = model.decimal;
    const varCount = model.variances.length;
    const topVar = model.maxGaps.topVariance;
    const varDir = topVar ? formatVarianceDirection(d, topVar.difference ?? '0') : null;
    const ys = selection.yesterday;
    const deptParts = [...ys.byDept.entries()].map(([name, s]) => `${name} ${d.currency(s.actual)}`).join(' / ');
    const staffWithGoals = selection.ranking
      .filter((p) => p.goal != null)
      .map((p) => ({ ...p, deficit: p.goal! > p.actual ? p.goal! - p.actual : 0n, completionRate: rateBig(p.actual, p.goal) ?? 0 }));
    const maxDef = [...staffWithGoals].sort((a, b) => compareMoney(b.deficit, a.deficit))[0] || null;
    const minRate = [...staffWithGoals].sort((a, b) => a.completionRate - b.completionRate || compareMoney(b.deficit, a.deficit))[0] || null;
    const distinctObjects = Boolean(maxDef && minRate && maxDef.name !== minRate.name);
    return [
      {
        key: 'audit', tone: varCount > 0 ? 'warn' : 'ok',
        badge: varCount > 0 ? `核账待核优先 · ${varCount} 条` : '核验通过 · 0 条',
        title: varCount > 0 && varDir ? `${varDir.dir} ${varDir.signText}` : '逐单流水与日报汇总配平',
        desc: varCount > 0 ? '仅标只读差额方向，不推断原因；优先于部门互差处理。' : `数据截至 ${formatBjTimestamp(model.meta?.synced_at).slice(0, 16)}，金额与笔数双配平通过。`,
        sheet: { kind: 'audit' } as SheetState
      },
      {
        key: 'yesterday', tone: 'info', badge: `昨日实绩 · ${ys.date}`,
        title: `${selection.isAll ? (model.scope === 'director' ? '全馆' : '全部') : selection.label} ${d.currency(ys.total)}（${ys.count} 笔）`,
        desc: deptParts || '昨日暂无新增成交记录。',
        sheet: { kind: 'day', param: ys.date } as SheetState
      },
      {
        key: 'gap', tone: 'info', badge: distinctObjects ? '双线差距 · 不同对象' : '双线差距 · 同一对象',
        title: maxDef && minRate
          ? (distinctObjects ? `欠额最大 ${maxDef.name} vs 率最低 ${minRate.name}` : `欠额最大与率最低均为 ${maxDef.name}`)
          : '当前区间暂无差距对比',
        desc: maxDef && minRate
          ? (distinctObjects
            ? `${maxDef.name} 欠 ${d.currency(maxDef.deficit)}；${minRate.name} 完成率 ${percentText(rateBig(minRate.actual, minRate.goal))}。`
            : `两者均为 ${maxDef.name}（欠 ${d.currency(maxDef.deficit)}，完成率 ${percentText(rateBig(minRate.actual, minRate.goal))}）；请结合目标基数分别判断。`)
          : '可切换区间或核对目标配置查看完整双线差距。',
        sheet: (maxDef ? { kind: 'staff', param: maxDef.name } : { kind: 'tier', param: '100' }) as SheetState
      }
    ];
  }, [model, selection]);

  const todoView = useMemo(() => {
    if (!tasksData) return { items: [] as { id: string; title: string; meta: string; tone: string; label: string; href: string }[], summary: '' };
    if (tasksData.role === 'admin') {
      const data = tasksData as DirectorTasksResponse;
      const rank = (task: typeof data.tasks[number]): number => {
        if (task.status === 'pending_review') return 0;
        if (task.isOverdue) return 1;
        if (task.status === 'draft') return 2;
        if (task.status === 'open') return 3;
        return 4;
      };
      const sorted = [...data.tasks].sort((a, b) => rank(a) - rank(b) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
      const items = sorted.slice(0, 5).map((task) => {
        let label = '进行中'; let tone = 'info'; let href = '/assessment/tasks?focus=all';
        if (task.status === 'pending_review') { label = '待验收'; tone = 'warn'; href = '/assessment/tasks?focus=pending_review'; }
        else if (task.isOverdue) { label = '已逾期'; tone = 'danger'; href = '/assessment/tasks?focus=overdue'; }
        else if (task.status === 'draft') { label = '待审草稿'; tone = 'neutral'; href = '/assessment/tasks?focus=drafts'; }
        else if (task.status === 'done') { label = '已完成'; tone = 'ok'; href = '/assessment/tasks?focus=done'; }
        else if (task.status === 'open') { href = '/assessment/tasks?focus=open'; }
        const metaParts = [task.assigneeName || '待指定', task.dueDate ? `截止 ${task.dueDate}` : '未设截止'];
        if (task.sourceTitle) metaParts.push(task.sourceTitle);
        return { id: task.id, title: task.title, meta: metaParts.join(' · '), tone, label, href };
      });
      const summary = `待审草稿 ${data.counts.draft} · 已逾期 ${data.counts.overdue} · 待验收 ${data.counts.pendingReview}`;
      return { items, summary };
    }
    const data = tasksData as ManagerTasksResponse;
    const rank = (task: typeof data.tasks[number]): number => (task.isMine && task.isOverdue ? 0 : task.isMine && task.status === 'open' ? 1 : task.status === 'pending_review' ? 2 : 3);
    const sorted = [...data.tasks].sort((a, b) => rank(a) - rank(b));
    const items = sorted.slice(0, 5).map((task) => {
      let label = '进行中'; let tone = 'info'; let href = '/assessment/tasks?focus=my_open';
      if (task.status === 'pending_review') { label = '待验收'; tone = 'warn'; href = '/assessment/tasks?focus=pending_review'; }
      else if (task.isMine && task.isOverdue) { label = '已逾期'; tone = 'danger'; href = '/assessment/tasks?focus=my_open'; }
      else if (task.status === 'done') { label = '已完成'; tone = 'ok'; href = '/assessment/tasks?focus=done'; }
      const metaParts = [task.isMine ? '我的任务' : '团队公开', task.assigneeName || '待指定', task.dueDate ? `截止 ${task.dueDate}` : '未设截止'];
      return { id: task.id, title: task.title, meta: metaParts.join(' · '), tone, label, href };
    });
    const summary = `我的待办 ${data.counts.myOpen} · 我的逾期 ${data.counts.myOverdue} · 待总监验收 ${data.counts.myPendingReview}`;
    return { items, summary };
  }, [tasksData]);

  const openEvidence = useCallback((ev: AdvisorEvidenceRef) => {
    switch (ev.kind) {
      case 'staff': setSheet({ kind: 'staff', param: ev.name || '' }); break;
      case 'dept': setSheet({ kind: 'dept', param: ev.dept || '' }); break;
      case 'day': setSheet({ kind: 'day', param: ev.day || ev.date || '' }); break;
      case 'product': setSheet({ kind: 'product', param: ev.product || ev.label }); break;
      case 'tier': setSheet({ kind: 'tier', param: resolveTierParam(ev) }); break;
      case 'nodays': setSheet({ kind: 'nodays' }); break;
      default: setSheet({ kind: 'audit' });
    }
  }, []);

  const openDraft = useCallback((action: AdvisorPreviewAction, sourceLabel: string) => {
    setDraftError('');
    setDraftTarget({ action, sourceLabel });
  }, []);

  const confirmDraft = useCallback(async () => {
    if (!draftTarget || confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setConfirming(true);
    setDraftError('');
    const action = draftTarget.action;
    const key = action.suggestedDraftKey.startsWith('advisor:') ? action.suggestedDraftKey : `advisor:${action.suggestedDraftKey}`;
    try {
      const result = await tasksApi.create({
        title: action.title,
        detail: action.detail,
        assigneeUserIds: [],
        visibility: action.visibility || 'team',
        status: 'draft',
        dueDate: action.dueDate || null,
        sourceType: 'chat',
        sourceTitle: `Sales 28 经营参谋 · ${draftTarget.sourceLabel}`,
        sourceDedupeKey: key.slice(0, 160)
      });
      const deduped = Boolean((result as unknown as { deduped?: boolean }).deduped) || result.count === 0;
      setDraftNotice({
        deduped,
        title: action.title,
        text: deduped
          ? '该建议已在待审草稿箱中（未重复创建）。'
          : '已人工确认存入待审草稿箱（未自动下发，仍需前往任务盯办另行下发）。'
      });
      setDraftTarget(null);
      setRefreshToken((v) => v + 1);
    } catch (requestError) {
      setDraftError(requestError instanceof ApiError ? requestError.message : '确认入草稿失败，请稍后重试（未产生重复写入）');
    } finally {
      confirmBusyRef.current = false;
      setConfirming(false);
    }
  }, [draftTarget]);

  const sheetMeta = useMemo(() => {
    if (!sheet || !model) return { title: '', subtitle: '' };
    switch (sheet.kind) {
      case 'staff': {
        const person = model.ranking.find((p) => p.name === sheet.param);
        return {
          title: `${sheet.param || '员工'} · 员工下钻`,
          subtitle: person ? `${person.dept?.name || ''} · ${person.daysSince > 0 ? `连续 ${person.daysSince} 天未开单` : '近期有成交'}` : '当前筛选或权限下不可见'
        };
      }
      case 'dept': return { title: `${sheet.param || '部门'} · 部门下钻`, subtitle: `共 ${model.summaries.find((s) => s.name === sheet.param)?.count ?? 0} 笔` };
      case 'day': return { title: `${sheet.param || model.yesterday} · 单日成交下钻`, subtitle: '同日逐单明细（含定金）' };
      case 'product': return { title: `${sheet.param || '产品'} · 结构下钻`, subtitle: '按产品 / 卡型聚合的逐单明细' };
      case 'tier': return { title: `${sheet.param || '100'}% 档位目标 · 口径拆解`, subtitle: `剩余 ${model.remainDays} 天 · 线型折算口径` };
      case 'audit': return { title: '核账与差额明细（只读）', subtitle: `${model.verifyStatus} · 截至 ${formatBjTimestamp(model.meta?.synced_at).slice(0, 16)}` };
      default: return { title: '连续未开单预警名单', subtitle: '连续 ≥2 天未开单进入预警；≥4 天标红优先复盘' };
    }
  }, [sheet, model]);

  const asOfText = model ? formatBjTimestamp(model.meta?.synced_at).slice(0, 16) : '—';
  const snapshotStale = model ? isSnapshotStale(model.meta?.synced_at || null) : false;
  const displayedRangeButtons: { key: string; label: string; onClick: () => void; active: boolean }[] = model ? [
    { key: 'month', label: '本月', active: view === 'month' && range === 'month', onClick: () => { setView('month'); setRange('month'); } },
    { key: 'week', label: '本周', active: view === 'month' && range === 'week', onClick: () => { setView('month'); setRange('week'); } },
    { key: 'yesterday', label: '昨日', active: view === 'month' && range === 'yesterday', onClick: () => { setView('month'); setRange('yesterday'); } },
    { key: 'year', label: model.yearLabel, active: view === 'year', onClick: () => { setView('year'); setRange('month'); } }
  ] : [];

  const mobileTabs: { key: MobileTabKey; label: string; dot?: string }[] = isDirector
    ? [
        { key: 'home', label: '首页' },
        { key: 'sales28', label: 'Sales 28', dot: model && model.variances.length > 0 ? String(model.variances.length) : '' },
        { key: 'todos', label: '待办', dot: todoView.items.length > 0 ? String(todoView.items.length) : '' },
        { key: 'more', label: '更多' }
      ]
    : [
        { key: 'home', label: '首页' },
        { key: 'todos', label: '待办', dot: todoView.items.length > 0 ? String(todoView.items.length) : '' },
        { key: 'alerts', label: '预警', dot: idleList.length > 0 ? String(idleList.length) : '' },
        { key: 'more', label: '更多' }
      ];

  if (loading && !model) {
    return (
      <div className="s4-home" data-mobile-tab={mobileTab} data-scope={scope}>
        <div className="s4-toolbar"><div className="s4-toolbar-left"><h1>经营首页</h1></div></div>
        <div className="s4-workspace">
          <div className="s4-primary">
            <div className="s4-card"><div className="s28-skel" style={{ width: '46%', height: 26 }} /><div className="s28-skel" style={{ width: '82%' }} /><div className="s28-skel" style={{ width: '64%' }} /></div>
            <div className="s4-card"><div className="s28-skel" style={{ width: '38%' }} /><div className="s28-skel" style={{ width: '92%' }} /><div className="s28-skel" style={{ width: '74%' }} /></div>
          </div>
        </div>
      </div>
    );
  }

  if (!model || !selection) {
    return (
      <div className="s4-home" data-scope={scope}>
        <div className="s4-toolbar"><div className="s4-toolbar-left"><h1>经营首页</h1></div></div>
        <div className="s4-workspace">
          <div className="s4-primary">
            <div className="s4-card">
              <div className="s28-error-inline" role="alert"><AlertTriangle size={16} /> {error || '经营首页数据暂不可用'}</div>
              <button type="button" className="s4-btn s4-btn-primary" style={{ marginTop: 12 }} onClick={() => void loadSnapshot(false)}>
                <RefreshCw size={14} />重新加载
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const d = model.decimal;
  const scopeName = selection.isAll ? (model.scope === 'director' ? '全馆' : '全部') : selection.label;
  const heroStatement = selection.goal == null
    ? `${getPeriodText(model)}${selection.isAll ? '' : `${selection.label} `}实绩 ${d.currency(selection.actual)}，目标待配置。`
    : `${getPeriodText(model)}${selection.isAll ? '' : `${selection.label} `}实绩 ${d.currency(selection.actual)}，基准达成 ${percentText(selection.completion)}。`;
  const compPct = selection.completion == null ? 0 : Math.min(100, Math.max(0, selection.completion * 100));
  const timePct = Math.min(100, Math.max(0, model.timeProgress * 100));
  const deptButtons = selection.options.map((option) => ({
    key: option.key,
    label: option.label,
    amt: d.currency(option.key === 'all' ? model.allActual : (model.summaries.find((s) => s.name === option.key)?.actual ?? 0n))
  }));

  return (
    <div className="s4-home" data-mobile-tab={mobileTab} data-scope={scope} data-testid="s4-home">
      <header className="s4-toolbar">
        <div className="s4-toolbar-left">
          <h1>经营首页</h1>
          <div className="s4-seg" role="tablist" aria-label="区间切换">
            {displayedRangeButtons.map((btn) => (
              <button key={btn.key} type="button" role="tab" aria-selected={btn.active} className={btn.active ? 'is-active' : ''} onClick={btn.onClick}>{btn.label}</button>
            ))}
          </div>
        </div>
        <div className="s4-toolbar-right">
          {refreshing ? <span className="ops-updating-pill" data-testid="home-updating-pill">更新中…</span> : null}
          <span className="s4-badge s4-badge-neutral" data-testid="home-as-of">截至 {asOfText}</span>
          <span className="s4-badge s4-badge-info">{getScopeLabel(model)}</span>
          <button type="button" className={`s4-badge ${model.isGreen ? 's4-badge-ok' : 's4-badge-warn'} s4-badge-btn`} onClick={() => setSheet({ kind: 'audit' })} data-testid="home-verify-pill">
            {model.verifyStatus}（差额 {model.variances.length}）
          </button>
          <button type="button" className="s4-icon-btn" aria-label="刷新经营首页" onClick={() => setRefreshToken((v) => v + 1)} disabled={refreshing}>
            <RefreshCw size={16} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>
      </header>

      <div className="s4-mobile-strip">
        <div className="s4-mobile-title">
          <span>{getScopeLabel(model)} · 截至 {asOfText}{refreshing ? ' · 更新中…' : ''}</span>
        </div>
        <div className="s4-mobile-actions">
          <button type="button" className={`s4-pill-btn${model.isGreen ? '' : ' is-warn'}`} onClick={() => setSheet({ kind: 'audit' })}>
            {model.variances.length > 0 ? `待核 ${model.variances.length}` : '已核平'}
          </button>
          <button type="button" className="s4-icon-btn" aria-label="刷新经营首页" onClick={() => setRefreshToken((v) => v + 1)} disabled={refreshing}>
            <RefreshCw size={16} className={refreshing ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      {/* P0-5：同步陈旧/未更新独立警示（与业务差额 home-verify-pill 明确区分） */}
      {snapshotStale ? (
        <div className="s4-stale-banner" role="status" data-testid="home-stale-banner">
          <AlertTriangle size={15} />
          <span>逐单数据尚未更新至今日（上次同步 {asOfText}），以下为上次同步结果。</span>
        </div>
      ) : null}

      <div className="ops-mobile-range-seg" role="tablist" aria-label="移动端区间切换" data-testid="mobile-range-seg">
        {displayedRangeButtons.map((btn) => (
          <button
            key={btn.key}
            type="button"
            role="tab"
            aria-selected={btn.active}
            className={btn.active ? 'is-active' : ''}
            onClick={btn.onClick}
          >
            {btn.label}
          </button>
        ))}
      </div>

      <nav className="s4-mobile-tabs" aria-label="经营首页分区">
        {mobileTabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={`s4-mobile-tab${mobileTab === tab.key ? ' is-active' : ''}`}
            data-testid={`home-tab-${tab.key}`}
            aria-pressed={mobileTab === tab.key}
            onClick={() => { setMobileTab(tab.key); window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior }); }}
          >
            <span>{tab.label}</span>
            {tab.dot ? <span className="s4-tab-dot">{tab.dot}</span> : null}
          </button>
        ))}
      </nav>

      {error ? (
        <div className="s4-inline-alert" role="alert" style={{ margin: '0 16px 12px' }}>
          <AlertTriangle size={15} /> {error}
          <button type="button" className="s4-link" onClick={() => void loadSnapshot(true)}>重试</button>
        </div>
      ) : null}

      {draftNotice ? (
        <div className="s28-notice s4-draft-notice" role="status" data-testid="home-draft-notice">
          <CheckCircle2 size={15} />
          <span>{draftNotice.text}</span>
          <a href="/assessment/tasks?focus=drafts">前往任务盯办审核并另行下发 ›</a>
          <button type="button" className="s4-link" aria-label="关闭提示" onClick={() => setDraftNotice(null)}>关闭</button>
        </div>
      ) : null}

      <div className="s4-workspace">
        <div className="s4-primary">
          {/* 部门焦点 */}
          <div className="s4-dept-pills" role="tablist" aria-label="部门焦点">
            {deptButtons.map((dept) => (
              <button
                key={dept.key}
                type="button"
                role="tab"
                aria-selected={selection.key === dept.key}
                className={selection.key === dept.key ? 'is-active' : ''}
                onClick={() => setDeptFilter(dept.key)}
              >
                <span>{dept.label}</span>
                <span className="mono">{dept.amt}</span>
              </button>
            ))}
          </div>

          {/* A3 大字留白 Hero */}
          <section className="hero-editorial" aria-label="本期经营概览">
            <div className="hero-eyebrow">
              <span>{getPeriodText(model)}</span><span>·</span>
              <span>{selection.isAll ? `含个人定金 ${d.currency(selection.depositTotal)}` : '部门口径（不含定金）'}</span><span>·</span>
              <span className="mono" data-testid="home-countdown">距本期截止（UTC+8） {countdown}</span>
            </div>
            <h2 className="hero-statement">{heroStatement}</h2>
            <div className="hero-scope-metrics" data-testid="home-scope-metrics">
              <span>范围 <strong data-testid="home-scope-label">{scopeName}</strong></span>
              <span>金额 <strong className="mono" data-testid="home-scope-actual">{d.currency(selection.actual)}</strong></span>
              <span>目标 <strong className="mono" data-testid="home-scope-goal">{selection.goal == null ? '待配置' : d.currency(selection.goal)}</strong></span>
              <span>缺口 <strong className="mono" data-testid="home-scope-gap">{selection.gap == null ? '—' : selection.gap === 0n ? '已达标' : d.currency(selection.gap)}</strong></span>
              <span>日需（剩余 {model.remainDays} 天） <strong className="mono" data-testid="home-scope-daily">{selection.daily == null ? '—' : selection.daily === 0 ? '¥0/天' : `¥${selection.daily.toLocaleString('zh-CN')}/天`}</strong></span>
            </div>
            <div className="hero-bars">
              <div className="hero-bar-item">
                <div className="top"><span>时间进度（{model.elapsedDays}/{model.totalDays} 天）</span><strong className="mono">{percentText(model.timeProgress)}</strong></div>
                <div className="s4-linear-track"><div className="s4-linear-fill is-warn" style={{ width: `${timePct.toFixed(1)}%` }} /></div>
              </div>
              <div className="hero-bar-item">
                <div className="top"><span>目标达成率（{selection.isAll ? '100% 基准' : `${selection.label} 100% 基准`}）</span><strong className="mono" data-testid="home-scope-completion">{percentText(selection.completion)}</strong></div>
                <div className="s4-linear-track"><div className={`s4-linear-fill${selection.completion != null && selection.completion >= 1 ? ' is-ok' : ''}`} style={{ width: `${compPct.toFixed(1)}%` }} /></div>
              </div>
            </div>
          </section>

          {/* 决策雷达 */}
          <section className="s4-card" aria-label="决策雷达">
            <div className="s4-card-head">
              <h2>决策雷达</h2>
              <span className="s4-sub">核账待核优先 · 点击下钻</span>
            </div>
            <div className="radar-grid">
              {radarItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`radar-item${item.tone === 'warn' ? ' is-alert' : ''}`}
                  onClick={() => setSheet(item.sheet)}
                  data-testid={`radar-${item.key}`}
                >
                  <span className={`s4-badge ${item.tone === 'warn' ? 's4-badge-warn' : 's4-badge-ok'}`}>{item.badge}</span>
                  <strong>{item.title}</strong>
                  <p>{item.desc}</p>
                </button>
              ))}
            </div>
          </section>

          {/* 五档目标缺口日需 */}
          <section className="s4-card" aria-label="五档目标缺口日需">
            <div className="s4-card-head">
              <h2>五档目标缺口日需（{tierInfo.label}）</h2>
              <span className="s4-sub">剩余 {model.remainDays} 天线型折算</span>
            </div>
            {tierInfo.rows.length === 0 ? <div className="s4-empty">当前周期目标待配置（与 0 严格区分）。</div> : (
              <>
                <div className="s4-desktop-only table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>目标档位</th><th className="num">目标金额</th><th className="num">当前实绩</th>
                        <th>真实线性进度</th><th className="num">缺口</th><th className="num">日需（剩余 {model.remainDays} 天）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tierInfo.rows.map((row) => {
                        const pct = row.done == null ? 0 : Math.min(100, Math.max(0, row.done * 100));
                        return (
                          <tr key={row.tier} className="is-clickable" onClick={() => setSheet({ kind: 'tier', param: String(row.tier) })}>
                            <td><strong>{row.tier}% {row.tier === 100 ? '基准' : row.tier === 140 ? '冲刺' : '进阶'}</strong></td>
                            <td className="num mono">{row.target == null ? '待配置' : d.currency(row.target)}</td>
                            <td className="num mono">{d.currency(row.actual)}</td>
                            <td>
                              <div className="s4-progress-cell">
                                <div className="s4-linear-track"><div className={`s4-linear-fill${row.hit ? ' is-ok' : ''}`} style={{ width: `${pct.toFixed(1)}%` }} /></div>
                                <span className="mono">{percentText(row.done)}</span>
                              </div>
                            </td>
                            <td className="num mono">{row.gap == null ? '—' : row.hit ? <span className="s4-badge s4-badge-ok">已达标</span> : d.currency(row.gap)}</td>
                            <td className="num mono">{row.daily == null ? '—' : row.hit ? '¥0/天' : `¥${row.daily.toLocaleString('zh-CN')}/天`}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="s4-mobile-only s4-mobile-card-list">
                  {tierInfo.rows.map((row) => {
                    const pct = row.done == null ? 0 : Math.min(100, Math.max(0, row.done * 100));
                    return (
                      <button key={row.tier} type="button" className="s4-m-card" onClick={() => setSheet({ kind: 'tier', param: String(row.tier) })}>
                        <div className="s4-m-card-top">
                          <strong>{row.tier}% {row.tier === 100 ? '基准' : row.tier === 140 ? '冲刺' : '进阶'}</strong>
                          <span className="mono">{row.target == null ? '待配置' : d.currency(row.target)}</span>
                        </div>
                        <div className="s4-linear-track"><div className={`s4-linear-fill${row.hit ? ' is-ok' : ''}`} style={{ width: `${pct.toFixed(1)}%` }} /></div>
                        <div className="s4-m-card-meta">
                          <span className="mono">达成 {percentText(row.done)}</span>
                          <span className="mono">{row.daily == null ? '—' : row.hit ? '已达标' : `日需 ¥${row.daily.toLocaleString('zh-CN')}/天`} ›</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="s4-caption" style={{ marginTop: 8 }}>点击任意档位查看各部门及合计拆解</div>
              </>
            )}
          </section>

          {/* 结构分析与昨日对照 */}
          <section className="charts-2col">
            <div className="s4-card">
              <div className="s4-card-head">
                <h2>{model.view === 'year' ? '单月 / 累计走势' : '单日 / 累计走势'}</h2>
                <span className="s4-sub">同为单轴 · 分图避免双轴误读</span>
              </div>
              <TrendCharts model={model} deptFilter={selection.key} />
            </div>
            <div className="s4-card">
              <div className="s4-card-head">
                <h2>产品与卡型结构</h2>
                <span className="s4-sub">点击下钻明细</span>
              </div>
              <ProductStructureChart
                model={model}
                deptFilter={selection.key}
                onSelect={(name) => setSheet({ kind: 'product', param: name })}
              />
            </div>
          </section>

          <section className="s4-card">
            <div className="s4-card-head">
              <h2>昨日实绩对比（{model.yesterday} · {scopeName}）</h2>
              <span className="s4-sub">同向对齐 · 可见部门</span>
            </div>
            <YesterdayComparisonChart model={model} deptFilter={selection.key} />
          </section>

          {/* 全员结构摘要 */}
          <section className="s4-card" aria-label="全员结构摘要">
            <div className="s4-card-head">
              <h2>全员结构摘要</h2>
              <span className="s4-sub">共 {staffList.length} 人 · 点选看工作量与成交明细</span>
            </div>
            {staffList.length === 0 ? <div className="s4-empty">当前筛选下暂无员工数据。</div> : (
              <>
                <div className="s4-desktop-only table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>员工</th><th>部门</th><th className="num">实绩（含定金）</th><th className="num">笔数</th>
                        <th className="num">完成率</th><th className="num">欠额</th><th className="num">未开单</th><th className="num">工作量</th>
                      </tr>
                    </thead>
                    <tbody>
                      {staffList.map((person) => (
                        <tr key={person.id} className="is-clickable" onClick={() => setSheet({ kind: 'staff', param: person.name })}>
                          <td><strong>{person.name}</strong></td>
                          <td>{person.dept?.name || '—'}</td>
                          <td className="num mono">{d.currency(person.actual)}</td>
                          <td className="num mono">{person.dealCount}</td>
                          <td className="num mono">{person.goal == null ? <span className="s4-badge s4-badge-neutral">待配置</span> : percentText(person.pRate)}</td>
                          <td className="num mono">{person.goal == null ? '待配置' : person.pGap === 0n ? '¥0' : d.currency(person.pGap)}</td>
                          <td className="num">
                            {person.daysSince >= 3
                              ? <span className="s4-badge s4-badge-warn">▲ {person.daysSince} 天</span>
                              : <span className="mono">{person.daysSince} 天</span>}
                          </td>
                          <td className="num">{person.work?.days ? <span className="mono">{person.work.days} 天</span> : <span className="s4-badge s4-badge-neutral">未填</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="s4-mobile-only s4-mobile-card-list">
                  {staffList.map((person) => (
                    <button key={person.id} type="button" className="s4-m-staff-row" onClick={() => setSheet({ kind: 'staff', param: person.name })}>
                      <div className="s4-m-card-top">
                        <strong>{person.name} <span className="s4-muted-sm">{person.dept?.name || ''}</span></strong>
                        <span className="mono">{d.currency(person.actual)}</span>
                      </div>
                      <div className="s4-m-card-meta">
                        <span className="mono">{person.goal == null ? '目标待配置' : `达成 ${percentText(person.pRate)}`} · {person.dealCount} 笔</span>
                        <span>{person.daysSince >= 3 ? `▲ ${person.daysSince}天未开单` : person.work?.days ? `已填${person.work.days}天` : '未填'} ›</span>
                      </div>
                    </button>
                  ))}
                </div>
              </>
            )}
          </section>

          <div className="s4-footnote">
            说明：口径与旧版业绩看板同源，金额按分精确聚合；测试账号与零元占位行已过滤；核账差额只读标方向不推断原因。
            金额配平 {model.balance.moneyOk ? '通过' : '待核'}，笔数配平 {model.balance.countOk ? '通过' : '待核'}。
            <a href="/assessment/performance" className="s4-link">旧版业绩看板独立入口（/assessment/performance）›</a>
          </div>
        </div>

        <aside className="s4-inspector" aria-label="参谋、待办与预警">
          {isDirector ? (
            <div data-panel="sales28" className="s4-panel">
              <Suspense fallback={<div className="s4-card"><div className="s28-skel" style={{ width: '52%' }} /><div className="s28-skel" style={{ width: '86%' }} /></div>}>
                <Sales28Panel
                  model={model}
                  snapshotToday={model.today}
                  syncedAt={model.meta?.synced_at || null}
                  deptFilter={selection.key}
                  onEvidence={openEvidence}
                  onOpenDraft={openDraft}
                  refreshToken={refreshToken}
                />
              </Suspense>
            </div>
          ) : null}

          <section className="s4-card s4-panel" data-panel="todos" aria-label="今日待办">
            <div className="s4-card-head">
              <h2>今日待办</h2>
              <a className="s4-link" href="/assessment/tasks">全部任务 ›</a>
            </div>
            {tasksError ? (
              <div className="s4-empty">{tasksError} <button type="button" className="s4-link" onClick={() => void loadTasks()}>重试</button></div>
            ) : !tasksData ? (
              <div className="s4-empty">正在读取任务盯办摘要…</div>
            ) : todoView.items.length === 0 ? (
              <div className="s4-empty">当前暂无可见任务。{tasksData.role === 'admin' ? <a className="s4-link" href="/assessment/tasks">前往建单 ›</a> : null}</div>
            ) : (
              <>
                <div className="s4-list-stack">
                  {todoView.items.map((item) => (
                    <a key={item.id} className="s4-list-row" href={item.href} data-testid="home-todo-row">
                      <div style={{ minWidth: 0 }}>
                        <strong>{item.title}</strong>
                        <span className="meta">{item.meta}</span>
                      </div>
                      <span className={`s4-badge s4-badge-${item.tone}`}>{item.label}</span>
                    </a>
                  ))}
                </div>
                <div className="s4-caption" style={{ marginTop: 8 }}>{todoView.summary}</div>
              </>
            )}
          </section>

        </aside>
      </div>

      <div className="s4-support-row" aria-label="预警与快捷入口">
        <section className="s4-card s4-panel s4-alert-panel" data-panel="alerts" aria-label="未开单预警">
          <div className="s4-card-head">
            <h2>未开单预警</h2>
            <button type="button" className="s4-link" onClick={() => setSheet({ kind: 'nodays' })}>完整名单 ›</button>
          </div>
          {idleList.length === 0 ? <div className="s4-empty">当前无 ≥2 天未开单预警。</div> : (
            <div className="s4-list-stack">
              {idleList.slice(0, 6).map((person) => (
                <button key={person.id} type="button" className="s4-list-row" onClick={() => setSheet({ kind: 'staff', param: person.name })} data-testid="home-idle-row">
                  <div style={{ minWidth: 0 }}>
                    <strong>{(person.daysSince >= 4 ? '▲ ' : '') + person.name}</strong>
                    <span className="meta">{person.dept?.name || ''} · {person.lastDeal ? `最近 ${person.lastDeal}` : '区间无成交'}</span>
                  </div>
                  <span className={`s4-badge ${person.daysSince >= 4 ? 's4-badge-danger' : 's4-badge-warn'}`}>连续 {person.daysSince} 天</span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="s4-card s4-panel s4-quick-panel" data-panel="more" aria-label="更多入口与快捷导航">
          <div className="s4-card-head">
            <h2>导航与更多入口</h2>
            <span className="s4-sub">保留旧版独立入口与既有功能</span>
          </div>
          <div className="s4-list-stack s4-quick-grid">
            <a className="s4-list-row" href="/assessment/performance"><div><strong>业绩看板（旧版）</strong><span className="meta">完整保留 /assessment/performance 深链与原样可视化</span></div><ChevronRight size={16} /></a>
            {isDirector ? (
              <a className="s4-list-row" href="/assessment/tasks?focus=drafts"><div><strong>任务盯办与待审草稿箱</strong><span className="meta">总监审稿拆单、经理提交、连续验收与退回重做</span></div><ChevronRight size={16} /></a>
            ) : (
              <a className="s4-list-row" href="/assessment/tasks?focus=my_open"><div><strong>任务盯办</strong><span className="meta">我的待办、团队公开协作与提交验收</span></div><ChevronRight size={16} /></a>
            )}
            {isDirector ? (
              <a className="s4-list-row" href="/assessment/manager-reports"><div><strong>经理日报 &amp; 管理动作</strong><span className="meta">仅总监可见 · 核账红条、五格 TDL、复制问话与 28 度追办</span></div><ChevronRight size={16} /></a>
            ) : null}
            <a className="s4-list-row" href="/assessment/social-media"><div><strong>社媒管理</strong><span className="meta">电脑端全宽内嵌本机麦田；手机端仅保留本机链接管理</span></div><ChevronRight size={16} /></a>
            <a className="s4-list-row" href="/assessment/tv-control"><div><strong>电视大屏控制</strong><span className="meta">测试喜报发射台与一次性配对（设备授权仅总监）</span></div><ChevronRight size={16} /></a>
            <button type="button" className="s4-list-row" onClick={() => setSheet({ kind: 'nodays' })}>
              <div><strong>未开单预警完整名单</strong><span className="meta">当前可见范围共 {idleList.length} 人需关注</span></div>
              <ChevronRight size={16} />
            </button>
          </div>
        </section>
      </div>

      <S4Sheet
        open={Boolean(sheet)}
        title={sheetMeta.title}
        subtitle={sheetMeta.subtitle}
        onClose={() => setSheet(null)}
        testId="s4-drilldown-sheet"
      >
        {sheet ? <DrilldownContent model={model} sheet={sheet} deptFilter={selection.key} onStaff={(name) => setSheet({ kind: 'staff', param: name })} /> : null}
      </S4Sheet>

      <S4Sheet
        open={Boolean(draftTarget)}
        title="草稿预览（需人工确认）"
        subtitle="三段式门禁：预览建议 → 人工确认入草稿 → 任务盯办另行下发"
        onClose={() => { if (!confirming) { setDraftTarget(null); setDraftError(''); } }}
        testId="s4-draft-sheet"
        footer={draftTarget ? (
          <>
            <button type="button" className="s4-btn s4-btn-secondary" disabled={confirming} onClick={() => { setDraftTarget(null); setDraftError(''); }} data-testid="draft-cancel">
              取消（零写入）
            </button>
            <button type="button" className="s4-btn s4-btn-primary" disabled={confirming} onClick={() => void confirmDraft()} data-testid="draft-confirm">
              {confirming ? '写入中…' : '人工确认入草稿'}
            </button>
          </>
        ) : null}
      >
        {draftTarget ? (
          <>
            <div className="s4-warn-banner">
              <strong>未点击确认前不会写入任何内容</strong>
              <div>确认后仅存入待审草稿箱，不会自动下发或发送消息。</div>
            </div>
            <div className="s4-kv-grid">
              <div className="s4-kv"><span>草稿标题</span><strong>{draftTarget.action.title}</strong></div>
              <div className="s4-kv"><span>状态</span><strong>待审草稿</strong></div>
              <div className="s4-kv"><span>来源</span><strong>Sales 28 参谋建议</strong></div>
              <div className="s4-kv"><span>可见范围</span><strong>{draftTarget.action.visibility === 'director_only' ? '仅总监可见' : '团队公开'}</strong></div>
              <div className="s4-kv"><span>归属 / 拟指派</span><strong>{draftTarget.action.department || '跨部门'} · {draftTarget.action.assignee || '待认领'}</strong></div>
            </div>
            <p className="s4-draft-detail">{draftTarget.action.detail}</p>
            {draftTarget.action.evidenceRef ? (
              <div className="s4-caption">证据引用：{draftTarget.action.evidenceRef.label}（绑定快照 {model.today}）</div>
            ) : null}
            {draftError ? <div className="s28-error-inline" role="alert" style={{ marginTop: 10 }}><AlertTriangle size={15} /> {draftError}</div> : null}
          </>
        ) : null}
      </S4Sheet>
    </div>
  );
}

function getPeriodText(model: S4Model): string {
  if (model.view === 'year') return model.yearLabel;
  if (model.range === 'month') return `${model.today.slice(0, 7)} 月度`;
  if (model.range === 'week') return '本周区间';
  return '昨日单日';
}

export type { S4StaffRow };
