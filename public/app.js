const $ = (selector, parent = document) => parent.querySelector(selector);
const notice = $('#notice');
let noticeTimer;
let model;
let histories = new Map();
let remoteLogin;
let loggedInUser;
let activeView = 'overview';
let authorizationMonitorTimer;
let authorizationChecking = false;
let authorizationMonitorCursor = 0;
let selectedShopIds = new Set();
let expandedShopIds = new Set();
let platformErrors = new Map();
let historyShopFilter = 'all';
let historyPlatformFilter = 'all';
let historySort = { key: 'business_date', direction: 'desc' };
let lastOperation;
let online = navigator.onLine;
let dashboardLoadSequence = 0;
let historyLoadSequence = 0;
let reviewLoadSequence = 0;
let historyLoadedRange;
const historyErrors = new Map();
const historyVisibleCounts = new Map();
const draftValues = new Map();
const busyControls = new Map();
const syncingPlatforms = new Set();
const shopRenderSignatures = new Map();
let scheduleDirty = false;
let confirmationPending = false;
let shopsInitialized = false;

function numericMetric(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}
function metricSource(record) {
  if (!record) return '';
  if (record.metric_source) return record.metric_source;
  try { const payload = JSON.parse(record.payload_json || '{}'); return payload.metricSource || payload.source || ''; } catch { return ''; }
}
function pendingEstimated(record) { return Boolean(record && (record.pending_income_estimated === true || record.pending_income_estimated === 1 || record.pendingIncomeEstimated === true || metricSource(record) === 'jd-home-overview')); }
function aggregateMetric(records, key, { orders = false, currency = true, totalCount = records.length } = {}) {
  const values = records.filter((record) => !orders || record.order_count_available !== 0).map((record) => numericMetric(record[key])).filter((value) => value !== undefined);
  if (!values.length) return '暂未提供';
  const total = values.reduce((sum, value) => sum + value, 0);
  const label = currency ? money(total) : `${total} 单`;
  return label + (values.length < totalCount ? '（部分数据）' : '') + (key === 'pending_income' && records.some((record) => numericMetric(record.pending_income) !== undefined && pendingEstimated(record)) ? '（含预计值）' : '');
}
function bindDraft(control, key) {
  control.dataset.draftKey = key;
  control.dataset.controlKey = key;
  if (draftValues.has(key)) control.value = draftValues.get(key);
  const save = () => draftValues.set(key, control.value);
  control.addEventListener('input', save);
  control.addEventListener('change', save);
  return control;
}
function keyedControl(control, key) {
  control.dataset.operationKey = key;
  control.dataset.controlKey = key;
  const busy = busyControls.get(key);
  if (busy) { control.dataset.label = control.textContent; control.dataset.busy = 'true'; control.textContent = busy.busyLabel; control.disabled = true; control.setAttribute('aria-busy', 'true'); }
  return control;
}
function focusState() {
  const item = document.activeElement;
  if (!item || !$('#shop-list').contains(item)) return;
  return { key: item.dataset.controlKey, start: item.selectionStart, end: item.selectionEnd };
}
function restoreFocus(state) {
  if (!state?.key) return;
  const item = [...$('#shop-list').querySelectorAll('[data-control-key]')].find((control) => control.dataset.controlKey === state.key);
  if (!item || item === document.activeElement || item.disabled) return;
  item.focus({ preventScroll: true });
  if (state.start !== null && state.start !== undefined && item.setSelectionRange) item.setSelectionRange(state.start, state.end);
}

function today() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).reduce((all, part) => ({ ...all, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function monthStart() { return `${today().slice(0, 8)}01`; }
function relativeDate(days) {
  const [year, month, day] = today().split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}
function showNotice(message = '', error = false) {
  clearTimeout(noticeTimer);
  notice.textContent = message;
  notice.style.color = error ? '#aa3d1d' : '#14845e';
  notice.classList.toggle('toast-error', error);
  notice.classList.toggle('toast-visible', Boolean(message));
  if (message && !error) {
    noticeTimer = setTimeout(() => {
      notice.classList.remove('toast-visible', 'toast-error');
      notice.textContent = '';
    }, 3000);
  }
}
function money(value) { return `${Number(value || 0).toFixed(2)} 元`; }
function metricMoney(value, empty = '暂未提供') { return numericMetric(value) === undefined ? empty : money(value); }
function button(label, className = '', networkAction = false) {
  const item = document.createElement('button'); item.textContent = label; item.className = className;
  if (networkAction) item.dataset.networkAction = '';
  return item;
}
function text(element, value) { element.textContent = value; return element; }
function hasPerformance(platform) { return Boolean(platform?.performance); }
function applyNetworkState() {
  online = navigator.onLine;
  const status = $('#network-status');
  status.textContent = online ? '网络正常' : '网络已断开';
  status.classList.toggle('offline', !online);
  document.querySelectorAll('[data-network-action]').forEach((item) => {
    if (item.dataset.busy !== 'true') item.disabled = !online;
    item.title = online ? '' : '网络已断开，恢复连接后可操作';
  });
}
function requireOnline() {
  if (navigator.onLine) return true;
  showNotice('网络已断开，暂不能同步或推送。', true);
  return false;
}
function formatDateTime(value) {
  if (!value) return '未同步';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '未同步';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}
function formatJobDateTime(value) { return formatDateTime(typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value); }
function formatDateLabel(value) {
  if (!value) return '';
  const [year, month, day] = value.split('-');
  return `${year}年${Number(month)}月${Number(day)}日`;
}
function openConfirmation(title, message, allowRefresh = false) {
  if (confirmationPending) return Promise.resolve({ confirmed: false, refresh: false });
  confirmationPending = true;
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-refresh-option').hidden = !allowRefresh;
  $('#confirm-refresh').checked = false;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => { confirmationPending = false; resolve({ confirmed: dialog.returnValue === 'confirm', refresh: allowRefresh && $('#confirm-refresh').checked }); }, { once: true });
  });
}
async function confirmAction(title, message) { return (await openConfirmation(title, message)).confirmed; }
function confirmPushAction(title, message) { return openConfirmation(title, message, true); }
function jobTitle(job) {
  if (job.job_type.startsWith('daily_push')) return '业绩推送';
  if (job.job_type.startsWith('interval_sync')) return '定时同步';
  if (job.job_type === 'previous_day_sync') return '前一日同步';
  return '历史同步';
}
function jobStatus(job) {
  if (job.status === 'queued') return '等待执行';
  if (job.status === 'skipped') return /合并/.test(job.error_message || '') ? '已合并' : '已跳过';
  if (job.status === 'success') return '完成';
  if (job.status === 'partial') return `部分完成（成功 ${job.success_count}，失败 ${job.failure_count}）`;
  if (job.status === 'running') return '执行中';
  return '失败';
}
function showJobDetails(job) {
  $('#job-dialog-title').textContent = `${jobTitle(job)} · ${job.business_date}`;
  $('#job-dialog-summary').textContent = jobStatus(job);
  const details = $('#job-dialog-details'); details.replaceChildren();
  [
    ['开始时间', formatJobDateTime(job.started_at)],
    ['结束时间', job.finished_at ? formatJobDateTime(job.finished_at) : '尚未结束'],
    ['成功平台', `${job.success_count || 0} 个`],
    ['失败平台', `${job.failure_count || 0} 个`],
  ].forEach(([label, value]) => {
    const row = document.createElement('div');
    row.append(text(document.createElement('dt'), label), text(document.createElement('dd'), value));
    details.append(row);
  });
  const error = $('#job-dialog-error');
  error.textContent = job.error_message ? `失败原因：${job.error_message}` : '';
  error.hidden = !job.error_message;
  $('#job-dialog').showModal();
}
function renderOperationReport() {
  const report = $('#operation-report');
  if (!lastOperation) { report.hidden = true; return; }
  $('#operation-report-title').textContent = lastOperation.title;
  $('#operation-report-message').textContent = lastOperation.message;
  const details = $('#operation-report-details'); details.replaceChildren();
  lastOperation.failures.forEach((failure) => details.append(text(document.createElement('li'), failure)));
  report.hidden = false;
}

