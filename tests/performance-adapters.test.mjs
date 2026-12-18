import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
function portion(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  if (first < 0 || last <= first) throw new Error('测试无法定位业绩适配器');
  return source.slice(first, last);
}
function adapters() {
  const context = vm.createContext({ platformTypes: { jd_dada: { name: '京东秒送' } } });
  vm.runInContext(portion('function jdNumericCandidates(', 'async function meituanFinanceFrame(')
    + portion('function number(', 'function dashboard(')
    + portion('function metricSummary(', 'async function pushDingTalk(')
    + portion('function performancePushRow(', 'async function checkPlatformAuthorization('), context);
  return context;
}
const overview = (income, orders) => ({ body: [
  { index_code: 'estimate_settlement_amount', value: income },
  ...(orders === undefined ? [] : [{ index_code: 'valid_ord_cnt', value: orders }]),
] });

test('京东未提供订单时保持未知，明确零订单仍保留真实零', () => {
  const context = adapters();
  const missing = context.jdTodayPerformance('2026-12-19', overview('100.00'));
  assert.equal(missing.recordCount, undefined);
  assert.equal(missing.averageOrderValue, undefined);
  const zero = context.jdTodayPerformance('2026-12-19', overview('0.00', 0));
  assert.equal(zero.recordCount, 0);
  assert.equal(zero.expectedIncome, '0.00');
});

test('不可识别的京东预计收入不能默认为零并继续保存', () => {
  const context = adapters();
  assert.throws(() => context.jdTodayPerformance('2026-12-19', overview('暂无数据', 10)), /数据不完整/);
  assert.equal(context.jdOverviewMetric(overview('暂无数据'), 'estimate_settlement_amount'), undefined);
});

test('京东月账单没有订单字段时不伪造零，明确零仍保留', () => {
  const context = adapters();
  const missing = context.jdPerformance('2026-12-18', {}, 'monthSettlement', { dailyPayAmount: '10.00' });
  assert.equal(missing.recordCount, undefined);
  assert.equal(missing.averageOrderValue, undefined);
  assert.equal(missing.pendingIncome, '10.00');
  const zero = context.jdPerformance('2026-12-18', {}, 'monthSettlement', { dailyPayAmount: '0.00', orderCount: 0 });
  assert.equal(zero.recordCount, 0);
  assert.equal(zero.pendingIncome, '0.00');
});

test('看板与历史预计待结算标记保留金额且不污染其他来源', () => {
  const context = adapters();
  const preview = context.performanceView({ metric_source: 'jd-home-overview', pending_income: '100.00' });
  assert.equal(preview.pending_income_estimated, true);
  assert.equal(preview.pending_income, '100.00');
  assert.equal(context.performanceView({ metric_source: 'monthSettlement', pending_income: '100.00' }).pending_income_estimated, false);
});

test('实时结果与保存记录的钉钉内容都明确预计口径，不改变金额', () => {
  const context = adapters();
  const platform = { id: 1, type: 'jd_dada', name: '京东主店', shop_name: '测试门店' };
  const current = context.performancePushRow(platform, context.jdTodayPerformance('2026-12-19', overview('100.00', 10)));
  const stored = context.performancePushRow(platform, { metric_source: 'jd-home-overview', expected_income: '100.00', pending_income: '100.00', record_count: 10, order_count_available: 1 });
  for (const row of [current, stored]) {
    assert.equal(row.pendingIncomeEstimated, true);
    assert.equal(row.pendingIncome, '100.00');
    const content = context.formatDingTalkContent('测试通知内容，不发送', [row]);
    assert.match(content, /财务待结算（预计）/);
    assert.match(content, /财务待结算（含预计值）/);
    assert.match(content, /¥100\.00/);
  }
});
