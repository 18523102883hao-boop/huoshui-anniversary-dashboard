import { COLUMNS, emptyRow, parseDelimited, summarize, templateCsv, toCsv, validateRows } from './src/import-core.js';

const KEY = 'coachmate:assessment-console:p0';
const $ = (id) => document.getElementById(id);
let rows = [];
let validated = [];
let visible = [];
let toastTimer;
let server = { authenticated: false, actorLabel: '', configured: false };
let pollTimer = null;
let lastJobId = '';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function today() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function toast(message) { const node = $('toast'); node.textContent = message; node.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.add('hidden'), 2200); }

async function api(path, options = {}) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, ...options });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.success !== true) throw new Error(payload.message || `请求失败（${response.status}）`);
  return payload.data;
}
function uuid() { const c = globalThis.crypto; return c && typeof c.randomUUID === 'function' ? c.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => { const v = Math.floor(Math.random() * 16); return (ch === 'x' ? v : (v & 3) | 8).toString(16); }); }
async function boot() {
  if (globalThis.__ASSESSMENT_CONSOLE_STATIC__) { $('loginPanel').classList.add('hidden'); $('serverUser').textContent = '本地模式'; $('submitBtn').disabled = true; return; }
  try {
    const config = await api('/api/config');
    server = { ...server, ...config };
    if (!config.authenticated) { $('loginPanel').classList.remove('hidden'); $('serverUser').textContent = '未登录'; return; }
    authenticatedUi();
  } catch (error) {
    $('loginPanel').classList.remove('hidden');
    $('loginError').textContent = error.message; $('loginError').classList.remove('hidden');
  }
}
function authenticatedUi() {
  $('loginPanel').classList.add('hidden'); $('logoutBtn').classList.remove('hidden');
  $('serverUser').textContent = server.actorLabel || '已登录'; $('submitBtn').disabled = false;
  $('serverMessage').textContent = '已连接测评导入服务；提交后可在下方查看服务端逐行结果。';
}
async function login() {
  const token = $('loginToken').value.trim(); if (!token) return;
  $('loginError').classList.add('hidden'); $('loginBtn').disabled = true;
  try { await api('/api/login', { method: 'POST', body: JSON.stringify({ token }) }); await boot(); $('loginToken').value = ''; }
  catch (error) { $('loginError').textContent = error.message; $('loginError').classList.remove('hidden'); }
  finally { $('loginBtn').disabled = false; }
}
async function submitToServer() {
  if (!server.authenticated) { toast('请先登录网页后台'); return; }
  if (!rows.length) { toast('没有可提交的行'); return; }
  const errors = summarize(validated).errors;
  if (errors && !confirm(`还有 ${errors} 行错误，仍要提交服务端预检吗？`)) return;
  $('submitBtn').disabled = true; $('serverPanel').classList.remove('hidden'); $('serverStatus').textContent = '提交中';
  try {
    const data = await api('/api/proxy/v1/assessment-import-jobs', { method: 'POST', body: JSON.stringify({ fileName: `${$('batchName').value || '体测'}-${today()}.csv`, fileContent: toCsv(rows), templateVersion: 'assessment-import-v1', packageVersionId: null, operationId: uuid() }) });
    lastJobId = data.job?.jobId || data.jobId || data.id;
    $('serverMessage').textContent = `导入任务 ${lastJobId} 已创建，服务端会逐行匹配学员并校验单位。`;
    await pollJob();
  } catch (error) { $('serverStatus').textContent = '失败'; $('serverMessage').textContent = error.message; }
  finally { $('submitBtn').disabled = false; }
}
async function pollJob() {
  if (!lastJobId) return; clearTimeout(pollTimer);
  try {
    const data = await api(`/api/proxy/v1/assessment-import-jobs/${encodeURIComponent(lastJobId)}?limit=100`);
    const job = data.job || data;
    const counts = job.counts || {};
    $('serverStatus').textContent = job.status || '未知';
    $('serverCounts').innerHTML = ['ready','needs_resolution','committed','failed','cancelled'].map(key => `<span>${key}：${counts[key] ?? 0}</span>`).join('');
    $('serverRows').innerHTML = (data.rows || []).map(row => `<div class="server-row"><span>第 ${row.originalRowNumber} 行 · ${esc(row.studentCode || '')} ${esc(row.matchedStudentName || '')}</span><span>${esc(row.status || '')}${(row.errors || []).length ? ` <em>${esc(row.errors[0].message || '需处理')}</em>` : ''}</span></div>`).join('');
    $('serverMessage').textContent = job.failureReason || '服务端导入进度会持续刷新；未确认的行不会发布家长报告。';
    if (['uploaded','validating','needs_resolution','ready','running','cancel_requested'].includes(job.status)) pollTimer = setTimeout(pollJob, 1500);
  } catch (error) { $('serverStatus').textContent = '读取失败'; $('serverMessage').textContent = error.message; }
}

