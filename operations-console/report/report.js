'use strict';

const $ = (id) => document.getElementById(id);
const prefix = location.pathname.startsWith('/assessment/') ? '/assessment' : '';
const dateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit' });
const draftSlot = 'assessment.report.pending';
const isWecomBrowser = /wxwork/i.test(navigator.userAgent || '');
const CUSTOM_NAME_CONTROL = /[\u0000-\u001f\u007f]/;
const SSO_ERROR_MESSAGES = {
  state_invalid: '企业微信自动登录授权已过期，请重试自动登录或使用手机号密码登录。',
  code_invalid: '企业微信授权凭证无效，请重试自动登录或使用手机号密码登录。',
  not_member: '未识别到当前企业微信成员身份，请使用手机号密码登录。',
  member_inactive: '当前企业微信账号状态未激活，请联系管理员或使用手机号密码登录。',
  staff_unmatched: '未在报单名册中匹配到您的企业微信账号，请联系管理员核对姓名，或先用手机号密码登录。',
  wecom_unavailable: '企业微信登录服务暂时繁忙，请稍后重试或使用手机号密码登录。',
  service_unavailable: '报单身份核验服务暂不可用，请稍后重试或使用手机号密码登录。'
};
let context;
let product;
let proof;
let proofUrl;
let proofVersion = 0;
let preparingProof = false;
let pending;
let busy = false;

function message(text) {
  $('status').textContent = text;
  $('toast').textContent = text;
  $('toast').classList.toggle('show', Boolean(text));
  clearTimeout(message.timeout);
  message.timeout = setTimeout(() => $('toast').classList.remove('show'), 3600);
}

async function api(path, input) {
  const response = await fetch(prefix + '/api/' + path, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input)
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    throw Object.assign(new Error(result.message || '暂时无法完成操作'), { code: result.code, status: response.status });
  }
  return result.data;
}

function button(text, handler) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = text;
  node.addEventListener('click', handler);
  return node;
}

function renderProducts() {
  const dept = $('deptSeg').querySelector('.on').dataset.v;
  const search = $('prodSearch').value.trim().toLocaleLowerCase('zh-CN');
  const items = context.products.filter((item) => item.dept === dept &&
    !item.custom && item.name.toLocaleLowerCase('zh-CN').includes(search));
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  $('prodGroups').replaceChildren();
  for (const [group, choices] of groups) {
    const wrapper = document.createElement('section');
    const label = document.createElement('h3');
    label.className = 'pg-title';
    label.textContent = group;
    const grid = document.createElement('div');
    grid.className = 'pg-items';
    for (const item of choices) {
      const option = button(item.name, () => { product = item; $('customProductName').value = $('customPrice').value = ''; renderProducts(); });
      option.className = 'prod' + (product?.id === item.id ? ' on' : '');
      option.setAttribute('aria-pressed', String(product?.id === item.id));
      grid.append(option);
    }
    wrapper.append(label, grid);
    $('prodGroups').append(wrapper);
  }
  if (!groups.size) $('prodGroups').textContent = '没有匹配产品';
  syncCustomProductField();
}

function syncCustomProductField() {
  const field = $('customProductField');
  if (!field) return;
  const custom = Boolean(product && product.custom === true);
  field.hidden = !customOption();
  field.classList.toggle('on', custom);
  $('standardAmount').hidden = custom;
}

function customOption() {
  const dept = $('deptSeg').querySelector('.on').dataset.v;
  if (dept === '定金') return null;
  return context.products.find(item => item.dept === dept && item.custom === true);
}

function selectCustom() {
  product = $('customProductName').value || $('customPrice').value ? customOption() : null;
  $('amt').value = '';
  renderProducts();
}
$('customProductName').addEventListener('input', selectCustom);
$('customPrice').addEventListener('input', selectCustom);

function renderRecords() {
  const current = context.records.filter((record) => record.status === 'active' && dateFormat.format(new Date(record.createdAt)) === context.today);
  $('statCount').textContent = String(current.length);
  $('statAmt').textContent = (current.reduce((sum, record) => sum + record.amountCents, 0) / 100).toFixed(2);
  $('recList').replaceChildren();
  for (const record of context.records) {
    const row = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `${record.product} · ¥${(record.amountCents / 100).toFixed(2)} · ${dateFormat.format(new Date(record.createdAt))}${record.isTest ? ' · 测试' : ''}${record.hasProof ? ' · 已附凭证' : ''}${record.status === 'revoked' ? ' · 已撤销' : ''}`;
    row.append(name);
    if (record.hasProof) row.append(button('查看凭证', async () => {
      try {
        const { url } = await api('report/proof/view', { id: record.id });
        location.assign(url);
      } catch (error) { message(error.message); }
    }));
    if (record.canRevoke) row.append(button('撤销误报', async (event) => {
      if (!confirm('撤销后这笔成交将从当日快报扣除。确认撤销？')) return;
      event.currentTarget.disabled = true;
      try {
        await api('report/revoke', { id: record.id });
        await refresh();
        message('已撤销误报');
      } catch (error) {
        message(error.message);
      } finally {
        event.target.disabled = false;
      }
    }));
    $('recList').append(row);
  }
  if (!context.records.length) $('recList').textContent = '暂无上报';
}

