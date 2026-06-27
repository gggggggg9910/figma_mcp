# Figma 插件构建说明

## 生产入口

| 文件 | 角色 |
|------|------|
| `plugin/src/code.trackman.plain.js` | **生产** main（ES5，无 bundler） |
| `plugin/dist/code.js` | 构建输出，manifest `main` 指向此处 |
| `plugin/dist/index.html` | 插件 UI（双 WebSocket 状态面板） |
| `plugin/src/trackman.ts` | TypeScript 参考实现（含完整 export 回退逻辑） |
| `plugin/src/main-trackman.ts` | Vite 入口（**勿用于本机 Figma Desktop**） |

## 构建命令

```powershell
cd plugin
npm install
npm run build:trackman    # = npm run build
```

脚本：`plugin/scripts/build-trackman-plain.mjs` — 将 plain 源复制到 `dist/code.js`。

可选部署：

```powershell
$env:FIGMA_PLUGIN_DEPLOY_PATH = "D:\Program Files\Figma\plugin\dist\code.js"
npm run build:trackman
```

## 禁止用于生产的构建

```text
npm run build:full
npm run build:trackman:vite
```

原因：Vite 压缩后含 `async/await` generator，Figma Desktop JSVM 报：

```text
InternalError: stack underflow
[jsvm-cpp] main called
```

完整 upstream MCP bundle（~60 KB+）合并 TrackMan 时在本机可稳定复现上述崩溃。

**不要把完整 MCP bundle 合并进 Figma 插件 main。** 新 handler 应逐步写入 `code.trackman.plain.js`。

## GROUP / VECTOR 图片导出

直接 `node.exportAsync(PNG)` 对 GROUP 常失败，导致 Go 侧无资源、Unity 下载 404 后显示洋红占位图。

plain 插件已实现（对齐 `export-node-bytes.ts` / `trackman.ts`）：

1. `imageHash` → `getImageByHashAsync`
2. GROUP / BOOLEAN_OPERATION / VECTOR → **clone 到临时 Frame** 再导出
3. 直接导出字节 &lt; 128 → clone 回退
4. 直接导出异常 → clone 回退

## 移植新 MCP Handler

1. 在 `trackman.ts` 或上游 handler 中验证逻辑
2. 将等价 ES5 函数并入 `code.trackman.plain.js`
3. `npm run build:trackman`，Figma 中 `Ctrl+Alt+P` 重载插件
4. 通过 Codex / Cursor MCP 或 `/rpc` 验证

勿通过 `build:full` 一次性打包验证。

## 插件 WebSocket

| URL | 用途 |
|-----|------|
| `ws://127.0.0.1:1994/ws` | MCP 命令 |
| `ws://127.0.0.1:1994/trackman-ws` | TrackMan 导出 |

插件窗口关闭会断开两条连接；Unity 导出期间保持窗口打开。

## 已移植 MCP 能力（摘要）

- 元数据：`get_metadata`, `get_pages`, `get_selection`, `get_node`, ...
- 搜索：`search_nodes`, `scan_text_nodes`, ...
- 样式/变量读写
- 创建与编辑节点
- 导出：`get_screenshot`, `export_frames_to_pdf`
- TrackMan：`trackman_get_file`, `trackman_export_nodes`, `trackman_get_nodes`, ...

完整列表见仓库根目录历史 plan 或 `internal/tools*.go` 注册表。