async function request(path, options = {}) {
  const { timeoutMs = /query-range|reviews\/sync|\/jobs\//.test(path) ? 600_000 : /query|authorization|\/login/.test(path) ? 180_000 : 20_000, signal, ...fetchOptions } = options;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try { response = await fetch(path, { ...fetchOptions, signal: controller.signal }); }
    catch { throw new Error(controller.signal.aborted ? '请求超时或已取消，请检查任务结果后重试' : '网络连接失败，请检查服务是否正常运行'); }
    if (response.status === 204) return null;
    if (response.status === 401) { showAuth(); const payload = await response.json().catch(() => ({})); throw Object.assign(new Error(payload.error || '请先登录'), { status: response.status }); }
    const payload = await response.json().catch(() => { throw Object.assign(new Error(controller.signal.aborted ? '读取响应超时，请稍后重试' : '服务器返回了无法识别的响应'), { status: response.status }); });
    if (!response.ok) throw Object.assign(new Error(payload.error || '请求失败'), { status: response.status });
    return payload;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

function showAuth() {
  location.replace('/login');
}
function showApp(user) {
  loggedInUser = user;
  $('.app-shell').hidden = false;
  $('#current-user').textContent = user.username;
  loadVersionInformation().catch(() => { $('#app-version').textContent = '版本信息暂不可用'; });
  setView(location.hash.slice(1) || 'overview', false);
}

async function loadVersionInformation() {
  const information = await request('/api/version');
  $('#app-version').textContent = `当前版本 v${information.version}`;
  const history = $('#version-history'); history.replaceChildren();
  for (const release of information.releases.slice(0, 3)) {
    const item = document.createElement('li');
    item.append(text(document.createElement('strong'), `v${release.version}`), text(document.createElement('span'), `${release.date} · ${release.summary}`));
    history.append(item);
  }
}

function setView(view, updateHash = true) {
  const available = new Set(['overview', 'shops', 'history', 'reviews', 'settings']);
  activeView = available.has(view) ? view : 'overview';
  document.querySelectorAll('[data-view-pane]').forEach((pane) => { pane.hidden = pane.dataset.viewPane !== activeView; });
  document.querySelectorAll('[data-view]').forEach((item) => { const current = item.dataset.view === activeView; item.classList.toggle('active', current); if (current) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current'); });
  if (updateHash && location.hash !== `#${activeView}`) location.hash = activeView;
  if (model) render();
}

function populateReviewPlatforms() {
  const select = $('#review-platform');
  if (!select) return;
  const current = select.value;
  select.replaceChildren();
  allPlatforms().filter((platform) => platform.type === 'taobao_flash').forEach((platform) => {
    const shopName = (model?.shops || []).find((shop) => shop.id === platform.shop_id)?.name || platform.shop_name || '门店';
    const option = document.createElement('option'); option.value = platform.id; option.textContent = `${shopName} · ${platform.name}`; select.append(option);
  });
  if ([...select.options].some((option) => option.value === current)) select.value = current;
}

function reviewStatusLabel(status) {
  return ({ platform_resolved: '平台已处理', platform_pending: '平台处理中', eligible: '可申诉', needs_verification: '待确认', not_recommended: '不建议申诉' }[status]) || status || '待确认';
}

function renderReviews(rows = []) {
  const list = $('#review-list'); if (!list) return;
  list.replaceChildren();
  if (!rows.length) { list.append(text(document.createElement('p'), '暂无已同步的低星评价。')); return; }
  rows.forEach((review) => {
    const card = document.createElement('article'); card.className = 'history-group review-card';
    const heading = document.createElement('div'); heading.className = 'history-group-heading';
    heading.append(text(document.createElement('strong'), `${review.rating} 星 · ${formatDateTime(review.rating_at)}`), text(document.createElement('small'), reviewStatusLabel(review.platform_status)));
    const content = text(document.createElement('p'), review.content || '（无文字评价）'); content.className = 'review-content';
    const meta = text(document.createElement('small'), review.platform_status_reason || ''); meta.className = 'section-hint';
    card.append(heading, content, meta); list.append(card);
  });
}

async function loadReviews() {
  const sequence = ++reviewLoadSequence;
  const platformId = $('#review-platform')?.value;
  if (!platformId) { renderReviews([]); $('#review-summary').textContent = '当前没有淘宝闪购平台。'; return; }
  const startDate = $('#review-start').value; const endDate = $('#review-end').value;
  if (startDate && endDate && startDate > endDate) throw new Error('开始日期不能晚于结束日期');
  const params = new URLSearchParams({ limit: '200' }); if (startDate) params.set('startDate', startDate); if (endDate) params.set('endDate', endDate);
  const rows = await request(`/api/platforms/${platformId}/reviews?${params}`);
  if (sequence !== reviewLoadSequence || platformId !== $('#review-platform').value) return;
  if (!Array.isArray(rows)) throw new Error('低星评价数据格式异常');
  const filtered = rows.filter((review) => { const date = String(review.rating_at || '').slice(0, 10); return (!date || !startDate || date >= startDate) && (!date || !endDate || date <= endDate); });
  renderReviews(filtered);
  $('#review-summary').textContent = `所选范围已加载 ${filtered.length} 条低星评价${rows.length === 200 ? '（达到展示上限，可缩小日期范围）' : ''}。`;
}

function responsiveRemoteDesktopUrl(value) {
  if (!value) return '';
  try {
    const target = new URL(value, location.href);
    const mobileClient = matchMedia('(max-width: 639px), (pointer: coarse)').matches;
    if (!target.searchParams.has('path')) target.searchParams.set('path', 'websockify');
    target.searchParams.set('resize', mobileClient ? 'scale' : 'remote');
    target.searchParams.set('view_clip', 'false');
    target.searchParams.set('view_only', 'false');
    target.searchParams.set('reconnect', '1');
    return target.toString();
  } catch { return value; }
}

function renderRemoteLogin(state) {
  if (!remoteLogin) return;
  remoteLogin.metrics = state.metrics;
  if (!remoteLogin.desktopUrl) $('#remote-screen').src = state.image;
  $('#remote-title').textContent = remoteLogin.name;
  $('#remote-status').textContent = remoteLogin.authorizationError || (state.loggedIn ? (remoteLogin.authorizationStarted ? '登录成功，正在自动读取授权…' : '登录成功，正在确认授权…') : state.title || '等待登录');
  $('#remote-login').hidden = false;
}

async function autoCaptureRemoteAuthorization(state) {
  const active = remoteLogin;
  if (!active || active.closed || !state.loggedIn || active.authorizationStarted || active.authorized || active.authorizationAttempts >= 3) return;
  active.authorizationStarted = true;
  active.authorizationAttempts = (active.authorizationAttempts || 0) + 1;
  active.authorizationError = '';
  renderRemoteLogin(state);
  try {
    await request(`/api/platforms/${active.platformId}/authorization`, { method: 'POST' });
    if (remoteLogin !== active) return;
    active.authorized = true;
    closeRemoteLogin();
    await load();
    showNotice('登录成功，授权已自动读取。');
  } catch (error) {
    if (remoteLogin === active) markRemoteLoginClosed(active, `授权读取未完成：${error.message}`);
  }
}

async function applyRemoteLoginState(state) {
  renderRemoteLogin(state);
  await autoCaptureRemoteAuthorization(state);
}

async function refreshRemoteLogin() {
  const active = remoteLogin;
  if (!active || active.closed || active.refreshing || active.reconnecting) return;
  active.refreshing = true;
  try { const state = await request(`/api/platforms/${active.platformId}/login/state`); if (remoteLogin === active && !active.closed) await applyRemoteLoginState(state); }
  catch (error) { if (remoteLogin === active) { if (remoteLoginEnded(error)) markRemoteLoginClosed(active, error.message); else $('#remote-status').textContent = `${error.message}，可重连或关闭窗口`; } }
  finally { active.refreshing = false; }
}

function remoteLoginEnded(error) { return [404, 410].includes(error.status) || /登录窗口.*(?:尚未|未打开|不存在|已关闭|已过期)|远程.*(?:已关闭|已过期)|浏览器会话已关闭|Target.*closed/i.test(error.message || ''); }
function markRemoteLoginClosed(active, message) {
  if (remoteLogin !== active) return;
  active.closed = true; active.authorizationStarted = false;
  if (active.timer) clearInterval(active.timer); active.timer = undefined;
  active.authorizationError = `${message}；登录窗口已关闭，请点击重连重新打开，或关闭此窗口。`;
  $('#remote-status').textContent = active.authorizationError;
  $('#remote-vnc').src = 'about:blank'; $('#remote-screen').removeAttribute('src');
  $('#remote-type-form').querySelectorAll('input,button').forEach((item) => { item.disabled = true; });
  $('#remote-keys').querySelectorAll('button').forEach((item) => { item.disabled = true; });
}

function openRemoteLogin(platform, desktopUrl) {
  closeRemoteLogin();
  remoteLogin = { platformId: platform.id, name: `${platform.name} 登录`, metrics: undefined, refreshing: false, authorizationAttempts: 0, desktopUrl: responsiveRemoteDesktopUrl(desktopUrl || platform.remoteDesktopUrl || platform.desktopUrl || model.remoteDesktopUrl), returnFocus: document.activeElement, returnFocusKey: document.activeElement?.dataset.controlKey };
  $('#remote-login').hidden = false;
  $('.app-shell').inert = true;
  document.body.classList.add('remote-login-open');
  $('#remote-type-form').querySelectorAll('input,button').forEach((item) => { item.disabled = false; });
  $('#remote-keys').querySelectorAll('button').forEach((item) => { item.disabled = false; });
  $('#remote-close').focus({ preventScroll: true });
  refreshRemoteLogin();
  remoteLogin.timer = setInterval(refreshRemoteLogin, 1500);
  if (remoteLogin.desktopUrl) {
    $('#remote-login').classList.add('vnc-mode');
    $('#remote-screen').hidden = true;
    $('#remote-vnc').hidden = false;
    $('#remote-type-form').hidden = true;
    $('#remote-keys').hidden = true;
    $('#remote-vnc').src = remoteLogin.desktopUrl;
    $('#remote-status').textContent = '远程浏览器已连接';
    return;
  }
  $('#remote-screen').hidden = false;
  $('#remote-vnc').hidden = true;
  $('#remote-type-form').hidden = false;
  $('#remote-keys').hidden = false;
}

function closeRemoteLogin() {
  const active = remoteLogin;
  if (active?.timer) clearInterval(active.timer);
  active?.reconnectController?.abort();
  remoteLogin = undefined;
  $('#remote-login').hidden = true;
  $('#remote-login').classList.remove('vnc-mode');
  $('#remote-vnc').src = 'about:blank';
  $('.app-shell').inert = false;
  document.body.classList.remove('remote-login-open');
  const returnFocus = active?.returnFocus?.isConnected && !active.returnFocus.hidden ? active.returnFocus : [...document.querySelectorAll('[data-control-key]')].find((item) => !item.hidden && (item.dataset.controlKey === active?.returnFocusKey || item.dataset.controlKey === `platform:${active?.platformId}:sync`));
  returnFocus?.focus({ preventScroll: true });
  if (active && !active.authorized && !active.closed) request(`/api/platforms/${active.platformId}/login`, { method: 'DELETE' }).catch(() => {});
}

async function reconnectRemoteLogin() {
  const active = remoteLogin;
  if (!active || active.reconnecting) return;
  active.reconnecting = true; const trigger = $('#remote-reconnect'); setBusy(trigger, true, '连接中...');
  active.reconnectController = new AbortController();
  try {
    if (!active.closed) {
      try {
        const state = await request(`/api/platforms/${active.platformId}/login/state`, { signal: active.reconnectController.signal });
        if (remoteLogin !== active || active.closed) return;
        active.authorizationError = ''; await applyRemoteLoginState(state);
        if (remoteLogin !== active || active.closed) return;
        if (active.desktopUrl) {
          const frame = $('#remote-vnc'); const desktopUrl = active.desktopUrl;
          frame.src = 'about:blank';
          requestAnimationFrame(() => { if (remoteLogin === active && !active.closed) frame.src = `${desktopUrl}${desktopUrl.includes('?') ? '&' : '?'}reconnectAt=${Date.now()}`; });
        }
        return;
      } catch (error) { if (remoteLogin !== active) return; if (!remoteLoginEnded(error)) throw error; markRemoteLoginClosed(active, error.message); }
    }
    const result = await request(`/api/platforms/${active.platformId}/login`, { method: 'POST', signal: active.reconnectController.signal });
    if (remoteLogin !== active) return;
    const platform = allPlatforms().find((item) => item.id === active.platformId);
    if (!platform) { markRemoteLoginClosed(active, '该平台已被删除'); return; }
    const returnFocus = active.returnFocus; const returnFocusKey = active.returnFocusKey;
    openRemoteLogin(platform, result?.remoteDesktopUrl || result?.desktopUrl);
    remoteLogin.returnFocus = returnFocus; remoteLogin.returnFocusKey = returnFocusKey;
  } catch (error) { if (remoteLogin === active) $('#remote-status').textContent = `${error.message}，可重试重连或关闭窗口`; }
  finally { active.reconnecting = false; active.reconnectController = undefined; if (!remoteLogin || remoteLogin === active || !remoteLogin.reconnecting) setBusy(trigger, false); }
}

async function fullscreenRemoteLogin() {
  const panel = $('.remote-login-panel');
  if (!document.fullscreenElement) await panel.requestFullscreen?.();
  else await document.exitFullscreen?.();
}

async function remoteAction(payload) {
  const active = remoteLogin;
  if (!active || active.closed || active.reconnecting) return false;
  try { const state = await request(`/api/platforms/${active.platformId}/login/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }); if (remoteLogin !== active || active.closed) return false; await applyRemoteLoginState(state); return true; }
  catch (error) { if (remoteLogin === active) { if (remoteLoginEnded(error)) markRemoteLoginClosed(active, error.message); else $('#remote-status').textContent = error.message; } return false; }
}
function setBusy(item, busy, busyLabel = '处理中...') {
  if (!item) return;
  const key = item.dataset.operationKey || item.id;
  if (key) { if (busy) busyControls.set(key, { busyLabel }); else busyControls.delete(key); }
  const controls = key ? [item, ...document.querySelectorAll('[data-operation-key]')].filter((control, index, items) => items.indexOf(control) === index && (control === item || control.dataset.operationKey === key)) : [item];
  controls.forEach((control) => {
    if (busy && control.dataset.busy !== 'true') control.dataset.label = control.textContent;
    control.dataset.busy = busy ? 'true' : '';
    control.disabled = busy || (!navigator.onLine && control.hasAttribute('data-network-action'));
    control.setAttribute('aria-busy', String(busy));
    control.textContent = busy ? busyLabel : control.dataset.label || control.textContent;
  });
}
async function action(item, task, success) {
  if (item?.dataset.busy === 'true') return false;
  setBusy(item, true); showNotice();
  try { await task(); await load(); if (success) showNotice(success); return true; }
  catch (error) { showNotice(error.message, true); return false; }
  finally { setBusy(item, false); }
}

async function load() {
  const sequence = ++dashboardLoadSequence;
  const date = $('#date').value;
  try {
    const dashboard = await request(`/api/dashboard?date=${encodeURIComponent(date)}&_=${sequence}`, { cache: 'no-store' });
    if (sequence !== dashboardLoadSequence) return false;
    model = dashboard;
    render();
    return true;
  } catch (error) {
    if (sequence !== dashboardLoadSequence) return false;
    throw error;
  }
}

async function retryJob(trigger, job) {
  setBusy(trigger, true, '重试中...'); showNotice();
  try {
    const result = await request(`/api/jobs/${job.id}`, { method: 'POST' });
    await load();
    showNotice(result.failureCount ? `任务已完成，但有 ${result.failureCount} 个平台失败。` : '任务已重新执行。', result.failureCount > 0);
  } catch (error) {
    await load().catch(() => {});
    showNotice(error.message, true);
  } finally { setBusy(trigger, false); }
}

function allPlatforms() { return (model?.shops || []).flatMap((shop) => shop.platforms || []); }

async function refreshAuthorizationStatuses(batchSize = 1) {
  if (authorizationChecking || remoteLogin || !model || !navigator.onLine) return;
  authorizationChecking = true;
  try {
    const platforms = allPlatforms();
    if (!platforms.length) return;
    const batch = Array.from({ length: Math.min(batchSize, platforms.length) }, (_, offset) => platforms[(authorizationMonitorCursor + offset) % platforms.length]);
    authorizationMonitorCursor = (authorizationMonitorCursor + batch.length) % platforms.length;
    for (const platform of batch) {
      try {
        const result = await request(`/api/platforms/${platform.id}/login/check`, { method: 'POST' });
        platform.authorizationStatus = result.status || result.authorizationStatus || (result.ok ? 'ok' : 'expired');
        platform.authorized = result.ok;
        platform.cookieCount = result.cookieCount || 0;
        platform.authorizationCheckedAt = result.checkedAt;
        if (result.ok && result.platform?.merchant_shop_id && !String(result.platform.merchant_shop_id).startsWith('pending-')) {
          platform.merchant_shop_id = result.platform.merchant_shop_id;
          platform.detectedShopId = result.platform.merchant_shop_id;
        }
      } catch (error) {
        platform.authorizationMessage = `登录检查暂不可用：${error.message}`;
      }
      updatePlatformAuthorization(platform);
    }
  } finally { authorizationChecking = false; }
}

function updatePlatformAuthorization(platform) {
  const row = [...document.querySelectorAll('.platform[data-platform-id]')].find((item) => Number(item.dataset.platformId) === platform.id);
  if (!row) return;
  const badge = $('.platform-login-badge', row);
  if (badge) { badge.textContent = platform.authorizationStatus === 'ok' ? '已登录' : platform.authorizationStatus === 'saved' ? '待平台验证' : platform.authorizationStatus === 'expired' ? '登录已过期' : '待验证'; badge.className = `platform-login-badge ${platform.authorizationStatus || 'checking'}`; badge.title = platform.authorizationMessage || `最近检查：${formatDateTime(platform.authorizationCheckedAt)}`; }
  const login = $('[data-login-control]', row);
  if (login) { login.hidden = platform.authorizationStatus === 'ok'; if (login.dataset.busy !== 'true') login.textContent = platform.authorizationStatus === 'expired' ? '重新登录' : '登录'; }
  const id = $('[data-merchant-id]', row);
  if (id) id.textContent = `${platform.platformName} · 店铺 ID ${platform.detectedShopId || platform.merchant_shop_id && !String(platform.merchant_shop_id).startsWith('pending-') && platform.merchant_shop_id || '登录后自动识别'} `;
}

function startAuthorizationMonitor() {
  clearInterval(authorizationMonitorTimer);
  authorizationMonitorCursor = 0;
  // 登录态在同步和定时任务前都会校验；看板以低频轮询复核，避免闲置浏览器长期占用资源。
  setTimeout(() => refreshAuthorizationStatuses(), 3_000);
  authorizationMonitorTimer = setInterval(() => {
    if (document.visibilityState === 'visible') refreshAuthorizationStatuses();
  }, 60_000);
}

function checkedShopIds() { return [...selectedShopIds]; }
function renderSelection() {
  const ids = checkedShopIds();
  const shops = (model?.shops || []).filter((shop) => selectedShopIds.has(shop.id));
  const synced = shops.flatMap((shop) => shop.platforms).filter(hasPerformance);
  const platformCount = shops.reduce((count, shop) => count + shop.platforms.length, 0);
  $('#selection-summary').textContent = ids.length ? `已选择 ${ids.length} 个门店 · 预计 ${aggregateMetric(synced.map((platform) => platform.performance), 'expected_income', { totalCount: platformCount })}` : '未选择门店';
  $('#select-all-shops').textContent = ids.length === (model?.shops || []).length && ids.length ? '清空选择' : '全选';
  document.querySelectorAll('.shop-check').forEach((input) => { input.checked = selectedShopIds.has(Number(input.value)); });
}
function renderStatus() {
  const state = model.dingtalk;
  const source = state.fromEnvironment ? '（环境变量）' : '';
  $('#dingtalk-status').textContent = state.configured ? `已配置 Webhook Token${state.signed ? ' 和 SEC 加签密钥' : ''}${source}` : '尚未配置 Webhook Token';
  $('#webhook-token').placeholder = state.configured ? '已配置，留空不覆盖' : '只填写 access_token';
  $('#webhook-secret').placeholder = state.signed ? '已配置，留空不覆盖' : 'SEC 开头的机器人密钥（可选）';
  $('#dingtalk-test').disabled = !state.configured;
  $('#dingtalk-config-note').textContent = state.configured
    ? `当前机器人${state.signed ? '已启用签名校验' : '未启用签名校验'}，敏感内容不会在页面展示。`
    : '填写 Token；机器人启用加签时，同时填写 SEC 密钥。';
  const settings = model.settings || {};
  if (!scheduleDirty) {
    $('#sync-enabled').checked = settings.syncEnabled !== false;
    $('#push-enabled').checked = settings.pushEnabled !== false;
    $('#sync-interval').value = settings.syncIntervalMinutes || 120;
    $('#sync-window-start').value = settings.syncWindowStart || '09:00';
    $('#sync-window-end').value = settings.syncWindowEnd || '23:00';
    const pushTimes = settings.pushTimes || [settings.pushTime || '14:00', '22:30'];
    $('#push-time-1').value = pushTimes[0] || '14:00';
    $('#push-time-2').value = pushTimes[1] || '22:30';
  }
  $('#sync-interval').disabled = !$('#sync-enabled').checked;
  $('#sync-window-start').disabled = !$('#sync-enabled').checked;
  $('#sync-window-end').disabled = !$('#sync-enabled').checked;
  $('#push-time-1').disabled = !$('#push-enabled').checked;
  $('#push-time-2').disabled = !$('#push-enabled').checked;
  const job = model.lastJob;
  $('#schedule-status').textContent = job
    ? `最近任务：${jobTitle(job)} · ${job.business_date} · ${jobStatus(job)}${job.error_message ? ` · ${job.error_message.split('\n')[0]}` : ''}`
    : '尚无自动任务记录。';
  const jobs = $('#job-history'); jobs.replaceChildren();
  (model.recentJobs || []).forEach((item) => {
    const row = document.createElement('li');
    const summary = document.createElement('div');
    summary.append(text(document.createElement('strong'), `${jobTitle(item)} · ${item.business_date}`), text(document.createElement('span'), `${jobStatus(item)} · ${formatJobDateTime(item.finished_at || item.started_at)}`));
    const actions = document.createElement('div'); actions.className = 'job-actions';
    const details = button('详情', 'text-button'); details.addEventListener('click', () => showJobDetails(item)); actions.append(details);
    if (['failed', 'partial'].includes(item.status)) {
      const retry = keyedControl(button('重试', 'text-button', true), `job:${item.id}:retry`);
      retry.addEventListener('click', async () => {
        if (!await confirmAction('重新执行任务', `${jobTitle(item)}将重新查询 ${formatDateLabel(item.business_date)} 的数据${item.job_type.startsWith('daily_push') ? '，并再次发送钉钉通知' : ''}。`)) return;
        retryJob(retry, item);
      });
      actions.append(retry);
    }
    row.append(summary, actions);
    jobs.append(row);
  });
}

function renderOverview() {
  const shops = model.shops || [];
  const all = shops.flatMap((shop) => shop.platforms);
  const synced = all.filter(hasPerformance);
  const expectedRows = synced.filter((platform) => numericMetric(platform.performance.expected_income) !== undefined);
  const latest = synced.map((platform) => platform.performance.queried_at).filter(Boolean).sort().at(-1);
  $('#overview-date').textContent = model.date;
  $('#date-context').textContent = model.date === today() ? '今日数据' : formatDateLabel(model.date);
  $('#overview-total').textContent = expectedRows.length ? `预计 ${aggregateMetric(synced.map((platform) => platform.performance), 'expected_income', { totalCount: all.length })}` : '预计暂未提供';
  $('#overview-detail').textContent = `${shops.length} 个门店 · ${synced.length}/${all.length} 个平台已同步`;
  $('#overview-status').textContent = synced.length === all.length && all.length
    ? `${expectedRows.length === all.length ? '数据已齐全' : '同步完成，部分预计收入暂未提供'} · 最近更新 ${formatDateTime(latest)}`
    : synced.length ? `仍有 ${all.length - synced.length} 个平台未同步` : '当前日期尚未同步，金额不会按零统计';
  const missing = all.filter((platform) => !hasPerformance(platform));
  $('#sync-missing').hidden = missing.length === 0;
  $('#sync-missing').onclick = () => syncPlatforms(missing, $('#sync-missing'));
  const list = $('#overview-shops'); list.replaceChildren();
  if (!shops.length) { list.append(text(document.createElement('p'), '暂无门店汇总')); return; }
  shops.forEach((shop) => {
    const shopSynced = shop.platforms.filter(hasPerformance);
    const item = document.createElement('button'); item.type = 'button'; item.className = 'overview-shop';
    item.addEventListener('click', () => { expandedShopIds.add(shop.id); setView('shops'); render(); });
    const heading = document.createElement('div'); heading.className = 'overview-shop-heading';
    heading.append(text(document.createElement('strong'), shop.name), text(document.createElement('small'), `${shopSynced.length}/${shop.platforms.length} 个平台已同步`));
    const records = shopSynced.map((platform) => platform.performance);
    const expected = document.createElement('strong'); expected.className = 'overview-shop-income'; expected.textContent = shopSynced.length ? aggregateMetric(records, 'expected_income', { totalCount: shop.platforms.length }) : '待同步';
    const metrics = document.createElement('div'); metrics.className = 'overview-shop-metrics';
    metrics.append(text(document.createElement('span'), `待结算 ${aggregateMetric(records, 'pending_income', { totalCount: shop.platforms.length })}`), text(document.createElement('span'), `有效订单 ${aggregateMetric(records, 'record_count', { orders: true, currency: false, totalCount: shop.platforms.length })}`));
    item.append(heading, expected, metrics); list.append(item);
  });
}

function historyValue(record, key) {
  if (key === 'business_date' || key === 'queried_at') return record[key] || '';
  if (key === 'record_count' && record.order_count_available === 0) return Number.NEGATIVE_INFINITY;
  if (record[key] === undefined || record[key] === null || record[key] === '') return Number.NEGATIVE_INFINITY;
  const value = Number(record[key]);
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function sortedHistory(records) {
  return [...records].sort((left, right) => {
    const leftValue = historyValue(left, historySort.key);
    const rightValue = historyValue(right, historySort.key);
    if (leftValue === rightValue) return 0;
    const order = leftValue > rightValue ? 1 : -1;
    return historySort.direction === 'asc' ? order : -order;
  });
}

function historyMetric(value, { currency = true } = {}) {
  if (value === undefined || value === null || value === '') return '—';
  return currency ? `¥${Number(value).toFixed(2)}` : `${Number(value)} 单`;
}

function historySummary(records, platformCount) {
  const expected = records.filter((record) => numericMetric(record.expected_income) !== undefined);
  const pending = records.filter((record) => numericMetric(record.pending_income) !== undefined);
  const orders = records.filter((record) => record.order_count_available !== 0 && numericMetric(record.record_count) !== undefined);
  const expectedTotal = expected.reduce((sum, record) => sum + Number(record.expected_income), 0);
  const pendingTotal = pending.reduce((sum, record) => sum + Number(record.pending_income), 0);
  const orderTotal = orders.reduce((sum, record) => sum + Number(record.record_count), 0);
  const averageRows = orders.filter((record) => numericMetric(record.expected_income) !== undefined && Number(record.record_count) > 0);
  const averageOrders = averageRows.reduce((sum, record) => sum + Number(record.record_count), 0);
  const average = averageOrders ? `¥${(averageRows.reduce((sum, record) => sum + Number(record.expected_income), 0) / averageOrders).toFixed(2)}${averageRows.length < records.length ? '（部分数据）' : ''}` : '—';
  const partial = (count) => count && count < records.length ? '（部分数据）' : '';
  return `已加载 ${platformCount} 个平台，共 ${records.length} 条记录。区间汇总：预计收入 ${expected.length ? `¥${expectedTotal.toFixed(2)}${partial(expected.length)}` : '—'} ｜ 财务待结算 ${pending.length ? `¥${pendingTotal.toFixed(2)}${partial(pending.length)}${pending.some(pendingEstimated) ? '（含预计值）' : ''}` : '—'} ｜ 有效订单 ${orders.length ? `${orderTotal} 单${partial(orders.length)}` : '—'} ｜ 客单价 ${average}`;
}

function historyCell(label, value, className = '') {
  const cell = document.createElement('td');
  cell.dataset.label = label;
  if (className) cell.className = className;
  cell.append(text(document.createElement('span'), value));
  return cell;
}

function historySource(record) {
  return ({ 'merchant-dashboard': '商家经营概况', 'pending-settlement-history': '历史待结算账单', 'jd-home-overview': '京东经营概况', 'merchant-dashboard-and-reconciliation-settlement-list': '美团经营概况与财务账单', 'reconciliation-settlement-list-history': '美团历史财务账单', monthSettlement: '京东月度财务账单' })[metricSource(record)] || '平台接口';
}

function historySortLabel(key, label) {
  if (historySort.key !== key) return label;
  return `${label} ${historySort.direction === 'asc' ? '↑' : '↓'}`;
}

function historyTable(records) {
  const columns = [
    ['business_date', '日期'], ['expected_income', '预计收入'], ['pending_income', '财务待结算'],
    ['record_count', '有效订单'], ['average_order_value', '客单价'], ['queried_at', '最近同步'],
  ];
  const wrap = document.createElement('div'); wrap.className = 'history-table-wrap';
  const table = document.createElement('table'); table.className = 'history-table';
  const head = document.createElement('thead'); const headRow = document.createElement('tr');
  columns.forEach(([key, label]) => {
    const cell = document.createElement('th'); const sort = button(historySortLabel(key, label), 'history-sort');
    if (historySort.key === key) cell.setAttribute('aria-sort', historySort.direction === 'asc' ? 'ascending' : 'descending');
    sort.type = 'button'; sort.setAttribute('aria-label', `按${label}排序`);
    sort.addEventListener('click', () => {
      historySort = { key, direction: historySort.key === key && historySort.direction === 'desc' ? 'asc' : 'desc' };
      renderHistory();
    });
    cell.append(sort); headRow.append(cell);
  });
  head.append(headRow); table.append(head);
  const body = document.createElement('tbody');
  sortedHistory(records).forEach((record) => {
    const row = document.createElement('tr'); row.className = 'history-data-row'; row.tabIndex = 0;
    row.setAttribute('aria-expanded', 'false');
    row.append(
      historyCell('日期', formatDateLabel(record.business_date), 'history-date'),
      historyCell('预计收入', historyMetric(record.expected_income), 'history-expected'),
      historyCell('财务待结算', historyMetric(record.pending_income) + (pendingEstimated(record) ? '（预计）' : ''), 'history-pending'),
      historyCell('有效订单', record.order_count_available === 0 ? '—' : historyMetric(record.record_count, { currency: false }), 'history-orders'),
      historyCell('客单价', historyMetric(record.average_order_value), 'history-average'),
      historyCell('最近同步', formatDateTime(record.queried_at), 'history-queried'),
    );
    const detail = document.createElement('tr'); detail.className = 'history-detail-row'; detail.hidden = true;
    const detailCell = document.createElement('td'); detailCell.colSpan = columns.length;
    detailCell.textContent = `数据来源：${historySource(record)} · 最近同步：${formatDateTime(record.queried_at)}${pendingEstimated(record) ? ' · 财务待结算为预计值，以实际账单为准。' : ''}`;
    detail.append(detailCell);
    const toggle = () => { const open = detail.hidden; detail.hidden = !open; row.setAttribute('aria-expanded', String(open)); };
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); } });
    body.append(row, detail);
  });
  table.append(body); wrap.append(table); return wrap;
}

function renderHistory() {
  const list = $('#history-list'); list.replaceChildren();
  const platformIndex = new Map((model?.shops || []).flatMap((shop) => shop.platforms.map((platform) => [platform.id, { shop, platform }])));
  const targetIds = selectedHistoryPlatforms().map((platform) => platform.id);
  const startDate = $('#history-start').value; const endDate = $('#history-end').value;
  const filtered = new Map([...histories.entries()].map(([platformId, records]) => [platformId, records.filter((record) => (!startDate || record.business_date >= startDate) && (!endDate || record.business_date <= endDate))]));
  const visibleRecords = [...filtered.entries()].filter(([platformId]) => targetIds.includes(platformId)).flatMap(([, records]) => records);
  const loadedCount = targetIds.filter((id) => histories.has(id)).length;
  const failedCount = targetIds.filter((id) => historyErrors.has(id)).length;
  const outsideRange = historyLoadedRange && ((historyLoadedRange.startDate && (!startDate || startDate < historyLoadedRange.startDate)) || (historyLoadedRange.endDate && (!endDate || endDate > historyLoadedRange.endDate)));
  $('#history-summary').textContent = loadedCount ? `${historySummary(visibleRecords, loadedCount)}${failedCount ? `；${failedCount} 个平台读取失败，汇总不包含失败平台。` : ''}${outsideRange ? '；新日期范围尚未完整加载，请加载已保存记录。' : ''}` : failedCount ? `${failedCount} 个平台读取失败，请重试。` : '选择门店和平台后加载已保存记录。';
  if (!targetIds.length) { list.append(text(document.createElement('p'), '暂无可查询的平台，请先添加平台。')); return; }
  targetIds.forEach((platformId) => {
    const item = platformIndex.get(platformId); if (!item) return;
    const records = filtered.get(platformId) || [];
    const group = document.createElement('section'); group.className = 'history-group';
    group.append(text(document.createElement('h3'), `${item.shop.name} · ${item.platform.name}`));
    if (historyErrors.has(platformId)) group.append(text(Object.assign(document.createElement('p'), { className: 'platform-error' }), `读取失败：${historyErrors.get(platformId)}`));
    else if (records.length) {
      const count = historyVisibleCounts.get(platformId) || 200;
      group.append(historyTable(sortedHistory(records).slice(0, count)));
      if (records.length > count) {
        const more = button(`已展示 ${count}/${records.length} 条，显示更多`, 'outline-button'); more.type = 'button';
        more.addEventListener('click', () => { historyVisibleCounts.set(platformId, count + 200); renderHistory(); }); group.append(more);
      }
    } else group.append(text(Object.assign(document.createElement('p'), { className: 'section-hint' }), histories.has(platformId) ? '该日期范围暂无已保存记录。' : '尚未加载该平台的历史记录。'));
    list.append(group);
  });
}

function selectedHistoryPlatforms() {
  const platforms = allPlatforms();
  if (historyPlatformFilter !== 'all') return platforms.filter((platform) => platform.id === Number(historyPlatformFilter));
  if (historyShopFilter !== 'all') return platforms.filter((platform) => platform.shop_id === Number(historyShopFilter));
  return platforms;
}

function populateHistoryFilters() {
  const shopSelect = $('#history-shop'); const platformSelect = $('#history-platform');
  const selectedShop = historyShopFilter;
  shopSelect.replaceChildren(new Option('全部门店', 'all'));
  (model?.shops || []).forEach((shop) => shopSelect.add(new Option(shop.name, String(shop.id))));
  shopSelect.value = [...shopSelect.options].some((option) => option.value === selectedShop) ? selectedShop : 'all';
  historyShopFilter = shopSelect.value;
  const platforms = allPlatforms().filter((platform) => historyShopFilter === 'all' || platform.shop_id === Number(historyShopFilter));
  platformSelect.replaceChildren(new Option('全部平台', 'all'));
  platforms.forEach((platform) => {
    const shop = (model.shops || []).find((item) => item.id === platform.shop_id);
    platformSelect.add(new Option(`${shop?.name || ''} · ${platform.name}`, String(platform.id)));
  });
  platformSelect.value = [...platformSelect.options].some((option) => option.value === historyPlatformFilter) ? historyPlatformFilter : 'all';
  historyPlatformFilter = platformSelect.value;
}

async function loadHistoryRecords() {
  const sequence = ++historyLoadSequence;
  const targets = selectedHistoryPlatforms();
  const startDate = $('#history-start').value; const endDate = $('#history-end').value;
  if (!targets.length) { showNotice('请先选择至少一个平台', true); return false; }
  if (startDate && endDate && startDate > endDate) { showNotice('开始日期不能晚于结束日期', true); return false; }
  const nextHistories = new Map(); const failures = new Map(); let cursor = 0;
  const loadPlatform = async (platform) => {
    const records = [];
    for (let page = 1; page <= 100; page += 1) {
      if (sequence !== historyLoadSequence) return;
      const params = new URLSearchParams({ page: String(page), pageSize: '200' });
      if (startDate) params.set('startDate', startDate);
      if (endDate) params.set('endDate', endDate);
      const result = await request(`/api/platforms/${platform.id}/performances?${params}`, { cache: 'no-store' });
      const rows = Array.isArray(result) ? result : result?.records;
      if (!Array.isArray(rows)) throw new Error('历史记录响应格式异常');
      records.push(...rows);
      if (Array.isArray(result) || !result.hasMore) { nextHistories.set(platform.id, records); return; }
      if (!rows.length) throw new Error('历史分页返回空页，请重试');
    }
    throw new Error('历史记录过多，请缩小日期范围后重新加载');
  };
  await Promise.all(Array.from({ length: Math.min(3, targets.length) }, async () => {
    while (cursor < targets.length && sequence === historyLoadSequence) {
      const platform = targets[cursor++];
      try { await loadPlatform(platform); } catch (error) { failures.set(platform.id, error.message); }
    }
  }));
  if (sequence !== historyLoadSequence) return false;
  histories = nextHistories; historyErrors.clear(); failures.forEach((error, id) => historyErrors.set(id, error));
  historyLoadedRange = { startDate, endDate }; historyVisibleCounts.clear(); renderHistory();
  if (failures.size) showNotice(`${failures.size} 个平台读取失败，已保留其余平台结果，请查看下方原因。`, true);
  return failures.size === 0;
}

async function syncPlatforms(platforms, trigger, { startDate, endDate } = {}) {
  if (!requireOnline()) return;
  if (trigger?.dataset.busy === 'true') return;
  platforms = [...new Map(platforms.map((platform) => [platform.id, platform])).values()];
  if (!platforms.length) return showNotice('没有可同步的平台', true);
  if (platforms.some((platform) => syncingPlatforms.has(platform.id))) return showNotice('所选平台已有同步任务，请等待当前任务完成。', true);
  platforms.forEach((platform) => syncingPlatforms.add(platform.id));
  const date = $('#date').value;
  const failures = [];
  let successCount = 0; let savedCount = 0; let skippedCount = 0;
  setBusy(trigger, true, `同步 0/${platforms.length}`);
  platforms.forEach((platform) => { const control = [...document.querySelectorAll('[data-operation-key]')].find((item) => item.dataset.operationKey === `platform:${platform.id}:sync`); if (control && control !== trigger) setBusy(control, true, '等待同步...'); });
  for (let index = 0; index < platforms.length; index += 1) {
    const platform = platforms[index];
    setBusy(trigger, true, `同步 ${index + 1}/${platforms.length}`);
    try {
      if (startDate && endDate) {
        const result = await request(`/api/platforms/${platform.id}/query-range`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ startDate, endDate }) });
        savedCount += Number(result.savedCount || 0); skippedCount += Number(result.skippedCount || 0);
      } else { await request(`/api/platforms/${platform.id}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date }) }); savedCount += 1; }
      platformErrors.delete(platform.id);
      successCount += 1;
    } catch (error) {
      const message = error.message || '同步失败';
      failures.push(`${platform.name}：${message}`);
      platformErrors.set(platform.id, message);
    } finally {
      syncingPlatforms.delete(platform.id);
      busyControls.delete(`platform:${platform.id}:sync`);
      const control = [...document.querySelectorAll('[data-operation-key]')].find((item) => item.dataset.operationKey === `platform:${platform.id}:sync`);
      if (control && control !== trigger) setBusy(control, false);
    }
  }
  try {
    await load();
    if (activeView === 'history') await loadHistoryRecords();
    lastOperation = {
      title: startDate ? '历史同步结果' : '当日同步结果',
      message: `${successCount}/${platforms.length} 个平台已完成${startDate ? ` · ${startDate} 至 ${endDate} · 保存 ${savedCount} 条，跳过 ${skippedCount} 天平台记录` : ` · ${date}`}`,
      failures,
    };
    renderOperationReport();
    showNotice(failures.length ? `已同步 ${successCount}/${platforms.length} 个平台，${failures[0]}` : `已同步 ${successCount} 个平台${skippedCount ? `，跳过 ${skippedCount} 天平台记录，请检查日期缺口` : ''}。`, failures.length > 0 || skippedCount > 0);
  } catch (error) { showNotice(error.message, true); }
  finally { setBusy(trigger, false); }
}

