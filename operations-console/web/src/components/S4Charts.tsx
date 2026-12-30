import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import { AxisPointerComponent, GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import type { S4Model } from '../lib/s4-model';

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, AxisPointerComponent, CanvasRenderer]);

const ACCENT = '#0A58A8';
const TEXT_SECONDARY = '#596577';
const TEXT_MAIN = '#111827';
const GRID_LINE = '#E8ECF2';
const AXIS_LINE = '#D5DCE6';
const SURFACE = '#FFFFFF';

function chartAnimDuration(ms: number): number {
  if (typeof window === 'undefined' || !window.matchMedia) return ms;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms;
}

function formatValue(value: number | null | undefined): string {
  if (value == null) return '未发生';
  return '¥' + new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value);
}

function compactAxis(value: number): string {
  if (Math.abs(value) >= 10000) return `${(value / 10000).toFixed(value % 10000 === 0 ? 0 : 1)}万`;
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(0)}k`;
  return String(value);
}

function baseTooltip() {
  return {
    trigger: 'axis' as const,
    backgroundColor: SURFACE,
    borderColor: '#D5DCE6',
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: TEXT_MAIN, fontSize: 12 },
    extraCssText: 'box-shadow: 0 8px 20px rgba(15,23,42,0.10); border-radius: 8px; font-variant-numeric: tabular-nums;'
  };
}

function useChart(option: EChartsCoreOption, deps: unknown[], onClick?: (params: { dataIndex: number; name?: string }) => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef(onClick);
  clickRef.current = onClick;

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const onResize = () => chart.resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    observer?.observe(el);
    window.addEventListener('resize', onResize);
    chart.on('click', (params: { dataIndex?: number; name?: string }) => {
      if (typeof params.dataIndex === 'number') clickRef.current?.({ dataIndex: params.dataIndex, name: params.name });
    });
    return () => {
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(option, { notMerge: true });
    chart.resize();
  }, deps);

  return ref;
}

const CHART_TEXT = { color: TEXT_SECONDARY, fontSize: 11 };

export function TrendCharts({ model, deptFilter }: { model: S4Model; deptFilter: string }) {
  const isYear = model.view === 'year';
  const labels = model.chartDays.map((d) => (isYear ? `${Number(d.slice(5, 7))}月` : d.slice(5)));
  const dailyData = deptFilter === 'all'
    ? model.trendSeries.allDaily
    : (model.trendSeries.byDeptDaily[deptFilter] || model.trendSeries.allDaily);
  const cumData = deptFilter === 'all'
    ? model.trendSeries.allCum
    : (model.trendSeries.byDeptCum[deptFilter] || model.trendSeries.allCum);
  const lastIndex = (() => {
    for (let i = cumData.length - 1; i >= 0; i -= 1) if (cumData[i] != null) return i;
    return -1;
  })();

  const dailyOption: EChartsCoreOption = {
    animationDuration: chartAnimDuration(220),
    grid: { top: 16, right: 12, bottom: 24, left: 46 },
    tooltip: {
      ...baseTooltip(),
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(10, 88, 168, 0.06)' } },
      formatter(params: { axisValueLabel?: string; value?: number | null }[]) {
        const p = params[0] || {};
        return `<div style="font-weight:600;margin-bottom:2px">${p.axisValueLabel || ''}</div><div>${isYear ? '单月' : '单日'}实绩 <strong style="font-variant-numeric:tabular-nums">${formatValue(p.value ?? null)}</strong></div>`;
      }
    },
    xAxis: {
      type: 'category', data: labels,
      axisLine: { lineStyle: { color: AXIS_LINE } }, axisTick: { show: false },
      axisLabel: { ...CHART_TEXT, interval: isYear ? 0 : 'auto', hideOverlap: true }
    },
    yAxis: {
      type: 'value', splitNumber: 3,
      splitLine: { lineStyle: { color: GRID_LINE } },
      axisLabel: { ...CHART_TEXT, formatter: compactAxis }
    },
    series: [{
      name: isYear ? '单月实绩' : '单日实绩', type: 'bar', data: dailyData,
      barMaxWidth: 14, itemStyle: { color: ACCENT, borderRadius: [3, 3, 0, 0] },
      emphasis: { itemStyle: { color: '#084681' } }
    }]
  };

  const cumOption: EChartsCoreOption = {
    animationDuration: chartAnimDuration(220),
    grid: { top: 18, right: 58, bottom: 24, left: 46 },
    tooltip: {
      ...baseTooltip(),
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(10, 88, 168, 0.35)', width: 1 } },
      formatter(params: { axisValueLabel?: string; value?: number | null }[]) {
        const p = params[0] || {};
        return `<div style="font-weight:600;margin-bottom:2px">${p.axisValueLabel || ''}</div><div>累计实绩 <strong>${formatValue(p.value ?? null)}</strong></div>`;
      }
    },
    xAxis: {
      type: 'category', data: labels,
      axisLine: { lineStyle: { color: AXIS_LINE } }, axisTick: { show: false },
      axisLabel: { ...CHART_TEXT, interval: isYear ? 0 : 'auto', hideOverlap: true }
    },
    yAxis: {
      type: 'value', splitNumber: 3,
      splitLine: { lineStyle: { color: GRID_LINE } },
      axisLabel: { ...CHART_TEXT, formatter: compactAxis }
    },
    series: [{
      name: '累计实绩', type: 'line', data: cumData, smooth: 0.2, connectNulls: false,
      showSymbol: false, symbolSize: 7,
      lineStyle: { color: ACCENT, width: 2, cap: 'round', join: 'round' },
      itemStyle: { color: ACCENT, borderColor: SURFACE, borderWidth: 2 },
      areaStyle: { color: 'rgba(10, 88, 168, 0.10)' },
      emphasis: { focus: 'series' },
      endLabel: {
        show: lastIndex >= 0, color: TEXT_MAIN, fontSize: 11, fontWeight: 600,
        formatter: (p: { value?: number | null }) => (p.value == null ? '' : formatValue(p.value))
      }
    }]
  };

  const dailyRef = useChart(dailyOption, [model, deptFilter, isYear]);
  const cumRef = useChart(cumOption, [model, deptFilter, isYear]);

  const tableRows = labels.map((label, i) => ({ label, day: dailyData[i], cum: cumData[i] }));

  return (
    <div className="s4-viz">
      <div className="s4-viz-sub">
        <div className="s4-viz-subhead"><strong>{isYear ? '单月实绩' : '单日实绩'}</strong><span>每日/月独立柱 · 单轴</span></div>
        <div ref={dailyRef} className="s4-chart s4-chart-daily" role="img" aria-label={`${isYear ? '年度' : model.range === 'week' ? '本周' : model.range === 'yesterday' ? '昨日' : '本月'}${isYear ? '单月实绩' : '单日实绩'}柱状图`} />
      </div>
      <div className="s4-viz-sub">
        <div className="s4-viz-subhead"><strong>累计实绩</strong><span>同口径累计曲线 · 单轴</span></div>
        <div ref={cumRef} className="s4-chart s4-chart-cum" role="img" aria-label="累计实绩折线图" />
      </div>
      <details className="viz-table">
        <summary>查看数据表</summary>
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>日期</th><th className="num">单日/单月实绩</th><th className="num">累计实绩</th></tr></thead>
            <tbody>
              {tableRows.map((row) => (
                <tr key={row.label}>
                  <td>{row.label}</td>
                  <td className="num mono">{row.day == null ? '未发生' : formatValue(row.day)}</td>
                  <td className="num mono">{row.cum == null ? '未发生' : formatValue(row.cum)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

export interface ProductRow { name: string; amount: number; count: number; dept: string; label: string }

export function buildProductRows(model: S4Model, deptFilter: string): ProductRow[] {
  const map = new Map<string, { amount: bigint; count: number; dept: string; label: string }>();
  for (const deal of model.deals) {
    if (deal.dept === '定金') continue;
    if (deptFilter !== 'all' && deal.dept !== deptFilter) continue;
    const label = deal.dept === '泳训部' ? ((deal.product || '').trim() || '未分类课程') : ((deal.card_type || '').trim() || '未分类卡型');
    const name = `${deal.dept} · ${label}`;
    const prev = map.get(name) || { amount: 0n, count: 0, dept: deal.dept, label };
    prev.amount += model.decimal.parse(deal.amount);
    prev.count += 1;
    map.set(name, prev);
  }
  return [...map.entries()]
    .map(([name, info]) => ({ name, label: info.label, dept: info.dept, amount: model.decimal.chart(info.amount), rawAmount: info.amount, count: info.count }))
    .sort((a, b) => (a.rawAmount === b.rawAmount ? 0 : a.rawAmount > b.rawAmount ? -1 : 1))
    .slice(0, 7)
    .map(({ rawAmount: _rawAmount, ...rest }) => rest);
}

export function ProductStructureChart({ model, deptFilter, onSelect }: { model: S4Model; deptFilter: string; onSelect: (name: string, dept: string) => void }) {
  const rows = buildProductRows(model, deptFilter);
  const chartOption: EChartsCoreOption = {
    animationDuration: chartAnimDuration(220),
    grid: { top: 8, right: 74, bottom: 18, left: 118 },
    tooltip: {
      ...baseTooltip(),
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(10, 88, 168, 0.06)' } },
      formatter(params: { dataIndex?: number }[]) {
        const row = rows[params[0]?.dataIndex ?? -1];
        if (!row) return '';
        return `<div style="font-weight:600;margin-bottom:2px">${row.name}</div><div>${row.count} 笔 · <strong style="font-variant-numeric:tabular-nums">${formatValue(row.amount)}</strong></div>`;
      }
    },
    xAxis: {
      type: 'value', splitNumber: 3, splitLine: { lineStyle: { color: GRID_LINE } },
      axisLabel: { ...CHART_TEXT, formatter: compactAxis }
    },
    yAxis: {
      type: 'category', data: rows.map((r) => r.label), inverse: true,
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: TEXT_MAIN, fontSize: 11.5, width: 106, overflow: 'truncate' }
    },
    series: [{
      type: 'bar', data: rows.map((r) => r.amount), barMaxWidth: 14,
      itemStyle: { color: ACCENT, borderRadius: [0, 3, 3, 0] },
      emphasis: { itemStyle: { color: '#084681' } },
      label: { show: true, position: 'right', color: TEXT_MAIN, fontSize: 11, formatter: (p: { value?: number }) => formatValue(p.value ?? null) }
    }]
  };
  const ref = useChart(chartOption, [model, deptFilter], (p) => {
    const row = rows[p.dataIndex];
    if (row) onSelect(row.label, row.dept);
  });

  return (
    <div className="s4-viz">
      {rows.length === 0 ? <div className="empty-note">当前筛选条件下暂无成交结构数据。</div> : (
        <div ref={ref} className="s4-chart s4-chart-product" role="img" aria-label="产品与卡型结构横条图" />
      )}
      {rows.length > 0 ? (
        <details className="viz-table">
          <summary>查看数据表</summary>
          <div className="table-wrap">
            <table className="data-table">
              <thead><tr><th>产品 / 卡型</th><th>部门</th><th className="num">笔数</th><th className="num">金额</th></tr></thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.name}><td>{row.label}</td><td>{row.dept}</td><td className="num mono">{row.count}</td><td className="num mono">{formatValue(row.amount)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </div>
  );
}

export function YesterdayComparisonChart({ model, deptFilter = 'all' }: { model: S4Model; deptFilter?: string }) {
  const items: { name: string; value: number; count: number }[] = [];
  if (deptFilter === 'all' && model.scope === 'director') {
    items.push({ name: '全馆合计', value: model.decimal.chart(model.yesterdaySummary.total), count: model.yesterdaySummary.count });
  } else if (deptFilter === 'all' && model.scope === 'manager' && model.summaries.length > 1) {
    items.push({ name: '全部合计', value: model.decimal.chart(model.yesterdaySummary.total), count: model.yesterdaySummary.count });
  }
  for (const [name, info] of model.yesterdaySummary.byDept.entries()) {
    if (deptFilter !== 'all' && name !== deptFilter) continue;
    items.push({ name, value: model.decimal.chart(info.actual), count: info.count });
  }
  const ordered = [...items].reverse();
  const option: EChartsCoreOption = {
    animationDuration: chartAnimDuration(220),
    grid: { top: 6, right: 96, bottom: 16, left: 76 },
    tooltip: {
      ...baseTooltip(),
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(10, 88, 168, 0.06)' } },
      formatter(params: { dataIndex?: number }[]) {
        const row = ordered[params[0]?.dataIndex ?? -1];
        if (!row) return '';
        return `<div style="font-weight:600;margin-bottom:2px">${row.name}</div><div>${row.count} 笔 · <strong style="font-variant-numeric:tabular-nums">${formatValue(row.value)}</strong></div>`;
      }
    },
    xAxis: { type: 'value', show: false },
    yAxis: {
      type: 'category', data: ordered.map((x) => x.name),
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: TEXT_MAIN, fontSize: 12 }
    },
    series: [{
      type: 'bar', data: ordered.map((x) => x.value), barMaxWidth: 14,
      showBackground: true, backgroundStyle: { color: '#EEF1F6', borderRadius: 3 },
      itemStyle: { color: ACCENT, borderRadius: 3 },
      label: { show: true, position: 'right', color: TEXT_MAIN, fontSize: 11, formatter: (p: { dataIndex?: number; value?: number }) => `${formatValue(p.value ?? null)}（${ordered[p.dataIndex ?? 0].count} 笔）` }
    }]
  };
  const ref = useChart(option, [model, deptFilter]);
  return (
    <div className="s4-viz">
      <div ref={ref} className="s4-chart s4-chart-yesterday" role="img" aria-label="昨日实绩同向对比横条图" />
      <details className="viz-table">
        <summary>查看数据表</summary>
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>范围</th><th className="num">笔数</th><th className="num">实绩</th></tr></thead>
            <tbody>
              {ordered.map((row) => <tr key={row.name}><td>{row.name}</td><td className="num mono">{row.count}</td><td className="num mono">{formatValue(row.value)}</td></tr>)}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
