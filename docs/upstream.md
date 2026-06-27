# 上游项目

本仓库基于 [vkhanhqui/figma-mcp-go](https://github.com/vkhanhqui/figma-mcp-go)（MIT License）。

## 上游特性

- 通过 Figma Desktop 插件桥接，无需 Figma REST API Token
- 无 REST 配额限制
- MCP 工具读写设计（样式、变量、组件、原型等）

## 本仓库定制

在 upstream 基础上增加：

- `figma-helper-daemon` / `figma-mcp-adapter` 拆分架构
- TrackMan REST 兼容代理（`/v1/*`、`/assets/*`）
- `code.trackman.plain.js` 稳定插件入口
- GROUP clone 导出、paths 优先导出
- Unity 4swGame / Codex / Cursor 集成文档与脚本

上游完整 README 原文见本目录复制版本：[upstream-readme.md](upstream-readme.md)（自上游 README 快照，仅供对照）。

## 许可证

见仓库根目录 [LICENSE](../LICENSE)。
