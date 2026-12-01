import { useEffect, useRef } from 'react'
import { serviceBackoff } from '../../shared/api/service-backoff'

export type IndexEvent = {
  type: string
  provider?: string
  accountId?: string
  indexedAt?: number
  measurementId?: string
  subscriptionId?: string
  messageId?: string
  mailboxAddress?: string
  status?: string
}

const EVENT = 'omnimail-index-update'
const ACTIVE_CHECK_INTERVAL_MS = 30_000
const ACTIVE_CHECK_VISIBLE_COOLDOWN_MS = 15_000
const HEARTBEAT_INTERVAL_MS = 45_000
const HEARTBEAT_TIMEOUT_MS = 10_000

function apiOrigin(): string {
  return (import.meta.env.VITE_API_ORIGIN || window.location.origin).replace(/\/$/, '')
}

export function useRealtimeConnection(enabled: boolean, userId: string) {
  useEffect(() => {
    if (!enabled) return
    const origin = apiOrigin()
    let active = true; let socket: WebSocket | undefined; let retry: number | undefined
    let heartbeat: number | undefined; let pongTimeout: number | undefined
    let release: (() => void) | undefined; let queued: AbortController | undefined; let attempt = 0
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(`omnimail-realtime-${userId}`) : undefined
    const dispatch = (event: IndexEvent) => window.dispatchEvent(new CustomEvent(EVENT, { detail: event }))
    if (channel) channel.onmessage = (message: MessageEvent<IndexEvent>) => dispatch(message.data)
    const clearHeartbeat = () => {
      if (heartbeat) { window.clearInterval(heartbeat); heartbeat = undefined }
      if (pongTimeout) { window.clearTimeout(pongTimeout); pongTimeout = undefined }
    }
    const connect = () => {
      if (!active || document.visibilityState !== 'visible') return
      const url = new URL(`${origin}/api/realtime/updates`)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const current = new WebSocket(url)
      socket = current
      current.onopen = () => {
        if (socket !== current) return
        attempt = 0
        const event = { type: 'reconnected' }
        dispatch(event); channel?.postMessage(event)
        clearHeartbeat()
        heartbeat = window.setInterval(() => {
          if (socket !== current || current.readyState !== WebSocket.OPEN || document.visibilityState !== 'visible') return
          try {
            current.send('ping')
            if (pongTimeout) window.clearTimeout(pongTimeout)
            pongTimeout = window.setTimeout(() => {
              if (socket === current) current.close()
            }, HEARTBEAT_TIMEOUT_MS)
          } catch {
            current.close()
          }
        }, HEARTBEAT_INTERVAL_MS)
      }
      current.onmessage = (message) => {
        const text = String(message.data)
        if (text === 'pong') {
          if (pongTimeout) { window.clearTimeout(pongTimeout); pongTimeout = undefined }
          return
        }
        try {
          const event = JSON.parse(text) as IndexEvent
          if (event.type !== 'indexed' && event.type !== 'mailbox_updated') return
          dispatch(event); channel?.postMessage(event)
        } catch { /* malformed messages do not refresh */ }
      }
      current.onclose = () => {
        if (socket === current) { clearHeartbeat(); socket = undefined }
        if (active && document.visibilityState === 'visible') {
          const base = attempt === 0 ? 300 : Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6))
          attempt += 1
          retry = window.setTimeout(connect, base * (0.8 + Math.random() * 0.4))
        }
      }
      current.onerror = () => current.close()
    }
    const stop = () => {
      clearHeartbeat()
      if (retry) { window.clearTimeout(retry); retry = undefined }
      if (socket) { socket.onclose = null; socket.close(); socket = undefined }
      queued?.abort(); queued = undefined; release?.(); release = undefined
    }
    const acquire = () => {
      if (!active || document.visibilityState !== 'visible') return
      if (!navigator.locks?.request || !channel) { connect(); return }
      queued = new AbortController()
      void navigator.locks.request(`omnimail-realtime-${userId}`, { signal: queued.signal }, async () => {
        queued = undefined
        if (!active || document.visibilityState !== 'visible') return
        await new Promise<void>((resolve) => { release = resolve; connect() })
      }).catch(() => undefined)
    }
    const visibility = () => { stop(); acquire() }
    document.addEventListener('visibilitychange', visibility); acquire()
    return () => { active = false; stop(); channel?.close(); document.removeEventListener('visibilitychange', visibility) }
  }, [enabled, userId])
}