async function pushWithConfirmation(trigger, title, message, path, body) {
  if (!requireOnline()) return;
  if (trigger?.dataset.busy === 'true') return;
  const confirmation = await confirmPushAction(title, message);
  if (!confirmation.confirmed) return;
  setBusy(trigger, true, '推送中...'); showNotice();
  try {
    const result = await request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, refresh: confirmation.refresh }) });
    const partial = result?.status === 'partial';
    const success = partial ? `已发送 ${result.successCount || 0} 个平台的业绩，${result.failureCount || 0} 个平台失败；失败项已在通知中标明。` : confirmation.refresh ? '数据已刷新并推送。' : '已按已同步数据推送。';
    lastOperation = { title: '推送结果', message: success, failures: (result?.failures || []).map((failure) => typeof failure === 'string' ? failure : `${failure.name || failure.shopName || '平台'}：${failure.error || '推送失败'}`) };
    let refreshFailed = false;
    try { await load(); } catch (error) { refreshFailed = true; lastOperation.failures.push(`通知已发送，页面刷新失败：${error.message}`); }
    renderOperationReport(); showNotice(success + (refreshFailed ? ' 页面刷新失败，请刷新页面查看。' : ''), partial || refreshFailed);
  } catch (error) { showNotice(error.message, true); }
  finally { setBusy(trigger, false); }
}

