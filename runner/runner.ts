import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  AiBookConfig,
  AiBookMemory,
  AiBookUpdateLedgerDocument,
  Book,
  BookChapter,
} from '../frontend/src/types'
import {
  applyMapFallbackToMemory,
  applyMapToMemory,
  createAiBookUpdateCheckpoint,
  createEmptyAiBookMemory,
  isAiBookUpdateCheckpointReusable,
  requestAiBookMapImage,
  requestAiBookMemoryUpdate,
  uploadGeneratedMap,
} from '../frontend/src/utils/aiBookGeneration'
import type { AiBookUpdateCheckpoint } from '../frontend/src/utils/aiBookGeneration'
import { DEFAULT_AI_BOOK_CONFIG } from '../frontend/src/utils/aiBookConfig'
import { shouldSkipAiBookChapter } from '../frontend/src/utils/aiBookChapterFilter'
import {
  createEmptyAiBookUpdateLedgerDocument,
  mergeAiBookUpdateLedgerDocuments,
  normalizeAiBookUpdateLedgerDocument,
  recordAiBookChapterOutcome,
} from '../frontend/src/utils/aiBookLedger'
import {
  getAiBookUpdatePolicy,
  isAiBookAbortError,
  runAiBookUpdate,
} from '../frontend/src/utils/aiBookUpdateRunner'
import type { AiBookChapterAttemptResult } from '../frontend/src/utils/aiBookUpdateRunner'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const RUNNER_HOME = process.env.READER_AI_RUNNER_HOME || MODULE_DIR
const SECRET_FILE = path.join(RUNNER_HOME, 'secret.json')
const STATE_FILE = path.join(RUNNER_HOME, 'state.json')
const CHECKPOINT_FILE = path.join(RUNNER_HOME, 'checkpoint.json')
const LS_FILE = path.join(RUNNER_HOME, 'local-storage.json')

const FOLLOW_IDLE_MS = 60_000
const OUTER_RETRY_MS = 30_000
const LEDGER_MIN_WRITE_GAP_MS = 3_000
const ACTIVE_STATUSES = new Set(['running', 'waiting', 'idle-waiting', 'stopping'])

interface RunnerSecret {
  baseUrl: string
  username: string
  password: string
  token: string
  port: number
}

type RunnerMode = 'once' | 'follow'

export interface RunnerTaskSnapshot {
  bookUrl: string
  bookName: string
  mode: RunnerMode
  status: 'running' | 'waiting' | 'idle-waiting' | 'stopping' | 'completed' | 'stopped' | 'failed'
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

interface PersistedState {
  desiredMode: RunnerMode | 'stopped'
  bookUrl: string
  fixedTargetIndex?: number
  config: AiBookConfig | null
  lastResults: Record<string, RunnerTaskSnapshot>
}

interface ActiveRun {
  bookUrl: string
  mode: RunnerMode
  fixedTargetIndex?: number
  config: AiBookConfig
  controller: AbortController
  snapshot: RunnerTaskSnapshot
  ledgerDoc: AiBookUpdateLedgerDocument
  ledgerDirty: boolean
  lastLedgerWriteAt: number
  ledgerTimer: ReturnType<typeof setTimeout> | null
  checkpoint: AiBookUpdateCheckpoint | null
  runId: number
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJsonFileAtomic(file: string, value: unknown, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode })
  fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, file)
}

function loadSecret(): RunnerSecret {
  const secret = readJsonFile<Partial<RunnerSecret> | null>(SECRET_FILE, null)
  if (!secret?.password || !secret.username) {
    if (process.env.READER_AI_RUNNER_IMPORT_ONLY === '1') {
      return {
        baseUrl: 'http://127.0.0.1:4786',
        username: 'test',
        password: 'test',
        token: 'test-token',
        port: 4787,
      }
    }
    throw new Error(`缺少 ${SECRET_FILE} 或其中没有 username/password`)
  }
  return {
    baseUrl: (secret.baseUrl || 'http://127.0.0.1:4786').replace(/\/+$/, ''),
    username: secret.username,
    password: secret.password,
    token: secret.token || '',
    port: Number(secret.port) || 4787,
  }
}

const secret = loadSecret()

// Minimal browser storage shim so reused frontend modules can read accessToken.
const lsData: Record<string, string> = readJsonFile<Record<string, string>>(LS_FILE, {})
const localStorageShim = {
  getItem(key: string) {
    return Object.prototype.hasOwnProperty.call(lsData, key) ? lsData[key] : null
  },
  setItem(key: string, value: string) {
    lsData[key] = String(value)
    try {
      writeJsonFileAtomic(LS_FILE, lsData)
    } catch (error) {
      logError('localStorage 持久化失败', error)
    }
  },
  removeItem(key: string) {
    delete lsData[key]
    try {
      writeJsonFileAtomic(LS_FILE, lsData)
    } catch {
      // best effort
    }
  },
  clear() {
    for (const key of Object.keys(lsData)) delete lsData[key]
  },
}
;(globalThis as unknown as { localStorage: typeof localStorageShim }).localStorage = localStorageShim

