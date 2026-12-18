# Repository Guidelines

## 项目结构与模块组织

- `server.mjs`：HTTP 服务、SQLite 数据模型、平台适配器、浏览器会话和定时任务。
- `public/`：原生 HTML、CSS、JavaScript；`app.js` 管理看板，`login.js` 管理登录。
- `docker/`、`Dockerfile`、`docker-compose.yml`：容器及 noVNC 远程登录环境。
- `docs/requirements/`、`docs/development/`：需求与开发进展；`README.md` 提供运行说明。
- `data/`：运行时数据库和密钥，已忽略；当前没有独立测试目录。

## 构建、测试与开发命令

使用支持 `--env-file-if-exists` 的 Node.js，在仓库根目录执行：

- `npm ci`：按 `package-lock.json` 安装依赖。
- `Copy-Item .env.example .env`：首次创建本地配置，随后填写管理员账号和加密密钥。
- `npx playwright install chromium`：安装浏览器；Linux 或没有可用 Edge 时需要。
- `npm start`：启动服务，默认访问 `http://localhost:3000`。
- `npm run dev`：监听服务端文件变化并重启。
- `docker compose up -d --build`：构建并后台启动容器环境。

前端直接提供静态文件，无独立构建步骤；当前未配置 `npm test` 或 lint 命令。

## 编码风格与命名约定

JavaScript 使用 ES Modules、两空格缩进、单引号和分号，沿用现有紧凑格式。变量与函数使用 `camelCase`；数据库字段和既有 API 字段保留 `snake_case`，CSS 类名使用连字符。文档、注释和日志使用简体中文。未配置 ESLint 或 Prettier，避免无关格式改动。

新增平台在 `server.mjs` 的 `platformTypes` 与 `adapters` 注册，保持用户数据隔离，业务日期统一使用 `Asia/Shanghai`。

## 验证与测试要求

当前没有自动化测试框架或覆盖率门槛。修改 JavaScript 后运行 `node --check server.mjs`、`node --check public/app.js`、`node --check public/login.js`。

使用独立本地数据验证登录、门店与平台管理、业绩查询、历史补录及同步后看板刷新；界面改动检查手机和桌面尺寸。浏览器授权及真实平台查询需要测试账号，明确记录未验证项。推送测试仅使用获授权的测试机器人。若引入自动化测试，建议命名为 `tests/*.test.mjs`，并补充运行命令。

## 提交与 Pull Request

历史提交使用简短中文动宾句，例如“修复同步后看板显示旧数据的问题”“优化历史业绩表格展示”。每次提交聚焦一个变更。PR 说明问题、改动、验证结果和配置影响，关联适用 issue；界面改动附手机或桌面截图。未经明确授权不提交、推送或发布。

发布时同步更新 `package.json`、`version.json`、`CHANGELOG.md`，并创建对应版本标签，例如 `v0.2.4`。

## 安全与配置

不要提交 `.env`、`data/`、Cookie、机器人 Token 或真实商家数据。保持 `APP_ENCRYPTION_KEY` 稳定，变更前备份数据；生产部署使用 HTTPS 反向代理并透传 WebSocket Upgrade。
