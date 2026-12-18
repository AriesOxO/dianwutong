# 第三方软件声明

店务通自身代码按 [MIT 许可证](LICENSE) 发布。第三方软件保留其原许可证与版权声明；本项目的 MIT 许可不替代或重新许可这些组件。

## JavaScript 依赖与运行时

下列声明按当前 `package-lock.json` 与开发环境中的上游发行文件整理，副本保持原文：

| 组件 | 核对版本 | 许可与版权声明 |
| --- | --- | --- |
| better-sqlite3 | 13.0.3 | [MIT，Joshua Wise](licenses/better-sqlite3-LICENSE.txt) |
| node-addon-api | 8.9.1 | [MIT，Node.js API collaborators](licenses/node-addon-api-LICENSE.md) |
| playwright / playwright-core | 1.59.1 | [Apache-2.0](licenses/playwright-LICENSE.txt)、[NOTICE](licenses/playwright-NOTICE.txt)、[Playwright 第三方声明](licenses/playwright-ThirdPartyNotices.txt)、[Playwright Core 第三方声明](licenses/playwright-core-ThirdPartyNotices.txt) |
| Node.js | 开发环境 24.14.1 | [Node.js 及所含第三方版权、许可证](licenses/nodejs-LICENSE.txt)；部署运行时版本可能不同 |
| SQLite | better-sqlite3 所含 3.53.4 | 上游源码为公共领域；见 [SQLite 版权说明](https://www.sqlite.org/copyright.html) |

Playwright 与 Playwright Core 的 `LICENSE` 和 `NOTICE` 原文件一致，共用上述副本。其原文同时保留来自 Puppeteer 等组件的声明。

## 浏览器与容器组件

浏览器和系统包作为独立软件安装，并不因此改用店务通的许可证。发行或修改镜像时，需保留对应发行包的版权文件、浏览器第三方声明，并遵守实际安装版本的源码提供等要求。

| 组件 | 上游许可说明 |
| --- | --- |
| Chromium | [上游 LICENSE](https://chromium.googlesource.com/chromium/src/+/main/LICENSE) 及浏览器的 `chrome://credits` 第三方声明 |
| noVNC | 核心为 MPL-2.0；页面、字体、图片及所含组件另有许可，见 [完整许可声明](licenses/novnc-LICENSE.txt) |
| websockify | [LGPL-3.0 COPYING](https://github.com/novnc/websockify/blob/master/COPYING) |
| Openbox | [GPL-2.0 COPYING](https://github.com/danakj/openbox/blob/main/COPYING) |
| x11vnc | [GPL-2.0 COPYING](https://github.com/LibVNC/x11vnc/blob/master/COPYING) |
| Supervisor | [上游 LICENSES.txt 原文](licenses/supervisor-LICENSES.txt) 和 [COPYRIGHT.txt](licenses/supervisor-COPYRIGHT.txt) |
| Xvfb / X.Org | [X.Org 许可证说明](https://www.x.org/wiki/License/) 与发行包中的版权文件 |

容器中的具体版本和附带声明以基础镜像及 `/usr/share/doc/<包名>/copyright` 等发行文件为准。本表列出项目直接使用的主要组件，不替代完整系统包清单；本项目未修改这些上游组件的源码。

## 新增与更新依赖

新增第三方内容时记录来源和实际许可证，保留其版权及 NOTICE，并同步更新本声明。升级后应重新核对对应发行文件，不能把旧版本的声明当作所有未来版本的许可证明。