const state = readJsonFile<PersistedState>(STATE_FILE, {
  desiredMode: 'stopped',
  bookUrl: '',
  config: null,
  lastResults: {},
})
if (!state.lastResults || typeof state.lastResults !== 'object') state.lastResults = {}

let activeRun: ActiveRun | null = null
let startLock: Promise<void> = Promise.resolve()
let runCounter = 0
let accessToken = localStorageShim.getItem('accessToken') || ''
let loginPromise: Promise<string> | null = null
let lastUsername = state.config ? secret.username : ''

function log(message: string) {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

function logError(message: string, error: unknown) {
  console.error(`[${new Date().toISOString()}] ${message}:`, error instanceof Error ? error.message : error)
}

function saveState() {
  try {
    writeJsonFileAtomic(STATE_FILE, state)
  } catch (error) {
    logError('写入 state.json 失败', error)
  }
}

function saveCheckpointFile(bookUrl: string, checkpoint: AiBookUpdateCheckpoint) {
  try {
    writeJsonFileAtomic(CHECKPOINT_FILE, { key: `${secret.username}:${bookUrl}`, checkpoint })
  } catch (error) {
    logError('保存断点 checkpoint 失败', error)
  }
}

function clearCheckpointFile() {
  try {
    fs.rmSync(CHECKPOINT_FILE, { force: true })
  } catch {
    // ignore
  }
}

function readCheckpointFile(bookUrl: string): AiBookUpdateCheckpoint | null {
  const raw = readJsonFile<{ key?: string; checkpoint?: AiBookUpdateCheckpoint } | null>(CHECKPOINT_FILE, null)
  if (!raw || raw.key !== `${secret.username}:${bookUrl}` || !raw.checkpoint) return null
  return raw.checkpoint
}

function normalizeAiBookConfig(raw?: Partial<AiBookConfig> | null): AiBookConfig {
  const base = { ...DEFAULT_AI_BOOK_CONFIG, ...(raw || {}) }
  return {
    ...base,
    modelSource: base.modelSource === 'server' ? 'server' : 'browser',
    updateRetryIntervalSeconds: Math.min(600, Math.max(1, Math.trunc(Number(base.updateRetryIntervalSeconds) || 5))),
    updateMaxAttempts: Math.min(1000, Math.max(0, Math.trunc(Number(base.updateMaxAttempts) || 0))),
    updateMaxChapters: Math.min(100000, Math.max(0, Math.trunc(Number(base.updateMaxChapters) || 0))),
  }
}

async function login(force = false): Promise<string> {
  if (loginPromise && !force) return loginPromise
  const run = (async () => {
    const resp = await fetch(`${secret.baseUrl}/reader3/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: secret.username, password: secret.password, isLogin: true }),
      signal: AbortSignal.timeout(30_000),
    })
    const data = (await resp.json()) as {
      isSuccess?: boolean
      errorMsg?: string
      data?: { accessToken?: string }
    }
    const token = data.data?.accessToken
    if (!resp.ok || data.isSuccess === false || !token) {
      throw new Error(`登录失败: ${data.errorMsg || resp.status}`)
    }
    accessToken = token
    localStorageShim.setItem('accessToken', token)
    log('已登录 Reader 后端')
    return token
  })()
  loginPromise = run
  try {
    return await run
  } finally {
    if (loginPromise === run) loginPromise = null
  }
}

async function ensureToken() {
  if (!accessToken) await login()
  return accessToken
}

const runnerFetch: typeof fetch = async (input, init) => {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const fullUrl = rawUrl.startsWith('/') ? `${secret.baseUrl}${rawUrl}` : rawUrl
  const isReaderApi = fullUrl.startsWith(`${secret.baseUrl}/reader3/`)
  const timeoutMs = rawUrl.includes('/aiProxy') || !isReaderApi ? 330_000 : 60_000

  const doFetch = async (retryAuth: boolean): Promise<Response> => {
    const headers = new Headers(init?.headers || undefined)
    if (isReaderApi) {
      const token = await ensureToken()
      headers.set('Authorization', token)
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
    const resp = await fetch(fullUrl, { ...init, headers, signal })

    const contentType = resp.headers.get('content-type') || ''
    if (isReaderApi && (contentType.includes('json') || contentType.includes('text'))) {
      const text = await resp.text()
      const looksNeedLogin = resp.status === 401
        || text.includes('"NEED_LOGIN"')
        || text.includes('NEED_LOGIN')
      if (looksNeedLogin && retryAuth) {
        accessToken = ''
        localStorageShim.removeItem('accessToken')
        await login(true)
        return doFetch(false)
      }
      if (rawUrl.includes('/reader3/aiProxy') && activeRun?.checkpoint) {
        scheduleCheckpointFlush(activeRun)
      }
      return new Response(text, { status: resp.status, statusText: resp.statusText, headers: resp.headers })
    }
    return resp
  }

  return doFetch(true)
}

let checkpointFlushTimer: ReturnType<typeof setTimeout> | null = null
function scheduleCheckpointFlush(run: ActiveRun) {
  if (checkpointFlushTimer) clearTimeout(checkpointFlushTimer)
  checkpointFlushTimer = setTimeout(() => {
    checkpointFlushTimer = null
    if (activeRun?.runId === run.runId && run.checkpoint) {
      saveCheckpointFile(run.bookUrl, run.checkpoint)
    }
  }, 400)
}

async function apiPost<T>(endpoint: string, body: unknown, timeoutMs = 60_000): Promise<T> {
  const resp = await runnerFetch(`${secret.baseUrl}/reader3${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = (await resp.json()) as { isSuccess?: boolean; errorMsg?: string; data: T }
  if (!resp.ok || data.isSuccess === false) {
    throw new Error(data.errorMsg || `接口 ${endpoint} 请求失败 (${resp.status})`)
  }
  return data.data
}

async function apiGet<T>(endpoint: string): Promise<T> {
  const resp = await runnerFetch(`${secret.baseUrl}/reader3${endpoint}`, {
    method: 'GET',
    signal: AbortSignal.timeout(60_000),
  })
  const data = (await resp.json()) as { isSuccess?: boolean; errorMsg?: string; data: T }
  if (!resp.ok || data.isSuccess === false) {
    throw new Error(data.errorMsg || `接口 ${endpoint} 请求失败 (${resp.status})`)
  }
  return data.data
}

async function getReaderConfigOrEmpty(): Promise<Record<string, unknown>> {
  try {
    return await apiGet<Record<string, unknown>>('/getUserConfig')
  } catch (error) {
    if ((error as Error)?.message?.includes('没有备份文件')) return {}
    throw error
  }
}

async function persistRunLedger(run: ActiveRun) {
  if (run.ledgerTimer) {
    clearTimeout(run.ledgerTimer)
    run.ledgerTimer = null
  }
  const waitMs = Math.max(0, LEDGER_MIN_WRITE_GAP_MS - (Date.now() - run.lastLedgerWriteAt))
  if (waitMs > 0) await sleep(waitMs, undefined)
  run.lastLedgerWriteAt = Date.now()
  try {
    const freshRaw = await getReaderConfigOrEmpty()
    const fresh = freshRaw && typeof freshRaw === 'object' && !Array.isArray(freshRaw) ? freshRaw : {}
    const freshLedger = normalizeAiBookUpdateLedgerDocument(fresh.aiBookUpdateLedgers)
    const mergedLedger = mergeAiBookUpdateLedgerDocuments(freshLedger, run.ledgerDoc)
    const mergedConfig = {
      ...fresh,
      ...(secret.token ? { aiBookRunnerToken: secret.token } : {}),
      aiBookUpdateLedgers: mergedLedger,
    }
    await apiPost('/saveUserConfig', mergedConfig)
    run.ledgerDoc = mergedLedger
    run.ledgerDirty = false
  } catch (error) {
    logError('台账同步失败', error)
  }
}

function scheduleRunLedgerPersist(run: ActiveRun) {
  run.ledgerDirty = true
  if (run.ledgerTimer) return
  run.ledgerTimer = setTimeout(() => {
    run.ledgerTimer = null
    void persistRunLedger(run)
  }, LEDGER_MIN_WRITE_GAP_MS)
  run.ledgerTimer.unref?.()
}

function recordRunLedger(run: ActiveRun, book: Book, chapter: BookChapter, result: AiBookChapterAttemptResult) {
  if (!result.ok && result.aborted) return
  const status = result.ok ? (result.skipped ? 'skipped' : 'success') : 'failed'
  run.ledgerDoc = recordAiBookChapterOutcome(run.ledgerDoc, {
    bookUrl: book.bookUrl,
    bookName: book.name,
    chapter,
    status,
    error: result.ok ? undefined : result.error,
  })
  scheduleRunLedgerPersist(run)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function shortError(message: string) {
  const collapsed = message.replace(/\s+/g, ' ').trim()
  return collapsed.length > 160 ? `${collapsed.slice(0, 160)}...` : collapsed
}

function touch(run: ActiveRun) {
  run.snapshot.updatedAt = Date.now()
}

function updateDesiredState(partial: Partial<PersistedState>) {
  Object.assign(state, partial)
  saveState()
}

function rememberLastResult(run: ActiveRun) {
  state.lastResults[run.bookUrl] = { ...run.snapshot }
  if (state.desiredMode === 'stopped' || state.bookUrl !== run.bookUrl || !ACTIVE_STATUSES.has(run.snapshot.status)) {
    saveState()
  }
}

async function saveSkippedMemory(book: Book, chapter: BookChapter, current: AiBookMemory) {
  const next: AiBookMemory = {
    ...current,
    bookUrl: book.bookUrl,
    bookName: book.name,
    author: book.author,
    processedChapterIndex: Math.max(current.processedChapterIndex ?? -1, chapter.index),
    processedChapterTitle: chapter.title,
    lastError: undefined,
    updatedAt: Date.now(),
  }
  return apiPost<AiBookMemory>('/saveAiBookMemory', next)
}

function buildFallbackMapPrompt(memory: AiBookMemory, book: Book) {
  const locations = memory.locations
    .map((item) => `${item.parentName ? `${item.parentName} > ` : ''}${item.name}${item.kind ? `（${item.kind}）` : ''}: ${item.description}`)
    .join('\n')
  return [
    `为小说《${book.name}》绘制一张不剧透的世界地图。`,
    '只包含已读进度中出现的地点和势力范围。',
    '优先表现地点层级、区域边界、路线连接、图例和地点标签，避免画成建筑外观或场景照片。',
    locations || memory.summary || '保留未知区域，以卷轴地图风格呈现。',
  ].join('\n')
}

async function redrawRunMap(run: ActiveRun, book: Book, prompt: string, sourceChapterIndex: number, current: AiBookMemory) {
  run.snapshot.status = 'running'
  run.snapshot.message = `第 ${sourceChapterIndex + 1} 章正文资料已保存，正在生成地图...`
  touch(run)
  try {
    const image = await requestAiBookMapImage({ config: run.config, prompt, fetchImpl: runnerFetch })
    const imageUrl = await uploadGeneratedMap({
      b64Json: image.b64Json,
      imageUrl: image.imageUrl,
      filename: `${Date.now()}-${book.bookUrl.slice(-12).replace(/[^a-zA-Z0-9]/g, '') || 'map'}.png`,
      useBackendProxy: run.config.useBackendProxy || run.config.modelSource === 'server',
      fetchImpl: runnerFetch,
    })
    const next = applyMapToMemory(current, { imageUrl, prompt, updatedAt: Date.now(), sourceChapterIndex })
    return await apiPost<AiBookMemory>('/saveAiBookMemory', next)
  } catch (error) {
    if (run.controller.signal.aborted) return current
    const message = (error as Error).message || '地图生成失败'
    const fallback = applyMapFallbackToMemory(current, {
      prompt,
      reason: `${message}，已显示关系图`,
      sourceChapterIndex,
    })
    return apiPost<AiBookMemory>('/saveAiBookMemory', fallback).catch(() => fallback)
  }
}

async function attemptRunChapter(run: ActiveRun, book: Book, chapters: BookChapter[], chapter: BookChapter, attemptMemory: AiBookMemory, signal: AbortSignal, index: number): Promise<AiBookChapterAttemptResult> {
  const finish = async (result: AiBookChapterAttemptResult): Promise<AiBookChapterAttemptResult> => {
    recordRunLedger(run, book, chapter, result)
    return result
  }

  if (shouldSkipAiBookChapter(chapter, chapters)) {
    try {
      const saved = await saveSkippedMemory(book, chapter, attemptMemory)
      return await finish({ ok: true, skipped: true, memory: saved })
    } catch (error) {
      if (signal.aborted) return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
      return finish({ ok: false, memory: attemptMemory, error: (error as Error).message || '跳过章节保存失败' })
    }
  }

  let chapterContent: string
  try {
    chapterContent = await apiPost<string>('/getBookContent', {
      chapterUrl: chapter.url,
      bookSourceUrl: book.origin,
    })
  } catch (error) {
    if (signal.aborted || isAiBookAbortError(error)) {
      return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
    }
    return finish({ ok: false, memory: attemptMemory, error: (error as Error).message || '章节正文读取失败' })
  }

  if (signal.aborted) return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }

  const checkpointParams = { config: run.config, book, chapter, memory: attemptMemory }
  if (!run.checkpoint || !isAiBookUpdateCheckpointReusable(run.checkpoint, checkpointParams)) {
    const saved = readCheckpointFile(book.bookUrl)
    run.checkpoint = saved && isAiBookUpdateCheckpointReusable(saved, checkpointParams)
      ? saved
      : createAiBookUpdateCheckpoint(checkpointParams)
  }
  const checkpoint = run.checkpoint
  const syncCheckpoint = () => {
    if (run.checkpoint && isAiBookUpdateCheckpointReusable(run.checkpoint, checkpointParams)) {
      saveCheckpointFile(book.bookUrl, run.checkpoint)
    } else {
      clearCheckpointFile()
    }
  }

  try {
    run.snapshot.status = 'running'
    run.snapshot.chapterIndex = index
    run.snapshot.chapterTitle = chapter.title
    run.snapshot.message = `后台更新第 ${index + 1} 章《${chapter.title}》AI 资料...`
    touch(run)

    const update = await requestAiBookMemoryUpdate({
      config: run.config,
      book,
      chapter,
      chapterContent,
      memory: attemptMemory,
      fetchImpl: runnerFetch,
      signal,
      checkpoint,
    })
    syncCheckpoint()
    if (signal.aborted) {
      return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
    }

    let next = await apiPost<AiBookMemory>('/saveAiBookMemory', update.memory)
    if (update.shouldRegenerateMap && update.mapPrompt && !signal.aborted) {
      next = await redrawRunMap(run, book, update.mapPrompt, chapter.index, next)
    }
    run.checkpoint = null
    clearCheckpointFile()
    return await finish({ ok: true, memory: next })
  } catch (error) {
    if (signal.aborted || isAiBookAbortError(error)) {
      syncCheckpoint()
      return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
    }
    syncCheckpoint()
    const message = (error as Error)?.message || 'AI 资料更新失败'
    run.snapshot.lastError = message
    // Intentionally do NOT write lastError into server AiBookMemory on transient retries.
    return finish({ ok: false, memory: attemptMemory, error: message })
  }
}

function markRunStoppedIntent(run: ActiveRun, desiredMode: RunnerMode | 'stopped' = 'stopped') {
  if (state.bookUrl === run.bookUrl) {
    updateDesiredState({ desiredMode, bookUrl: run.bookUrl })
  }
}

async function executeRun(run: ActiveRun) {
  const signal = run.controller.signal
  try {
    while (!signal.aborted) {
      let shouldContinue = false
      try {
        shouldContinue = await runPass(run)
      } catch (error) {
        if (signal.aborted || state.bookUrl !== run.bookUrl || state.desiredMode === 'stopped') {
          run.snapshot.status = signal.aborted ? 'stopped' : 'failed'
          touch(run)
          if (!signal.aborted) rememberLastResult(run)
          return
        }
        const message = (error as Error)?.message || String(error)
        logError('后台更新循环异常', error)
        run.snapshot.status = 'waiting'
        run.snapshot.lastError = message
        run.snapshot.message = `后台更新遇到异常：${shortError(message)}，${Math.round(OUTER_RETRY_MS / 1000)} 秒后自动恢复`
        run.snapshot.nextRetryAt = Date.now() + OUTER_RETRY_MS
        touch(run)
        await persistRunLedger(run).catch(() => undefined)
        await sleep(OUTER_RETRY_MS, signal)
        shouldContinue = !signal.aborted
      }
      if (!shouldContinue) break
    }
    if (signal.aborted) {
      run.snapshot.status = 'stopped'
      run.snapshot.message = '已停止后台更新，已完成章节进度已保存，未完成章节不会跳过'
      touch(run)
      markRunStoppedIntent(run)
      rememberLastResult(run)
    }
  } finally {
    if (run.ledgerTimer) clearTimeout(run.ledgerTimer)
    if (run.ledgerDirty) await persistRunLedger(run).catch(() => undefined)
    if (activeRun?.runId === run.runId && !ACTIVE_STATUSES.has(run.snapshot.status)) {
      activeRun = null
    }
  }
}

async function resolveEffectiveModelConfig(config: AiBookConfig): Promise<AiBookConfig> {
  if (config.modelSource === 'browser' && !config.textBaseUrl.trim()) {
    const serverCfg = await apiGet<{
      canUseServerModel?: boolean
      config?: { text?: { enabled?: boolean } }
    }>('/getAiModelConfig').catch(() => null)
    if (serverCfg?.canUseServerModel && serverCfg.config?.text?.enabled) {
      return { ...config, modelSource: 'server', useBackendProxy: true }
    }
  }
  return config
}

async function runPass(run: ActiveRun): Promise<boolean> {
  const signal = run.controller.signal
  run.config = await resolveEffectiveModelConfig(run.config)
  const book = await apiPost<Book>('/getShelfBook', { url: run.bookUrl })
  run.snapshot.bookName = book.name || run.snapshot.bookName
  const rawChapters = await apiPost<BookChapter[]>('/getChapterList', {
    bookUrl: book.bookUrl,
    bookSourceUrl: book.origin,
  })
  const chapters = (Array.isArray(rawChapters) ? rawChapters : []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  if (!chapters.length) throw new Error('未获取到书籍目录')

  const currentMemory = (await apiPost<AiBookMemory | null>('/getAiBookMemory', { bookUrl: book.bookUrl })) || createEmptyAiBookMemory(book)
  const durIndex = Math.max(0, Number(book.durChapterIndex) || 0)
  const readingTarget = Math.max(0, Math.min(chapters.length - 1, durIndex))
  const targetIndex = run.mode === 'once'
    ? Math.max(0, Math.min(chapters.length - 1, run.fixedTargetIndex ?? readingTarget))
    : readingTarget
  run.snapshot.targetIndex = targetIndex

  if ((currentMemory.processedChapterIndex ?? -1) >= targetIndex) {
    run.checkpoint = null
    clearCheckpointFile()
    if (run.mode === 'once') {
      run.snapshot.status = 'completed'
      run.snapshot.message = 'AI 资料已更新到当前阅读进度'
      touch(run)
      markRunStoppedIntent(run)
      rememberLastResult(run)
      return false
    }
    run.snapshot.status = 'idle-waiting'
    run.snapshot.chapterIndex = undefined
    run.snapshot.attempt = undefined
    run.snapshot.nextRetryAt = undefined
    run.snapshot.message = `后台跟随中：已同步到第 ${targetIndex + 1} 章，继续阅读新章节后自动更新（每 1 分钟检查一次）`
    touch(run)
    await sleep(FOLLOW_IDLE_MS, signal)
    return !signal.aborted
  }

  const policy = { ...getAiBookUpdatePolicy(run.config), maxChapters: 0 }
  const result = await runAiBookUpdate({
    book,
    chapters,
    memory: currentMemory,
    targetIndex,
    policy,
    signal,
    attemptChapter: ({ chapter, index, memory: attemptMemory, signal: attemptSignal }) =>
      attemptRunChapter(run, book, chapters, chapter, attemptMemory, attemptSignal, index),
    onEvent: (event) => {
      if (run.controller.signal.aborted) return
      if (event.type === 'attempt') {
        run.snapshot.status = 'running'
        run.snapshot.chapterIndex = event.index
        run.snapshot.chapterTitle = event.chapter.title
        run.snapshot.attempt = event.attempt
        run.snapshot.nextAttempt = undefined
        run.snapshot.nextRetryAt = undefined
        run.snapshot.message = `后台更新第 ${event.index + 1} 章《${event.chapter.title}》`
          + `${event.attempt > 1 ? `（第 ${event.attempt} 次尝试）` : ''}，进度 ${event.index + 1}/${targetIndex + 1} 章`
        touch(run)
        return
      }
      if (event.type === 'success') {
        run.snapshot.processedChapters += 1
        run.snapshot.nextRetryAt = undefined
        touch(run)
        return
      }
      if (event.type === 'retry-wait') {
        run.snapshot.status = 'waiting'
        run.snapshot.lastError = event.error
        run.snapshot.nextAttempt = event.nextAttempt
        run.snapshot.nextRetryAt = Date.now() + event.delayMs
        run.snapshot.message = `第 ${event.index + 1} 章《${event.chapter.title}》失败：${shortError(event.error)}；`
          + `${Math.round(event.delayMs / 1000)} 秒后自动重试同一章（第 ${event.nextAttempt} 次尝试），不跳章`
        touch(run)
        return
      }
      if (event.type === 'failed') {
        run.snapshot.status = 'failed'
        run.snapshot.message = `第 ${event.index + 1} 章《${event.chapter.title}》更新失败，已尝试 ${event.attempts} 次后停止：${event.error}`
        touch(run)
      }
    },
    waitForRetry: (delayMs, waitSignal) => sleep(delayMs, waitSignal),
  })

  await persistRunLedger(run).catch(() => undefined)

  if (result.outcome === 'stopped' || signal.aborted) {
    run.snapshot.status = 'stopped'
    run.snapshot.message = '已停止后台更新，已完成章节进度已保存，未完成章节不会跳过'
    touch(run)
    markRunStoppedIntent(run)
    rememberLastResult(run)
    return false
  }

  if (result.outcome === 'failed') {
    const message = result.error || 'AI 资料更新失败'
    run.snapshot.status = 'failed'
    run.snapshot.message = `后台更新已停止：${shortError(message)}（已达设定的每章最大尝试次数）`
    run.snapshot.lastError = message
    touch(run)
    await apiPost<AiBookMemory>('/saveAiBookMemory', {
      ...result.memory,
      lastError: message,
      updatedAt: Date.now(),
    }).catch(() => undefined)
    markRunStoppedIntent(run)
    rememberLastResult(run)
    return false
  }

  if (result.outcome === 'completed' && run.mode === 'once') {
    run.snapshot.status = 'completed'
    run.snapshot.targetIndex = result.targetIndex
    run.snapshot.message = `后台更新完成，已更新至第 ${(result.memory.processedChapterIndex ?? result.targetIndex) + 1} 章`
    run.snapshot.lastError = undefined
    touch(run)
    markRunStoppedIntent(run)
    rememberLastResult(run)
    log(`《${book.name}》后台更新完成`)
    return false
  }

  if (run.mode === 'follow') {
    run.snapshot.status = 'idle-waiting'
    run.snapshot.message = `后台跟随中：已更新至第 ${(result.memory.processedChapterIndex ?? -1) + 1} 章，继续阅读后自动更新`
    touch(run)
    await sleep(FOLLOW_IDLE_MS, signal)
    return !signal.aborted
  }

  run.snapshot.status = 'completed'
  touch(run)
  markRunStoppedIntent(run)
  rememberLastResult(run)
  return false
}

async function startTask(params: { bookUrl: string; mode: RunnerMode; targetIndex?: number; config?: AiBookConfig | null }): Promise<RunnerTaskSnapshot> {
  const bookUrl = String(params.bookUrl || '').trim()
  if (!bookUrl) throw new Error('缺少 bookUrl')
  const mode: RunnerMode = params.mode === 'follow' ? 'follow' : 'once'

  let release: () => void = () => undefined
  const prevLock = startLock
  startLock = new Promise<void>((resolve) => {
    release = resolve
  })
  await prevLock

  try {
    if (activeRun && activeRun.bookUrl === bookUrl && ACTIVE_STATUSES.has(activeRun.snapshot.status)) {
      if (params.config) activeRun.config = normalizeAiBookConfig(params.config)
      const config = activeRun.config
      updateDesiredState({
        desiredMode: mode,
        bookUrl,
        fixedTargetIndex: mode === 'once' ? params.targetIndex : state.fixedTargetIndex,
        config,
      })
      activeRun.mode = mode
      if (mode === 'once' && params.targetIndex != null) {
        activeRun.fixedTargetIndex = params.targetIndex
      }
      if (activeRun.snapshot.status === 'idle-waiting') {
        activeRun.controller.abort()
        const prev = activeRun
        activeRun = null
        if (prev.ledgerTimer) clearTimeout(prev.ledgerTimer)
      } else {
        return { ...activeRun.snapshot }
      }
    } else if (activeRun && activeRun.bookUrl !== bookUrl) {
      const prev = activeRun
      prev.snapshot.status = 'stopping'
      prev.controller.abort()
      updateDesiredState({ desiredMode: 'stopped', bookUrl: prev.bookUrl })
      activeRun = null
      void prev
      await sleep(800)
    }

    if (activeRun && ACTIVE_STATUSES.has(activeRun.snapshot.status)) {
      if (activeRun.snapshot.status !== 'stopping') return { ...activeRun.snapshot }
    }

    const config = normalizeAiBookConfig(params.config || state.config)
    const snapshot: RunnerTaskSnapshot = {
      bookUrl,
      bookName: activeRun?.bookUrl === bookUrl ? activeRun.snapshot.bookName : '',
      mode,
      status: 'running',
      message: mode === 'follow' ? '正在启动后台跟随更新...' : '正在启动后台更新...',
      processedChapters: 0,
      targetIndex: params.targetIndex ?? -1,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }
    const run: ActiveRun = {
      bookUrl,
      mode,
      fixedTargetIndex: params.targetIndex,
      config,
      controller: new AbortController(),
      snapshot,
      ledgerDoc: createEmptyAiBookUpdateLedgerDocument(),
      ledgerDirty: false,
      lastLedgerWriteAt: 0,
      ledgerTimer: null,
      checkpoint: null,
      runId: ++runCounter,
    }
    run.ledgerDoc = normalizeAiBookUpdateLedgerDocument((await getReaderConfigOrEmpty()).aiBookUpdateLedgers)
    activeRun = run
    updateDesiredState({
      desiredMode: mode,
      bookUrl,
      fixedTargetIndex: mode === 'once' ? params.targetIndex : undefined,
      config,
    })
    log(`启动后台任务 bookUrl=${bookUrl} mode=${mode}`)
    void executeRun(run)
    return { ...run.snapshot }
  } finally {
    release()
  }
}

function stopTask(bookUrl?: string): RunnerTaskSnapshot | null {
  const targetBook = bookUrl || activeRun?.bookUrl || state.bookUrl || undefined
  if (!targetBook) return null
  updateDesiredState({
    desiredMode: state.bookUrl === targetBook ? 'stopped' : state.desiredMode,
    bookUrl: targetBook,
  })
  if (activeRun && activeRun.bookUrl === targetBook) {
    activeRun.snapshot.status = 'stopping'
    activeRun.snapshot.message = '正在停止后台更新，正在进行的模型请求会尽快取消...'
    touch(activeRun)
    activeRun.controller.abort()
    rememberLastResult(activeRun)
    return { ...activeRun.snapshot }
  }
  if (state.lastResults[targetBook] && ACTIVE_STATUSES.has(state.lastResults[targetBook].status)) {
    state.lastResults[targetBook] = {
      ...state.lastResults[targetBook],
      status: 'stopped',
      message: '后台更新已停止',
      updatedAt: Date.now(),
    }
    saveState()
  }
  return state.lastResults[targetBook] ? { ...state.lastResults[targetBook] } : null
}

function buildPublicStatus() {
  const lastByBook: Record<string, RunnerTaskSnapshot> = { ...state.lastResults }
  if (activeRun) lastByBook[activeRun.bookUrl] = { ...activeRun.snapshot }
  return {
    ok: true,
    running: Boolean(activeRun && ACTIVE_STATUSES.has(activeRun.snapshot.status)),
    desiredMode: state.desiredMode,
    desiredBookUrl: state.bookUrl,
    lastUsername,
    task: activeRun ? { ...activeRun.snapshot } : null,
    lastByBook,
    serverTime: Date.now(),
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function ensureRunnerTokenInUserConfig() {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await login(true)
      const config = await getReaderConfigOrEmpty()
      const existing = typeof config.aiBookRunnerToken === 'string' ? config.aiBookRunnerToken.trim() : ''
      const token = existing || secret.token || crypto.randomBytes(24).toString('hex')
      if (!secret.token || secret.token !== token) {
        secret.token = token
        writeJsonFileAtomic(SECRET_FILE, secret)
      }
      if (existing !== token) {
        await apiPost('/saveUserConfig', { ...config, aiBookRunnerToken: token })
        log('已将 runner 访问令牌写入 userConfig.aiBookRunnerToken')
      }
      lastUsername = secret.username
      return
    } catch (error) {
      logError(`初始化访问令牌失败（第 ${attempt}/5 次）`, error)
      await sleep(3000)
    }
  }
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 1024 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function createHttpServer() {
  return http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Runner-Token')
    res.setHeader('Access-Control-Max-Age', '86400')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const url = new URL(req.url || '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'reader-ai-runner', running: buildPublicStatus().running })
      return
    }

    const provided = String(req.headers['x-runner-token'] || url.searchParams.get('token') || '')
    if (!secret.token || provided !== secret.token) {
      sendJson(res, 401, { ok: false, error: '无效的 X-Runner-Token' })
      return
    }

    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        sendJson(res, 200, buildPublicStatus())
        return
      }
      if (req.method === 'POST' && url.pathname === '/start') {
        const body = await readBodyJson(req)
        const bookUrl = String(body.bookUrl || '').trim()
        if (!bookUrl) {
          sendJson(res, 400, { ok: false, error: '缺少 bookUrl' })
          return
        }
        const mode: RunnerMode = body.mode === 'follow' ? 'follow' : 'once'
        const targetIndex = body.targetIndex != null && Number.isFinite(Number(body.targetIndex))
          ? Math.max(0, Math.trunc(Number(body.targetIndex)))
          : undefined
        const task = await startTask({
          bookUrl,
          mode,
          targetIndex,
          config: body.config && typeof body.config === 'object' ? body.config as AiBookConfig : null,
        })
        sendJson(res, 200, { ok: true, task })
        return
      }
      if (req.method === 'POST' && url.pathname === '/stop') {
        const body = await readBodyJson(req)
        const bookUrl = body.bookUrl ? String(body.bookUrl) : undefined
        const task = stopTask(bookUrl)
        sendJson(res, 200, { ok: true, task })
        return
      }
      sendJson(res, 404, { ok: false, error: 'Not found' })
    } catch (error) {
      logError('处理 HTTP 请求失败', error)
      sendJson(res, 500, { ok: false, error: (error as Error).message || '内部错误' })
    }
  })
}

export async function startRunnerService() {
  await ensureRunnerTokenInUserConfig()
  const server = createHttpServer()
  server.listen(secret.port, '0.0.0.0', () => {
    log(`后台更新服务已监听 0.0.0.0:${secret.port}`)
  })
  server.on('error', (error) => {
    logError('HTTP 服务错误', error)
  })

  const resume = () => {
    if (state.desiredMode !== 'stopped' && state.bookUrl) {
      log(`恢复未完成的运行意图：mode=${state.desiredMode} bookUrl=${state.bookUrl}`)
      void startTask({
        bookUrl: state.bookUrl,
        mode: state.desiredMode === 'follow' ? 'follow' : 'once',
        targetIndex: state.fixedTargetIndex,
        config: state.config,
      }).catch((error) => logError('自动恢复任务失败', error))
    }
  }
  setTimeout(resume, 2000).unref?.()

  const shutdown = (sig: string) => {
    log(`收到 ${sig}，正在退出（运行意图已保留，下次启动自动续跑）`)
    if (activeRun) {
      if (activeRun.ledgerTimer) clearTimeout(activeRun.ledgerTimer)
      activeRun.controller.abort()
      void persistRunLedger(activeRun).finally(() => process.exit(0))
      setTimeout(() => process.exit(0), 4000).unref?.()
    } else {
      process.exit(0)
    }
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

if (process.env.READER_AI_RUNNER_IMPORT_ONLY !== '1') {
  startRunnerService().catch((error) => {
    logError('服务启动失败', error)
    process.exit(1)
  })
}
