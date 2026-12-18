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
  if (message) {
    noticeTimer = setTimeout(() => {
      notice.classList.remove('toast-visible', 'toast-error');
      notice.textContent = '';
    }, error ? 4000 : 1000);
  }
}
function money(value) { return `${Number(value || 0).toFixed(2)} 元`; }
function metricMoney(value, empty = '暂未提供') { return value === undefined || value === null || value === '' ? empty : money(value); }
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
function formatDateLabel(value) {
  if (!value) return '';
  const [year, month, day] = value.split('-');
  return `${year}年${Number(month)}月${Number(day)}日`;
}
function openConfirmation(title, message, allowRefresh = false) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-refresh-option').hidden = !allowRefresh;
  $('#confirm-refresh').checked = false;
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve({ confirmed: dialog.returnValue === 'confirm', refresh: $('#confirm-refresh').checked }), { once: true });
  });
}
async function confirmAction(title, message) { return (await openConfirmation(title, message)).confirmed; }
function confirmPushAction(title, message) { return openConfirmation(title, message, true); }
function jobTitle(job) {
  if (job.job_type.startsWith('daily_push')) return '业绩推送';
  if (job.job_type.startsWith('interval_sync')) return '定时同步';
  return '历史同步';
}
function jobStatus(job) {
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
    ['开始时间', formatDateTime(job.started_at)],
    ['结束时间', job.finished_at ? formatDateTime(job.finished_at) : '尚未结束'],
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
  let response;
  try { response = await fetch(path, options); }
  catch { throw new Error('网络连接失败，请检查服务是否正常运行'); }
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => ({ error: '服务器返回了无法识别的响应' }));
  if (response.status === 401) { showAuth(); throw new Error(payload.error || '请先登录'); }
  if (!response.ok) throw new Error(payload.error || '请求失败');
  return payload;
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
  document.querySelectorAll('[data-view]').forEach((item) => item.classList.toggle('active', item.dataset.view === activeView));
  if (updateHash && location.hash !== `#${activeView}`) location.hash = activeView;
}

