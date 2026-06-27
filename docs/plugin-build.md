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

## MCP 路由

`handleRequest` 按请求类型分流：

- `trackman_*` → Unity TrackMan 导出（`handleTrackManRequest`）
- 其余 → Codex/Cursor MCP（`handleMcpRequest` → read / style / export / write）

**不要**再把 MCP 请求只交给 TrackMan 分支，否则 Codex/Cursor 会报 `Unknown request type`。

## plain 插件已实现的 MCP 命令（约 68 个，对齐 Go 注册表）

### 读 / 扫描 / Token

`get_metadata`, `get_document`, `get_pages`, `get_selection`, `get_node`, `get_nodes_info`, `get_design_context`, `get_viewport`, `get_fonts`, `search_nodes`, `scan_text_nodes`, `scan_nodes_by_types`, `get_reactions`, `get_styles`, `get_variable_defs`, `get_local_components`, `get_annotations`, `export_tokens`

### 导出

`get_screenshot`, `export_frames_to_pdf`（`save_screenshots` 在 Go daemon 侧写文件，不经插件）

### 写 / 编辑 / 页面 / 组件

`clone_node`, `rename_node`, `batch_rename_nodes`, `set_text`, `find_replace_text`, `delete_nodes`, `set_visible`, `lock_nodes`, `unlock_nodes`, `create_frame`, `create_rectangle`, `create_ellipse`, `create_text`, `import_image`, `create_section`, `create_component`, `set_fills`, `set_strokes`, `set_corner_radius`, `set_auto_layout`, `resize_nodes`, `reparent_nodes`, `move_nodes`, `set_opacity`, `rotate_nodes`, `set_blend_mode`, `set_constraints`, `rasterize_nodes`, `navigate_to_page`, `group_nodes`, `ungroup_nodes`, `swap_component`, `detach_instance`, `add_page`, `delete_page`, `rename_page`, `reorder_nodes`

### 样式 / 变量 / 原型

`create_paint_style`, `create_text_style`, `create_effect_style`, `update_paint_style`, `delete_style`, `apply_style_to_node`, `set_effects`, `bind_variable_to_node`, `create_variable_collection`, `add_variable_mode`, `create_variable`, `set_variable_value`, `delete_variable`, `set_reactions`, `remove_reactions`

### 尚未移植

`create_grid_style`（较少用）。新增 handler 仍只写入 `code.trackman.plain.js`，勿用 `build:full`。
