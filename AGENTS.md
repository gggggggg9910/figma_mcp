# AGENTS.md — Figma MCP Go / TrackMan 插件

给 AI Agent 与维护者的**硬性约束**。详细构建步骤见 [docs/plugin-build.md](docs/plugin-build.md)，Unity 对接见 [docs/trackman-unity.md](docs/trackman-unity.md)。

## 生产代码唯一入口

| 改哪里 | 是否生效 |
|--------|----------|
| `plugin/src/code.trackman.plain.js` | ✅ 生产 |
| `plugin/src/trackman.ts` 等 TS | ❌ 仅参考；**必须手工同步**到 plain.js |
| `npm run build:trackman` | 复制 plain → `plugin/dist/code.js` |
| `npm run build:trackman:vite` / `build:full` | ❌ **禁止**用于 Figma Desktop（stack underflow） |

改完插件或 Go 后**必须发布到本机**，不能只改仓库里的源码：

```powershell
# 插件 → 本机 Figma 目录（含 D:\Program Files\Figma\plugin）
.\scripts\Install-Plugin.ps1

# Helper → bin + trackman-bridge\helper，并重启 :1994
# Unity 侧也可跑：4swGame\Scripts\Install-FigmaMcpHelper.ps1
.\scripts\Build-Helper.ps1
```

Figma 中：**关掉插件窗口 → 重新打开 → Ctrl+Alt+P**。仅重载有时**清不掉**已挂死的导出队列。

确认 manifest 指向已安装目录，例如 `D:\Program Files\Figma\plugin\manifest.json`，不要误用未同步的 `trackman-bridge\source\...\plugin` 旧副本。

---

## 异步 / 导出：会导致「一直卡住」的调用（必读）

Figma Desktop 插件里，**在 `figma.ui.onmessage` 回调栈上直接调用**下列 API，常会**永久挂起**（无异常、无超时），表现为：

- Go `/v1/files/...`、Unity 进度条一直等
- 插件 UI 显示 Working / 请求 pending
- 后续 `navigate`、`get_file` 全部超时

手动在 Figma 里 Export 正常，但插件 HTTP 无响应——典型就是踩了这条规则。

### 必须经 `enqueueExport` 串行队列的调用

`code.trackman.plain.js` 中的 `enqueueExport`（Promise 链）用于所有会触发 **Plugin API 导出/渲染** 的路径：

| API / 场景 | 要求 |
|------------|------|
| `node.exportAsync({ format: "PNG" \| "SVG" \| ... })` | ✅ 已在 PNG 路径使用 `enqueueExport` |
| `node.exportAsync({ format: "JSON_REST_V1" })`（`exportRestNode`） | ✅ 叶子层 `enqueueExport`（同 PNG）；**禁止** handler 再包一层（嵌套死锁） |
| `trackman_get_file` / `trackman_get_nodes` | ✅ `needsMainTimerDefer` → `mainRequestQueue`；handler **不**包 `enqueueExport` |
| `trackman_navigate_to_page` | ✅ 仅 handler 层 `enqueueExport`（轻量切页，**不**进 `mainRequestQueue`） |
| `trackman_export_nodes` / `get_screenshot` / `rasterize_nodes` | ✅ `needsMainTimerDefer` + 叶子 `enqueueExport` |

**新增 TrackMan handler 时**：凡会调用 `exportAsync` / `exportNodeBytes` / clone 帧导出 → (1) 列入 `needsMainTimerDefer` 脱离 `onmessage` 栈；(2) 在**叶子函数**（如 `exportRestNode`、`exportTrackmanNodeAsset`）入 `enqueueExport`，**不要** handler 与叶子双层 `enqueueExport`。

### `mainRequestQueue` + `setInterval`（`needsMainTimerDefer`）

