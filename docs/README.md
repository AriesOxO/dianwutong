---
category: 开发
status: 已定型
references:
  - requirements/automation-account-prd.md
  - requirements/negative-review-appeal-prd.md
  - design/optimization-architecture.md
  - testing/regression.md
  - development/progress.md
  - development/deployment.md
last_updated: 2026-12-20
---

# 项目文档索引

店务通面向多门店外卖商家，提供平台授权、业绩查询、历史补录、定时同步及钉钉通知。低星评价功能当前提供只读同步与查询，申诉提交仍不在已实现范围内。

技术栈为 Node.js ES Modules、原生 HTML/CSS/JavaScript、SQLite（better-sqlite3）、Playwright；容器使用 Chromium 与 noVNC 提供远程登录。测试采用 Node.js 内置测试运行器及 Playwright，使用独立本地服务和合成数据。

本轮 `0.2.6` 文档定型范围为本地候选代码与模拟验证；真实平台、通知和 Docker/noVNC 验收边界见测试说明。

## 需求与业务范围

| 文档 | 状态 | 内容 |
| --- | --- | --- |
| [自动统计与通知需求](requirements/automation-account-prd.md) | 已定型 | 多用户归属、当日分时同步、推送和历史业绩 |
| [低星评价与申诉需求](requirements/negative-review-appeal-prd.md) | 进行中 | 评价同步、申诉流程设计及尚未实现的后续范围 |

## 架构与接口

| 文档 | 状态 | 内容 |
| --- | --- | --- |
| [可靠性与性能优化架构](design/optimization-architecture.md) | 已定型 | 数据保存、历史分页、任务恢复、远程会话隔离与迁移 |

## 开发与验证

| 文档 | 状态 | 内容 |
| --- | --- | --- |
| [当前开发进度](development/progress.md) | 进行中 | 已实现功能、平台数据口径及本轮验证边界 |
| [贡献指南](development/contributing.md) | 已定型 | 开源贡献、开发与测试、PR 及数据保护 |
| [本地与 Docker 部署指南](development/deployment.md) | 已定型 | 首次安装、环境配置、HTTPS 代理、运行检查、升级与备份恢复 |
| [回归验证说明](testing/regression.md) | 已定型 | 自动化检查、异常场景、人工验收与证据范围 |

快速启动见 [仓库说明](../README.md)，完整环境与维护步骤见 [部署指南](development/deployment.md)。本文为项目唯一文档总索引；新增、移动或变更文档状态时同步更新此表。

仓库级开源材料见 [MIT 许可证](../LICENSE)、[第三方声明](../THIRD_PARTY_NOTICES.md)、[安全策略](../.github/SECURITY.md) 和 [社区行为规范](../.github/CODE_OF_CONDUCT.md)。
