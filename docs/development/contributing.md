---
category: 开发
status: 已定型
references:
  - ../../README.md
  - ../../LICENSE
  - ../design/optimization-architecture.md
  - ../testing/regression.md
last_updated: 2026-12-19
---

# 贡献指南

欢迎提交可复现的问题、文档修正、回归测试和功能改进。较大的功能或平台接入先通过 Issue 说明场景、预期行为和兼容影响，避免重复工作。

## 准备开发环境

使用 Node.js 22.14 或更新版本、npm 10 或更新版本。Fork 仓库后，在自己的分支开发；将 `YOUR_USERNAME` 替换为你的 GitHub 账号：

```bash
git clone https://github.com/YOUR_USERNAME/dianwutong.git
cd dianwutong
git switch -c fix/history-loading
npm ci
npx playwright install chromium
npm test
```

本地启动前复制 `.env.example` 为 `.env` 并设置测试管理员及随机加密密钥；Windows 使用 `Copy-Item .env.example .env`，Linux/macOS 使用 `cp .env.example .env`。启动命令和容器说明见 [README](../../README.md)。

## 代码与文档

- JavaScript 沿用 ES Modules、两空格缩进、单引号和分号；变量及函数使用 `camelCase`，数据库字段保持既有 `snake_case`。
- 文档、注释、日志和提交说明使用简体中文；命令、协议和标识符保持准确。
- 每项改动聚焦具体问题，保持用户归属、营业日期与指标可用性契约。未提供金额或订单数不能按真实零值写入。
- 新平台应明确数据来源和失败行为，避免影响现有适配器。模块及接口说明见 [优化架构](../design/optimization-architecture.md)。
- 更新文档时维护 [项目索引](../README.md)，新文档放入相应分类目录，保留元数据和相关文档链接。

## 验证

提交前运行 `npm test`，并对修改的 JavaScript 执行 `node --check <文件>`。为修复保留能复现原故障的回归；覆盖正常操作、失败恢复、缺失与零值、权限或并发等受影响路径。

自动化测试使用临时服务、隔离 SQLite 和合成数据。真实平台请求需要获授权的测试账号；通知仅使用获授权的测试机器人。PR 应区分模拟结果、人工验证及未验证项。界面改动检查手机与桌面尺寸，附脱敏截图。详细方法见 [回归说明](../testing/regression.md)。

## 提交 Pull Request

提交信息使用简短中文动宾句，例如“修复历史记录加载状态”或“优化门店统计展示”。PR 说明触发问题、最终行为、实现要点、验证结果和迁移影响，关联适用 Issue；不要在说明中粘贴真实平台响应。

提交贡献表示你有权提供这些内容，并同意按项目 [MIT 许可证](../../LICENSE) 发布贡献。第三方代码须保留其版权和许可说明，并在 [第三方声明](../../THIRD_PARTY_NOTICES.md) 中补充来源。项目不要求额外 CLA。

## 保护数据

不要提交 `.env`、数据库、Cookie、Storage State、机器人 Token、加签密钥、个人联系方式或真实商家订单与评价。使用虚构数据并检查 Git 暂存区；凭据不能仅靠修改文件名或日志级别隐藏。

普通缺陷使用 Issue 模板；可能导致越权、凭据泄露或其他安全影响的问题通过 [私密漏洞报告](../../.github/SECURITY.md) 提交。参与讨论请遵守 [社区行为规范](../../.github/CODE_OF_CONDUCT.md)。