`needsMainTimerDefer` → `mainRequestQueue` → `processMainRequestQueue`（500ms tick + `setTimeout(0)`），与 PNG 导出同路径。  
`trackman_get_file` / `trackman_get_nodes` 必须先走此队列；`trackman_navigate_to_page` **不进**此队列（仅 handler 层 `enqueueExport`）。REST/PNG 的实际 `exportAsync` 仍在叶子 `enqueueExport` 串行。入队后须立刻 `processMainRequestQueue()`，不要只等 500ms tick。

重 MCP 读（`get_document`、`get_selection`、`get_nodes_info`、`get_design_context`）也须 `needsMainTimerDefer`，否则会堵死 TrackMan 导出队列。

队列有 **45s 看门狗**（`MAIN_REQUEST_WATCHDOG_MS`）；挂死后需重开插件，不能假设 `Ctrl+Alt+P` 一定恢复。

### 切页（`documentAccess: dynamic-page`）

```javascript
// ❌ 会报错或行为异常
figma.currentPage = page;

// ✅
await page.loadAsync();
await figma.setCurrentPageAsync(page);
```

### 超时

- 单次 REST 节点：`exportRestNode` 内 `withTimeout(..., 90000)`
- 整次 `trackman_get_file`：`TRACKMAN_FILE_EXPORT_TIMEOUT_MS`（90s）
- Go bridge：`pluginRequestTimeout` 120s  
- Unity 图片 HTTP：`LocalProxyImageRequestTimeout` 120s（正常单张 PNG **~100ms**；分钟级超时见下）
- **`handleImages` 禁止**后台 `go batchExportAssets`：会占 `exportMu`，阻塞 `GET /assets/{id}.png`
- 插件 **`mainRequestQueue`**：`trackman_export_nodes` 走 **fast 队头**；已在 main worker 上的 PNG 用 `scheduleExportWork`（勿再 `enqueueExport` 排队等 `get_file` REST）
- 客户端超时后 Go 发 `cancel_request`；插件 60s 内应结束 `trackman_export_nodes`，避免占死队列

---

## Unity Editor（`com.trackman.figma`）— 也会「一直卡住」

与 Figma 插件队列**独立**的另一类死锁：验收菜单在 **Editor 主线程** 上 `PumpUntilComplete` + `async` + **`HttpClient.SendAsync`**。

### 典型现象

| 侧 | 表现 |
|----|------|
| **shell / MCP** | `GET /v1/files/local?paths=Common/Component` **< 1s** 返回 200 |
| **Unity** | `Editor.log` 停在 `Figma local proxy file request ...`，**数分钟**无 `Parsing` / `file received` |
| **Go `/status`** | `trackmanBridge.pending` 常为 **0**（请求卡在 Unity 客户端，未真正完成 await） |

容易误判为「Figma 又挂了」——先用 `4swGame\Scripts\Test-FigmaTrackmanExport.ps1` 或 `Invoke-WebRequest` 排除代理侧。

### 根因

`FigmaCommonExportAcceptance.Execute` → `PumpUntilComplete(RunAsync())` 在主线程空转 `QueuePlayerLoopUpdate`，而 `FigmaDownloader` / `Api` 里 `await httpClient.SendAsync(...)` 的延续要派回 **Unity 同步上下文** → 主线程等 Task、Task 等主线程，**永久互锁**。  
`HttpClient.Timeout = Infinite`（本地代理）时，连超时都不会触发，表现为「卡几分钟」。

### 本地代理 HTTP 约定（硬性）

**`FigmaApiSettings.IsLocalProxy` 为 true 时**，Editor 导出链路**禁止**再对 `127.0.0.1:1994` 使用异步 `HttpClient` 等待响应：

