# 店务通

[![CI](https://github.com/AriesOxO/dianwutong/actions/workflows/ci.yml/badge.svg)](https://github.com/AriesOxO/dianwutong/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![最新版本](https://img.shields.io/github/v/release/AriesOxO/dianwutong)](https://github.com/AriesOxO/dianwutong/releases/latest)

面向网页版外卖商家平台的移动优先管理服务。提供多平台业绩统计、历史查询、自动同步、钉钉通知与淘宝闪购低星评价只读同步；数据保存于 SQLite。

本项目按 [MIT 许可证](LICENSE) 开源，欢迎通过 [贡献指南](.github/CONTRIBUTING.md) 参与。普通问题使用 [Issue 模板](https://github.com/AriesOxO/dianwutong/issues/new/choose)，安全漏洞使用 [私密报告入口](.github/SECURITY.md)。

## 功能

- 通过管理员账号登录；当前不开放公开注册。
- 每个用户独立管理多个门店；每个门店可添加多个平台账号，同一平台可添加多个独立平台店铺。
- 每个平台使用服务端独立浏览器会话登录并读取授权，登录画面通过看板远程操作，支持手机访问；容器内的远程桌面按平台与应用登录会话隔离。
- 当天经营概况与财务待结算分别保存，结果按“平台实例 + 营业日期”更新；历史接口缺失的指标不会抹去已有有效快照，未提供指标与真实零值分开展示。
- 可选择日期区间补录历史业绩，分批加载已保存记录和全区间汇总；淘宝读取待结算数据，美团读取对账账单中的每日金额，京东读取月度账单。
- 京东秒送当天读取“预计收入”，历史数据读取财务统计页的“每日金额对比”；月度账单未覆盖的最新日期保留当天预计收入。
- 推送单个平台、单店铺全部平台、或手动选择多个店铺的汇总业绩。
- 默认每天 09:00 至 23:00 每 2 小时同步当天业绩，14:00 和 22:30 刷新数据后推送；窗口、间隔、时刻和开关可按用户调整。
- 到期任务持久化保存；错过的同步时段合并补偿，已完成任务不会重复执行，失败任务可在看板查看和重试。
- 看板会自动检查平台登录态，失效平台会在页面和自动推送中明确列出。
- 淘宝闪购 1–4 星评价可按日期同步和查看，保留平台评价与申诉状态；当前不生成申诉草稿、不提交申诉。
- 通知使用钉钉机器人 Token，可配置 SEC 加签密钥。

## 部署方式

| 方式 | 适用场景 | 环境要求 | 平台登录方式 |
| --- | --- | --- | --- |
| 本地部署 | 个人电脑使用、开发调试 | Node.js 22.14+、npm 10+、Chromium | 看板中的浏览器截图与远程操作 |
| Docker 部署 | 服务器长期运行、多人使用 | Docker Engine 或 Docker Desktop、Compose 2.24.4+ | 看板中的独立 noVNC 桌面 |

完整的环境配置、HTTPS 代理、日常维护、备份恢复与排错步骤见 [部署指南](docs/development/deployment.md)。

## 本地部署

推荐使用 Node.js 24 LTS；Windows、macOS 或带图形桌面的 Linux 均可运行。先安装 Git、Node.js，确认 `node --version` 和 `npm --version` 满足上述要求，再执行：

```bash
git clone https://github.com/AriesOxO/dianwutong.git
cd dianwutong
npm ci
```

首次创建 `.env`。Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

Linux/macOS：

```bash
cp .env.example .env
```

生成随机加密密钥，将输出填入 `.env` 的 `APP_ENCRYPTION_KEY`，并设置 `ADMIN_USERNAME`、`ADMIN_PASSWORD`；密码至少 8 个字符，建议使用密码管理器生成。仅在首次配置时复制文件，升级保留已有 `.env` 和密钥。

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Windows/macOS 安装浏览器并启动：

```bash
npx playwright install chromium
npm start
```

Linux 首次安装还需补齐浏览器系统依赖：

```bash
npx playwright install --with-deps chromium
npm start
```

访问 `http://localhost:3000`，使用配置的管理员账号登录。无图形桌面的 Linux 服务器推荐采用下方 Docker 方案。本地改端口在 `.env` 设置 `PORT=3100`，随后访问 `http://localhost:3100`；`HOST_PORT` 只用于 Docker 端口映射。

服务在当前终端运行，按 `Ctrl+C` 停止；自动同步和推送需要服务持续运行。开发时执行 `npm run dev` 自动重启服务；前端直接提供静态文件，无独立构建步骤。

自动化验证执行 `npm test`，覆盖数据、接口、调度和浏览器交互，使用隔离服务与合成数据。测试范围及人工验收见 [回归验证说明](docs/testing/regression.md)。

GitHub Actions 自动执行 Node.js 22/24 回归、完整 Git 历史密钥扫描、容器构建及隔离桌面基础检查。CI 使用合成凭据和本机测试页面，不访问真实商家账号或发送通知。

## 界面预览

下图来自本地运行的实际页面。门店、金额和授权状态均为合成演示数据，不代表真实商家账号或平台接入结果。

![桌面经营概览](docs/assets/screenshots/desktop-overview.png)

<details>
<summary>手机门店、历史记录与定时配置</summary>

<img src="docs/assets/screenshots/mobile-shops.png" alt="手机门店管理，使用合成演示数据" width="390" />

![历史记录](docs/assets/screenshots/desktop-history.png)

![定时配置](docs/assets/screenshots/desktop-settings.png)

</details>

## Docker 部署

安装 Docker Engine 或 Docker Desktop，并确认 Docker 引擎已经运行；Windows/macOS 的 Docker Desktop 使用 Linux 容器。Docker 方案无需在宿主机安装 Node.js、npm 或 Chromium。获取源码并按上方方法创建 `.env`，填写管理员账号和稳定的加密密钥；没有 Node.js 时的密钥生成方式见 [配置说明](docs/development/deployment.md#配置环境变量)。

### 本机 HTTP 访问

在仓库根目录创建 `compose.local.yml`，内容如下。它将端口限制在宿主机本地，并为 HTTP 访问关闭安全 Cookie：

```yaml
services:
  dianwutong:
    ports: !override
      - "127.0.0.1:${HOST_PORT:-3000}:3000"
    environment:
      COOKIE_SECURE: "false"
    shm_size: "512m"
```

```bash
docker compose -f docker-compose.yml -f compose.local.yml config --quiet
docker compose -f docker-compose.yml -f compose.local.yml up -d --build
docker compose -f docker-compose.yml -f compose.local.yml ps
docker compose -f docker-compose.yml -f compose.local.yml logs --tail=100 dianwutong
```

访问 `http://localhost:3000`。如需改用 `3100`，在 `.env` 设置 `HOST_PORT=3100` 后重新执行 `up -d`。后续维护继续使用相同的两个 `-f` 参数。

### 服务器 HTTPS 访问

在 `.env` 设置 `APP_ORIGIN=https://你的域名`，配置 HTTPS 反向代理并透传 WebSocket Upgrade。按 [服务器部署步骤](docs/development/deployment.md#服务器-https-部署) 创建 `compose.production.yml` 后执行：

```bash
docker compose -f docker-compose.yml -f compose.production.yml config --quiet
docker compose -f docker-compose.yml -f compose.production.yml up -d --build
```

通过配置的 HTTPS 域名访问。容器默认设置 `NODE_ENV=production`，会话 Cookie 默认带 `Secure`；直接通过服务器 IP 的 HTTP 地址访问可能无法保持登录。`COOKIE_SECURE` 不在现有 Compose 的环境映射中，仅写入 `.env` 不会传入容器，本机 HTTP 方案使用覆盖文件显式设置它。

容器包含 Chromium、Xvfb、x11vnc 和 noVNC。点击平台“登录”后，服务创建独立桌面，看板嵌入受当前用户和应用登录会话保护的浏览器；完成登录后自动读取授权并回收窗口。手机浏览器自身的 Cookie 不参与平台授权。

- 应用只映射主服务端口，默认 TCP `3000`，可通过 `HOST_PORT` 调整；用户通过 HTTPS 反向代理访问，代理需支持 WebSocket Upgrade，无需开放 VNC 端口。
- 生产环境会话 Cookie 默认带 `Secure`，应通过 HTTPS 登录。反向代理保留客户端 `Host`；需要固定可信来源时，在 `.env` 设置 `APP_ORIGIN` 为实际 HTTPS 域名。
- 仓库下的 `data/` 绑定挂载到容器 `/app/data`，保存 SQLite 数据和加密的浏览器 Storage State；使用自动生成密钥时还包含 `.settings-key`。显式配置的 `APP_ENCRYPTION_KEY` 位于 `.env`，备份时一并保存，变更后旧登录态无法解密。
- 默认最多同时创建 4 个远程桌面；登录窗口空闲 10 分钟或存活超过 30 分钟后回收。关闭窗口、退出应用、删除平台及服务停止也会释放关联资源。
- 通过 `REMOTE_DESKTOP_MAX_SESSIONS`、`REMOTE_DESKTOP_IDLE_MS` 和 `REMOTE_DESKTOP_MAX_LIFETIME_MS` 调整资源上限与租期；空闲时限默认 `600000` 毫秒，最长时限默认 `1800000` 毫秒。
- 二维码登录不能用同一部手机扫描其正在显示的 noVNC 画面；使用账号密码、短信验证码或另一台设备扫码。

## 首次使用

使用本地地址或部署的 HTTPS 域名访问服务，以 `ADMIN_USERNAME`、`ADMIN_PASSWORD` 登录后按顺序操作。管理员只在数据库没有用户时创建，之后修改 `.env` 的账号或密码不会重置已有用户。

1. 新建店铺。
2. 在店铺下添加“淘宝闪购”、“美团外卖”或“京东秒送”平台，平台店铺 ID 会在登录后自动识别。
3. 点击平台的“登录”，在手机或 PC 看板中的远程登录窗口完成账号、密码或验证码登录；登录成功后会自动读取授权并关闭窗口。
4. 店铺 ID 后会显示登录状态，绿色表示已登录，红色表示登录已过期；服务会自动定期检查，无需手动检查。
5. 按日期点击“同步”，业绩保存到 SQLite；在“历史”选择门店、平台和日期范围，可加载记录或补录历史，结果区会列出未完成项。
6. 在“设置”保存钉钉机器人 Webhook 的 `access_token`，按需推送平台、门店或多门店汇总，并设置自动同步窗口、间隔和推送时刻。
7. 在“差评申诉”查看或同步淘宝低星评价；此入口当前只读，不会提交平台申诉。

## 数据与凭据

- 默认数据库：`data/flash-sale.sqlite`，可用 `DATABASE_FILE` 覆盖。
- 登录 Cookie 与站点存储状态按平台使用 AES-256-GCM 加密保存至 SQLite，服务重启后会自动恢复；授权过期或平台风控时仍需重新登录。
- 页面填写的钉钉 Token 和可选的 `SEC` 加签密钥都会加密后按用户保存到 SQLite；服务会自动把 `timestamp` 和 HMAC-SHA256 签名追加到调用地址。设置 `APP_ENCRYPTION_KEY` 时使用该配置，未显式配置时自动生成密钥并保存于本机未跟踪的 `data/.settings-key`。生产环境建议显式保存稳定密钥；如需统一覆盖页面配置，可使用 `DINGTALK_WEBHOOK_TOKEN`、`DINGTALK_WEBHOOK_SECRET` 环境变量。
- 升级时自动执行幂等数据库迁移；迁移可能调整门店唯一约束和任务字段。升级前停止服务并备份 `data/` 与加密密钥；需要回退时，使用与目标版本匹配的备份，不能仅回退代码就假定数据自动恢复。
- 不提交 `.env`、数据库、Cookie、机器人 Token、真实商家信息或带凭据的截图。
- 新用户不会继承旧版全局机器人配置；旧配置仅迁移到原用户。环境变量机器人配置属于管理员显式设置的共用覆盖，设置页会标明来源。

## 版本管理

- 当前应用版本以 `package.json` 的 `version` 为准，登录后的“设置”页会显示当前版本和最近变更。
- `version.json` 保存用于应用展示的版本历史；`CHANGELOG.md` 保存完整变更记录。
- 每次发布必须同步更新以上三个文件，并创建与版本号一致的 Git 标签，例如 `v0.2.0`。
- 需要回溯时，先备份 `data/`，再基于对应标签重新构建镜像；授权和 SQLite 数据都位于 `data/`，不会随代码标签回退而自动丢失。

## 扩展平台

新增平台时，在 `server.mjs` 的 `platformTypes` 和 `adapters` 注册类型及查询函数。返回明确的指标可用性、营业日期和数据来源，避免将接口缺失字段转换为零。美团当前财务金额来自对账首页的 `settleBillList`；京东历史在官方月度账单页面触发请求，以保留动态 `h5st` 签名。

模块划分、历史接口兼容和任务恢复见 [优化架构](docs/design/optimization-architecture.md)，完整文档见 [项目文档索引](docs/README.md)。

## 部署限制

本机开发默认使用浏览器截图交互作为兼容模式；Docker 部署自动启用受主服务会话保护的 noVNC。公网部署前仍必须使用 HTTPS 反向代理，并确保 WebSocket Upgrade 可以透传。

自动化测试中的平台响应为模拟数据，不能代替真实商家登录、风控、账单金额及钉钉送达验收。京东当天“财务待结算”暂取首页预计收入，页面和通知需按数据来源理解；更精确的财务口径仍需真实账单验证。

## 参与与许可证

- [贡献指南](.github/CONTRIBUTING.md)：开发环境、测试、提交和 PR 要求。
- [社区行为规范](.github/CODE_OF_CONDUCT.md)：讨论与协作方式。
- [安全策略](.github/SECURITY.md)：支持版本及私密漏洞报告。
- [第三方软件声明](THIRD_PARTY_NOTICES.md)：依赖与容器组件的原许可证和版权通知。

`package.json` 的 `private: true` 用于防止将这项服务误发布到 npm，不影响 GitHub 仓库公开或 MIT 开源许可。源码可按 MIT 条款使用和修改，第三方组件继续遵守各自许可证。
