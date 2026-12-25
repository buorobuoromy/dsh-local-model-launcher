/**
 * dsh-local-model-launcher — 宿主半边。
 *
 * 在 DSH Web server 上注册三条本机 bridge 路由，浏览器顶栏里的开关按钮通过它们工作：
 *   POST /api/dsh-local-model-launcher/status  汇总 LM Studio 与（可选）Ollama 的就绪状态
 *   POST /api/dsh-local-model-launcher/start   启动尚未就绪的服务（二者都已就绪时幂等返回）
 *   POST /api/dsh-local-model-launcher/stop    停止仍在运行的服务（都已停止时幂等返回）
 *
 * 安全：只接受本机回环来源（loopback peer + 回环 Host/Origin + 非 cross-site）。
 * 路由声明 auth:'anonymous' 并用自己的 guard 校验，不依赖宿主的 Peer 体系。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'dsh-local-model-launcher'

const BRIDGE_PREFIX = '/api/dsh-local-model-launcher'
const MAX_BODY = 64 * 1024
const BODY_TIMEOUT_MS = 10000

const DEFAULTS = {
  workspaceDir: '',
  apiUrl: 'http://127.0.0.1:1234',
  modelId: 'qwen3.5-4b',
  startScript: 'start_local_model.ps1',
  stopScript: 'stop_local_model.ps1',
  probeTimeoutMs: 1500,
  startTimeoutMs: 360000,
  stopTimeoutMs: 120000,
  // 可选的第二个本地服务：Ollama。默认关闭，由本机 profile 的 config 开启。
  ollama: {
    enabled: false,
    apiUrl: 'http://127.0.0.1:11434',
    modelId: 'qwen3.5:4b',
    startScript: 'start_ollama.ps1',
    stopScript: 'stop_ollama.ps1',
    probeTimeoutMs: 1500,
    startTimeoutMs: 90000,
    stopTimeoutMs: 30000,
  },
}

// ---------- 回环 guard ----------

function isLoopbackAddress(address) {
  const value = String(address ?? '').trim()
  if (value.length === 0) return false
  const bare = value.startsWith('::ffff:') ? value.slice('::ffff:'.length) : value
  if (bare === '::1' || bare === '127.0.0.1') return true
  return /^127\./.test(bare)
}

function isLoopbackHostname(hostname) {
  const value = String(hostname ?? '').trim().toLowerCase()
  return value === 'localhost' || value === '127.0.0.1' || value === '[::1]' || value === '::1'
}

function isBridgeRequestAllowed(req) {
  const peer = String(req?.socket?.remoteAddress ?? '').trim()
  if (!isLoopbackAddress(peer)) return false
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return false
  const rawHost = req.headers?.host
  if (typeof rawHost === 'string' && rawHost.length > 0) {
    try {
      const hostname = new URL(`http://${rawHost}`).hostname.toLowerCase()
      if (!isLoopbackHostname(hostname)) return false
    } catch {
      return false
    }
  }
  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      const hostname = new URL(origin).hostname.toLowerCase()
      if (hostname !== 'null' && !isLoopbackHostname(hostname)) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, BODY_TIMEOUT_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) finish()
    })
    req.on('end', finish)
    req.on('error', finish)
    req.on('close', finish)
  })
}

// ---------- 探测 / 运行脚本 ----------

function tailText(text, limit = 4000) {
  const s = String(text ?? '')
  return s.length > limit ? s.slice(-limit) : s
}

function configuredServices(cfg) {
  const services = [
    {
      id: 'lmstudio',
      name: 'LM Studio',
      kind: 'openai',
      apiUrl: cfg.apiUrl,
      modelId: cfg.modelId,
      startScript: cfg.startScript,
      stopScript: cfg.stopScript,
      probeTimeoutMs: cfg.probeTimeoutMs,
      startTimeoutMs: cfg.startTimeoutMs,
      stopTimeoutMs: cfg.stopTimeoutMs,
    },
  ]
  if (cfg.ollama?.enabled === true) {
    services.push({
      id: 'ollama',
      name: 'Ollama',
      kind: 'ollama',
      apiUrl: cfg.ollama.apiUrl,
      modelId: cfg.ollama.modelId,
      startScript: cfg.ollama.startScript,
      stopScript: cfg.ollama.stopScript,
      probeTimeoutMs: cfg.ollama.probeTimeoutMs,
      startTimeoutMs: cfg.ollama.startTimeoutMs,
      stopTimeoutMs: cfg.ollama.stopTimeoutMs,
    })
  }
  return services
}

async function probeService(service) {
  const base = {
    id: service.id,
    name: service.name,
    kind: service.kind,
    apiUrl: service.apiUrl,
    modelId: service.modelId,
    models: [],
    online: false,
    modelReady: false,
  }
  const endpoint = service.kind === 'ollama' ? `${service.apiUrl}/api/tags` : `${service.apiUrl}/v1/models`
  try {
    const res = await fetch(endpoint, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(Number(service.probeTimeoutMs) || 1500),
    })
    if (!res.ok) return { ...base, state: 'offline', detail: `HTTP ${res.status}` }
    const json = await res.json().catch(() => null)
    const models = service.kind === 'ollama'
      ? (Array.isArray(json?.models)
          ? json.models.map((m) => (typeof m?.name === 'string' ? m.name : typeof m?.model === 'string' ? m.model : '')).filter(Boolean)
          : [])
      : (Array.isArray(json?.data)
          ? json.data.map((m) => (typeof m?.id === 'string' ? m.id : '')).filter(Boolean)
          : [])
    const modelReady = models.includes(service.modelId)
    return {
      ...base,
      models,
      online: true,
      modelReady,
      state: modelReady ? 'online' : 'partial',
      detail: modelReady ? '' : `${service.modelId} not found in model list`,
    }
  } catch {
    return { ...base, state: 'offline', detail: 'not reachable' }
  }
}

async function probeStatus(cfg) {
  const services = await Promise.all(configuredServices(cfg).map(probeService))
  const primary = services[0]
  const state = services.every((s) => s.state === 'online')
    ? 'online'
    : services.every((s) => s.state === 'offline')
      ? 'offline'
      : 'partial'
  const notReady = services.filter((s) => s.state !== 'online')
  return {
    // 保留单服务时的旧字段，供原调用方使用；新字段 services 是逐服务明细。
    apiUrl: primary.apiUrl,
    modelId: primary.modelId,
    models: primary.models,
    checkedAt: new Date().toISOString(),
    online: state === 'online',
    modelReady: state === 'online',
    state,
    detail: state === 'partial'
      ? notReady.map((s) => `${s.name}: ${s.modelReady ? 'ready' : s.detail}`).join('; ')
      : '',
    services,
    readyCount: services.filter((s) => s.state === 'online').length,
    totalCount: services.length,
  }
}

function runPowerShell(scriptPath, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
        cwd,
        windowsHide: true,
        env: { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, exitCode: null, timedOut: false, stdout: '', stderr: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
      finish({ ok: false, exitCode: null, timedOut: true, stdout, stderr })
    }, Number(timeoutMs) || 120000)
    child.stdout.on('data', (d) => {
      stdout = tailText(stdout + d.toString(), 20000)
    })
    child.stderr.on('data', (d) => {
      stderr = tailText(stderr + d.toString(), 20000)
    })
    child.on('error', (error) => {
      finish({ ok: false, exitCode: null, timedOut, stdout, stderr: `${stderr}\n${String(error?.message ?? error)}` })
    })
    child.on('close', (code) => {
      finish({ ok: code === 0 && !timedOut, exitCode: code, timedOut, stdout, stderr })
    })
  })
}

function errorLine(run) {
  const lines = `${run.stdout || ''}\n${run.stderr || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const err = [...lines].reverse().find((line) => /^ERROR:/i.test(line))
  if (err) return err.replace(/^ERROR:\s*/i, '')
  if (run.timedOut) return '脚本运行超时'
  if (lines.length > 0) return lines[lines.length - 1].slice(0, 300)
  return `脚本退出码 ${run.exitCode}`
}