| 位置 | 要求 |
|------|------|
| `Editor/Core/Api.cs` | `GetJsonAsync` / `SendHttpAsync` 走同步 `HttpWebRequest`，用 **`Task.FromResult(...)`** 返回（已完成 Task，避免挂起同步上下文） |
| `Editor/Core/Api.cs` | `ConvertOnBackgroundAsync` 本地代理用 `Task.FromResult(JsonUtility.FromJson<...>)` |
| `Editor/Core/Assets/CachedAssets.cs` | `LoadAsync` / `SaveAsync` 用同步 `File.ReadAllText` / `WriteAllText` + `Task.CompletedTask` |
| `Editor/FigmaDownloader.cs` | 本地图片 `ReadAsByteArrayAsync` 等对 in-memory 响应可 `.GetAwaiter().GetResult()`；**不要**在菜单验收路径引入新的 `await File.*Async` / `await HttpClient.*` |

远程官方 `api.figma.com` 仍可用异步 `HttpClient`。

### 日志怎么判断过关

验收跑通时，`Editor.log` 应出现顺序：

1. `Figma local proxy file request (timeout 120s, sync): ...`
2. `Figma local proxy file received (xxxxx chars). Parsing...`
3. `Parsing Figma file` / 后续 Downloading images

若只有第 1 行、长时间无第 2 行，且 shell 同一 URL 很快 → 查 Unity 死锁，**不是**先改插件。

### 无 Unity 冒烟测试

```powershell
# 在 4swGame 根目录
.\Scripts\Test-FigmaTrackmanExport.ps1 -Repeat 3
```

通过后再跑 Unity：`Figma → Export Common Component (Acceptance)`。

---

## 改代码检查清单（提交 / 验收前）

1. [ ] 修改的是 `code.trackman.plain.js`（TS 已同步）
2. [ ] 运行 `.\scripts\Install-Plugin.ps1`（必要时重装 helper）
3. [ ] Figma **关闭并重新打开**插件，`Ctrl+Alt+P`
4. [ ] `Invoke-WebRequest http://127.0.0.1:1994/v1/files/local?paths=Common/Component` **< 5s** 返回 200
5. [ ] 若有 `/v1/navigate`：`POST .../v1/navigate?pageName=Common` 返回 `pageId`，不是 404 / 不是 `skipped`
6. [ ] `.\Scripts\Test-FigmaTrackmanExport.ps1`（4swGame）通过
7. [ ] Unity：`Figma → Export Common Component (Acceptance)` 日志出现 `file received ... Parsing`

### 快速判断卡在哪

| 现象 | 优先查 |
|------|--------|
| `/v1/navigate` 404 | 旧 `figma-helper-daemon`（`trackman-bridge\helper`）未更新 |
| navigate / files 均超时，health 正常 | 插件队列挂死 → 重开插件；查是否新增未入队的 `exportAsync` |
| **shell/MCP 快、Unity 卡在 file request** | Unity Editor 死锁（见上节）或 **图片阶段** `LocalProxyImageRequestTimeout` 过短 |
| shell 第一次 `files/local` 慢、第二次快 | Go `pathFileCaches` / 插件冷启动；可接受；Unity 已 120s 超时 |
| 改了代码 Figma 仍旧行为 | manifest 路径错 / 未 Install-Plugin / 未重开插件 |

---

## Go 代理（TrackMan REST）

- Unity 使用 `http://127.0.0.1:1994/v1`，**不是** `api.figma.com`
- `trackman_get_file` 的切页在**插件** `exportFileCore` 内完成；代理侧不必重复 navigate（避免双倍请求堵队列）
- 本机可能同时存在多套 helper；以 **1994 端口进程 Path** 为准，不要假设一定是 `Figma_MCP_Go\bin`

---

## 相关文档

- [docs/plugin-build.md](docs/plugin-build.md) — 构建、禁止项、handler 列表
- [docs/architecture.md](docs/architecture.md) — 双 WebSocket、daemon 结构
- [docs/trackman-unity.md](docs/trackman-unity.md) — Unity TrackMan 包约定
- Unity 项目：`4swGame\Scripts\Install-FigmaMcpHelper.ps1`、`Packages\com.trackman.figma`
