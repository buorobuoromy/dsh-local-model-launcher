/**
 * dsh-local-model-launcher
 *
 * A thin DSH wrapper around two existing PowerShell scripts:
 *   start_local_model.ps1  -> start the local model service
 *   stop_local_model.ps1   -> stop the local model service
 *
 * The plugin does not bundle or rewrite the launcher. It only registers
 * three slash commands and one model-facing tool that call those scripts.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-local-model-launcher'
export const inject = ['commands', 'tools']

const LABEL = 'dsh-local-model-launcher'
const MAX_CAPTURE_CHARS = 20_000
/** setTimeout's maximum delay; also a sane upper bound for wrapper timeouts. */
const MAX_TIMEOUT_MS = 2_147_483_647

const DEFAULTS = {
  workspaceDir: '',
  startScript: 'start_local_model.ps1',
  stopScript: 'stop_local_model.ps1',
  apiUrl: 'http://127.0.0.1:1234',
  modelId: 'qwen3.5-4b',
  probeTimeoutMs: 1_500,
  startupTimeoutMs: 360_000,
  stopTimeoutMs: 120_000,
}

/** The one start/stop currently owned by this plugin instance, if any. */
let inFlight = null

function readConfig(raw) {
  const config = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const stringValue = (key, fallback) => {
    const value = config[key] === undefined ? fallback : config[key]
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TypeError(`${LABEL}: 配置项 ${key} 必须是非空字符串`)
    }
    return value.trim()
  }
  const timeoutValue = (key, fallback) => {
    const value = config[key] === undefined ? fallback : config[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
      throw new TypeError(`${LABEL}: 配置项 ${key} 必须是大于 0 的超时毫秒数（不超过 ${MAX_TIMEOUT_MS}）`)
    }
    return Math.floor(value)
  }

  const rawWorkspace = config.workspaceDir === undefined ? DEFAULTS.workspaceDir : config.workspaceDir
  if (typeof rawWorkspace !== 'string') {
    throw new TypeError(`${LABEL}: 配置项 workspaceDir 必须是字符串`)
  }
  const workspaceDir = rawWorkspace.trim()
  if (workspaceDir !== '' && !isAbsolute(workspaceDir)) {
    throw new TypeError(`${LABEL}: 配置项 workspaceDir 必须是绝对路径（或留空）`)
  }

  const apiUrl = stringValue('apiUrl', DEFAULTS.apiUrl).replace(/\/+$/u, '')
  try {
    const url = new URL(apiUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol')
  } catch {
    throw new TypeError(`${LABEL}: 配置项 apiUrl 必须是 http(s) URL`)
  }

  return {
    workspaceDir,
    startScript: stringValue('startScript', DEFAULTS.startScript),
    stopScript: stringValue('stopScript', DEFAULTS.stopScript),
    apiUrl,
    modelId: stringValue('modelId', DEFAULTS.modelId),
    probeTimeoutMs: timeoutValue('probeTimeoutMs', DEFAULTS.probeTimeoutMs),
    startupTimeoutMs: timeoutValue('startupTimeoutMs', DEFAULTS.startupTimeoutMs),
    stopTimeoutMs: timeoutValue('stopTimeoutMs', DEFAULTS.stopTimeoutMs),
  }
}

function scriptPath(cfg, script) {
  return isAbsolute(script) ? script : join(cfg.workspaceDir, script)
}

/** Read-only readiness probe: GET /v1/models, no model inference. */
async function probe(cfg) {
  const base = {
    apiUrl: cfg.apiUrl,
    modelId: cfg.modelId,
    checkedAt: new Date().toISOString(),
    online: false,
    modelReady: false,
    state: 'offline',
    models: [],
    detail: '',
  }
  try {
    const response = await fetch(`${cfg.apiUrl}/v1/models`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(cfg.probeTimeoutMs),
    })
    if (!response.ok) {
      return { ...base, detail: `API 返回 HTTP ${response.status}` }
    }
    const payload = await response.json().catch(() => null)
    const models = Array.isArray(payload?.data)
      ? [...new Set(payload.data.map((item) => (typeof item?.id === 'string' ? item.id : null)).filter(Boolean))]
      : []
    const modelReady = models.includes(cfg.modelId)
    return {
      ...base,
      online: true,
      modelReady,
      state: modelReady ? 'online' : 'partial',
      models,
      detail: modelReady ? '' : `API 已响应，但模型列表中没有 ${cfg.modelId}`,
    }
  } catch (error) {
    const errorName = error && typeof error === 'object' ? error.name : ''
    const code = error?.cause?.code ?? error?.code
    const detail = errorName === 'TimeoutError' || errorName === 'AbortError'
      ? `探测超时（${cfg.probeTimeoutMs} ms）`
      : code ? `无法连接（${code}）` : '无法连接'
    return { ...base, detail }
  }
}

