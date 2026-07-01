# Figma MCP Go（4swGame 定制版）

本地 Figma MCP 服务 + Helper 守护进程 + Figma Desktop 插件。面向三类客户端：

| 客户端 | 用途 |
|--------|------|
| **Codex** | MCP stdio，读写 Figma 设计（无 REST 配额） |
| **Cursor** | MCP stdio，同上 |
| **Unity TrackMan** | REST 兼容本地代理（`http://127.0.0.1:1994/v1`，替代 `api.figma.com`） |

同一套 `figma-helper-daemon` + Figma 插件可同时服务上述工具，无需重复启动。

基于上游 [vkhanhqui/figma-mcp-go](https://github.com/vkhanhqui/figma-mcp-go) 扩展，增加了 TrackMan 导出桥接与本机 plain ES5 插件构建链。

**维护插件 / TrackMan 导出前请先读 [AGENTS.md](AGENTS.md)**（异步挂死、发布路径、验收命令）。

## 仓库结构

```text
Figma_MCP_Go/
  cmd/
    figma-helper-daemon/   # HTTP + WebSocket 守护进程（:1994）
    figma-mcp-adapter/     # stdio MCP 适配器（Codex / Cursor 等）
    figma-mcp-go/          # 一体化入口（可选）
  internal/                # Go：MCP 工具、TrackMan REST 代理、插件桥
  plugin/
    manifest.json          # Figma 插件清单
    src/code.trackman.plain.js   # 稳定入口（plain ES5，~15 KB）
    dist/                  # 构建产物 code.js + index.html
  scripts/                 # PowerShell 构建与启动脚本
  docs/                    # 详细说明
```

## 架构

```text
Codex / Cursor / 其他 MCP 客户端 (stdio)
  -> figma-mcp-adapter
  -> figma-helper-daemon (:1994)
       /ws              -> Figma 插件（MCP 命令）
       /trackman-ws     -> Figma 插件（TrackMan 导出）
       /v1/...          -> Unity TrackMan（REST 兼容）
       /assets/...      -> 缓存的 PNG/SVG

Unity TrackMan
  -> http://127.0.0.1:1994/v1/...
  -> 同上守护进程（与 MCP 共用，无需第二个 helper）
```

职责划分：

- **Figma 插件**：通过 Plugin API 导出 REST V1 文档、节点 PNG/SVG、元数据。
- **figma-helper-daemon**：HTTP 路由、资源缓存、双 WebSocket 桥。
- **TrackMan（Unity 包）**：继续生成 UXML / USS / Images，不重复实现转换逻辑。

## 快速开始

### 1. 构建

```powershell
cd E:\gameProject\Figma\Figma_MCP_Go

# Go 二进制 -> bin/
.\scripts\Build-Helper.ps1

# Figma 插件 plain 构建 -> plugin/dist/code.js
.\scripts\Build-Plugin.ps1
```

或使用 Makefile：`make build`（需本机有 `make` 与 Go）。

### 2. 安装 Figma 插件

**方式 A — 开发目录导入（推荐）**

1. Figma Desktop → **Plugins → Development → Import plugin from manifest**
2. 选择 `plugin/manifest.json`
3. 运行插件 **Figma MCP Go**，确认连接 `127.0.0.1:1994`

**方式 B — 复制到本机插件目录（默认装两处）**

```powershell
.\scripts\Install-Plugin.ps1
```

默认同步到：

- `%LOCALAPPDATA%\Figma\Plugins\Figma MCP Go`
- `D:\Program Files\Figma\plugin`

自定义目标：

```powershell
.\scripts\Install-Plugin.ps1 -FigmaPluginDirs @(
    "$env:LOCALAPPDATA\Figma\Plugins\Figma MCP Go",
    "D:\Program Files\Figma\plugin"
)
```

改完 `code.trackman.plain.js` 后执行上述命令，再在 Figma 中 `Ctrl+Alt+P` 重载插件。

### 3. 启动 Helper

```powershell
.\scripts\Start-Helper.ps1
# 或指定端口
.\scripts\Start-Helper.ps1 -Port 1995
```

健康检查：`http://127.0.0.1:1994/health`  
状态：`http://127.0.0.1:1994/status`

### 4. 配置 MCP（Codex / Cursor）

适配器路径（按本机实际位置修改）：

```text
E:\gameProject\Figma\Figma_MCP_Go\bin\figma-mcp-adapter.exe
```

适配器会自动检测 `/ping`，必要时拉起 `figma-helper-daemon`。

**Codex CLI**

```bash
codex mcp add figma-mcp-go -- "E:\gameProject\Figma\Figma_MCP_Go\bin\figma-mcp-adapter.exe"
```

或在 Codex 项目/全局 MCP 配置中写入等价 `command` + `args`。

**Cursor**

`.cursor/mcp.json` 或 VS Code `mcp.json`：

```json
{
  "mcpServers": {
    "figma-mcp-go": {
      "command": "E:\\gameProject\\Figma\\Figma_MCP_Go\\bin\\figma-mcp-adapter.exe",
      "args": []
    }
  }
}
```

**其他 MCP 工具**（Claude Desktop、VS Code Copilot 等）：同样指向 `figma-mcp-adapter.exe` 即可，协议为 stdio MCP。

### 5. Unity TrackMan

1. 打开目标 Figma 文件，运行并保持 **Figma MCP Go** 插件窗口打开
2. Unity：**Figma → API → Use Local MCP Proxy**（或设置 `FIGMA_API_BASE_URL=http://127.0.0.1:1994/v1`）
3. 在 `FigmaElement` Inspector 执行 **Update with Images**

详见 [docs/trackman-unity.md](docs/trackman-unity.md)。

## 插件构建约束（重要）

Figma Desktop 内置 JSVM 对 **Vite 压缩后的 async/generator** 不稳定，合并完整 upstream MCP bundle 会触发：

```text
InternalError: stack underflow
[jsvm-cpp] main called
```

**务必使用 plain ES5 入口：**

| 命令 | 说明 |
|------|------|
| `npm run build:trackman` | ✅ 复制 `code.trackman.plain.js`（默认） |
| `npm run build:trackman:vite` | ❌ 勿用于本机 Figma Desktop |
| `npm run build:full` | ❌ 勿用于本机 Figma Desktop |

不要把完整 MCP bundle 与 TrackMan 逻辑合并进单个 `code.js`；新 MCP handler 应逐步移植到 `code.trackman.plain.js`。

详见 [docs/plugin-build.md](docs/plugin-build.md)。

## TrackMan REST 代理端点

守护进程模拟 TrackMan 实际调用的 Figma REST 路径：

| 端点 | 用途 |
|------|------|
| `GET /v1/files/{fileKey}` | 文档 JSON（支持 `paths` 查询） |
| `GET /v1/files/{fileKey}?depth=2` | 浅层过滤 |
| `GET /v1/files/{fileKey}?ids=...` | 指定节点 |
| `GET /v1/files/{fileKey}/nodes?ids=...` | 组件节点 |
| `GET /v1/images/{fileKey}?ids=...&format=png\|svg` | 节点渲染图 |
| `GET /v1/files/{fileKey}/images` | 图片填充 `imageRef` |
| `GET /assets/{assetId}` | 缓存资源字节 |
| `GET /health` / `GET /status` | 连接与缓存状态 |

`fileKey` 仅用于路由校验；**必须在 Figma Desktop 中已打开对应文件**。

## 日常排错

| 现象 | 处理 |
|------|------|
| Unity 报 plugin not connected | 打开 Figma、运行插件、检查 `/health` 中 `trackmanPluginConnected` |
| 图片洋红 `#FF00FF` | 下载失败占位图；查 Console 中 node id；GROUP 节点需 clone 导出（已在 plain 插件实现） |
| `Cannot find node at .../LoginPanel` | 取消子节点选中；用 `paths` 导出根 Frame，勿依赖当前 selection |
| 端口占用 | `Start-Helper.ps1 -Port 1995`，Unity 同步改 API 端口 |
| 插件崩溃 stack underflow | 确认未部署 vite/full 构建；重载插件 `Ctrl+Alt+P` |

## 文档索引

- [docs/architecture.md](docs/architecture.md) — 组件与数据流
- [docs/trackman-unity.md](docs/trackman-unity.md) — Unity 集成与验收
- [docs/plugin-build.md](docs/plugin-build.md) — 插件构建与 handler 移植
- [docs/upstream.md](docs/upstream.md) — 上游项目说明与许可证

## 许可证

Go 与插件代码继承上游 **MIT License**（见 [LICENSE](LICENSE)）。本仓库为 4swGame 项目维护的定制分支。