function populateReviewPlatforms() {
  const select = $('#review-platform');
  if (!select) return;
  const current = select.value;
  select.replaceChildren();
  allPlatforms().filter((platform) => platform.type === 'taobao_flash').forEach((platform) => {
    const option = document.createElement('option'); option.value = platform.id; option.textContent = `${platform.shop_name || '门店'} · ${platform.name}`; select.append(option);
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
  const platformId = $('#review-platform')?.value;
  if (!platformId) { renderReviews([]); $('#review-summary').textContent = '当前没有淘宝闪购平台。'; return; }
  const rows = await request(`/api/platforms/${platformId}/reviews?limit=200`);
  renderReviews(rows);
  $('#review-summary').textContent = `已保存 ${rows.length} 条低星评价（最多展示 200 条）。`;
}

function responsiveRemoteDesktopUrl(value) {
  if (!value) return '';
  try {
    const target = new URL(value, location.href);
    const mobileClient = matchMedia('(max-width: 639px), (pointer: coarse)').matches;
    target.searchParams.set('path', 'websockify');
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
  $('#remote-status').textContent = state.loggedIn ? (remoteLogin.authorizationStarted ? '登录成功，正在自动读取授权…' : '登录成功，正在确认授权…') : state.title || '等待登录';
  $('#remote-login').hidden = false;
}

async function autoCaptureRemoteAuthorization(state) {
  const active = remoteLogin;
  if (!active || !state.loggedIn || active.authorizationStarted || active.authorized) return;
  active.authorizationStarted = true;
  renderRemoteLogin(state);
  try {
    await request(`/api/platforms/${active.platformId}/authorization`, { method: 'POST' });
    if (remoteLogin !== active) return;
    active.authorized = true;
    closeRemoteLogin();
    await load();
    showNotice('登录成功，授权已自动读取。');
  } catch (error) {
    if (remoteLogin === active) {
      active.authorizationStarted = false;
      $('#remote-status').textContent = '已检测到登录，授权读取重试中…';
    }
  }
}

async function applyRemoteLoginState(state) {
  renderRemoteLogin(state);
  await autoCaptureRemoteAuthorization(state);
}

async function refreshRemoteLogin() {
  if (!remoteLogin || remoteLogin.refreshing) return;
  remoteLogin.refreshing = true;
  try { await applyRemoteLoginState(await request(`/api/platforms/${remoteLogin.platformId}/login/state`)); }
  catch (error) { showNotice(error.message, true); }
  finally { if (remoteLogin) remoteLogin.refreshing = false; }
}

function openRemoteLogin(platform) {
  closeRemoteLogin();
  remoteLogin = { platformId: platform.id, name: `${platform.name} 登录`, metrics: undefined, refreshing: false, desktopUrl: responsiveRemoteDesktopUrl(model.remoteDesktopUrl) };
  $('#remote-login').hidden = false;
  document.body.classList.add('remote-login-open');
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
  remoteLogin = undefined;
  $('#remote-login').hidden = true;
  $('#remote-login').classList.remove('vnc-mode');
  $('#remote-vnc').src = 'about:blank';
  document.body.classList.remove('remote-login-open');
  if (active && !active.authorized) request(`/api/platforms/${active.platformId}/login`, { method: 'DELETE' }).catch(() => {});
}

function reconnectRemoteLogin() {
  if (!remoteLogin) return;
  if (remoteLogin.desktopUrl) {
    const frame = $('#remote-vnc');
    frame.src = 'about:blank';
    requestAnimationFrame(() => { frame.src = `${remoteLogin.desktopUrl}${remoteLogin.desktopUrl.includes('?') ? '&' : '?'}reconnectAt=${Date.now()}`; });
  } else {
    refreshRemoteLogin();
  }
}

async function fullscreenRemoteLogin() {
  const panel = $('.remote-login-panel');
  if (!document.fullscreenElement) await panel.requestFullscreen?.();
  else await document.exitFullscreen?.();
}

async function remoteAction(payload) {
  if (!remoteLogin) return;
  try { await applyRemoteLoginState(await request(`/api/platforms/${remoteLogin.platformId}/login/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })); }
  catch (error) { showNotice(error.message, true); }
}
function setBusy(item, busy, busyLabel = '处理中...') {
  item.dataset.busy = busy ? 'true' : '';
  item.disabled = busy || (!navigator.onLine && item.hasAttribute('data-network-action'));
  if (busy) { item.dataset.label = item.textContent; item.textContent = busyLabel; } else item.textContent = item.dataset.label || item.textContent;
}
async function action(item, task, success) { setBusy(item, true); showNotice(); try { await task(); await load(); if (success) showNotice(success); } catch (error) { showNotice(error.message, true); } finally { setBusy(item, false); } }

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
        platform.authorizationStatus = result.ok ? 'ok' : 'expired';
        platform.authorized = result.ok;
        platform.cookieCount = result.cookieCount || 0;
        platform.authorizationCheckedAt = result.checkedAt;
        if (result.ok && result.platform?.merchant_shop_id && !String(result.platform.merchant_shop_id).startsWith('pending-')) {
          platform.merchant_shop_id = result.platform.merchant_shop_id;
          platform.detectedShopId = result.platform.merchant_shop_id;
        }
      } catch {
        platform.authorizationStatus = 'expired';
        platform.authorized = false;
        platform.cookieCount = 0;
      }
    }
    render();
  } finally { authorizationChecking = false; }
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
  const expected = synced.reduce((sum, platform) => sum + Number(platform.performance.expected_income || 0), 0);
  $('#selection-summary').textContent = ids.length ? `已选择 ${ids.length} 个门店 · 预计 ${money(expected)}` : '未选择门店';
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
  $('#sync-enabled').checked = settings.syncEnabled !== false;
  $('#push-enabled').checked = settings.pushEnabled !== false;
  $('#sync-interval').value = settings.syncIntervalMinutes || 120;
  $('#sync-window-start').value = settings.syncWindowStart || '09:00';
  $('#sync-window-end').value = settings.syncWindowEnd || '23:00';
  const pushTimes = settings.pushTimes || [settings.pushTime || '14:00', '22:30'];
  $('#push-time-1').value = pushTimes[0] || '14:00';
  $('#push-time-2').value = pushTimes[1] || '22:30';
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
    summary.append(text(document.createElement('strong'), `${jobTitle(item)} · ${item.business_date}`), text(document.createElement('span'), `${jobStatus(item)} · ${formatDateTime(item.finished_at || item.started_at)}`));
    const actions = document.createElement('div'); actions.className = 'job-actions';
    const details = button('详情', 'text-button'); details.addEventListener('click', () => showJobDetails(item)); actions.append(details);
    if (['failed', 'partial'].includes(item.status)) {
      const retry = button('重试', 'text-button', true);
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
  const expectedRows = synced.filter((platform) => platform.performance.expected_income !== null && platform.performance.expected_income !== undefined);
  const expectedTotal = expectedRows.reduce((sum, platform) => sum + Number(platform.performance.expected_income), 0);
  const latest = synced.map((platform) => platform.performance.queried_at).filter(Boolean).sort().at(-1);
  $('#overview-date').textContent = model.date;
  $('#date-context').textContent = model.date === today() ? '今日数据' : formatDateLabel(model.date);
  $('#overview-total').textContent = expectedRows.length ? `预计 ${money(expectedTotal)}` : '预计 --';
  $('#overview-detail').textContent = `${shops.length} 个门店 · ${synced.length}/${all.length} 个平台已同步`;
  $('#overview-status').textContent = synced.length === all.length && all.length
    ? `数据已齐全 · 最近更新 ${formatDateTime(latest)}`
    : synced.length ? `仍有 ${all.length - synced.length} 个平台未同步` : '当前日期尚未同步，金额不会按零统计';
  const missing = all.filter((platform) => !hasPerformance(platform));
  $('#sync-missing').hidden = missing.length === 0;
  $('#sync-missing').onclick = () => syncPlatforms(missing, $('#sync-missing'));
  const list = $('#overview-shops'); list.replaceChildren();
  if (!shops.length) { list.append(text(document.createElement('p'), '暂无门店汇总')); return; }
  shops.forEach((shop) => {
    const shopSynced = shop.platforms.filter(hasPerformance);
    const shopExpectedRows = shopSynced.filter((platform) => platform.performance.expected_income !== null && platform.performance.expected_income !== undefined);
    const shopExpected = shopExpectedRows.reduce((sum, platform) => sum + Number(platform.performance.expected_income), 0);
    const item = document.createElement('button'); item.type = 'button'; item.className = 'overview-shop';
    item.addEventListener('click', () => { expandedShopIds.add(shop.id); setView('shops'); render(); });
    const heading = document.createElement('div'); heading.className = 'overview-shop-heading';
    heading.append(text(document.createElement('strong'), shop.name), text(document.createElement('small'), `${shopSynced.length}/${shop.platforms.length} 个平台已同步`));
    const expected = document.createElement('strong'); expected.className = 'overview-shop-income'; expected.textContent = shopExpectedRows.length ? `¥${shopExpected.toFixed(2)}` : '待同步';
    const metrics = document.createElement('div'); metrics.className = 'overview-shop-metrics';
    const pending = shopSynced.reduce((sum, platform) => sum + Number(platform.performance.pending_income || 0), 0);
    const orders = shopSynced.reduce((sum, platform) => sum + Number(platform.performance.record_count || 0), 0);
    metrics.append(text(document.createElement('span'), `待结算 ¥${pending.toFixed(2)}`), text(document.createElement('span'), `有效订单 ${orders} 单`));
    item.append(heading, expected, metrics); list.append(item);
  });
}

function historyValue(record, key) {
  if (key === 'business_date' || key === 'queried_at') return record[key] || '';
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
  const expected = records.filter((record) => record.expected_income !== null && record.expected_income !== undefined);
  const pending = records.filter((record) => record.pending_income !== null && record.pending_income !== undefined);
  const orders = records.filter((record) => record.order_count_available !== 0 && record.record_count !== null && record.record_count !== undefined);
  const expectedTotal = expected.reduce((sum, record) => sum + Number(record.expected_income), 0);
  const pendingTotal = pending.reduce((sum, record) => sum + Number(record.pending_income), 0);
  const orderTotal = orders.reduce((sum, record) => sum + Number(record.record_count), 0);
  const average = expected.length && orderTotal ? `¥${(expectedTotal / orderTotal).toFixed(2)}` : '—';
  return `已加载 ${platformCount} 个平台，共 ${records.length} 条记录。区间汇总：预计收入 ${expected.length ? `¥${expectedTotal.toFixed(2)}` : '—'} ｜ 财务待结算 ${pending.length ? `¥${pendingTotal.toFixed(2)}` : '—'} ｜ 有效订单 ${orders.length ? `${orderTotal} 单` : '—'} ｜ 客单价 ${average}`;
}

function historyCell(label, value, className = '') {
  const cell = document.createElement('td');
  cell.dataset.label = label;
  if (className) cell.className = className;
  cell.append(text(document.createElement('span'), value));
  return cell;
}

function historySource(record) {
  try { return JSON.parse(record.payload_json || '{}').metricSource || '平台接口'; }
  catch { return '平台接口'; }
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
      historyCell('财务待结算', historyMetric(record.pending_income), 'history-pending'),
      historyCell('有效订单', record.order_count_available === 0 ? '—' : historyMetric(record.record_count, { currency: false }), 'history-orders'),
      historyCell('客单价', historyMetric(record.average_order_value), 'history-average'),
      historyCell('最近同步', formatDateTime(record.queried_at), 'history-queried'),
    );
    const detail = document.createElement('tr'); detail.className = 'history-detail-row'; detail.hidden = true;
    const detailCell = document.createElement('td'); detailCell.colSpan = columns.length;
    detailCell.textContent = `数据来源：${historySource(record)} · 最近同步：${formatDateTime(record.queried_at)}`;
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
  const platformIndex = new Map((model.shops || []).flatMap((shop) => shop.platforms.map((platform) => [platform.id, { shop, platform }])));
  const targetIds = selectedHistoryPlatforms().map((platform) => platform.id);
  const startDate = $('#history-start').value; const endDate = $('#history-end').value;
  const filtered = new Map([...histories.entries()].map(([platformId, records]) => [platformId, records.filter((record) => (!startDate || record.business_date >= startDate) && (!endDate || record.business_date <= endDate))]));
  const visibleRecords = [...filtered.entries()].filter(([platformId]) => targetIds.includes(platformId)).flatMap(([, records]) => records);
  $('#history-summary').textContent = histories.size ? historySummary(visibleRecords, targetIds.length) : '选择门店和平台后加载已保存记录。';
  if (!histories.size) { list.append(text(document.createElement('p'), '暂无已加载的历史记录')); return; }
  filtered.forEach((records, platformId) => {
    const item = platformIndex.get(platformId); if (!item || !targetIds.includes(platformId)) return;
    const group = document.createElement('section'); group.className = 'history-group';
    group.append(text(document.createElement('h3'), `${item.shop.name} · ${item.platform.name}`));
    if (records.length) group.append(historyTable(records));
    else group.append(text(Object.assign(document.createElement('p'), { className: 'section-hint' }), '该日期范围暂无已保存记录。'));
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
  const targets = selectedHistoryPlatforms();
  if (!targets.length) return showNotice('请先选择至少一个平台', true);
  try {
    const records = await Promise.all(targets.map(async (platform) => [platform.id, await request(`/api/platforms/${platform.id}/performances`)]));
    histories = new Map(records);
    renderHistory();
  } catch (error) { showNotice(error.message, true); }
}

async function syncPlatforms(platforms, trigger, { startDate, endDate } = {}) {
  if (!requireOnline()) return;
  if (!platforms.length) return showNotice('没有可同步的平台', true);
  const date = $('#date').value;
  const failures = [];
  let successCount = 0;
  setBusy(trigger, true, `同步 0/${platforms.length}`);
  for (let index = 0; index < platforms.length; index += 1) {
    const platform = platforms[index];
    trigger.textContent = `同步 ${index + 1}/${platforms.length}`;
    try {
      if (startDate && endDate) await request(`/api/platforms/${platform.id}/query-range`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ startDate, endDate }) });
      else await request(`/api/platforms/${platform.id}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ date }) });
      platformErrors.delete(platform.id);
      successCount += 1;
    } catch (error) {
      const message = error.message || '同步失败';
      failures.push(`${platform.name}：${message}`);
      platformErrors.set(platform.id, message);
    }
  }
  try {
    await load();
    if (activeView === 'history') await loadHistoryRecords();
    lastOperation = {
      title: startDate ? '历史同步结果' : '当日同步结果',
      message: `${successCount}/${platforms.length} 个平台已完成${startDate ? ` · ${startDate} 至 ${endDate}` : ` · ${date}`}`,
      failures,
    };
    renderOperationReport();
    showNotice(failures.length ? `已同步 ${successCount}/${platforms.length} 个平台，${failures[0]}` : `已同步 ${successCount} 个平台。`, failures.length > 0);
  } catch (error) { showNotice(error.message, true); }
  finally { setBusy(trigger, false); }
}