function withBusy(probed) {
  return {
    ...probed,
    busy: inFlight !== null,
    action: inFlight?.action ?? null,
    startedAt: inFlight?.startedAt ?? null,
  }
}

async function statusOf(cfg) {
  return withBusy(await probe(cfg))
}

function appendCapped(current, chunk) {
  return (current + chunk).slice(-MAX_CAPTURE_CHARS)
}

/**
 * Run an existing PowerShell script without a console window. The wrapper
 * timeout only bounds how long this plugin waits; it does not change any
 * timeout or process handling inside the script.
 */
function runPowerShell(file, cwd, timeoutMs) {
  return new Promise((resolveRun) => {
    let child
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file],
        { cwd, windowsHide: true, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (error) {
      resolveRun({
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        spawnError: error instanceof Error ? error.message : String(error),
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer

    const finish = (run) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun(run)
    }

    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk) => { stdout = appendCapped(stdout, String(chunk)) })
    child.stderr?.on('data', (chunk) => { stderr = appendCapped(stderr, String(chunk)) })
    child.once('error', (error) => {
      finish({ ok: false, exitCode: null, timedOut, stdout, stderr, spawnError: error.message })
    })
    child.once('close', (code) => {
      finish({ ok: !timedOut && code === 0, exitCode: code, timedOut, stdout, stderr, spawnError: null })
    })
  })
}

function clipLine(line) {
  return line.length > 300 ? `${line.slice(0, 297)}...` : line
}

/** Extract a short, useful failure reason from a finished wrapper run. */
function reasonOf(run, timeoutMs, verb) {
  if (run.spawnError) return `无法启动 PowerShell：${clipLine(run.spawnError)}`
  if (run.timedOut) {
    return `${verb}脚本超过 ${timeoutMs} ms 未返回，已终止等待用的 PowerShell 进程；脚本拉起的后台服务可能仍在${verb === '启动' ? '启动' : '退出'}，请用 local-model-status（或斜杠命令 /local-model-status）确认状态。`
  }
  const lines = `${run.stdout}\n${run.stderr}`
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^ERROR:/i.test(lines[i])) return clipLine(lines[i].replace(/^ERROR:\s*/i, ''))
  }
  if (lines.length > 0) return clipLine(lines[lines.length - 1])
  return `脚本退出码 ${run.exitCode}`
}

function stateLabel(status) {
  if (status.busy) return status.action === 'stop' ? '正在停止…' : '正在启动…'
  if (status.state === 'online') return '在线（模型已就绪）'
  if (status.state === 'partial') return 'API 在线，但目标模型未就绪'
  return '离线'
}

function formatStatus(status) {
  const lines = [
    `状态：${stateLabel(status)}`,
    `地址：${status.apiUrl}`,
    `模型：${status.modelId}`,
  ]
  if (status.models.length > 0) lines.push(`模型列表：${status.models.join(', ')}`)
  if (!status.busy && status.detail) lines.push(`详情：${status.detail}`)
  if (status.busy && status.startedAt) lines.push(`开始时间：${status.startedAt}`)
  return lines
}

function renderResult(result) {
  return [result.message, ...formatStatus(result.status)].join('\n')
}

function missingWorkspaceResult(cfg, probed) {
  return {
    ok: false,
    changed: false,
    message: '尚未配置 workspaceDir。请在 profile 的 cordis.patch.yml 中，为 local-model-launcher 设置 workspaceDir 为现有启动脚本所在的绝对路径。',
    status: withBusy(probed),
  }
}

async function busyResult(cfg) {
  const action = inFlight?.action
  const status = await statusOf(cfg)
  return {
    ok: false,
    changed: false,
    message: status.busy
      ? `本地模型正在${action === 'stop' ? '停止' : '启动'}，请等当前操作结束后再试。`
      : '上一个操作刚刚结束，请重试。',
    status,
  }
}

async function getStatus(cfg) {
  const status = await statusOf(cfg)
  return { ok: true, message: `本地模型状态：${stateLabel(status)}`, status }
}