function openPlatformHistory(platform) {
  historyShopFilter = String(platform.shop_id);
  historyPlatformFilter = String(platform.id);
  setView('history');
  populateHistoryFilters();
  loadHistoryRecords();
}

function platformNode(platform) {
  const row = document.createElement('article'); row.className = 'platform'; row.dataset.platformId = platform.id;
  const head = document.createElement('div'); head.className = 'platform-head';
  const title = document.createElement('div'); title.className = 'platform-title';
  const idLine = document.createElement('small'); idLine.className = 'platform-id-line';
  const merchantId = document.createElement('span'); merchantId.dataset.merchantId = ''; merchantId.textContent = `${platform.platformName} · 店铺 ID ${platform.detectedShopId || platform.merchant_shop_id && !String(platform.merchant_shop_id).startsWith('pending-') && platform.merchant_shop_id || '登录后自动识别'} `; idLine.append(merchantId);
  const loginLabel = platform.authorizationStatus === 'ok' ? '已登录'
    : platform.authorizationStatus === 'saved' ? '待平台验证'
      : platform.authorizationStatus === 'expired' ? '登录已过期' : '待验证';
  const loginBadge = text(document.createElement('span'), loginLabel);
  loginBadge.className = `platform-login-badge ${platform.authorizationStatus || 'checking'}`;
  loginBadge.title = platform.authorizationMessage || (platform.authorizationCheckedAt ? `最近检查：${formatDateTime(platform.authorizationCheckedAt)}` : '等待自动检查');
  idLine.append(loginBadge);
  const platformNameHeading = text(document.createElement('strong'), platform.name); platformNameHeading.title = platform.name; title.append(platformNameHeading, idLine);
  const amount = document.createElement('div'); amount.className = 'platform-value';
  const primary = platform.performance?.expected_income ?? platform.performance?.pending_income;
  const metricLabel = numericMetric(platform.performance?.expected_income) !== undefined ? '预计 ' : numericMetric(platform.performance?.pending_income) !== undefined ? pendingEstimated(platform.performance) ? '待结算（预计）' : '待结算 ' : '';
  amount.append(document.createTextNode(metricLabel + metricMoney(primary, hasPerformance(platform) ? '暂未提供' : '待同步')), text(document.createElement('small'), hasPerformance(platform) ? ` · ${formatDateTime(platform.performance.queried_at)}` : ''));
  head.append(title, amount); row.append(head);
  if (platform.performance) {
    const metrics = document.createElement('dl'); metrics.className = 'platform-metrics';
    const items = [
      ['有效订单', platform.performance.order_count_available === 0 || platform.performance.record_count === null || platform.performance.record_count === undefined ? '暂未提供' : `${platform.performance.record_count} 单`],
      ['客单价', metricMoney(platform.performance.average_order_value)],
      [model.date === today() ? '今日预计收入' : '预计收入', metricMoney(platform.performance.expected_income)],
      ['财务待结算', metricMoney(platform.performance.pending_income) + (pendingEstimated(platform.performance) ? '（预计）' : '')],
    ];
    items.forEach(([label, value]) => { const item = document.createElement('div'); item.append(text(document.createElement('dt'), label), text(document.createElement('dd'), value)); metrics.append(item); });
    row.append(metrics);
    if (pendingEstimated(platform.performance)) row.append(text(Object.assign(document.createElement('p'), { className: 'section-hint' }), '财务待结算为预计值，以实际账单为准。'));
  }
  if (platformErrors.has(platform.id)) row.append(text(Object.assign(document.createElement('p'), { className: 'platform-error' }), platformErrors.get(platform.id)));
  const actions = document.createElement('div'); actions.className = 'platform-actions';
  const login = keyedControl(button(platform.authorizationStatus === 'expired' ? '重新登录' : '登录'), `platform:${platform.id}:login`); login.dataset.loginControl = ''; login.hidden = platform.authorizationStatus === 'ok';
  login.addEventListener('click', () => action(login, async () => { const result = await request(`/api/platforms/${platform.id}/login`, { method: 'POST' }); openRemoteLogin(platform, result?.remoteDesktopUrl || result?.desktopUrl); }, '登录窗口已打开。')); actions.append(login);
  const sync = keyedControl(button('同步', 'primary-action', true), `platform:${platform.id}:sync`); if (syncingPlatforms.has(platform.id) && sync.dataset.busy !== 'true') { sync.disabled = true; sync.dataset.busy = 'true'; sync.dataset.label = '同步'; sync.textContent = '同步中...'; } sync.addEventListener('click', () => syncPlatforms([platform], sync)); actions.append(sync);
  const more = document.createElement('details'); more.className = 'platform-menu';
  more.addEventListener('toggle', () => {
    if (!more.open) return;
    document.querySelectorAll('.platform-menu[open]').forEach((item) => { if (item !== more) item.open = false; });
  });
  more.dataset.platformId = platform.id;
  const moreSummary = text(document.createElement('summary'), '更多'); moreSummary.dataset.controlKey = `platform:${platform.id}:menu`;
  const menu = document.createElement('div'); menu.className = 'platform-menu-items';
  const push = keyedControl(button('推送', 'push', true), `platform:${platform.id}:push`); push.addEventListener('click', () => pushWithConfirmation(push, '确认推送平台业绩', `${platform.name} 将发送 ${formatDateLabel($('#date').value)} 的业绩通知。`, `/api/platforms/${platform.id}/push`, { date: $('#date').value }));
  const history = button('查看历史'); history.addEventListener('click', () => openPlatformHistory(platform));
  const check = keyedControl(button('立即检查登录'), `platform:${platform.id}:check`); check.addEventListener('click', () => action(check, async () => { const result = await request(`/api/platforms/${platform.id}/login/check`, { method: 'POST' }); if (!result.ok) throw new Error(result.error || '登录状态暂无法确认'); }, '登录状态正常。'));
  const renameForm = document.createElement('form'); renameForm.className = 'inline-rename'; const rename = document.createElement('input'); rename.value = platform.name; rename.maxLength = 40; rename.required = true; rename.setAttribute('aria-label', `${platform.name}的新名称`); bindDraft(rename, `platform:${platform.id}:name`); const saveName = keyedControl(button('保存名称'), `platform:${platform.id}:rename`); renameForm.append(rename, saveName); renameForm.addEventListener('submit', (event) => { event.preventDefault(); const submitted = rename.value; action(saveName, async () => { await request(`/api/platforms/${platform.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: submitted }) }); if (draftValues.get(rename.dataset.draftKey) === submitted) draftValues.delete(rename.dataset.draftKey); }, '平台名称已更新。'); });
  const remove = keyedControl(button('删除平台', 'alert'), `platform:${platform.id}:delete`); remove.addEventListener('click', async () => { if (await confirmAction('删除平台', `将删除“${platform.name}”的登录授权和全部业绩记录，此操作不可恢复。`)) action(remove, () => request(`/api/platforms/${platform.id}`, { method: 'DELETE' }), '平台已删除。'); });
  menu.append(push, check, history, renameForm, remove); more.append(moreSummary, menu); actions.append(more); row.append(actions);
  return row;
}

function shopNode(shop) {
  const card = document.createElement('details'); card.className = 'shop'; card.dataset.shopId = shop.id; card.open = expandedShopIds.has(shop.id);
  card.addEventListener('toggle', () => { if (!card.isConnected) return; if (card.open) expandedShopIds.add(shop.id); else expandedShopIds.delete(shop.id); });
  const header = document.createElement('summary'); header.className = 'shop-header';
  const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = shop.id; checkbox.className = 'shop-check'; checkbox.checked = selectedShopIds.has(shop.id); checkbox.setAttribute('aria-label', `选择门店${shop.name}`); checkbox.dataset.controlKey = `shop:${shop.id}:select`;
  checkbox.addEventListener('click', (event) => event.stopPropagation()); checkbox.addEventListener('change', () => { if (checkbox.checked) selectedShopIds.add(shop.id); else selectedShopIds.delete(shop.id); renderSelection(); });
  const name = document.createElement('div'); name.className = 'shop-name'; name.append(text(document.createElement('h2'), shop.name), text(document.createElement('p'), `${shop.platforms.filter(hasPerformance).length}/${shop.platforms.length} 个平台已同步 · ${model.date}`));
  const synced = shop.platforms.filter(hasPerformance); const records = synced.map((platform) => platform.performance);
  const total = document.createElement('div'); total.className = 'total'; total.append(text(document.createElement('b'), synced.length ? `预计 ${aggregateMetric(records, 'expected_income', { totalCount: shop.platforms.length })}` : '待同步'), text(document.createElement('span'), synced.length ? `待结算 ${aggregateMetric(records, 'pending_income', { totalCount: shop.platforms.length })}` : '展开后可同步'));
  header.append(checkbox, name, total); card.append(header);
  const content = document.createElement('div'); content.className = 'shop-content';
  const actions = document.createElement('div'); actions.className = 'shop-actions';
  const sync = keyedControl(button('同步门店', 'primary-action', true), `shop:${shop.id}:sync`); sync.addEventListener('click', () => syncPlatforms(shop.platforms, sync));
  const push = keyedControl(button('推送', 'push', true), `shop:${shop.id}:push`); push.addEventListener('click', () => pushWithConfirmation(push, '确认推送门店汇总', `${shop.name} 的 ${shop.platforms.length} 个平台将发送 ${formatDateLabel($('#date').value)} 的业绩通知。`, `/api/shops/${shop.id}/push`, { date: $('#date').value }));
  const remove = keyedControl(button('删除门店', 'alert'), `shop:${shop.id}:delete`); remove.addEventListener('click', async () => { if (await confirmAction('删除门店', `将删除“${shop.name}”下的平台、授权和全部业绩记录，此操作不可恢复。`)) action(remove, () => request(`/api/shops/${shop.id}`, { method: 'DELETE' }), '门店已删除。'); }); actions.append(sync, push, remove); content.append(actions);
  shop.platforms.forEach((platform) => content.append(platformNode(platform)));
  const form = document.createElement('form'); form.className = 'platform-form';
  const type = document.createElement('select'); type.setAttribute('aria-label', `${shop.name}的平台类型`); Object.entries(model.platformTypes).forEach(([value, item]) => { const option = document.createElement('option'); option.value = value; option.textContent = item.name; type.append(option); }); bindDraft(type, `shop:${shop.id}:platform-type`);
  const platformName = document.createElement('input'); platformName.className = 'platform-name'; platformName.required = true; platformName.maxLength = 40; platformName.placeholder = '平台名称，例如：淘宝闪购主店'; platformName.setAttribute('aria-label', `${shop.name}的新平台名称`); bindDraft(platformName, `shop:${shop.id}:platform-name`);
  const add = keyedControl(button('添加平台'), `shop:${shop.id}:add-platform`); form.append(type, platformName, add); form.addEventListener('submit', (event) => { event.preventDefault(); const submitted = platformName.value; action(add, async () => { await request(`/api/shops/${shop.id}/platforms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: type.value, name: submitted }) }); if (draftValues.get(platformName.dataset.draftKey) === submitted) { draftValues.delete(platformName.dataset.draftKey); platformName.value = ''; } }, '平台已添加。'); }); content.append(form); card.append(content);
  return card;
}

