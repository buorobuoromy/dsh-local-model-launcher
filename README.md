# dsh-local-model-launcher

一个轻量的 DSH 插件：把**已有的**本地模型启动/停止脚本包装成斜杠命令和一个模型工具。

它不重写启动逻辑，不安装模型运行时，也不自带权重、日志或密钥。

## 提供什么

| 类型 | 名称 | 作用 |
| --- | --- | --- |
| 斜杠命令 | `/start-local-model` | 调用既有启动脚本；已在线时不重复启动 |
| 斜杠命令 | `/local-model-status` | 只读探测 API 与目标模型是否就绪 |
| 斜杠命令 | `/stop-local-model` | 调用既有停止脚本；已离线时不重复停止 |
| 工具 | `local_model_launcher` | 同上三种能力，参数 `action: "start" \| "status" \| "stop"` |

状态取值：`online`（API 与模型都就绪）、`partial`（API 响应但目标模型不在模型列表里）、`offline`（连不上）。启动/停止进行中时返回 `busy: true`。

## 运行前提

- Windows，可调用 `powershell.exe`（Windows PowerShell 5.1 语义）。
- 已有可独立运行的启动/停止脚本，默认文件名：
  - `start_local_model.ps1`
  - `stop_local_model.ps1`
- 这两个脚本与 LM Studio 的 `llmster` / `lms` 运行时、模型目录位于同一个工作目录（脚本以 `$PSScriptRoot` 定位它们）。本插件**不安装** LM Studio、模型权重或驱动。
- DSH 提供 `commands`、`tools` 服务及 `@deepseek-ai/dsh-tools` 模块；插件自身没有第三方依赖。`package.json` 声明 `dsh >= 0.3.0-rc.1`、Node.js `>= 20`。
- 默认探测 `http://127.0.0.1:1234/v1/models`，期望模型 id 为 `qwen3.5-4b`。

## 安装

从本地目录安装（路径必须是本目录的绝对路径）：

```powershell
dsh plugin --profile desktop add "C:\absolute\path\to\dsh-local-model-launcher"
```

本机可直接用 DSH 自带 CLI：

```powershell
& 'D:\Users\qwer1\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add 'C:\Users\qwer1\Documents\deepseek-harness\default-workspace\dsh-local-model-launcher'
```

包发布到 npm 之后可改为 `dsh plugin --profile desktop add dsh-local-model-launcher`。安装或改配置后，按 DSH 提示重新加载插件或重启应用。

## 配置示例

插件自带的 `cordis.patch.yml` 只按包名插入条目，不含个人路径。安装后在当前 profile 的用户层 `cordis.patch.yml`（如 `~/.dsh/profiles/desktop/cordis.patch.yml`）中，按已有条目 `id` 追加或合并一段配置：

```yaml
- id: local-model-launcher
  config:
    workspaceDir: C:/Users/qwer1/Documents/deepseek-harness/default-workspace
    startScript: start_local_model.ps1
    stopScript: stop_local_model.ps1
    apiUrl: http://127.0.0.1:1234
    modelId: qwen3.5-4b
    probeTimeoutMs: 1500
    startupTimeoutMs: 360000
    stopTimeoutMs: 120000
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceDir` | 空 | 现有脚本所在目录的**绝对路径**。为空时插件仍可加载，但启动/停止会报错提醒配置。 |
| `startScript` / `stopScript` | `start_local_model.ps1` / `stop_local_model.ps1` | 相对 `workspaceDir` 的脚本名或绝对路径。 |
| `apiUrl` | `http://127.0.0.1:1234` | 仅用于 `GET /v1/models` 探测；改它不会改变脚本监听的端口。 |
| `modelId` | `qwen3.5-4b` | 仅用于判断目标模型是否就绪；改它不会让脚本加载别的模型。 |
| `probeTimeoutMs` | `1500` | 单次状态探测超时。 |
| `startupTimeoutMs` / `stopTimeoutMs` | `360000` / `120000` | 插件等待脚本返回的包装器超时；超时只终止等待用的 PowerShell 进程。 |

### 关于「模型路径、端口、日志目录」

截至 2026-12-22，工作区里既有的两个脚本**不接收参数或环境变量**：模型 key（`qwen3.5-4b`）、端口 `1234`、日志目录 `llmster\daemon_out_*.log` / `daemon_err_*.log`、加载参数（Vulkan、`--gpu max -c 8192 --parallel 1`）以及脚本内部的等待超时都写死在脚本里。因此本插件不提供会误导人的 `modelPath`、`port`、`logDir` 配置项；`startupTimeoutMs` 也不会覆盖脚本内部循环的超时。要真正把这几项变成可配置项，需要先把既有脚本做最小参数化，再让插件传参。

## 行为说明

- 启动：先探测；模型已在线则返回成功但不重复运行脚本。否则在超时内运行启动脚本，结束后重新探测，只有脚本成功退出且模型就绪才算成功。
- 停止：先探测；已离线则成功但不重复运行脚本。否则运行停止脚本并重新探测，API 不再响应才算成功。
- 失败时优先显示脚本输出的 `ERROR:` 行，其次显示最后一行输出；工具结果同时带上最新探测状态。
- 这是对已有脚本的薄包装，不处理端口冲突、驱动异常、模型缺失等脚本自身的问题，也不执行任何模型推理。

## 发布（维护者）

```powershell
node --check index.js
npm pack --dry-run
npm login        # 需要已有 npm 账号与登录凭证
npm publish --access public
```

发布需要 npm 凭证；本仓库未配置发布凭证，也未执行发布。

MIT License。