async function pushWithConfirmation(trigger, title, message, path, body) {
  if (!requireOnline()) return;
  const confirmation = await confirmPushAction(title, message);
  if (!confirmation.confirmed) return;
  action(trigger, () => request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, refresh: confirmation.refresh }) }), confirmation.refresh ? '数据已刷新并推送。' : '已按已同步数据推送。');
}

function openPlatformHistory(platform) {
  historyShopFilter = String(platform.shop_id);
  historyPlatformFilter = String(platform.id);
  setView('history');
  populateHistoryFilters();
  loadHistoryRecords();
}

function platformNode(platform) {
  const row = document.createElement('article'); row.className = 'platform';
  const head = document.createElement('div'); head.className = 'platform-head';
  const title = document.createElement('div'); title.className = 'platform-title';
  const idLine = document.createElement('small'); idLine.className = 'platform-id-line';
  idLine.append(document.createTextNode(`${platform.platformName} · 店铺 ID ${platform.detectedShopId || '登录后自动识别'} `));
  const loginLabel = platform.authorizationStatus === 'ok' ? '已登录'
    : platform.authorizationStatus === 'saved' ? '待平台验证'
      : platform.authorizationStatus === 'expired' ? '登录已过期' : '待验证';
  const loginBadge = text(document.createElement('span'), loginLabel);
  loginBadge.className = `platform-login-badge ${platform.authorizationStatus || 'checking'}`;
  loginBadge.title = platform.authorizationMessage || (platform.authorizationCheckedAt ? `最近检查：${formatDateTime(platform.authorizationCheckedAt)}` : '等待自动检查');
  idLine.append(loginBadge);
  title.append(text(document.createElement('strong'), platform.name), idLine);
  const amount = document.createElement('div'); amount.className = 'platform-value';
  const primary = platform.performance?.expected_income ?? platform.performance?.pending_income;
  amount.append(document.createTextNode(metricMoney(primary, '待同步')), text(document.createElement('small'), hasPerformance(platform) ? ` · ${formatDateTime(platform.performance.queried_at)}` : ''));
  head.append(title, amount); row.append(head);
  if (platform.performance) {
    const metrics = document.createElement('dl'); metrics.className = 'platform-metrics';
    const items = [
      ['有效订单', platform.performance.order_count_available === 0 || platform.performance.record_count === null || platform.performance.record_count === undefined ? '暂未提供' : `${platform.performance.record_count} 单`],
      ['客单价', metricMoney(platform.performance.average_order_value)],
      ['今日预计收入', metricMoney(platform.performance.expected_income)],
      ['财务待结算', metricMoney(platform.performance.pending_income)],
    ];
    items.forEach(([label, value]) => { const item = document.createElement('div'); item.append(text(document.createElement('dt'), label), text(document.createElement('dd'), value)); metrics.append(item); });
    row.append(metrics);
  }
  if (platformErrors.has(platform.id)) row.append(text(Object.assign(document.createElement('p'), { className: 'platform-error' }), platformErrors.get(platform.id)));
  const actions = document.createElement('div'); actions.className = 'platform-actions';
  if (platform.authorizationStatus !== 'ok') {
    const login = button(platform.authorizationStatus === 'expired' ? '重新登录' : '登录');
    login.addEventListener('click', () => action(login, async () => { await request(`/api/platforms/${platform.id}/login`, { method: 'POST' }); openRemoteLogin(platform); }, '登录窗口已打开。'));
    actions.append(login);
  }
  const sync = button('同步', 'primary-action', true); sync.addEventListener('click', () => syncPlatforms([platform], sync)); actions.append(sync);
  const more = document.createElement('details'); more.className = 'platform-menu';
  more.addEventListener('toggle', () => {
    if (!more.open) return;
    document.querySelectorAll('.platform-menu[open]').forEach((item) => { if (item !== more) item.open = false; });
  });
  const moreSummary = text(document.createElement('summary'), '更多');
  const menu = document.createElement('div'); menu.className = 'platform-menu-items';
  const push = button('推送', 'push', true); push.addEventListener('click', () => pushWithConfirmation(push, '确认推送平台业绩', `${platform.name} 将发送 ${formatDateLabel($('#date').value)} 的业绩通知。`, `/api/platforms/${platform.id}/push`, { date: $('#date').value }));
  const history = button('查看历史'); history.addEventListener('click', () => openPlatformHistory(platform));
  const check = button('立即检查登录'); check.addEventListener('click', () => action(check, async () => { const result = await request(`/api/platforms/${platform.id}/login/check`, { method: 'POST' }); if (!result.ok) throw new Error(result.error || '登录状态已失效'); }, '登录状态正常。'));
  const renameForm = document.createElement('form'); renameForm.className = 'inline-rename'; const rename = document.createElement('input'); rename.value = platform.name; rename.maxLength = 40; const saveName = button('保存名称'); renameForm.append(rename, saveName); renameForm.addEventListener('submit', (event) => { event.preventDefault(); action(saveName, () => request(`/api/platforms/${platform.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: rename.value }) }), '平台名称已更新。'); });
  const remove = button('删除平台', 'alert'); remove.addEventListener('click', async () => { if (await confirmAction('删除平台', `将删除“${platform.name}”的登录授权和全部业绩记录，此操作不可恢复。`)) action(remove, () => request(`/api/platforms/${platform.id}`, { method: 'DELETE' }), '平台已删除。'); });
  menu.append(push, check, history, renameForm, remove); more.append(moreSummary, menu); actions.append(more); row.append(actions);
  return row;
}

function shopNode(shop) {
  const card = document.createElement('details'); card.className = 'shop'; card.open = expandedShopIds.has(shop.id);
  card.addEventListener('toggle', () => { if (card.open) expandedShopIds.add(shop.id); else expandedShopIds.delete(shop.id); });
  const header = document.createElement('summary'); header.className = 'shop-header';
  const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = shop.id; checkbox.className = 'shop-check'; checkbox.checked = selectedShopIds.has(shop.id);
  checkbox.addEventListener('click', (event) => event.stopPropagation()); checkbox.addEventListener('change', () => { if (checkbox.checked) selectedShopIds.add(shop.id); else selectedShopIds.delete(shop.id); renderSelection(); });
  const name = document.createElement('div'); name.className = 'shop-name'; name.append(text(document.createElement('h2'), shop.name), text(document.createElement('p'), `${shop.platforms.filter(hasPerformance).length}/${shop.platforms.length} 个平台已同步 · ${model.date}`));
  const synced = shop.platforms.filter(hasPerformance); const expected = synced.reduce((sum, platform) => sum + Number(platform.performance.expected_income || 0), 0); const pending = synced.reduce((sum, platform) => sum + Number(platform.performance.pending_income || 0), 0);
  const total = document.createElement('div'); total.className = 'total'; total.append(text(document.createElement('b'), synced.length ? `预计 ${money(expected)}` : '待同步'), text(document.createElement('span'), synced.length ? `待结算 ${money(pending)}` : '展开后可同步'));
  header.append(checkbox, name, total); card.append(header);
  const content = document.createElement('div'); content.className = 'shop-content';
  const actions = document.createElement('div'); actions.className = 'shop-actions';
  const sync = button('同步门店', 'primary-action', true); sync.addEventListener('click', () => syncPlatforms(shop.platforms, sync));
  const push = button('推送', 'push', true); push.addEventListener('click', () => pushWithConfirmation(push, '确认推送门店汇总', `${shop.name} 的 ${shop.platforms.length} 个平台将发送 ${formatDateLabel($('#date').value)} 的业绩通知。`, `/api/shops/${shop.id}/push`, { date: $('#date').value }));
  const remove = button('删除门店', 'alert'); remove.addEventListener('click', async () => { if (await confirmAction('删除门店', `将删除“${shop.name}”下的平台、授权和全部业绩记录，此操作不可恢复。`)) action(remove, () => request(`/api/shops/${shop.id}`, { method: 'DELETE' }), '门店已删除。'); }); actions.append(sync, push, remove); content.append(actions);
  shop.platforms.forEach((platform) => content.append(platformNode(platform)));
  const form = document.createElement('form'); form.className = 'platform-form';
  const type = document.createElement('select'); Object.entries(model.platformTypes).forEach(([value, item]) => { const option = document.createElement('option'); option.value = value; option.textContent = item.name; type.append(option); });
  const platformName = document.createElement('input'); platformName.className = 'platform-name'; platformName.required = true; platformName.placeholder = '平台名称，例如：淘宝闪购主店';
  const add = button('添加平台'); form.append(type, platformName, add); form.addEventListener('submit', (event) => { event.preventDefault(); action(add, () => request(`/api/shops/${shop.id}/platforms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: type.value, name: platformName.value }) }), '平台已添加。'); }); content.append(form); card.append(content);
  return card;
}