function render() {
  if (!model) return;
  const shopIds = new Set(model.shops.map((shop) => shop.id)); selectedShopIds.forEach((id) => { if (!shopIds.has(id)) selectedShopIds.delete(id); });
  if (activeView === 'shops') {
    const focused = focusState(); const list = $('#shop-list');
    const menus = new Set([...list.querySelectorAll('.platform-menu[open]')].map((menu) => Number(menu.dataset.platformId)));
    if (!model.shops.length) { list.replaceChildren($('#empty-template').content.cloneNode(true)); shopRenderSignatures.clear(); }
    else {
      if (!shopsInitialized) { expandedShopIds.add(model.shops[0].id); shopsInitialized = true; }
      [...list.children].forEach((card) => { if (!shopIds.has(Number(card.dataset.shopId))) card.remove(); });
      model.shops.forEach((shop, index) => {
        const signature = JSON.stringify(shop); let card = [...list.children].find((item) => Number(item.dataset.shopId) === shop.id);
        if (!card || shopRenderSignatures.get(shop.id) !== signature) { const updated = shopNode(shop); if (card) card.replaceWith(updated); card = updated; shopRenderSignatures.set(shop.id, signature); }
        card.open = expandedShopIds.has(shop.id);
        if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
      });
      list.querySelectorAll('.platform-menu').forEach((menu) => { if (menus.has(Number(menu.dataset.platformId))) menu.open = true; });
    }
    renderSelection(); restoreFocus(focused);
  }
  if (activeView === 'history') { populateHistoryFilters(); renderHistory(); }
  if (activeView === 'reviews') populateReviewPlatforms();
  if (activeView === 'settings') renderStatus();
  if (activeView === 'overview') renderOverview();
  $('#date-context').textContent = model.date === today() ? '今日数据' : formatDateLabel(model.date);
  renderOperationReport(); applyNetworkState();
}