// ---------- 路由 ----------

function makeRoutes(cfg) {
  let current = null // { action: 'start' | 'stop', startedAt }
  const suiteLabel = cfg.ollama?.enabled === true ? '本地模型（LM Studio + Ollama）' : '本地模型'

  const status = async () => {
    const probe = await probeStatus(cfg)
    return {
      ...probe,
      busy: current !== null,
      action: current?.action ?? null,
      startedAt: current?.startedAt ?? null,
    }
  }

  const busyReply = async () => ({
    ok: false,
    busy: true,
    error: `正在${current?.action === 'stop' ? '停止' : '启动'}中，请稍候`,
    status: await status(),
  })

  const doStart = async () => {
    if (current !== null) return busyReply()
    const before = await probeStatus(cfg)
    if (before.state === 'online') {
      return { ok: true, changed: false, message: `${suiteLabel}已经在线`, status: await status() }
    }
    const targets = configuredServices(cfg).filter((service) =>
      before.services.find((probe) => probe.id === service.id)?.state !== 'online')
    current = { action: 'start', startedAt: Date.now() }
    const failures = []
    const outputs = []
    try {
      for (const service of targets) {
        if (!cfg.workspaceDir) {
          failures.push(`${service.name}：尚未配置 workspaceDir，请在 DSH profile 的 cordis.patch.yml 中填写脚本所在目录`)
          continue
        }
        const script = join(cfg.workspaceDir, service.startScript)
        if (!existsSync(script)) {
          failures.push(`${service.name}：找不到启动脚本 ${script}`)
          continue
        }
        const run = await runPowerShell(script, cfg.workspaceDir, service.startTimeoutMs)
        outputs.push(`[${service.name}]\n${[run.stdout, run.stderr].filter(Boolean).join('\n')}`.trim())
        if (!run.ok) failures.push(`${service.name}：${errorLine(run)}`)
      }
    } finally {
      current = null
    }
    const after = await status()
    const problems = [...new Set([
      ...failures,
      ...after.services
        .filter((service) => service.state !== 'online')
        .map((service) => `${service.name}未就绪${service.detail ? `：${service.detail}` : ''}`),
    ])]
    if (problems.length === 0) {
      return {
        ok: true,
        changed: true,
        message: `${suiteLabel}已上线`,
        log: tailText(outputs.join('\n\n'), 3000),
        status: after,
      }
    }
    return {
      ok: false,
      error: `启动失败：${problems.join('；')}`,
      log: tailText(outputs.join('\n\n'), 4000),
      status: after,
    }
  }

  const doStop = async () => {
    if (current !== null) return busyReply()
    const before = await probeStatus(cfg)
    if (before.state === 'offline') {
      return { ok: true, changed: false, message: `${suiteLabel}已经离线`, status: await status() }
    }
    const targets = configuredServices(cfg).filter((service) =>
      before.services.find((probe) => probe.id === service.id)?.state !== 'offline')
    current = { action: 'stop', startedAt: Date.now() }
    const failures = []
    const outputs = []
    try {
      for (const service of targets) {
        if (!cfg.workspaceDir) {
          failures.push(`${service.name}：尚未配置 workspaceDir，请在 DSH profile 的 cordis.patch.yml 中填写脚本所在目录`)
          continue
        }
        const script = join(cfg.workspaceDir, service.stopScript)
        if (!existsSync(script)) {
          failures.push(`${service.name}：找不到停止脚本 ${script}`)
          continue
        }
        const run = await runPowerShell(script, cfg.workspaceDir, service.stopTimeoutMs)
        outputs.push(`[${service.name}]\n${[run.stdout, run.stderr].filter(Boolean).join('\n')}`.trim())
        if (!run.ok) failures.push(`${service.name}：${errorLine(run)}`)
      }
    } finally {
      current = null
    }
    const after = await status()
    const problems = [...new Set([
      ...failures,
      ...after.services
        .filter((service) => service.state !== 'offline')
        .map((service) => `${service.name}仍在响应`),
    ])]
    if (problems.length === 0) {
      return {
        ok: true,
        changed: true,
        message: `${suiteLabel}已下线`,
        log: tailText(outputs.join('\n\n'), 3000),
        status: after,
      }
    }
    return {
      ok: false,
      error: `停止失败：${problems.join('；')}`,
      log: tailText(outputs.join('\n\n'), 4000),
      status: after,
    }
  }

  const route = (name, handler) => ({
    kind: 'exact',
    path: `${BRIDGE_PREFIX}/${name}`,
    // DSH 0.3.0 WebRoute 默认 auth:'required'，没有 Peer 会回 503；
    // 这是回环控制口，用自己的 guard 校验，必须显式声明 anonymous。
    auth: 'anonymous',
    handler: async (req, res) => {
      try {
        if (!isBridgeRequestAllowed(req)) {
          writeJson(res, 403, { ok: false, error: 'requests must come from the local host' })
          return
        }
        if (String(req.method ?? '').toUpperCase() !== 'POST') {
          writeJson(res, 405, { ok: false, error: `method not allowed: ${req.method ?? ''}` })
          return
        }
        await readBody(req)
        const body = await handler()
        writeJson(res, 200, body)
      } catch (error) {
        try {
          writeJson(res, 500, { ok: false, error: String(error?.message ?? error) })
        } catch {}
      }
    },
  })

  return [
    route('status', async () => ({ ok: true, status: await status() })),
    route('start', doStart),
    route('stop', doStop),
  ]
}

// ---------- Cordis 入口 ----------

export function apply(ctx, config = {}) {
  const supplied = config && typeof config === 'object' ? config : {}
  const ollama = supplied.ollama && typeof supplied.ollama === 'object' ? supplied.ollama : {}
  const cfg = { ...DEFAULTS, ...supplied, ollama: { ...DEFAULTS.ollama, ...ollama } }
  try {
    // webServer 是可选依赖；没有它（比如非 web 端）就静默跳过。
    ctx.inject(['webServer'], (sctx) => {
      if (typeof sctx.webServer?.register !== 'function') return
      const routes = makeRoutes(cfg)
      sctx.effect(
        () => routes.map((r) => sctx.webServer.register(r)),
        'dsh-local-model-launcher: bridge',
      )
    })
  } catch (error) {
    try {
      console.warn('[dsh-local-model-launcher] failed to mount bridge: ' + String(error?.message ?? error))
    } catch {}
  }
}