function render() {
  const list = $('#shop-list'); list.replaceChildren();
  if (!model.shops.length) list.append($('#empty-template').content.cloneNode(true));
  else {
    if (!expandedShopIds.size) expandedShopIds.add(model.shops[0].id);
    model.shops.forEach((shop) => list.append(shopNode(shop)));
  }
  populateHistoryFilters(); populateReviewPlatforms(); renderSelection(); renderStatus(); renderOverview(); renderHistory();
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
$('#shop-form').addEventListener('submit', (event) => { event.preventDefault(); const add = $('button', event.currentTarget); action(add, () => request('/api/shops', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: $('#shop-name').value }) }), '店铺已创建。').then(() => { $('#shop-name').value = ''; }); });
$('#select-all-shops').addEventListener('click', () => {
  const shops = model?.shops || [];
  if (selectedShopIds.size === shops.length) selectedShopIds.clear(); else shops.forEach((shop) => selectedShopIds.add(shop.id));
  renderSelection();
});
$('#sync-selected').addEventListener('click', (event) => syncPlatforms((model?.shops || []).filter((shop) => selectedShopIds.has(shop.id)).flatMap((shop) => shop.platforms), event.currentTarget));
$('#sync-all').addEventListener('click', (event) => syncPlatforms(allPlatforms(), event.currentTarget));
$('#push-selected').addEventListener('click', (event) => { const shopIds = checkedShopIds(); if (!shopIds.length) return showNotice('请先选择店铺', true); pushWithConfirmation(event.currentTarget, '确认推送所选门店', `将发送 ${shopIds.length} 个门店的 ${formatDateLabel($('#date').value)} 业绩通知。`, '/api/push/shops', { shopIds, date: $('#date').value }); });
$('#push-all').addEventListener('click', (event) => { const shopIds = (model?.shops || []).map((shop) => shop.id); if (!shopIds.length) return showNotice('暂无可推送门店', true); pushWithConfirmation(event.currentTarget, '确认推送全部门店', `将发送 ${shopIds.length} 个门店的 ${formatDateLabel($('#date').value)} 业绩通知。`, '/api/push/shops', { shopIds, date: $('#date').value }); });
$('#history-shop').addEventListener('change', (event) => { historyShopFilter = event.target.value; historyPlatformFilter = 'all'; populateHistoryFilters(); renderHistory(); });
$('#history-platform').addEventListener('change', (event) => { historyPlatformFilter = event.target.value; renderHistory(); });
$('#history-load').addEventListener('click', (event) => { setBusy(event.currentTarget, true); loadHistoryRecords().finally(() => setBusy(event.currentTarget, false)); });
$('#review-platform').addEventListener('change', () => loadReviews().catch((error) => showNotice(error.message, true)));
$('#review-sync').addEventListener('click', async (event) => {
  if (!requireOnline()) return;
  const platformId = $('#review-platform').value;
  if (!platformId) return showNotice('请先添加淘宝闪购平台', true);
  const startDate = $('#review-start').value || monthStart(); const endDate = $('#review-end').value || today();
  if (startDate > endDate) return showNotice('开始日期不能晚于结束日期', true);
  setBusy(event.currentTarget, true, '同步中...'); showNotice();
  try {
    const result = await request(`/api/platforms/${platformId}/reviews/sync`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ startDate, endDate }) });
    await loadReviews();
    const statuses = Object.entries(result.statusCounts || {}).map(([key, value]) => `${reviewStatusLabel(key)} ${value}`).join('，');
    showNotice(`评价同步完成：抓取 ${result.fetched} 条，低星 ${result.matched} 条，新保存 ${result.created} 条${statuses ? `；${statuses}` : ''}`);
  } catch (error) { showNotice(error.message, true); }
  finally { setBusy(event.currentTarget, false); }
});
$('#history-sync').addEventListener('click', (event) => {
  const platforms = selectedHistoryPlatforms();
  if (!$('#history-start').value || !$('#history-end').value) return showNotice('请选择历史日期范围', true);
  if ($('#history-start').value > $('#history-end').value) return showNotice('开始日期不能晚于结束日期', true);
  syncPlatforms(platforms, event.currentTarget, { startDate: $('#history-start').value, endDate: $('#history-end').value });
});
$('#dingtalk-form').addEventListener('submit', (event) => { event.preventDefault(); const save = $('button', event.currentTarget); action(save, () => request('/api/settings/dingtalk', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: $('#webhook-token').value, secret: $('#webhook-secret').value }) }), '钉钉配置已保存。').then(() => { $('#webhook-token').value = ''; $('#webhook-secret').value = ''; }); });
$('#dingtalk-test').addEventListener('click', async (event) => {
  if (!await confirmAction('发送测试通知', '将向当前已配置的钉钉机器人发送一条测试消息。')) return;
  action(event.currentTarget, () => request('/api/settings/dingtalk/test', { method: 'POST' }), '测试通知已发送。');
});
$('#schedule-form').addEventListener('submit', (event) => { event.preventDefault(); const save = $('button', event.currentTarget); action(save, () => request('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ syncEnabled: $('#sync-enabled').checked, pushEnabled: $('#push-enabled').checked, syncIntervalMinutes: Number($('#sync-interval').value), syncWindowStart: $('#sync-window-start').value, syncWindowEnd: $('#sync-window-end').value, pushTimes: [$('#push-time-1').value, $('#push-time-2').value] }) }), '定时设置已保存。'); });
$('#sync-enabled').addEventListener('change', () => { const enabled = $('#sync-enabled').checked; $('#sync-interval').disabled = !enabled; $('#sync-window-start').disabled = !enabled; $('#sync-window-end').disabled = !enabled; });
$('#push-enabled').addEventListener('change', () => { $('#push-time-1').disabled = !$('#push-enabled').checked; $('#push-time-2').disabled = !$('#push-enabled').checked; });
$('#remote-close').addEventListener('click', closeRemoteLogin);
$('#remote-reconnect').addEventListener('click', reconnectRemoteLogin);
$('#remote-fullscreen').addEventListener('click', () => fullscreenRemoteLogin().catch(() => showNotice('当前浏览器不支持全屏', true)));
$('#logout').addEventListener('click', async () => { await request('/api/auth/logout', { method: 'POST' }); showAuth(); });
$('#remote-screen').addEventListener('click', (event) => {
  if (!remoteLogin?.metrics) return;
  const rect = event.currentTarget.getBoundingClientRect();
  remoteAction({ type: 'click', x: (event.clientX - rect.left) * remoteLogin.metrics.width / rect.width, y: (event.clientY - rect.top) * remoteLogin.metrics.height / rect.height });
});
$('#remote-type-form').addEventListener('submit', (event) => {
  event.preventDefault(); const input = $('#remote-text'); if (!input.value) return;
  remoteAction({ type: 'type', text: input.value }); input.value = '';
});
document.querySelectorAll('[data-remote-key]').forEach((item) => item.addEventListener('click', () => remoteAction({ type: 'key', key: item.dataset.remoteKey })));
$('#remote-screen').addEventListener('wheel', (event) => { event.preventDefault(); remoteAction({ type: 'scroll', deltaY: event.deltaY }); }, { passive: false });
window.addEventListener('offline', () => { applyNetworkState(); showNotice('网络已断开，同步和推送已暂停。', true); });
window.addEventListener('online', () => { applyNetworkState(); showNotice('网络已恢复。'); });
(async () => {
  try {
    const status = await request('/api/auth/status');
    if (!status.authenticated) return showAuth();
    showApp(status.user);
    try { await load(); applyNetworkState(); startAuthorizationMonitor(); } catch (error) { applyNetworkState(); showNotice(error.message, true); }
  } catch { showAuth(); }
})();