function initial() {
  const saved = readSaved();
  if (saved) { rows = saved.rows || []; $('batchName').value = saved.batchName || '28度全员体测'; $('batchDate').value = saved.batchDate || today(); $('saveState').textContent = '已载入本地草稿'; }
  else { $('batchDate').value = today(); }
  render();
}

function readSaved() {
  try { const value = JSON.parse(localStorage.getItem(KEY) || 'null'); return value && Array.isArray(value.rows) ? value : null; } catch { return null; }
}
function saveLocal() {
  localStorage.setItem(KEY, JSON.stringify({ batchName: $('batchName').value, batchDate: $('batchDate').value, rows }));
  $('saveState').textContent = `已保存 ${new Date().toLocaleTimeString()}`;
  toast('已保存到本机草稿');
}

function render() {
  validated = validateRows(rows, { today: $('batchDate').value || today() });
  const screen = $('viewFilter').value;
  visible = validated.map((row, index) => ({ row, index })).filter(({ row }) => screen === 'all' || (screen === 'errors' && row.errors.length) || (screen === 'pending' && !row.errors.length && !row.status));
  $('grid').querySelector('thead').innerHTML = `<tr><th class="row-no">行</th>${COLUMNS.map(column => `<th>${esc(column.header)}${column.required ? ' *' : ''}</th>`).join('')}<th class="row-actions"></th></tr>`;
  const body = $('grid').querySelector('tbody');
  body.innerHTML = visible.map(({ row, index }) => {
    const classes = row.errors.length ? 'row-error' : row.warnings.length ? 'row-warn' : '';
    return `<tr data-index="${index}" class="${classes}"><td class="row-no">${row.rowNo}</td>${COLUMNS.map(column => {
      const fieldErrors = row.errors.filter(error => error.field === column.code).length;
      const fieldWarnings = row.warnings.filter(warning => warning.field === column.code).length;
      const cellClass = fieldErrors ? 'cell-error' : fieldWarnings ? 'cell-warn' : '';
      return `<td class="${cellClass}" data-field="${column.code}"><input data-index="${index}" data-field="${column.code}" value="${esc(row[column.code])}" aria-label="${esc(column.header)} 第 ${row.rowNo} 行"></td>`;
    }).join('')}<td class="row-actions"><button data-delete="${index}" title="删除本行">删</button></td></tr>`;
  }).join('');
  $('emptyState').classList.toggle('hidden', visible.length > 0);
  $('grid').classList.toggle('hidden', visible.length === 0);
  updateStats();
  renderErrors();
}

function updateStats() {
  const stats = summarize(validated);
  $('statTotal').textContent = stats.total; $('statComplete').textContent = stats.complete; $('statExplained').textContent = stats.explained; $('statPending').textContent = stats.pending; $('statErrors').textContent = stats.errors; $('rowCount').textContent = `${stats.total} 行`;
  $('saveState').textContent = rows.length ? '有未保存修改' : '未保存';
}

function renderErrors() {
  const list = $('errorList');
  const items = validated.flatMap((row, index) => row.errors.map(error => ({ row, index, error }))).slice(0, 200);
  $('errorPanel').classList.toggle('hidden', items.length === 0);
  list.innerHTML = items.map(({ row, index, error }) => `<div class="error-line"><b>第 ${row.rowNo} 行</b><span>${esc(COLUMNS.find(column => column.code === error.field)?.header || error.field)}：${esc(error.message)}</span><button data-locate="${index}" data-field="${error.field}">定位</button></div>`).join('');
}

