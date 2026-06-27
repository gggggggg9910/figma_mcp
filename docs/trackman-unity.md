# Unity TrackMan 集成

## 前置条件

1. 本仓库已构建：`scripts/Build-Helper.ps1`、`scripts/Build-Plugin.ps1`
2. `figma-helper-daemon` 运行中（`scripts/Start-Helper.ps1`）
3. Figma Desktop 打开目标文件，**Figma MCP Go** 插件已连接（窗口保持打开）
4. Unity 项目含 `Packages/com.trackman.figma`

## Unity 配置

### API 基址

默认官方 API：`https://api.figma.com/v1`

本地代理：

```text
http://127.0.0.1:1994/v1
```

菜单：

- **Figma → API → Use Local MCP Proxy**
- **Figma → API → Use Local MCP Proxy :1995**（换端口时）
- **Figma → API → Use Official Figma API**（恢复在线）

环境变量（当前 Editor 进程）：

```powershell
$env:FIGMA_API_BASE_URL = "http://127.0.0.1:1994/v1"
```

实现：`Packages/com.trackman.figma/Editor/Core/FigmaApiSettings.cs`

### Helper 路径

Unity 菜单 **Figma → API → Prepare Local MCP Proxy** 可启动或选择 `figma-helper-daemon.exe`。

推荐指向本仓库构建产物：

```text
E:\gameProject\Figma\Figma_MCP_Go\bin\figma-helper-daemon.exe
```

### FigmaElement 配置示例

```csharp
[FigmaRootPath = "All_UI/LoginPanel"]
[Query(".../Title_Bar/Group", DownloadImage = Download)]
```

导出前：

- **不要**在 Figma 中选中子 Vector，否则插件可能只导出选中节点
- 使用 `paths` 查询根 Frame

## 验收步骤

1. `Invoke-WebRequest http://127.0.0.1:1994/health` — `trackmanPluginConnected: true`
2. Unity Inspector → `LoginPanelFigmaElement` → **Update with Images**
3. 检查：
   - `Assets/Res/UI/FigmaExports/LoginPanel/LoginPanel.uxml`
   - 图片非 78 字节占位（洋红 `#FF00FF` 表示下载失败）
   - `.Panel-Background` 无错误 `-1px` 裁切
   - Title_Bar 箭头组 `147_298.png` 正常

## 已实现代理能力

| 阶段 | 状态 |
|------|------|
| 可配置 API Base URL | ✅ |
| `GET /v1/files/{fileKey}` + paths | ✅ |
| `GET /v1/images/...` 节点 PNG/SVG | ✅ |
| `GET /v1/files/.../images` 填充图 | ✅ 首版（遮罩裁剪可能与官方 REST 有差异） |
| `GET /v1/files/.../nodes?ids=...` | ✅ |
| `?depth=2` | 当前返回完整导出，未做浅层优化 |

## 常见问题

### 洋红占位图

Unity `FigmaDownloader` 在 HTTP 失败时写入 `InvalidPng`（约 78 字节）。查 Console 中 `Failed to download image for node=...`。

GROUP / VECTOR 节点需插件侧 clone 临时 Frame 再 `exportAsync`（见 `code.trackman.plain.js`）。

### 找不到 LoginPanel 路径

旧插件逻辑优先导出**当前选中节点**。确保未选中子节点，且 daemon 请求带 `paths` 而非仅 `ids`。

### 导出前健康检查

`FigmaLocalProxyHealth.EnsureReadyForExport()` 在下载前检查 daemon 与 `trackmanPluginConnected`。

## 相关 Unity 文件

| 文件 | 作用 |
|------|------|
| `FigmaApiSettings.cs` | API 基址 |
| `FigmaMcpGoHelper.cs` | 启动/选择 helper exe |
| `FigmaLocalProxyQuery.cs` | 本地 URL 与文档校验 |
| `FigmaLocalProxyHealth.cs` | 导出前健康检查 |
| `FigmaDownloader.cs` | 下载与图片回退 |
| `Assets/FigmaImports/*FigmaElement.cs` | 每面板导出配置 |