export function useMailboxRealtimeRefresh(refresh: () => Promise<unknown>, enabled: boolean) {
  const callback = useRef(refresh)
  useEffect(() => { callback.current = refresh }, [refresh])
  useEffect(() => {
    if (!enabled) return
    let timer: number | undefined; let running = false; let dirty = false; let active = true
    const run = async () => {
      if (!active || running) { dirty = true; return }
      running = true
      try { await callback.current() } catch { /* Mail list handles its own error state. */ } finally {
        running = false
        if (active && dirty) { dirty = false; timer = window.setTimeout(() => void run(), 200) }
      }
    }
    const receive = (message: Event) => {
      const event = (message as CustomEvent<IndexEvent>).detail
      if (document.visibilityState !== 'visible') return
      if (event.type !== 'mailbox_updated' && event.type !== 'reconnected') return
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(() => void run(), 50)
    }
    window.addEventListener(EVENT, receive)
    return () => { active = false; if (timer) window.clearTimeout(timer); window.removeEventListener(EVENT, receive) }
  }, [enabled])
}

export function useRealtimeRefresh(
  provider: string,
  accountId: string,
  refresh: () => unknown,
  activeCheckEnabled = false,
) {
  const callback = useRef(refresh)
  useEffect(() => { callback.current = refresh }, [refresh])
  useEffect(() => {
    let timer: number | undefined; let running = false; let dirty = false; let active = true
    const run = async () => {
      if (!active || running) { dirty = true; return }
      running = true
      try { await callback.current() } catch { /* Workspaces display their refresh errors. */ } finally {
        running = false
        if (active && dirty) { dirty = false; timer = window.setTimeout(() => void run(), 250) }
      }
    }
    const receive = (message: Event) => {
      const event = (message as CustomEvent<IndexEvent>).detail
      if (document.visibilityState !== 'visible') return
      if (event.type !== 'indexed' && event.type !== 'reconnected') return
      if (event.type === 'indexed' && (event.provider !== provider || accountId && event.accountId !== accountId)) return
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(() => void run(), 100)
    }
    window.addEventListener(EVENT, receive)

    let checkTimer: number | undefined
    let checkRunning = false
    let lastCheckedAt = 0
    const scheduleCheck = () => {
      if (!active || !activeCheckEnabled) return
      if (checkTimer) window.clearTimeout(checkTimer)
      const pauseMs = Math.max(0, (serviceBackoff()?.until || 0) - Date.now())
      checkTimer = window.setTimeout(() => void runActiveCheck(), Math.max(ACTIVE_CHECK_INTERVAL_MS, pauseMs))
    }
    const runActiveCheck = async () => {
      if (!active || !activeCheckEnabled || checkRunning) return
      if (document.visibilityState !== 'visible' || serviceBackoff()) { scheduleCheck(); return }
      checkRunning = true
      lastCheckedAt = Date.now()
      try {
        const response = await fetch(`${apiOrigin()}/api/realtime/check`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider, accountId: accountId || undefined }),
        })
        if (response.ok && active) {
          const result = await response.json() as { newMessages?: number }
          if ((result.newMessages ?? 0) > 0) void run()
        }
      } catch { /* Active check is best-effort and silent. */ } finally {
        checkRunning = false
        scheduleCheck()
      }
    }
    const onVisibility = () => {
      if (!activeCheckEnabled) return
      if (document.visibilityState !== 'visible') {
        if (checkTimer) { window.clearTimeout(checkTimer); checkTimer = undefined }
        return
      }
      if (Date.now() - lastCheckedAt >= ACTIVE_CHECK_VISIBLE_COOLDOWN_MS) void runActiveCheck()
      else scheduleCheck()
    }
    if (activeCheckEnabled) {
      document.addEventListener('visibilitychange', onVisibility)
      scheduleCheck()
    }

    return () => {
      active = false
      if (timer) window.clearTimeout(timer)
      if (checkTimer) window.clearTimeout(checkTimer)
      window.removeEventListener(EVENT, receive)
      if (activeCheckEnabled) document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [provider, accountId, activeCheckEnabled])
}
