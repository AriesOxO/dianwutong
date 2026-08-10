---
category: development
status: active
references:
  - README.md
  - server.mjs
  - public/app.js
last_updated: 2026-08-09
---

# 当前开发进度

## 运行状态

- Docker Compose 服务已部署并运行。
- Web 服务端口：`3000`。
- noVNC 仅在容器内监听 `6080`，通过主服务的 `/vnc/*` 登录态保护代理访问，不对宿主机开放。
- 数据库：`data/flash-sale.sqlite`，生产容器路径为 `/app/data/flash-sale.sqlite`。
- 平台授权 Storage State 使用 AES-256-GCM 加密保存。
- 不在本文档保存 Cookie、Token、Webhook、SEC 或管理员密码。

## 已完成功能

- 登录、用户会话、门店与平台店铺管理。
- 一个用户多个门店，一个门店多个平台，同一平台可维护多个独立店铺。
- SQLite 业绩保存、历史查询、门店/多门店汇总。
- 钉钉 Token、SEC 加签、定时同步、定时推送；每天 14:00、22:30 推送前会强制刷新当天业绩。
- 移动端页面和 VNC 登录操作。
- noVNC 访问收敛到主服务登录会话，VNC 密码不再显示、输入或通过 URL 传递。
- 登录成功后自动读取授权；看板定时检查平台登录态，并在店铺 ID 后显示绿色/红色状态。
- 平台业绩字段：有效订单、客单价、今日预计收入、财务待结算。
- 金额解析统一兼容千分位、货币符号和负数，避免 `1,222.13` 被解析为 `1.00`。
- 淘宝闪购、美团外卖、京东秒送均已隐藏“财务实际到账”，并清理历史数据库中的对应字段值。

## 平台口径

### 淘宝闪购

- 商家首页：`/api/naposOverview/queryOverviewRealTimeData`。
- 预计收入、有效订单、营业额和客单价来自首页实时经营概况。
- 待结算来自结算接口 `TO_BE_SETTLED` 的 `settleAmount`。
- `SETTLE_SUCCESS` 实际到账已停用，不再展示或推送。

### 美团外卖

- 商家首页：`/v2/index/r/businessOverview`。
- `totalTurnover` 作为今日预计收入，`validOrderCount` 作为有效订单，营业额除以订单数计算客单价。
- 待结算使用“财务管理 -> 对账首页 -> 账单信息”的新版账单列表接口 `settleBillList`，按 `dailyBillDate` 匹配查询日期，读取 `dailyBillAmount`（接口单位为分，转换为元）。
- 对账首页无法返回当天待结算账单时直接报错，不使用其他财务页面降级数据。
- 实际到账已停用，不再展示或推送。

### 京东秒送

- 登录及查询结束后的可见页面统一为最新版首页：`https://store.jddj.com/`。
- 首页预计收入和有效订单以最新版 `https://store.jddj.com/` 的经营概览接口为准，在首页登录上下文携带当前门店 `sno` 查询；读取授权时自动识别页面显示的最新门店编号。
- 当天财务待结算暂按首页预计收入统计，后续再接入新版财务对账页的精确账单金额。
- 实际到账已停用，不再展示或推送。
- 当前历史查询仍使用已验证的月度结算接口 `dsm.o2o.settlement.store.stats.getBillOrderMonthStatsDetail`，结果写入“财务待结算”字段；后续可切换到新版财务页的 `listSettleOrderByPage`。

## 最近验证

- 淘宝当天查询：商家首页预计收入、有效订单、客单价和待结算字段正常。
- 美团当天查询：商家首页和财务待结算字段正常，实际到账为空。
- 京东当天查询：预计收入、有效订单、待结算字段正常，VNC 页面恢复为 `https://store.jddj.com/`。
- `node --check server.mjs` 和 `node --check public/app.js` 已通过。
- Docker 镜像已重新构建，容器状态为运行中。

## 下一步

1. 用真实有账单的京东账号验证新版财务对账页历史“已结算”列表字段。
2. 将京东历史查询从旧月度接口切换到新版 `listSettleOrderByPage`，并按账单日期匹配金额。
3. 补充各平台真实账单样本的自动化回归测试，重点覆盖日期、时区、空账单和页面降级场景。
