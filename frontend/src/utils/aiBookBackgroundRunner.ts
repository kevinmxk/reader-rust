import { getReaderUserConfig } from '../api/aiBook'
import type { AiBookConfig } from '../types'

export type BackgroundTaskStatus =
  | 'running'
  | 'waiting'
  | 'idle-waiting'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'failed'

export interface BackgroundTaskSnapshot {
  bookUrl: string
  bookName: string
  mode: 'once' | 'follow'
  status: BackgroundTaskStatus
  message: string
  chapterIndex?: number
  chapterTitle?: string
  attempt?: number
  nextAttempt?: number
  processedChapters: number
  targetIndex: number
  lastError?: string
  nextRetryAt?: number
  startedAt: number
  updatedAt: number
}

export interface BackgroundRunnerStatus {
  ok: boolean
  running: boolean
  desiredMode: 'once' | 'follow' | 'stopped'
  desiredBookUrl: string
  task: BackgroundTaskSnapshot | null
  lastByBook: Record<string, BackgroundTaskSnapshot>
  serverTime: number
}

export const ACTIVE_BACKGROUND_STATUSES: BackgroundTaskStatus[] = [
  'running',
  'waiting',
  'idle-waiting',
  'stopping',
]

let cachedToken = ''
let cachedTokenAt = 0

export function getBackgroundRunnerBaseUrl() {
  if (typeof window === 'undefined') return ''
  return `${window.location.protocol}//${window.location.hostname}:4787`
}

export function isBackgroundTaskActive(task?: BackgroundTaskSnapshot | null): boolean {
  return Boolean(task && ACTIVE_BACKGROUND_STATUSES.includes(task.status))
}

async function resolveRunnerToken(force = false): Promise<string> {
  if (!force && cachedToken && Date.now() - cachedTokenAt < 15_000) return cachedToken
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const config = await getReaderUserConfig().catch(() => ({} as Record<string, unknown>))
    const token = typeof config?.aiBookRunnerToken === 'string' ? config.aiBookRunnerToken.trim() : ''
    if (token) {
      cachedToken = token
      cachedTokenAt = Date.now()
      return token
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 800))
  }
  return ''
}

async function requestRunner<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await resolveRunnerToken()
  if (!token) throw new Error('后台更新服务令牌未就绪')
  const base = getBackgroundRunnerBaseUrl()
  const doFetch = (authToken: string) => fetch(`${base}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Runner-Token': authToken,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(8000),
  })

  let response = await doFetch(token).catch(() => {
    throw new Error('无法连接 NAS 后台更新服务（端口 4787）')
  })
  if (response.status === 401) {
    const retryToken = await resolveRunnerToken(true)
    if (retryToken) response = await doFetch(retryToken).catch(() => response)
  }
  const data = (await response.json().catch(() => ({}))) as T & { ok?: boolean; error?: string }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `后台服务请求失败 (${response.status})`)
  }
  return data
}

export function fetchBackgroundRunnerStatus() {
  return requestRunner<BackgroundRunnerStatus>('/status')
}

export function startBackgroundRunnerTask(params: {
  bookUrl: string
  mode: 'once' | 'follow'
  targetIndex?: number
  config: AiBookConfig
}) {
  return requestRunner<{ ok: boolean; task: BackgroundTaskSnapshot }>('/start', {
    method: 'POST',
    body: JSON.stringify(params),
  }).then((res) => res.task)
}

export function stopBackgroundRunnerTask(bookUrl?: string) {
  return requestRunner<{ ok: boolean; task: BackgroundTaskSnapshot | null }>('/stop', {
    method: 'POST',
    body: JSON.stringify({ bookUrl }),
  }).then((res) => res.task)
}