$('#date').value = today();
$('#history-start').value = monthStart();
$('#history-end').value = today();
$('#review-start').value = '2020-01-01';
$('#review-end').value = today();
$('#date').addEventListener('change', () => load().catch((error) => showNotice(error.message, true)));
$('#date-today').addEventListener('click', () => { $('#date').value = today(); load().catch((error) => showNotice(error.message, true)); });
$('#date-yesterday').addEventListener('click', () => { $('#date').value = relativeDate(-1); load().catch((error) => showNotice(error.message, true)); });
$('#operation-report-close').addEventListener('click', () => { lastOperation = undefined; renderOperationReport(); });
document.querySelectorAll('[data-view]').forEach((item) => item.addEventListener('click', () => setView(item.dataset.view)));
window.addEventListener('hashchange', () => setView(location.hash.slice(1) || 'overview', false));
$('#shop-form').addEventListener('submit', (event) => { event.preventDefault(); const add = $('button', event.currentTarget); const submitted = $('#shop-name').value; action(add, () => request('/api/shops', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: submitted }) }), '店铺已创建。').then((success) => { if (success && $('#shop-name').value === submitted) $('#shop-name').value = ''; }); });
$('#select-all-shops').addEventListener('click', () => {
  const shops = model?.shops || [];
  if (selectedShopIds.size === shops.length) selectedShopIds.clear(); else shops.forEach((shop) => selectedShopIds.add(shop.id));
  renderSelection();
});
$('#sync-selected').addEventListener('click', (event) => syncPlatforms((model?.shops || []).filter((shop) => selectedShopIds.has(shop.id)).flatMap((shop) => shop.platforms), event.currentTarget));
$('#sync-all').addEventListener('click', (event) => syncPlatforms(allPlatforms(), event.currentTarget));
$('#push-selected').addEventListener('click', (event) => { const shopIds = checkedShopIds(); if (!shopIds.length) return showNotice('请先选择店铺', true); pushWithConfirmation(event.currentTarget, '确认推送所选门店', `将发送 ${shopIds.length} 个门店的 ${formatDateLabel($('#date').value)} 业绩通知。`, '/api/push/shops', { shopIds, date: $('#date').value }); });
$('#push-all').addEventListener('click', (event) => { const shopIds = (model?.shops || []).map((shop) => shop.id); if (!shopIds.length) return showNotice('暂无可推送门店', true); pushWithConfirmation(event.currentTarget, '确认推送全部门店', `将发送 ${shopIds.length} 个门店的 ${formatDateLabel($('#date').value)} 业绩通知。`, '/api/push/shops', { shopIds, date: $('#date').value }); });
$('#history-shop').addEventListener('change', (event) => { historyLoadSequence += 1; historyShopFilter = event.target.value; historyPlatformFilter = 'all'; populateHistoryFilters(); renderHistory(); });
$('#history-platform').addEventListener('change', (event) => { historyLoadSequence += 1; historyPlatformFilter = event.target.value; renderHistory(); });
['#history-start', '#history-end'].forEach((selector) => $(selector).addEventListener('change', () => { historyLoadSequence += 1; historyVisibleCounts.clear(); renderHistory(); }));
$('#history-load').addEventListener('click', (event) => { const trigger = event.currentTarget; if (trigger.dataset.busy === 'true') return; setBusy(trigger, true); loadHistoryRecords().catch((error) => showNotice(error.message, true)).finally(() => setBusy(trigger, false)); });
$('#review-platform').addEventListener('change', () => loadReviews().catch((error) => showNotice(error.message, true)));
['#review-start', '#review-end'].forEach((selector) => $(selector).addEventListener('change', () => loadReviews().catch((error) => showNotice(error.message, true))));
$('#review-sync').addEventListener('click', async (event) => {
  const trigger = event.currentTarget;
  if (trigger.dataset.busy === 'true') return;
  if (!requireOnline()) return;
  const platformId = $('#review-platform').value;
  if (!platformId) return showNotice('请先添加淘宝闪购平台', true);
  const startDate = $('#review-start').value || monthStart(); const endDate = $('#review-end').value || today();
  if (startDate > endDate) return showNotice('开始日期不能晚于结束日期', true);
  setBusy(trigger, true, '同步中...'); showNotice();
  try {
    const result = await request(`/api/platforms/${platformId}/reviews/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ startDate, endDate }) });
    await loadReviews();
    const statuses = Object.entries(result.statusCounts || {}).map(([key, value]) => `${reviewStatusLabel(key)} ${value}`).join('，');
    const incomplete = result.incomplete || result.reachedPageLimit;
    const gap = result.error ? `；第 ${result.failurePage || '?'} 页失败：${result.error}` : result.reachedPageLimit ? '；已达到本次页数上限，可继续同步补齐' : '';
    const summary = `评价${incomplete ? '部分同步' : '同步完成'}：抓取 ${result.fetched} 条，低星 ${result.matched} 条，新保存 ${result.created} 条${statuses ? `；${statuses}` : ''}${gap}`;
    $('#review-summary').textContent = summary;
    showNotice(summary, Boolean(incomplete));
  } catch (error) { showNotice(error.message, true); }
  finally { setBusy(trigger, false); }
});
$('#history-sync').addEventListener('click', (event) => {
  const platforms = selectedHistoryPlatforms();
  if (!$('#history-start').value || !$('#history-end').value) return showNotice('请选择历史日期范围', true);
  if ($('#history-start').value > $('#history-end').value) return showNotice('开始日期不能晚于结束日期', true);
  syncPlatforms(platforms, event.currentTarget, { startDate: $('#history-start').value, endDate: $('#history-end').value });
});
$('#dingtalk-form').addEventListener('submit', (event) => { event.preventDefault(); const save = $('button', event.currentTarget); const token = $('#webhook-token').value; const secret = $('#webhook-secret').value; action(save, () => request('/api/settings/dingtalk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, secret }) }), '钉钉配置已保存。').then((success) => { if (!success) return; if ($('#webhook-token').value === token) $('#webhook-token').value = ''; if ($('#webhook-secret').value === secret) $('#webhook-secret').value = ''; }); });
$('#dingtalk-test').addEventListener('click', async (event) => {
  const trigger = event.currentTarget;
  if (!await confirmAction('发送测试通知', '将向当前已配置的钉钉机器人发送一条测试消息。')) return;
  action(trigger, () => request('/api/settings/dingtalk/test', { method: 'POST' }), '测试通知已发送。');
});
function schedulePayload() { return { syncEnabled: $('#sync-enabled').checked, pushEnabled: $('#push-enabled').checked, syncIntervalMinutes: Number($('#sync-interval').value), syncWindowStart: $('#sync-window-start').value, syncWindowEnd: $('#sync-window-end').value, pushTimes: [$('#push-time-1').value, $('#push-time-2').value] }; }
$('#schedule-form').addEventListener('input', () => { scheduleDirty = true; });
$('#schedule-form').addEventListener('change', () => { scheduleDirty = true; });
$('#schedule-form').addEventListener('submit', (event) => { event.preventDefault(); const save = $('button', event.currentTarget); const submitted = JSON.stringify(schedulePayload()); action(save, async () => { await request('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: submitted }); if (JSON.stringify(schedulePayload()) === submitted) scheduleDirty = false; }, '定时设置已保存。'); });
$('#sync-enabled').addEventListener('change', () => { const enabled = $('#sync-enabled').checked; $('#sync-interval').disabled = !enabled; $('#sync-window-start').disabled = !enabled; $('#sync-window-end').disabled = !enabled; });
$('#push-enabled').addEventListener('change', () => { $('#push-time-1').disabled = !$('#push-enabled').checked; $('#push-time-2').disabled = !$('#push-enabled').checked; });
$('#remote-close').addEventListener('click', closeRemoteLogin);
$('#remote-reconnect').addEventListener('click', reconnectRemoteLogin);
$('#remote-fullscreen').addEventListener('click', () => fullscreenRemoteLogin().catch(() => showNotice('当前浏览器不支持全屏', true)));
$('#logout').addEventListener('click', async (event) => { const trigger = event.currentTarget; if (trigger.dataset.busy === 'true') return; setBusy(trigger, true, '退出中...'); try { await request('/api/auth/logout', { method: 'POST' }); closeRemoteLogin(); showAuth(); } catch (error) { showNotice(`退出失败：${error.message}`, true); } finally { setBusy(trigger, false); } });
$('#remote-screen').addEventListener('click', (event) => {
  if (!remoteLogin?.metrics) return;
  const rect = event.currentTarget.getBoundingClientRect();
  remoteAction({ type: 'click', x: (event.clientX - rect.left) * remoteLogin.metrics.width / rect.width, y: (event.clientY - rect.top) * remoteLogin.metrics.height / rect.height });
});
$('#remote-type-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const input = $('#remote-text'); if (!input.value) return;
  const submitted = input.value; if (await remoteAction({ type: 'type', text: submitted }) && input.value === submitted) input.value = '';
});
document.querySelectorAll('[data-remote-key]').forEach((item) => item.addEventListener('click', () => remoteAction({ type: 'key', key: item.dataset.remoteKey })));
$('#remote-screen').addEventListener('wheel', (event) => { event.preventDefault(); remoteAction({ type: 'scroll', deltaY: event.deltaY }); }, { passive: false });
window.addEventListener('offline', () => { applyNetworkState(); showNotice('网络已断开，同步和推送已暂停。', true); });
window.addEventListener('online', () => { applyNetworkState(); showNotice('网络已恢复。'); });
document.addEventListener('click', (event) => { if (!event.target.closest('.platform-menu')) document.querySelectorAll('.platform-menu[open]').forEach((menu) => { menu.open = false; }); });
document.addEventListener('keydown', (event) => {
  if (remoteLogin && !$('#confirm-dialog').open && !$('#job-dialog').open) {
    if (event.key === 'Escape') { event.preventDefault(); closeRemoteLogin(); return; }
    if (event.key === 'Tab') {
      const controls = [...$('#remote-login').querySelectorAll('button,input,iframe,[tabindex]')].filter((item) => !item.disabled && item.getClientRects().length && getComputedStyle(item).visibility !== 'hidden');
      const index = controls.indexOf(document.activeElement);
      if (event.shiftKey && index <= 0 || !event.shiftKey && (index === -1 || index === controls.length - 1)) { event.preventDefault(); (event.shiftKey ? controls.at(-1) : controls[0])?.focus(); }
    }
  } else if (event.key === 'Escape') { const menu = $('.platform-menu[open]'); if (menu) { event.preventDefault(); menu.open = false; $('summary', menu).focus(); } }
});
(async () => {
  try {
    const status = await request('/api/auth/status');
    if (!status.authenticated) return showAuth();
    showApp(status.user);
    try { await load(); applyNetworkState(); startAuthorizationMonitor(); } catch (error) { applyNetworkState(); showNotice(error.message, true); }
  } catch { showAuth(); }
})();
