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

安装到 Figma 本机目录（默认 C 盘 AppData + `D:\Program Files\Figma\plugin`）：

```powershell
cd ..
.\scripts\Install-Plugin.ps1
```

仅构建、不安装时：

```powershell
npm run build:trackman
```

可选：构建时额外同步 `code.js` 到固定路径（不复制 manifest / index.html）：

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

## PNG 导出与主线程定时器

> **Agent 必读：** REST JSON 导出（`JSON_REST_V1`）与 TrackMan `get_file` 挂死规则见根目录 [AGENTS.md](../AGENTS.md#异步--导出会导致一直卡住的调用必读)。PNG 与 REST **都必须**经 `enqueueExport`，不能只在 `figma.ui.onmessage` 里直接 `exportAsync`。

Figma Desktop 中，在 `figma.ui.onmessage` 回调里**直接**调用 `exportAsync(PNG)` 会挂起；手动 Export 正常。参考探针 `png-export-main-timer-probe`：

1. UI WebSocket 收到请求后 `postMessage` 到 main
2. main **入队**，由 `setInterval`（100ms）在定时器 tick 里执行 `handleRequest`
3. 再在 tick 内调用 `exportAsync(PNG)` / clone 导出

plain 插件已采用该队列模式；修改 `code.trackman.plain.js` 后需 `Ctrl+Alt+P` 重载插件。

## GROUP / VECTOR 图片导出

直接 `node.exportAsync(PNG)` 对 GROUP 常失败，导致 Go 侧无资源、Unity 下载 404 后显示洋红占位图。

plain 插件已实现（对齐 `export-node-bytes.ts` / `trackman.ts`）：

1. `imageHash` → `getImageByHashAsync`
2. GROUP / BOOLEAN_OPERATION / VECTOR → **clone 到临时 Frame** 再导出
3. 直接导出异常（非超时）→ clone 回退；**超时后 3s 冷却**，避免 Figma 内未取消的 `exportAsync` 与下一次导出叠加
4. 所有 raster `exportAsync`（含 PNG direct/clone、`get_screenshot`、`rasterize_nodes`）经 `enqueueExport` 串行
5. **`exportRestNode`（`JSON_REST_V1`）与 `trackman_get_file` / `navigate` 同样必须经 `enqueueExport`**（见 [AGENTS.md](../AGENTS.md)）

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

## MCP 路由

`handleRequest` 按请求类型分流：

- `trackman_*` → Unity TrackMan 导出（`handleTrackManRequest`）
- 其余 → Codex/Cursor MCP（`handleMcpRequest` → read / style / export / write）

**不要**再把 MCP 请求只交给 TrackMan 分支，否则 Codex/Cursor 会报 `Unknown request type`。

## plain 插件已实现的 MCP 命令（对齐 Go 注册表，约 70 个 handler）

### TrackMan（Unity）

`trackman_get_file`, `trackman_get_nodes`, `trackman_export_nodes`, `trackman_export_probe`, `trackman_get_metadata`, `trackman_create_selected_role_panel`

### 读 / 扫描 / Token

`get_metadata`, `get_document`（完整序列化 + `globalVars` 样式去重）, `get_pages`, `get_selection`, `get_node`, `get_nodes_info`, `get_design_context`（`detail` / `dedupe_components` / `componentDefs` / `globalVars`）, `get_viewport`, `get_fonts`, `search_nodes`, `scan_text_nodes`, `scan_nodes_by_types`, `get_reactions`, `get_styles`, `get_variable_defs`, `get_local_components`（含 `componentSets`）, `get_annotations`, `export_tokens`

序列化对齐 `serializers.ts`：fills/strokes/cornerRadius/padding、TEXT 字体行高字距、样式名解析。

### 导出

`get_screenshot`（PNG / JPG / SVG / PDF）, `save_screenshots`（与 `get_screenshot` 同路径返回 base64；Go daemon 侧 `save_screenshots` 仍会批量写盘）, `export_frames_to_pdf`

### 写 / 编辑 / 页面 / 组件

`clone_node`, `rename_node`, `batch_rename_nodes`, `set_text`, `find_replace_text`, `delete_nodes`, `set_visible`, `lock_nodes`, `unlock_nodes`, `create_frame`, `create_rectangle`, `create_ellipse`, `create_text`, `import_image`, `create_section`, `create_component`, `set_fills`, `set_strokes`, `set_corner_radius`（含四角半径）, `set_auto_layout`, `resize_nodes`, `reparent_nodes`, `move_nodes`, `set_opacity`, `rotate_nodes`, `set_blend_mode`, `set_constraints`, `rasterize_nodes`, `navigate_to_page`, `group_nodes`, `ungroup_nodes`, `swap_component`, `detach_instance`, `add_page`, `delete_page`, `rename_page`, `reorder_nodes`（`bringToFront` / `sendToBack` / `bringForward` / `sendBackward`）

### 样式 / 变量 / 原型

`create_paint_style`, `create_text_style`, `create_effect_style`, `create_grid_style`, `update_paint_style`, `delete_style`, `apply_style_to_node`（含 GRID）, `set_effects`, `bind_variable_to_node`, `create_variable_collection`, `add_variable_mode`, `create_variable`, `set_variable_value`, `delete_variable`, `set_reactions`, `remove_reactions`

### 与 TS 参考实现的一致性

plain 已与 `plugin/src/*.ts`（`read-document.ts`、`serializers.ts`、`read-styles.ts`、`read-export.ts`、`write-*.ts`）对齐：

- 读：`serializeNodeFull`、`get_design_context`（detail/dedupe/componentDefs/globalVars）、`serializeVariableValue`
- 扫描：`progress_update`、`scan_nodes_by_types` 返回 `matchingNodes`/`searchedTypes`
- 导出：`get_screenshot` 走 `exportNodeBytes`（与 `read-export.ts` 相同）
- 写：`create_component`、`find_replace_text`、`batch_rename_nodes`、`set_effects` 等行为与 TS 一致

**仍刻意不同**：生产入口为 ES5 单文件，不用 Vite `build:full`（避免 stack underflow）。
