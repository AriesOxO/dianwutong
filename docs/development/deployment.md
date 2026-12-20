---
category: 开发
status: 已定型
references:
  - ../../README.md
  - ../design/optimization-architecture.md
  - ../testing/regression.md
last_updated: 2026-12-20
---

# 本地与 Docker 部署指南

本指南覆盖首次安装、环境配置、本机访问、服务器 HTTPS 部署、运行检查、升级和备份恢复。服务端负责商家浏览器登录、平台查询、SQLite 保存和定时任务；关闭服务或电脑休眠后，自动任务无法继续执行。

## 选择部署方式

| 场景 | 推荐方式 | 需要准备 |
| --- | --- | --- |
| Windows/macOS 个人电脑、开发调试 | 本地部署 | Git、Node.js 22.14+、npm 10+，推荐 Node.js 24 LTS |
| 带图形桌面的 Linux 电脑 | 本地部署 | 上述工具，以及 Playwright 浏览器系统依赖 |
| 无图形桌面的 Linux 服务器、长期运行 | Docker + HTTPS 代理 | Git、Docker Engine、Compose 2.24.4+、域名与 TLS 证书 |
| 在个人电脑试用容器 | Docker + 本机 HTTP | Git、Docker Desktop 或 Docker Engine、Compose 2.24.4+ |

环境安装入口：