function renderSsoBanner(show) {
  const banner = $('ssoBanner');
  if (!banner) return;
  const code = new URLSearchParams(location.search).get('sso_error');
  if (!show || !code) {
    banner.hidden = true;
    return;
  }
  $('ssoMessage').textContent = SSO_ERROR_MESSAGES[code] || '企业微信自动登录未完成，请重试或使用手机号密码登录。';
  const retry = $('ssoRetry');
  if (retry) {
    retry.href = prefix + '/api/auth/wecom/start';
    retry.hidden = !isWecomBrowser;
  }
  banner.hidden = false;
}

async function refresh() {
  try {
    context = await api('report');
    $('reportForm').hidden = false;
    $('reportPrivateFields').hidden = context.testOnly === true;
    $('reportProofFields').hidden = context.testOnly === true;
    if (context.testOnly) {
      $('cust').value = $('note').value = '';
      clearProof();
    }
    $('loginCard').hidden = true;
    $('passwordLink').hidden = true;
    renderSsoBanner(false);
    if (new URLSearchParams(location.search).has('sso_error')) {
      const cleaned = new URL(location.href);
      cleaned.searchParams.delete('sso_error');
      history.replaceState(null, '', cleaned.pathname + cleaned.search + cleaned.hash);
    }
    $('staff').textContent = context.name;
    $('staffCnt').textContent = context.isTest ? '测试账号 · 不计入统计' : '由当前登录账号确认';
    $('submit').disabled = busy || preparingProof || !context.accepting;
    if (!context.accepting) message('当前暂停接收新上报');
    else if ($('loginCard').dataset.prompt) {
      delete $('loginCard').dataset.prompt;
      message('');
    }
    renderProducts();
    renderRecords();
  } catch (error) {
    $('reportForm').hidden = true;
    $('loginCard').hidden = error.status !== 401;
    $('passwordLink').hidden = error.code !== 'PASSWORD_CHANGE_REQUIRED';
    renderSsoBanner(error.status === 401);
    if (error.status === 401) {
      $('loginCard').dataset.prompt = 'true';
      message('');
    } else {
      message(error.message);
    }
  }
}

function pickSegment(id, change) {
  $(id).addEventListener('click', (event) => {
    const option = event.target.closest('button[data-v]');
    if (!option) return;
    $(id).querySelectorAll('button').forEach((node) => node.classList.toggle('on', node === option));
    change();
  });
}
pickSegment('deptSeg', () => { product = null; $('amt').value = $('customPrice').value = $('customProductName').value = ''; renderProducts(); });
pickSegment('typeSeg', () => {});
$('prodSearch').addEventListener('input', renderProducts);
document.querySelectorAll('[data-a]').forEach((option) => option.addEventListener('click', () => { $('amt').value = option.dataset.a; }));

function clearProof() {
  proofVersion++;
  preparingProof = false;
  if (proofUrl) URL.revokeObjectURL(proofUrl);
  proof = proofUrl = null;
  $('photoPrev').removeAttribute('src');
  $('photoSide').hidden = true;
  $('photoSide').classList.remove('show');
  $('photo').value = '';
}
$('photoClear').addEventListener('click', clearProof);
$('photo').addEventListener('change', async () => {
  const file = $('photo').files[0];
  clearProof();
  const version = proofVersion;
  if (!file) return;
  preparingProof = true;
  $('submit').disabled = true;
  const url = URL.createObjectURL(file);
  try {
    if (file.type === 'video/mp4') {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.src = url;
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = reject;
      });
      if (!Number.isFinite(video.duration) || video.duration > 15 || file.size > 15 * 1024 * 1024) throw new Error('请选择 15 秒以内、15 MB 以下的 MP4');
      if (version !== proofVersion) return;
      proof = file;
      $('photoPrev').hidden = true;
      $('photoState').textContent = '已选视频';
    } else {
      if (!['image/jpeg','image/png'].includes(file.type)) throw new Error('请选择 JPG、PNG 或 MP4');
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
      if (version !== proofVersion) return;
      proof = image;
      if (!proof) throw new Error('无法处理图片，请重新选择');
      proofUrl = URL.createObjectURL(proof);
      $('photoPrev').src = proofUrl;
      $('photoPrev').hidden = false;
      $('photoState').textContent = '已选图片';
    }
    $('photoSide').hidden = false;
    $('photoSide').classList.add('show');
  } catch (error) {
    if (version === proofVersion) {
      clearProof();
      $('submit').disabled = busy || !context?.accepting;
      message(error.message || '无法读取凭证');
    }
  } finally {
    URL.revokeObjectURL(url);
    if (proofVersion === version) {
      preparingProof = false;
      $('submit').disabled = busy || !context?.accepting;
    }
  }
});

