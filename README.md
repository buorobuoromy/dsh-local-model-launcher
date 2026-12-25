# dsh-local-model-launcher

一个给 DSH Web 用的本地模型开关。它在**会话页右上角工具栏**放一个电源图标，用一个按钮启停、查看本机 LM Studio 与可选 Ollama 的状态。脚本、模型权重和运行时都不在 npm 包里。

## 功能

| 按钮 | 状态 | 点击 |
| --- | --- | --- |
| 绿色 | 已启用的服务全部就绪 | 停止 |
| 黄色 | 只有部分服务就绪（或正在启停，图标旋转） | 只启动未就绪的服务；已就绪的不动 |
| 灰色 | 所有已启用服务离线 | 启动 |

- 每 5 秒做一次只读探测；LM Studio 看 `GET {apiUrl}/v1/models` 是否包含 `modelId`，Ollama 看 `GET {apiUrl}/api/tags` 是否包含 `modelId`。不会调用模型生成。
- 启停前先探测，脚本退出后再复查；结果以短提示显示在按钮下方。启动/停止只对状态不是目标的已启用服务执行，已有任务运行时忽略重复点击。
- 顶栏按钮在打开一个会话后显示（空白新会话页的 leading 位置由 DSH/unlag 使用）。

## 运行前提

- Windows + PowerShell 5.1 或更新版本；Node.js >= 20；DSH >= 0.3.0-rc.1。
- 自备可独立运行的启停脚本。默认文件名（相对 `workspaceDir`，必须在已配置的目录中存在）：
  - LM Studio：`start_local_model.ps1`、`stop_local_model.ps1`
  - Ollama（可选）：`start_ollama.ps1`、`stop_ollama.ps1`
- 脚本是接口契约：启动脚本应退出 0 且退出时服务/模型已就绪；停止脚本应退出 0 且退出时服务不再响应。脚本内部如何处理后台进程、模型加载、端口和日志由用户自己的实现决定。
- 本插件不安装 LM Studio / Ollama，不下载模型，不携带模型权重、日志、API 密钥、运行时或脚本。请确保自己的脚本启动的服务与下面配置的 URL、模型 id 一致。

## 安装

```powershell
dsh plugin --profile desktop add dsh-local-model-launcher@1.0.0
```

可在 DSH 插件市场搜索 `buorobuoromy/dsh-local-model-launcher`（上架状态以市场列表为准）。如果 DSH 已运行，按会话顶栏的 unlag 刷新按钮（↻，在电源按钮左侧）或重新打开应用，使客户端半边重新加载。安装后首次客户端加载会读取最新 bundle 图。

## 配置

安装后的默认 `cordis.patch.yml` 中 `workspaceDir` 是空字符串，只放置了中性的默认值；**启动前必须在 DSH profile 的用户层 `cordis.patch.yml` 中覆盖本插件 id 的配置**，至少提供 `workspaceDir`。示例（路径改成你的脚本目录）：

```yaml
- id: local-model-launcher
  config:
    workspaceDir: 'C:\path\to\your\local-model-scripts'
    # 下面均是默认值，可按需覆盖
    apiUrl: http://127.0.0.1:1234
    modelId: qwen3.5-4b
    startScript: start_local_model.ps1
    stopScript: stop_local_model.ps1
    probeTimeoutMs: 1500
    startTimeoutMs: 360000
    stopTimeoutMs: 120000
    ollama:
      enabled: false
      apiUrl: http://127.0.0.1:11434
      modelId: qwen3.5:4b
      startScript: start_ollama.ps1
      stopScript: stop_ollama.ps1
      probeTimeoutMs: 1500
      startTimeoutMs: 90000
      stopTimeoutMs: 30000
```

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceDir` | `''` | **必填的实际使用配置**：脚本目录的绝对路径；留空时状态可看，但点击启动/停止会返回缺少配置的错误 |
| `apiUrl` / `modelId` | `http://127.0.0.1:1234` / `qwen3.5-4b` | LM Studio 的 OpenAI 兼容 `/v1/models` 端点与模型 id；`apiUrl` 不带尾部斜杠 |
| `startScript` / `stopScript` | `start_local_model.ps1` / `stop_local_model.ps1` | 相对 `workspaceDir` 的脚本文件名 |
| `probeTimeoutMs` | `1500` | 单次探测 HTTP 超时 |
| `startTimeoutMs` / `stopTimeoutMs` | `360000` / `120000` | 等待每个服务脚本的超时；超时会结束等待用的 PowerShell 进程并报错 |
| `ollama.enabled` | `false` | 设为 `true` 才把 Ollama 纳入按钮和状态汇总 |
| `ollama.apiUrl` / `modelId` | `http://127.0.0.1:11434` / `qwen3.5:4b` | Ollama `/api/tags` 端点与模型 id |
| `ollama.startScript` / `stopScript` | `start_ollama.ps1` / `stop_ollama.ps1` | 相对 `workspaceDir` 的 Ollama 脚本 |
| `ollama.probeTimeoutMs` | `1500` | Ollama 单次探测超时 |
| `ollama.startTimeoutMs` / `stopTimeoutMs` | `90000` / `30000` | 等待每个 Ollama 脚本的超时 |

`ollama.enabled: false` 是单服务模式（仅 LM Studio）。`ollama.enabled: true` 时：两个都就绪为绿；只有其一就绪或离线为黄，点击只补启动未就绪项；两个都离线为灰，点击依次启动两者。模型路径、端口、日志位置、启动重试等是脚本内部的配置，插件只负责调用脚本并探测最终结果；要改变实际端口/模型请同时修改脚本和这里的 URL/id。

## 宿主接口与安全

Web 端通过以下三条**仅接受本机回环来源**的 POST 路由工作（请求体为空 JSON）：

- `POST /api/dsh-local-model-launcher/status`
- `POST /api/dsh-local-model-launcher/start`
- `POST /api/dsh-local-model-launcher/stop`

`status` 返回 `{ ok: true, status }`；`start/stop` 返回 `{ ok, changed?, message?, error?, log?, status }`。`status.state` 为 `online` / `partial` / `offline`，`services[]` 给出逐服务的 `id/name/apiUrl/modelId/models/online/modelReady/state/detail`，顶层 `readyCount/totalCount` 统计已启用服务；旧的顶层 `apiUrl/modelId/models` 保留指向 LM Studio。请求处理检查 loopback peer、Host、Origin 与 `sec-fetch-site`；路由只暴露本机脚本的既有操作，不接受任意命令、脚本路径或 URL 作为请求参数。脚本输出只保留日志尾部用于诊断，不写回包或浏览器存储。

## 验证边界

已在 Windows + DSH 0.3.0-rc.1 实测绿色停止两者、灰色从全离线启动两者、黄色只补齐缺失的 Ollama，以及最终 `online`、`2/2` 的 UI 状态；发布文件另做 `node --check`、JSON/YAML 解析、`npm pack` 内容检查与公开版本一致性校验。模型生成质量、吞吐，以及不同机器上自备脚本的行为不在插件验证范围内；本仓库不包含发布者自己的脚本和运行时。

## 许可

[MIT](./LICENSE)