| 工具 | 安装方式 |
| --- | --- |
| Git | 使用 [Git 官方下载](https://git-scm.com/downloads)，Linux 也可使用系统包管理器 |
| Node.js / npm | 使用 [Node.js 官方下载](https://nodejs.org/en/download) 安装 Node.js 24 LTS，安装后重开终端并检查两个版本 |
| Docker Desktop | Windows/macOS 按 [Docker Desktop 安装文档](https://docs.docker.com/desktop/setup/install/) 安装并启动 |
| Docker Engine / Compose | Linux 按 [Docker Engine 安装文档](https://docs.docker.com/engine/install/) 选择发行版，安装 Engine 与 Compose 插件 |

Docker 镜像已包含 Node.js、Chromium 和远程桌面组件，宿主机无需另外安装这些运行时。Compose 覆盖文件使用 `!override` 替换端口映射，需要 Compose 2.24.4 或更新版本。

Windows/macOS 使用 Docker Desktop 时，先启动 Docker Desktop 并选择 Linux 容器；Windows 可使用 WSL 2 后端。服务器上的 Docker Engine 应随系统启动。确认环境：

```bash
git --version
docker --version
docker compose version
docker info
```

建议从 2 核 CPU、4GB 内存和 10GB 可用磁盘起步，为镜像、浏览器与业务数据预留空间；这是部署起点，实际容量随同时登录的平台数与数据量调整。小内存环境可降低 `REMOTE_DESKTOP_MAX_SESSIONS` 和 `BROWSER_CONCURRENCY`。

## 获取源码

在准备存放项目的目录执行，后续命令均在仓库根目录运行：

```bash
git clone https://github.com/AriesOxO/dianwutong.git
cd dianwutong
```

也可从 [发布页面](https://github.com/AriesOxO/dianwutong/releases) 下载源码并解压。通过压缩包安装时，升级使用新版本源码目录和原有配置、数据，不使用下方的 `git pull`。

## 配置环境变量

首次创建 `.env`，已有部署保留原配置。Windows PowerShell：

```powershell
Copy-Item .env.example .env
```

Linux/macOS：

```bash
cp .env.example .env
```

### 管理员与加密密钥

使用文本编辑器打开 `.env`，将前三项替换为实际配置：

```dotenv
APP_ENCRYPTION_KEY=替换为随机生成的64位十六进制字符串
ADMIN_USERNAME=替换为管理员用户名
ADMIN_PASSWORD=替换为至少8位的高强度密码
HOST_PORT=3000
APP_ORIGIN=
REMOTE_DESKTOP_MAX_SESSIONS=4
REMOTE_DESKTOP_IDLE_MS=600000
REMOTE_DESKTOP_MAX_LIFETIME_MS=1800000
BROWSER_CONCURRENCY=2
```

安装了 Node.js 时，用以下命令生成密钥，复制输出到 `APP_ENCRYPTION_KEY`：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

只有 Docker 时，可用项目基础镜像中的 Node.js 生成；首次执行会下载基础镜像：

```bash
docker run --rm --entrypoint node mcr.microsoft.com/playwright:v1.59.1-noble -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

`APP_ENCRYPTION_KEY` 加密平台授权和页面保存的机器人配置，创建后保持不变。管理员仅在数据库没有用户时初始化；已有数据库不会因为修改 `.env` 的用户名或密码而重置账号。

配置值包含 `#`、空格等字符时用引号包裹，例如 `ADMIN_PASSWORD="你的高强度密码"`；密码包含 `$` 时用单引号包裹，避免 Compose 变量插值。`.env` 不提交到 Git，不作为截图或日志公开。

### 参数说明

| 参数 | 默认值或要求 | 用途 |
| --- | --- | --- |
| `APP_ENCRYPTION_KEY` | 必填，建议生成 32 字节随机值 | 加密凭据；升级和恢复沿用原值 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | 首次部署必填，密码至少 8 个字符 | 初始化管理员 |
| `APP_ORIGIN` | 本机访问留空；服务器填写 HTTPS 域名 | 校验写入请求来源，包含协议与非默认端口，不包含路径 |
| `HOST_PORT` | `3000` | Docker 宿主机端口，容器内部仍为 `3000` |
| `REMOTE_DESKTOP_MAX_SESSIONS` | `4` | Docker 同时登录的独立桌面上限 |
| `REMOTE_DESKTOP_IDLE_MS` | `600000` | 桌面空闲回收时间，单位毫秒 |
| `REMOTE_DESKTOP_MAX_LIFETIME_MS` | `1800000` | 桌面最长存活时间，单位毫秒 |
| `BROWSER_CONCURRENCY` | `2` | 浏览器操作并发数 |
| `DINGTALK_WEBHOOK_TOKEN` / `DINGTALK_WEBHOOK_SECRET` | 可选 | 覆盖页面保存的机器人配置；密钥按平台要求以 `SEC` 开头 |

本地直接运行还可在 `.env` 设置以下参数：

| 参数 | 用途 |
| --- | --- |
| `PORT=3100` | 将本地服务端口改为 `3100`；不会改变 Docker 宿主机映射 |
| `DATABASE_FILE=./data/flash-sale.sqlite` | 数据库路径；自定义路径的父目录须先创建 |
| `BROWSER_EXECUTABLE="C:/Program Files/Microsoft/Edge/Application/msedge.exe"` | 显式使用已有浏览器的可执行文件，路径按实际安装位置调整 |
| `HEADLESS=true` | 使用无头浏览器；默认使用有界面的浏览器，平台风控与验证码需实际核对 |
| `COOKIE_SECURE=false` | 仅用于本机 HTTP；HTTPS 部署使用 `true` 或生产默认值 |

Node.js 启动脚本读取仓库根目录的 `.env`。Docker Compose 的 `.env` 用于变量插值，只有 `docker-compose.yml` 的 `environment` 中列出的值会被传入容器；`COOKIE_SECURE`、`PORT`、`BROWSER_EXECUTABLE` 等额外值需要通过覆盖文件显式设置。宿主机浏览器路径不能直接用于容器。

## 本地部署

### 安装依赖与浏览器

确认版本，并安装锁定依赖：

```bash
node --version
npm --version
npm ci
```

Windows/macOS：

```bash
npx playwright install chromium
```

Linux：

```bash
npx playwright install --with-deps chromium
```

Linux 安装系统依赖需要相应管理员权限；安装浏览器与运行服务尽量使用同一用户，避免缓存目录或权限不一致。Windows 下仅安装 Edge 不会让本项目自动选择它；默认按上方安装 Chromium，也可显式配置 `BROWSER_EXECUTABLE`。

默认启动有界面的浏览器。没有图形桌面的服务器推荐 Docker，由容器提供 Xvfb；设置 `HEADLESS=true` 可以使用截图模式，但仍需验证平台登录和人机核验。

### 启动与访问

填写 `.env` 后执行：

```bash
npm start
```

访问 `http://localhost:3000`，输入初始化管理员账号。改端口后使用对应地址。服务绑定 `0.0.0.0`；如在局域网从手机访问，使用电脑的局域网 IP 和服务端口，并按需要配置系统防火墙。本地 HTTP 模式适用于本机或可信网络，公网部署使用 HTTPS。

终端显示服务访问地址即表示 HTTP 服务已开始监听；首次打开商家平台时才会启动相应浏览器。按 `Ctrl+C` 停止，重新执行 `npm start` 启动。调试使用 `npm run dev`；前端无需打包。需要长期后台运行时使用 Docker 的自动重启方案。

## Docker 本机 HTTP 部署

### 创建覆盖文件

在仓库根目录创建 `compose.local.yml`：

```yaml
services:
  dianwutong:
    ports: !override
      - "127.0.0.1:${HOST_PORT:-3000}:3000"
    environment:
      COOKIE_SECURE: "false"
    shm_size: "512m"
```

覆盖文件将宿主机端口限制到本机，显式允许 HTTP 会话 Cookie，并扩大浏览器共享内存。容器默认 `NODE_ENV=production`，如果不覆盖安全 Cookie，HTTP 访问可能在登录后再次回到登录页。

### 构建与启动

```bash
docker compose -f docker-compose.yml -f compose.local.yml config --quiet
docker compose -f docker-compose.yml -f compose.local.yml up -d --build
docker compose -f docker-compose.yml -f compose.local.yml ps
docker compose -f docker-compose.yml -f compose.local.yml logs --tail=100 dianwutong
```

首次构建会下载 Playwright 基础镜像、系统组件和 npm 依赖。`config --quiet` 只验证配置，不输出其中的凭据；`ps` 显示运行状态，启动是否可用还需按下方检查 HTTP 和登录。

访问 `http://localhost:3000`。端口已占用时在 `.env` 设置 `HOST_PORT=3100`，重新执行 `up -d`，再访问 `http://localhost:3100`。此覆盖文件仅允许宿主机访问；手机或远程用户访问使用服务器 HTTPS 方案。

## 服务器 HTTPS 部署

### 域名与容器配置

以下示例使用部署在同一宿主机上的 Nginx。将 `dianwutong.example.com` 替换为实际域名，配置 DNS 指向服务器，并准备该域名的有效 TLS 证书。开放对外 HTTP/HTTPS 的 `80`、`443` 端口，应用端口留在宿主机本地。

修改 `.env`：

```dotenv
HOST_PORT=3000
APP_ORIGIN=https://dianwutong.example.com
```

在仓库根目录创建 `compose.production.yml`：

```yaml
services:
  dianwutong:
    ports: !override
      - "127.0.0.1:${HOST_PORT:-3000}:3000"
    environment:
      COOKIE_SECURE: "true"
    shm_size: "512m"
```

```bash
docker compose -f docker-compose.yml -f compose.production.yml config --quiet
docker compose -f docker-compose.yml -f compose.production.yml up -d --build
docker compose -f docker-compose.yml -f compose.production.yml logs --tail=100 dianwutong
```

### Nginx HTTPS 反向代理

将下面配置放入 Nginx 加载的站点配置文件；示例可用于 `/etc/nginx/conf.d/dianwutong.conf`，该目录须由主配置在 `http` 块中包含。替换域名、证书路径；若 `HOST_PORT` 不是 `3000`，同步调整 `proxy_pass`。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name dianwutong.example.com;
    return 301 https://dianwutong.example.com$request_uri;
}

server {
    listen 443 ssl;
    server_name dianwutong.example.com;

    ssl_certificate /etc/letsencrypt/live/dianwutong.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dianwutong.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1800s;
        proxy_send_timeout 1800s;
    }
}
```

检查配置后重新加载，命令需具备相应权限：

```bash
sudo nginx -t
sudo nginx -s reload
```

访问 `https://dianwutong.example.com`。`APP_ORIGIN` 与浏览器实际访问的协议、域名和端口保持一致；代理保留原 `Host`，并将所有路径转发给应用，包含 `/api/`、`/vnc/` 下的静态资源与 WebSocket。

VNC 和 websockify 仅监听容器内部本机端口，无需映射或开放额外 VNC 端口。如果 Nginx 也部署在容器中，应让它与应用共享 Docker 网络，通过服务名和容器端口访问；此时 `127.0.0.1` 指向 Nginx 自己，不适用上面的宿主机代理地址。

## 验证部署与首次使用

先检查不需要登录的状态接口。本地或服务器宿主机：

```bash
curl http://127.0.0.1:3000/api/auth/status
```

Windows PowerShell 也可使用：

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/auth/status
```

未登录时返回包含 `authenticated: false` 的 JSON。改变端口后调整地址；服务器还应通过 HTTPS 域名检查同一接口。状态接口可访问只说明服务启动，继续完成以下操作：

1. 登录管理员，确认可以进入看板并刷新后保持登录。
2. 新建门店，添加淘宝闪购、美团外卖或京东秒送的平台账号。
3. 点击平台“登录”，在看板中的截图窗口或 noVNC 桌面完成授权；确认店铺 ID 与当前账号一致。
4. 同步当日业绩，在概览检查数据；到“历史”选择日期范围，检查历史加载与补录结果。
5. 在“设置”填写自己的测试机器人 Token 和可选 SEC 密钥，先手动验证，再启用自动同步和推送。

平台授权保存在服务端，手机浏览器自己的商家 Cookie 不参与授权。二维码显示在同一部手机上时，可使用另一台设备扫描，或选择密码、短信登录。淘宝低星评价当前只读同步和查询，不会提交申诉。

## 日常运行与维护

下面以服务器覆盖文件为例；本机 HTTP 部署将 `compose.production.yml` 改为 `compose.local.yml`，每次操作使用同一套文件。

```bash
# 查看状态和最近日志
docker compose -f docker-compose.yml -f compose.production.yml ps
docker compose -f docker-compose.yml -f compose.production.yml logs --tail=100 dianwutong
# 持续查看日志，Ctrl+C 仅退出日志查看
docker compose -f docker-compose.yml -f compose.production.yml logs -f dianwutong
# 停止与重新启动
docker compose -f docker-compose.yml -f compose.production.yml stop dianwutong
docker compose -f docker-compose.yml -f compose.production.yml start dianwutong
```

Compose 已配置 `restart: unless-stopped`，容器异常退出可自动重启；主动停止的容器需要显式启动。Docker 引擎也须在系统重启后启动。

修改 `.env` 或覆盖文件后执行 `up -d` 重新创建受影响容器，`restart` 不会加载新的容器环境变量。修改源码、依赖或 Dockerfile 后使用 `up -d --build`。`docker compose down` 会移除本项目容器和网络，绑定挂载的 `./data` 仍保留；再次启动使用原目录和配置。

## 数据备份、升级与恢复

### 备份

默认数据库为 `data/flash-sale.sqlite`。Docker 将宿主机 `./data` 绑定挂载到 `/app/data`，该目录不是 Docker 命名卷。平台授权和机器人配置已加密保存在数据库；若未显式配置加密密钥，本地服务还会在 `data/.settings-key` 保存自动生成密钥。

备份前先停止服务：本地按 `Ctrl+C`，Docker 使用上方 `stop`。完整备份 `data/`、`.env` 和正在使用的 Compose 覆盖文件，并记录当前版本；不要仅复制运行中的单个 SQLite 文件。

Windows PowerShell，在仓库根目录执行：

```powershell
$backupDirectory = Join-Path (Split-Path (Get-Location) -Parent) ('dianwutong-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $backupDirectory
Copy-Item -LiteralPath .\data -Destination (Join-Path $backupDirectory 'data') -Recurse
foreach ($deploymentFile in @('.env', 'compose.local.yml', 'compose.production.yml')) {
  if (Test-Path -LiteralPath $deploymentFile) {
    Copy-Item -LiteralPath $deploymentFile -Destination $backupDirectory
  }
}
```

Linux/macOS：

```bash
backupFile="../dianwutong-backup-$(date +%Y%m%d-%H%M%S).tar.gz"
tar -czf "$backupFile" .env data
```

使用了覆盖文件时一并备份，例如服务器环境将最后一行改为 `tar -czf "$backupFile" .env data compose.production.yml`。自定义数据库位于 `data/` 之外时，额外备份对应目录。备份包含密钥和商家信息，存放在受控位置，避免进入公开代码仓库。

### 升级

确认备份完成、当前代码修改已妥善保存，再更新源码。Git 安装且跟踪主分支的本地部署：

```bash
git pull --ff-only
npm ci
npx playwright install chromium
npm start
```

Linux 的浏览器版本或依赖发生变化时使用 `npx playwright install --with-deps chromium`。Docker 服务器部署：

```bash
git pull --ff-only
docker compose -f docker-compose.yml -f compose.production.yml up -d --build
docker compose -f docker-compose.yml -f compose.production.yml logs --tail=100 dianwutong
```

升级保留 `.env`、`data/` 和原加密密钥。新版本增加配置时，参考 `.env.example` 按需补充；不要用模板覆盖现有配置。服务启动时自动迁移数据库，升级后检查登录、门店、平台授权、历史数据和定时设置。

### 恢复与回退

1. 停止当前服务，另行保留当前配置和数据，避免覆盖唯一副本。
2. 准备与备份匹配的代码版本，将备份中的 `data/`、`.env` 和覆盖文件恢复到对应项目目录；自定义数据库恢复到原路径。
3. 检查 `APP_ENCRYPTION_KEY` 与备份一致，数据目录可由当前运行用户读写。
4. 本地重新安装对应依赖和浏览器后启动；Docker 使用相同覆盖文件重新构建并启动。
5. 复核登录、门店、平台授权和历史记录，确认恢复的数据日期与备份一致。

数据库迁移不会因为回退代码而自动撤销；回退使用升级前、与目标版本匹配的备份。仅复制数据库而丢失原加密密钥时，已保存授权和机器人配置无法正常解密。

## 常见问题

| 现象 | 排查与处理 |
| --- | --- |
| `docker info` 提示连接不到 Docker API | 启动 Docker Desktop 或服务器 Docker 服务；Windows 确认使用 Linux 容器 |
| Linux 提示无权访问 Docker socket | 使用具备权限的账号或 `sudo docker compose ...`，也可按官方文档配置 Docker 用户访问权限 |
| Compose 提示缺少管理员或加密密钥 | 在仓库根目录创建并填写 `.env`，检查变量名称和当前目录，使用 `config --quiet` 验证 |
| Compose 不识别 `!override` | 升级到 Compose 2.24.4+，使用 `docker compose` 插件命令 |
| 本地 npm 安装失败、提示引擎版本不匹配 | 检查 Node.js 22.14+、npm 10+；若需要编译 SQLite 原生模块，按报错补齐 C++ 编译工具，Windows 为 Visual Studio C++ Build Tools，Linux 为对应编译工具链 |
| 安装新版 Node.js 后 npm 仍显示旧版本 | 重开终端并检查 PATH；Windows 使用 `Get-Command node,npm -All` 查看是否命中另一套旧安装 |
| Windows PowerShell 阻止执行 `npm.ps1` | 可使用 `npm.cmd ci`、`npm.cmd start` 和 `npx.cmd playwright install chromium` |
| 提示找不到 Chromium 或浏览器库缺失 | 执行浏览器安装命令；Linux 使用 `--with-deps`，确认安装与运行用户一致 |
| 提示缺少 X Server 或 `$DISPLAY` | Linux 默认有界面模式需要桌面环境；服务器使用 Docker 的 Xvfb，或按实际平台情况验证无头模式 |
| 端口占用或修改端口后无效 | 本地修改 `PORT`；Docker 修改 `HOST_PORT` 并执行 `up -d`；服务器同步修改代理上游端口 |
| 容器运行但无法访问 | 查看应用日志和状态接口；容器进程运行不代表应用已启动，另检查端口、代理和防火墙 |
| 登录后又回到登录页 | 本机 HTTP 使用 `compose.local.yml`；服务器通过 HTTPS 访问，检查 Cookie 与访问域名 |
| 修改 `.env` 的管理员密码未生效 | 已有数据库不会重新初始化管理员；使用原账号，保留原数据进行账号维护 |
| 请求提示来源不可信或返回 403 | 检查 `APP_ORIGIN` 是否与实际地址一致，代理是否保留客户端 `Host` |
| noVNC 白屏、断开或无法操作 | 检查所有 `/vnc/` 路径与 WebSocket Upgrade 转发、应用会话是否有效；重新打开登录窗口 |
| 远程桌面资源已满或窗口超时关闭 | 完成或关闭闲置登录窗口；按服务器内存调整会话上限、空闲与最长租期 |
| 商家登录过期、人机核验或查询超时 | 重新完成真实平台授权并核对账号与店铺 ID，查看同步结果；平台风控需在实际账号环境处理 |
| 机器人发送失败 | 核对 Token、SEC 密钥及钉钉机器人安全设置；环境变量配置会覆盖页面配置 |
| 重建容器后数据或授权丢失 | 检查是否仍使用原项目的 `data/` 挂载与原密钥，是否更换了目录或数据库路径 |

功能范围与操作入口见 [README](../../README.md)，隔离回归与真实平台验收要求见 [回归验证说明](../testing/regression.md)。