function amountInCents(value) {
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(value)) return 0;
  const [whole, cents = ''] = value.split('.');
  return Number(whole) * 100 + Number(cents.padEnd(2, '0'));
}

async function fingerprint(value) {
  const bytes = await crypto.subtle.digest('SHA-256', value);
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

$('submit').addEventListener('click', async () => {
  if (busy || preparingProof || !context.accepting) return;
  const attachment = proof;
  const customProduct = Boolean(product && product.custom === true);
  const customProductName = customProduct ? $('customProductName').value.trim() : '';
  const input = {
    productId: product?.id, amountCents: amountInCents($(customProduct ? 'customPrice' : 'amt').value), quantity: Number($('qty').value),
    dealType: $('typeSeg').querySelector('.on').dataset.v, attribute: $('attribute').value,
    customer: $('cust').value.trim(), note: $('note').value.trim(), proofMime: attachment?.type
  };
  if (customProduct) input.customProductName = customProductName;
  if (!input.productId) return message('请选择产品');
  if (customProduct && (!customProductName || customProductName.length > 120 || CUSTOM_NAME_CONTROL.test(customProductName) || !customProductName.replace(/[\s\u200b-\u200f]/g, ''))) {
    return message('请填写 1~120 字的产品名称');
  }
  if (!input.attribute) return message('请选择客户属性');
  if (!input.amountCents) return message('请填写有效的成交金额');
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 999) return message('请填写有效的数量');
  busy = true;
  $('submit').disabled = true;
  try {
    const attachmentHash = attachment ? await fingerprint(await attachment.arrayBuffer()) : '';
    const signature = await fingerprint(new TextEncoder().encode(JSON.stringify([input, attachmentHash])));
    pending ??= JSON.parse(sessionStorage.getItem(draftSlot) || 'null');
    if (pending && pending.signature !== signature && !confirm('上一笔提交结果未确认。请先检查「我的上报」，确实要提交不同内容吗？')) return;
    if (!pending || pending.signature !== signature) pending = { signature, id: crypto.randomUUID(), uploaded: false };
    sessionStorage.setItem(draftSlot, JSON.stringify(pending));
    input.requestId = pending.id;
    if (attachment && !pending.uploaded) {
      try {
        const { url, uploaded } = await api('report/proof', { requestId: pending.id, mime: attachment.type });
        if (!uploaded) {
          const form = new FormData();
          form.append('cacheControl', '0');
          form.append('', attachment);
          const result = await fetch(url, { method: 'PUT', body: form, credentials: 'omit', redirect: 'error' });
          if (!result.ok) throw new Error('凭证上传失败');
        }
        pending.uploaded = true;
        sessionStorage.setItem(draftSlot, JSON.stringify(pending));
      } catch {
        message('凭证上传未成功。可重试，也可移除凭证后提交成交。');
        return;
      }
    }
    const receipt = await api('report', input);
    pending = null;
    sessionStorage.removeItem(draftSlot);
    product = null;
    $('customPrice').value = $('amt').value = $('cust').value = $('note').value = $('attribute').value = $('customProductName').value = '';
    clearProof();
    await refresh();
    message(receipt.isTest ? '测试上报成功 · 不计入业绩' : '已提交今日快报，待日报核对');
  } catch (error) {
    if (!error.status || error.status >= 500) message('提交结果暂未确认，请用同一内容重试或查询「我的上报」');
    else message(error.message);
  } finally {
    busy = false;
    $('submit').disabled = preparingProof || !context.accepting;
  }
});

$('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('button');
  submit.disabled = true;
  try {
    await api('auth/login', { phone: $('phone').value, password: $('password').value, report: true });
    $('password').value = '';
    await refresh();
  } catch (error) { message(error.message); }
  finally { submit.disabled = false; }
});

function toggleSheet(open) {
  $('mask').classList.toggle('show', open);
  $('sheet').classList.toggle('show', open);
}
$('viewRec').addEventListener('click', async () => { await refresh(); toggleSheet(true); });
$('mask').addEventListener('click', () => toggleSheet(false));
$('sheetX').addEventListener('click', () => toggleSheet(false));
function tick() { $('clock').textContent = clock.format(new Date()); }
tick();
setInterval(tick, 15000);
clearProof();
refresh();