$('grid').addEventListener('input', event => {
  const input = event.target.closest('input[data-index]'); if (!input) return;
  const index = Number(input.dataset.index); const field = input.dataset.field; if (!rows[index]) return;
  rows[index][field] = input.value;
  validated = validateRows(rows, { today: $('batchDate').value || today() });
  const row = validated[index];
  input.closest('tr').className = row.errors.length ? 'row-error' : row.warnings.length ? 'row-warn' : '';
  input.closest('td').className = row.errors.some(e => e.field === field) ? 'cell-error' : row.warnings.some(w => w.field === field) ? 'cell-warn' : '';
  updateStats(); renderErrors();
});
$('grid').addEventListener('click', event => {
  const remove = event.target.closest('[data-delete]');
  if (remove) { rows.splice(Number(remove.dataset.delete), 1); render(); return; }
});
$('errorList').addEventListener('click', event => {
  const locate = event.target.closest('[data-locate]'); if (!locate) return;
  const input = $(`grid`).querySelector(`input[data-index="${locate.dataset.locate}"][data-field="${locate.dataset.field}"]`);
  if (input) { input.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' }); input.focus(); }
});
$('parseBtn').addEventListener('click', () => {
  const parsed = parseDelimited($('pasteArea').value);
  if (!parsed.rows.length) { $('parseWarnings').textContent = parsed.warnings.join('\n') || '没有数据行'; $('parseWarnings').classList.remove('hidden'); return; }
  rows = parsed.rows;
  $('parseWarnings').textContent = parsed.warnings.join('\n'); $('parseWarnings').classList.toggle('hidden', parsed.warnings.length === 0);
  render(); toast(`已解析 ${rows.length} 行`);
});
$('addBtn').addEventListener('click', () => { const row = emptyRow(); row.measured_date = $('batchDate').value || today(); rows.push(row); render(); });
$('clearBtn').addEventListener('click', () => { if (!rows.length || confirm('清空当前草稿？本机保存也会删除。')) { rows = []; localStorage.removeItem(KEY); render(); $('parseWarnings').classList.add('hidden'); } });
$('saveBtn').addEventListener('click', saveLocal);
$('loginBtn').addEventListener('click', login);
$('localOnlyBtn').addEventListener('click', () => { $('loginPanel').classList.add('hidden'); $('serverUser').textContent = '本地模式'; });
$('loginToken').addEventListener('keydown', event => { if (event.key === 'Enter') login(); });
$('logoutBtn').addEventListener('click', async () => { try { await fetch('/api/logout', { method: 'POST' }); } catch (_e) {} server.authenticated = false; $('logoutBtn').classList.add('hidden'); $('serverUser').textContent = '未登录'; $('submitBtn').disabled = true; $('loginPanel').classList.remove('hidden'); });
$('submitBtn').addEventListener('click', submitToServer);
$('viewFilter').addEventListener('change', render);
$('batchDate').addEventListener('change', render);
$('batchName').addEventListener('input', () => { $('saveState').textContent = '有未保存修改'; });
$('templateBtn').addEventListener('click', () => download(`体测导入模板-${today()}.csv`, templateCsv()));
$('exportBtn').addEventListener('click', () => {
  const stats = summarize(validated);
  if (stats.errors && !confirm(`还有 ${stats.errors} 行错误。仍然导出，交给小程序导入预检继续校验？`)) return;
  download(`${$('batchName').value || '体测'}-${today()}.csv`, toCsv(rows));
  toast('CSV 已导出；请用现有小程序测评导入');
});
window.addEventListener('beforeunload', event => { if (rows.length) { event.preventDefault(); event.returnValue = ''; } });
setInterval(() => { if (rows.length && $('saveState').textContent === '有未保存修改') saveLocal(); }, 30000);
function download(name, content) {
  const blob = new Blob(['﻿' + content], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
initial(); void boot();
