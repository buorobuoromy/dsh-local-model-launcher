/**
 * dsh-local-model-launcher — 浏览器半边。
 *
 * 在 DSH Web 会话顶栏（会话页的 utilities 座位）放一个电源图标按钮，用来一起
 * 启动/停止本机 LM Studio（qwen3.5-4b）与 Ollama（qwen3.5:4b）。
 * 所有动作走宿主侧注册的 HTTP bridge（三条 POST）：
 *   POST /api/dsh-local-model-launcher/status  探测 /v1/models
 *   POST /api/dsh-local-model-launcher/start   运行 start_local_model.ps1
 *   POST /api/dsh-local-model-launcher/stop    运行 stop_local_model.ps1
 *
 * 状态颜色：绿 = 两个服务就绪；黄 = 部分就绪或正在启停；灰 = 离线；半透明 = 检查中。
 */
const SWITCH_MODULE = {
  id: 'dsh-local-model-launcher',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BRIDGE = '/api/dsh-local-model-launcher'
    const LABEL = '本地模型开关'
    const POLL_MS = 5000
    const STATUS_TIMEOUT_MS = 8000
    const START_TIMEOUT_MS = 460000
    const STOP_TIMEOUT_MS = 180000

    const WRAP_STYLE = { position: 'relative', display: 'inline-flex', alignItems: 'center' }

    const BUTTON_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      border: 'none',
      borderRadius: 6,
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      opacity: 0.75,
      transition: 'opacity 120ms ease, background-color 120ms ease',
    }

    const PILL_STYLE = {
      position: 'absolute',
      top: 30,
      right: 0,
      zIndex: 30,
      width: 'max-content',
      maxWidth: 'min(340px, 82vw)',
      padding: '6px 8px',
      borderRadius: 6,
      border: '1px solid var(--dsh-color-border, rgba(127,127,127,0.28))',
      background: 'var(--dsh-color-surface, Canvas)',
      color: 'var(--dsh-color-text-secondary, inherit)',
      fontSize: 12,
      lineHeight: 1.5,
      textAlign: 'left',
      whiteSpace: 'normal',
      wordBreak: 'break-word',
      boxShadow: '0 4px 12px rgba(0,0,0,0.16)',
    }

    const TONE = {
      online: 'var(--dsh-color-success, #16a34a)',
      warn: 'var(--dsh-color-warning, #d97706)',
      danger: 'var(--dsh-color-danger, #dc2626)',
    }

    async function postJson(name, timeoutMs) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(`${BRIDGE}/${name}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          credentials: 'same-origin',
          cache: 'no-store',
          ...(controller === null ? {} : { signal: controller.signal }),
        })
        const text = await response.text()
        let data = null
        try {
          data = JSON.parse(text)
        } catch {
          data = null
        }
        if (data === null || typeof data !== 'object') {
          throw new Error(`HTTP ${response.status}`)
        }
        return data
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    function LocalModelSwitch({ leading = false } = {}) {
      const [status, setStatus] = React.useState({
        state: 'checking',
        busy: false,
        action: null,
        modelId: 'qwen3.5-4b',
        models: [],
        services: [],
      })
      const [hover, setHover] = React.useState(false)
      const [pending, setPending] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const noticeTimer = React.useRef(null)
      const mounted = React.useRef(true)

      // 每 5 秒轮询一次状态；页面卸载时停掉定时器。
      React.useEffect(() => {
        mounted.current = true
        let stopped = false
        let timer = null
        const schedule = (ms) => {
          timer = setTimeout(tick, ms)
        }
        const tick = async () => {
          if (stopped) return
          try {
            const res = await postJson('status', STATUS_TIMEOUT_MS)
            if (!stopped && mounted.current && res && res.status) {
              setStatus(res.status)
            }
          } catch {
            // 探活失败不覆盖上一次已知状态，下一次轮询再试。
          }
          if (!stopped) schedule(POLL_MS)
        }
        tick()
        return () => {
          stopped = true
          mounted.current = false
          if (timer !== null) clearTimeout(timer)
          if (noticeTimer.current !== null) clearTimeout(noticeTimer.current)
        }
      }, [])

      const showNotice = (text, tone) => {
        setNotice({ text, tone })
        if (noticeTimer.current !== null) clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => {
          noticeTimer.current = null
          setNotice(null)
        }, tone === 'bad' ? 9000 : 5000)
      }

      const busy = pending !== null || status.busy === true
      const action = pending ?? status.action
      const state = status.state
      const online = state === 'online'
      const partial = state === 'partial'
      const modelId = typeof status.modelId === 'string' && status.modelId !== '' ? status.modelId : '本地模型'
      const services = Array.isArray(status.services) ? status.services : []
      const serviceNames = services
        .map((service) => (typeof service?.name === 'string' && service.name ? service.name : service?.id))
        .filter(Boolean)
        .join(' + ')
      const notReadyNames = services
        .filter((service) => service?.state !== 'online')
        .map((service) => (typeof service?.name === 'string' && service.name ? service.name : service?.id))
        .filter(Boolean)
        .join('、')

      const title = busy
        ? `本地模型：正在${action === 'stop' ? '停止' : '启动'}…`
        : online
          ? `本地模型在线（${serviceNames || modelId}）· 点击停止`
          : partial
            ? `本地模型部分就绪${notReadyNames ? `（${notReadyNames} 未就绪）` : ''} · 点击补齐启动`
            : state === 'checking'
              ? '本地模型：检查中…'
              : `本地模型离线${serviceNames ? `（${serviceNames}）` : ''} · 点击启动`

      const color = busy
        ? TONE.warn
        : online
          ? TONE.online
          : partial
            ? TONE.warn
            : 'inherit'

      const style = {
        ...BUTTON_STYLE,
        color,
        opacity: busy ? 0.9 : online ? 1 : partial ? 1 : state === 'checking' ? 0.45 : 0.65,
        background: hover
          ? 'var(--dsh-color-surface-hover, rgba(127,127,127,0.14))'
          : 'transparent',
        cursor: busy ? 'default' : 'pointer',
      }

      const onClick = async () => {
        if (busy) return
        const act = state === 'online' ? 'stop' : 'start'
        setPending(act)
        setNotice(null)
        try {
          const res = await postJson(act, act === 'start' ? START_TIMEOUT_MS : STOP_TIMEOUT_MS)
          if (mounted.current && res && res.status) setStatus(res.status)
          if (res && res.ok) {
            showNotice(
              res.message || (act === 'start' ? '本地模型已上线' : '本地模型已下线'),
              'good',
            )
          } else {
            showNotice(
              (res && (res.error || res.message)) ||
                (act === 'start' ? '启动失败' : '停止失败'),
              'bad',
            )
          }
        } catch (error) {
          const aborted = error !== null && typeof error === 'object' && error.name === 'AbortError'
          if (mounted.current) {
            showNotice(
              act === 'start'
                ? aborted
                  ? '启动超时，请稍后看状态'
                  : `启动请求失败：${String(error?.message ?? error)}`
                : aborted
                  ? '停止超时，请稍后看状态'
                  : `停止请求失败：${String(error?.message ?? error)}`,
              'bad',
            )
          }
          try {
            const res = await postJson('status', STATUS_TIMEOUT_MS)
            if (mounted.current && res && res.status) setStatus(res.status)
          } catch {
            // 拿不到状态就保持现状
          }
        } finally {
          if (mounted.current) setPending(null)
        }
      }

      const icon = busy
        ? h(
            'svg',
            {
              viewBox: '0 0 16 16',
              width: 16,
              height: 16,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.4,
              strokeLinecap: 'round',
              'aria-hidden': true,
            },
            h(
              'circle',
              { cx: 8, cy: 8, r: 5.2, strokeDasharray: '22 10' },
              h('animateTransform', {
                attributeName: 'transform',
                type: 'rotate',
                from: '0 8 8',
                to: '360 8 8',
                dur: '0.9s',
                repeatCount: 'indefinite',
              }),
            ),
          )
        : h(
            'svg',
            {
              viewBox: '0 0 16 16',
              width: 16,
              height: 16,
              fill: 'none',
              stroke: 'currentColor',
              strokeWidth: 1.4,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
              'aria-hidden': true,
            },
            h('path', { d: 'M8 2.3v4.4' }),
            h('path', { d: 'M4.6 4.4a5 5 0 1 0 6.8 0' }),
          )

      const overlaySide = leading ? { left: 0, right: 'auto' } : {}

      return h(
        'span',
        { style: WRAP_STYLE },
        h(
          'button',
          {
            type: 'button',
            title,
            'aria-label': title,
            'aria-pressed': online || partial,
            style,
            onMouseEnter: () => setHover(true),
            onMouseLeave: () => setHover(false),
            onClick,
          },
          icon,
        ),
        notice === null
          ? null
          : h(
              'span',
              {
                role: 'status',
                'aria-live': 'polite',
                style: {
                  ...PILL_STYLE,
                  ...overlaySide,
                  borderColor: notice.tone === 'bad' ? TONE.danger : undefined,
                },
              },
              notice.text,
            ),
      )
    }

    let appliedCtx = null

    return {
      inject: ['slots'],
      apply(ctx) {
        if (ctx === appliedCtx) return
        appliedCtx = ctx
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: 'dsh-local-model-launcher',
              order: 31,
              label: () => LABEL,
            },
            LocalModelSwitch,
          ),
        )
      },
    }
  },
}

const switchLoader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
if (switchLoader !== undefined && switchLoader !== null && typeof switchLoader.load === 'function') {
  switchLoader.load(SWITCH_MODULE)
} else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
  console.warn(
    '[dsh-local-model-launcher] window.__ModuleLoader__.load 不存在，顶栏的本地模型开关没有挂上',
  )
}