async function startModel(cfg) {
  if (inFlight) return busyResult(cfg)
  const before = await probe(cfg)
  if (before.state === 'online') {
    return { ok: true, changed: false, message: '本地模型已经在线（模型已就绪），无需重复启动。', status: withBusy(before) }
  }
  if (!cfg.workspaceDir) return missingWorkspaceResult(cfg, before)
  const file = scriptPath(cfg, cfg.startScript)
  if (!existsSync(file)) {
    return {
      ok: false,
      changed: false,
      message: `找不到启动脚本：${file}。请检查配置项 workspaceDir 与 startScript。`,
      status: withBusy(before),
    }
  }
  if (inFlight) return busyResult(cfg)

  inFlight = { action: 'start', startedAt: new Date().toISOString() }
  let run
  try {
    run = await runPowerShell(file, cfg.workspaceDir, cfg.startupTimeoutMs)
  } finally {
    inFlight = null
  }
  const after = await statusOf(cfg)

  if (run.ok && after.state === 'online') {
    return {
      ok: true,
      changed: true,
      message: '本地模型已上线。',
      status: after,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
    }
  }
  const reason = run.ok
    ? `启动脚本已成功退出，但探测未发现 ${cfg.modelId} 就绪`
    : reasonOf(run, cfg.startupTimeoutMs, '启动')
  return {
    ok: false,
    changed: false,
    message: `启动失败：${reason}`,
    status: after,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
  }
}

async function stopModel(cfg) {
  if (inFlight) return busyResult(cfg)
  const before = await probe(cfg)
  if (before.state === 'offline') {
    return { ok: true, changed: false, message: '本地模型已经离线，无需重复停止。', status: withBusy(before) }
  }
  if (!cfg.workspaceDir) return missingWorkspaceResult(cfg, before)
  const file = scriptPath(cfg, cfg.stopScript)
  if (!existsSync(file)) {
    return {
      ok: false,
      changed: false,
      message: `找不到停止脚本：${file}。请检查配置项 workspaceDir 与 stopScript。`,
      status: withBusy(before),
    }
  }
  if (inFlight) return busyResult(cfg)

  inFlight = { action: 'stop', startedAt: new Date().toISOString() }
  let run
  try {
    run = await runPowerShell(file, cfg.workspaceDir, cfg.stopTimeoutMs)
  } finally {
    inFlight = null
  }
  const after = await statusOf(cfg)

  if (run.ok && after.state === 'offline') {
    return {
      ok: true,
      changed: true,
      message: '本地模型已下线。',
      status: after,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
    }
  }
  const reason = run.ok
    ? `停止脚本已成功退出，但 ${cfg.apiUrl} 仍然可以访问`
    : reasonOf(run, cfg.stopTimeoutMs, '停止')
  return {
    ok: false,
    changed: false,
    message: `停止失败：${reason}`,
    status: after,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
  }
}

export function apply(ctx, rawConfig = {}) {
  const cfg = readConfig(rawConfig)

  const runAction = (action) => {
    if (action === 'start') return startModel(cfg)
    if (action === 'stop') return stopModel(cfg)
    return getStatus(cfg)
  }

  const commandHandler = async (action) => {
    const result = await runAction(action)
    return { kind: result.ok ? 'success' : 'error', text: renderResult(result) }
  }

  ctx.effect(() => [
    ctx.commands.register({
      definitionId: `${LABEL}:start`,
      name: 'start-local-model',
      description: '启动本地小模型服务（通过既有启动脚本）',
      handler: () => commandHandler('start'),
    }),
    ctx.commands.register({
      definitionId: `${LABEL}:status`,
      name: 'local-model-status',
      description: '查看本地小模型 API 与目标模型是否就绪',
      handler: () => commandHandler('status'),
    }),
    ctx.commands.register({
      definitionId: `${LABEL}:stop`,
      name: 'stop-local-model',
      description: '停止本地小模型服务（通过既有停止脚本）',
      handler: () => commandHandler('stop'),
    }),
  ], `${LABEL}: slash commands`)

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'local_model_launcher',
    description: '管理由现有启动脚本控制的本地小模型服务。action=start 启动（已就绪则不重复启动），status 只读探测 API 与目标模型状态，stop 停止（已离线则不重复停止）。启动可能耗时数十秒到数分钟。该工具只调用启动脚本，不执行模型推理。',
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'status', 'stop'],
        required: true,
        description: '要执行的动作：start 启动，status 查看状态，stop 停止',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    timeoutMs: Math.max(cfg.startupTimeoutMs, cfg.stopTimeoutMs) + 30_000,
    execute: async (args) => {
      const result = await runAction(args.action)
      return renderResult(result)
    },
  })), `${LABEL}: model tool`)
}
