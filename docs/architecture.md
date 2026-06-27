# 架构说明

## 组件

### figma-helper-daemon

单进程本地服务，默认监听 `127.0.0.1:1994`。

| 路由 | 用途 |
|------|------|
| `/ws` | Figma 插件 MCP 命令通道 |
| `/trackman-ws` | Figma 插件 TrackMan 导出通道 |
| `/v1/*` | TrackMan REST 兼容 API |
| `/assets/*` | 导出的 PNG/SVG 字节 |
| `/rpc` | MCP 适配器转发 |
| `/ping` | 服务识别（`service=figma-mcp-go`） |
| `/health` | 健康检查 |
| `/status` | 连接与版本信息 |

源码：`internal/trackman_proxy.go`、`internal/bridge.go`、`internal/leader.go`。

### figma-mcp-adapter

stdio MCP 服务器。**Codex、Cursor** 等 AI 工具启动此进程；它检测 daemon 是否运行，必要时拉起，再通过 `/rpc` 转发工具调用。

### Figma 插件

`plugin/src/code.trackman.plain.js` 为生产入口，同时维护两条 WebSocket：

- MCP：读写设计、截图、创建节点等
- TrackMan：`trackman_get_file`、`trackman_export_nodes` 等

插件命令在 plain 文件中以 ES5 实现，避免 Figma JSVM 崩溃。

### Unity TrackMan

`Packages/com.trackman.figma` 通过可配置 `FigmaApiSettings.ApiBaseUrl` 将 HTTP 请求指向本地代理，生成逻辑不变。

## 数据流（Unity 导出）

```text
1. LoginPanelFigmaElement 指定 FigmaRootPath / Query paths
2. FigmaDownloader 请求 GET /v1/files/{key}?paths=...
3. daemon -> trackman-ws -> 插件 export JSON_REST_V1
4. TrackMan 解析节点树，收集需渲染的 node id
5. GET /v1/images/{key}?ids=... -> 插件 exportAsync / clone frame
6. GET /assets/{id}.png -> 字节写入 Assets/Res/UI/FigmaExports/Images/
7. FigmaWriter 输出 UXML/USS
```

## 稳定键（非图层名）

TrackMan 关联资源不依赖图层命名：

| 资源 | 键 |
|------|-----|
| 图片填充 | `ImagePaint.imageRef` |
| 节点渲染图 | `node.id` |
| 渐变 SVG | TrackMan 内部由 paint 数据哈希 |

图层名用于 `[Query("...")]` 等人机约定。

## 离线包（备选）

可将捕获的 JSON + 图片存为本地包（`document.json`、`images/`），用于 CI 或无 Figma Desktop 场景。日常开发以本地代理为主。
