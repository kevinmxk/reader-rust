import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { getAiModelConfig } from '../api/aiModel'
import {
  deleteAiBookMemory,
  getAiBookMemory,
  getReaderUserConfig,
  saveAiBookMemory,
  saveReaderUserConfig,
} from '../api/aiBook'
import type {
  AiBookMemory,
  AiBookUpdateLedgerDocument,
  AiServerModelConfigResponse,
  Book,
  BookChapter,
} from '../types'
import { useAppStore } from './app'
import { getAiBookConfig, saveAiBookConfig } from '../utils/aiBookConfig'
import type { AiBookConfig } from '../types'
import {
  applyMapFallbackToMemory,
  applyMapToMemory,
  createAiBookUpdateCheckpoint,
  createEmptyAiBookMemory,
  isAiBookUpdateCheckpointReusable,
  requestAiBookMapImage,
  requestAiBookMemoryUpdate,
  shouldRunAiBookAutoUpdate,
  uploadGeneratedMap,
} from '../utils/aiBookGeneration'
import type { AiBookUpdateCheckpoint } from '../utils/aiBookGeneration'
import { shouldSkipAiBookChapter } from '../utils/aiBookChapterFilter'
import {
  createEmptyAiBookUpdateLedgerDocument,
  mergeAiBookUpdateLedgerDocuments,
  normalizeAiBookUpdateLedgerDocument,
  recordAiBookChapterOutcome,
  removeAiBookUpdateLedger,
} from '../utils/aiBookLedger'
import {
  getAiBookUpdatePolicy,
  isAiBookAbortError,
  runAiBookUpdate,
} from '../utils/aiBookUpdateRunner'
import type {
  AiBookChapterAttemptResult,
  AiBookUpdateEvent,
  AiBookUpdateResult,
} from '../utils/aiBookUpdateRunner'

type GenerationPhase = 'idle' | 'loading' | 'text' | 'waiting' | 'map' | 'saving' | 'error'
interface LoadServerModelConfigOptions {
  force?: boolean
}

export const useAiBookStore = defineStore('aiBook', () => {
  const appStore = useAppStore()
  const memory = ref<AiBookMemory | null>(null)
  const loading = ref(false)
  const phase = ref<GenerationPhase>('idle')
  const statusText = ref('')
  const updatingChapterKeys = new Set<string>()
  const updateRunActive = ref(false)
  const isStopping = ref(false)
  const isUpdating = computed(() => updateRunActive.value)
  const updateLedger = ref<AiBookUpdateLedgerDocument>(createEmptyAiBookUpdateLedgerDocument())
  const ledgerSyncError = ref('')
  let updateAbortController: AbortController | null = null
  let ledgerBaseConfig: Record<string, unknown> = {}
  let ledgerLoadedFor: string | null = null
  let ledgerLoadPromise: Promise<void> | null = null
  let ledgerWriteChain: Promise<void> = Promise.resolve()

  const username = computed(() => appStore.userInfo?.username || 'default')
  const config = ref<AiBookConfig>(getAiBookConfig(username.value))
  const serverModelConfig = ref<AiServerModelConfigResponse | null>(null)
  const isBusy = computed(() => loading.value || phase.value !== 'idle')
  const canUseServerModel = computed(() => Boolean(serverModelConfig.value?.canUseServerModel))
  const isServerModelAdmin = computed(() => Boolean(serverModelConfig.value?.isAdmin))
  let serverModelConfigRequest: Promise<AiServerModelConfigResponse | null> | null = null

  async function loadServerModelConfig(options: LoadServerModelConfigOptions = {}) {
    if (!options.force && serverModelConfig.value) {
      return serverModelConfig.value
    }
    if (!options.force && serverModelConfigRequest) {
      return serverModelConfigRequest
    }

    const request = getAiModelConfig()
      .then((config) => {
        serverModelConfig.value = config
        return config
      })
      .catch(() => {
        serverModelConfig.value = null
        return null
      })
      .finally(() => {
        if (serverModelConfigRequest === request) {
          serverModelConfigRequest = null
        }
      })

    serverModelConfigRequest = request
    return request
  }

  function refreshConfig() {
    config.value = getAiBookConfig(username.value)
    return config.value
  }

  function persistConfig(next: AiBookConfig) {
    config.value = saveAiBookConfig(username.value, next)
    return config.value
  }

  async function loadUpdateLedger(force = false) {
    const userKey = username.value
    if (!force && ledgerLoadedFor === userKey) return
    if (!force && ledgerLoadPromise) return ledgerLoadPromise
    const request = (async () => {
      try {
        const raw = await getReaderUserConfig()
        ledgerBaseConfig = isPlainRecord(raw) ? raw : {}
        updateLedger.value = normalizeAiBookUpdateLedgerDocument(ledgerBaseConfig.aiBookUpdateLedgers)
        ledgerLoadedFor = userKey
        ledgerSyncError.value = ''
      } catch (error) {
        if (getErrorMessage(error).includes('没有备份文件')) {
          ledgerBaseConfig = {}
          updateLedger.value = createEmptyAiBookUpdateLedgerDocument()
          ledgerLoadedFor = userKey
          ledgerSyncError.value = ''
        } else {
          ledgerSyncError.value = getErrorMessage(error)
        }
      }
    })()
    ledgerLoadPromise = request
    request.then(() => {
      if (ledgerLoadPromise === request) ledgerLoadPromise = null
    })
    return request
  }

  function persistUpdateLedger(next: AiBookUpdateLedgerDocument) {
    updateLedger.value = next
    const snapshot = next
    const write = ledgerWriteChain.catch(() => undefined).then(async () => {
      try {
        const fresh = await getReaderUserConfig()
        const baseConfig = isPlainRecord(fresh) ? { ...fresh } : { ...ledgerBaseConfig }
        const knownRunnerToken = typeof ledgerBaseConfig.aiBookRunnerToken === 'string'
          ? ledgerBaseConfig.aiBookRunnerToken.trim()
          : ''
        if (!baseConfig.aiBookRunnerToken && knownRunnerToken) {
          baseConfig.aiBookRunnerToken = knownRunnerToken
        }
        const mergedLedger = mergeAiBookUpdateLedgerDocuments(
          normalizeAiBookUpdateLedgerDocument(baseConfig.aiBookUpdateLedgers),
          snapshot,
        )
        const merged = { ...baseConfig, aiBookUpdateLedgers: mergedLedger }
        await saveReaderUserConfig(merged)
        ledgerBaseConfig = merged
        updateLedger.value = mergeAiBookUpdateLedgerDocuments(updateLedger.value, mergedLedger)
        ledgerSyncError.value = ''
      } catch (error) {
        ledgerSyncError.value = getErrorMessage(error)
      }
    })
    ledgerWriteChain = write
    return write
  }

  async function finalizeChapterLedger(
    book: Book,
    chapter: BookChapter,
    result: AiBookChapterAttemptResult,
  ) {
    if (!result.ok && result.aborted) return result
    if (ledgerLoadedFor !== username.value) {
      await loadUpdateLedger()
    }
    const status = result.ok ? (result.skipped ? 'skipped' : 'success') : 'failed'
    const next = recordAiBookChapterOutcome(updateLedger.value, {
      bookUrl: book.bookUrl,
      bookName: book.name,
      chapter,
      status,
      error: result.ok ? undefined : result.error,
    })
    if (ledgerLoadedFor === username.value) {
      await persistUpdateLedger(next)
    } else {
      updateLedger.value = next
    }
    return result
  }

  async function load(book: Book) {
    loading.value = true
    try {
      const saved = await getAiBookMemory(book.bookUrl)
      memory.value = saved || createEmptyAiBookMemory(book)
      await loadUpdateLedger()
      return memory.value
    } finally {
      loading.value = false
    }
  }

  async function save(next: AiBookMemory) {
    phase.value = 'saving'
    statusText.value = '保存 AI 资料...'
    try {
      memory.value = await saveAiBookMemory(next)
      return memory.value
    } finally {
      phase.value = 'idle'
      statusText.value = ''
    }
  }

  async function setEnabled(book: Book, enabled: boolean) {
    const current = memory.value?.bookUrl === book.bookUrl ? memory.value : await load(book)
    return save({
      ...current,
      bookUrl: book.bookUrl,
      bookName: book.name,
      author: book.author,
      enabled,
      updatedAt: Date.now(),
    })
  }

  async function reset(book: Book) {
    updateAbortController?.abort()
    clearAiBookUpdateCheckpoint(username.value, book.bookUrl)
    await deleteAiBookMemory(book.bookUrl)
    await loadUpdateLedger()
    if (ledgerLoadedFor === username.value) {
      await persistUpdateLedger(removeAiBookUpdateLedger(updateLedger.value, book.bookUrl))
    }
    memory.value = createEmptyAiBookMemory(book)
    phase.value = 'idle'
    statusText.value = ''
    return memory.value
  }

  async function autoUpdateCompletedChapter(params: {
    book: Book
    chapter: BookChapter
    chapterContent: string
    chapters?: BookChapter[]
  }) {
    const current = memory.value?.bookUrl === params.book.bookUrl
      ? memory.value
      : await getAiBookMemory(params.book.bookUrl).catch(() => null)
    if (!current?.enabled) return null
    if (updateRunActive.value) return current

    const currentConfig = refreshConfig()
    if (!shouldRunAiBookAutoUpdate(current, params.chapter.index, currentConfig)) {
      return current
    }
    phase.value = 'text'
    statusText.value = `更新 ${params.chapter.title} 的 AI 资料...`
    const result = await finalizeChapterLedger(params.book, params.chapter, await attemptChapterUpdate({
      book: params.book,
      chapter: params.chapter,
      chapterContent: params.chapterContent,
      current,
      chapters: params.chapters,
      config: currentConfig,
    }))
    return result.memory
  }

  async function updateToCurrent(params: {
    book: Book
    chapters: BookChapter[]
    targetIndex: number
    getChapterContent: (index: number, chapter: BookChapter) => Promise<string>
  }): Promise<AiBookUpdateResult | null> {
    if (updateRunActive.value || updateAbortController) return null
    const currentConfig = refreshConfig()
    const policy = getAiBookUpdatePolicy(currentConfig)
    const current = memory.value?.bookUrl === params.book.bookUrl ? memory.value : await load(params.book)
    const controller = new AbortController()
    updateAbortController = controller
    updateRunActive.value = true
    isStopping.value = false
    const checkpointKey = aiBookUpdateCheckpointStorageKey(username.value, params.book.bookUrl)
    let chapterCheckpoint: AiBookUpdateCheckpoint | null = null

    try {
      const result = await runAiBookUpdate({
        book: params.book,
        chapters: params.chapters,
        memory: current,
        targetIndex: params.targetIndex,
        policy,
        signal: controller.signal,
        attemptChapter: async ({ chapter, index, memory: attemptMemory, signal }) => {
          const checkpointParams = {
            config: currentConfig,
            book: params.book,
            chapter,
            memory: attemptMemory,
          }
          if (!chapterCheckpoint || chapterCheckpoint.chapterIndex !== chapter.index) {
            const saved = readAiBookUpdateCheckpoint(checkpointKey)
            chapterCheckpoint = saved && isAiBookUpdateCheckpointReusable(saved, checkpointParams)
              ? saved
              : createAiBookUpdateCheckpoint(checkpointParams)
          }
          const checkpoint = chapterCheckpoint
          const syncCheckpoint = () => {
            if (checkpoint && isAiBookUpdateCheckpointReusable(checkpoint, checkpointParams)) {
              writeAiBookUpdateCheckpoint(checkpointKey, checkpoint)
            } else {
              clearAiBookUpdateCheckpoint(username.value, params.book.bookUrl)
            }
          }

          try {
            let chapterContent: string
            try {
              chapterContent = await params.getChapterContent(index, chapter)
            } catch (error) {
              if (signal.aborted || isAiBookAbortError(error)) {
                return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
              }
              return finalizeChapterLedger(
                params.book,
                chapter,
                await recordChapterFailure(params.book, attemptMemory, getErrorMessage(error)),
              )
            }
            if (signal.aborted) {
              return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
            }

            const result = await attemptChapterUpdate({
              book: params.book,
              chapter,
              chapterContent,
              current: attemptMemory,
              chapters: params.chapters,
              config: currentConfig,
              signal,
              checkpoint,
            })
            if (result.ok) {
              clearAiBookUpdateCheckpoint(username.value, params.book.bookUrl)
              chapterCheckpoint = null
            } else {
              syncCheckpoint()
            }
            return finalizeChapterLedger(params.book, chapter, result)
          } catch (error) {
            if (signal.aborted || isAiBookAbortError(error)) {
              syncCheckpoint()
              return { ok: false, aborted: true, error: '已停止更新', memory: attemptMemory }
            }
            const failure = await recordChapterFailure(params.book, attemptMemory, getErrorMessage(error))
            syncCheckpoint()
            return finalizeChapterLedger(params.book, chapter, failure)
          }
        },
        onEvent: (event) => handleUpdateEvent(event, params.chapters),
      })
      memory.value = result.memory
      applyUpdateOutcome(result, params.chapters)
      return result
    } catch (error) {
      const message = getErrorMessage(error)
      phase.value = 'error'
      statusText.value = message
      scheduleErrorReset()
      throw error
    } finally {
      if (updateAbortController === controller) {
        updateAbortController = null
      }
      updateRunActive.value = false
      isStopping.value = false
    }
  }

  function stopUpdate() {
    if (!updateAbortController || isStopping.value) return
    isStopping.value = true
    statusText.value = '正在停止更新...'
    updateAbortController.abort()
  }

  function handleUpdateEvent(event: AiBookUpdateEvent, chapters: BookChapter[]) {
    if (isStopping.value) return
    if (event.type === 'attempt') {
      phase.value = 'text'
      statusText.value = `更新第 ${event.index + 1} 章《${chapters[event.index]?.title || event.chapter.title}》的 AI 资料`
        + `${event.attempt > 1 ? `（第 ${event.attempt} 次尝试）` : ''}...`
      return
    }
    if (event.type === 'retry-wait') {
      phase.value = 'waiting'
      const title = chapters[event.index]?.title || event.chapter.title
      statusText.value = `第 ${event.index + 1} 章《${title}》更新失败：${event.error}；`
        + `${formatRetryDelay(event.delayMs)}后自动重试同一章（第 ${event.nextAttempt} 次尝试）`
      return
    }
    if (event.type === 'failed') {
      phase.value = 'error'
      statusText.value = `第 ${event.index + 1} 章《${event.chapter.title}》更新失败，`
        + `${event.attempts > 1 ? `已尝试 ${event.attempts} 次，` : ''}已停止：${event.error}`
    }
  }

  function applyUpdateOutcome(result: AiBookUpdateResult, chapters: BookChapter[]) {
    if (result.outcome === 'completed') {
      phase.value = 'idle'
      if (!result.reachedTarget && result.processedChapters > 0) {
        const processed = result.memory.processedChapterIndex
        statusText.value = `本次已更新 ${result.processedChapters} 章，当前已到第 ${(processed ?? -1) + 1} 章；再次点击“更新到当前进度”可继续`
      } else {
        statusText.value = ''
      }
      return
    }
    if (result.outcome === 'stopped') {
      phase.value = 'idle'
      statusText.value = '已停止更新。已完成的章节进度已保存，未完成的章节不会跳过。'
      return
    }
    if (result.outcome === 'failed') {
      phase.value = 'error'
      const finalError = result.error || 'AI 资料更新失败'
      if (!statusText.value.startsWith('第 ')) {
        const index = result.stoppedAtIndex ?? result.startIndex
        const title = chapters[index]?.title
        statusText.value = `第 ${index + 1} 章${title ? `《${title}》` : ''}更新失败，已停止：${finalError}`
      }
      const lastIndex = result.memory.processedChapterIndex
      void saveAiBookMemory({
        ...result.memory,
        lastError: finalError,
        updatedAt: Date.now(),
      }).then((saved) => {
        if (saved && (saved.processedChapterIndex ?? -1) <= (lastIndex ?? -1)) {
          memory.value = saved
        }
      }).catch(() => undefined)
      scheduleErrorReset()
      return
    }
    phase.value = 'idle'
    statusText.value = ''
  }

  async function attemptChapterUpdate(params: {
    book: Book
    chapter: BookChapter
    chapterContent: string
    current: AiBookMemory
    chapters?: BookChapter[]
    config: AiBookConfig
    signal?: AbortSignal
    checkpoint?: AiBookUpdateCheckpoint
  }): Promise<AiBookChapterAttemptResult> {
    const current = params.current
    if (shouldSkipAiBookChapter(params.chapter, params.chapters || [])) {
      try {
        return { ok: true, skipped: true, memory: await saveSkippedChapterMemory(params.book, params.chapter, current) }
      } catch (error) {
        return recordChapterFailure(params.book, current, getErrorMessage(error))
      }
    }

    const key = `${params.book.bookUrl}::${params.chapter.index}`
    if (updatingChapterKeys.has(key)) {
      return { ok: false, memory: current, error: '该章节正在其他任务中更新，请稍后重试' }
    }
    updatingChapterKeys.add(key)
    phase.value = 'text'
    statusText.value = `更新 ${params.chapter.title} 的 AI 资料...`

    try {
      const update = await requestAiBookMemoryUpdate({
        config: params.config,
        book: params.book,
        chapter: params.chapter,
        chapterContent: params.chapterContent,
        memory: current,
        signal: params.signal,
        checkpoint: params.checkpoint,
      })
      if (params.signal?.aborted) {
        return { ok: false, aborted: true, error: '已停止更新', memory: current }
      }

      let next = await saveAiBookMemory(update.memory)
      memory.value = next
      if (update.shouldRegenerateMap && update.mapPrompt) {
        next = await redrawMap(params.book, update.mapPrompt, params.chapter.index, next)
      }
      phase.value = 'idle'
      statusText.value = ''
      return { ok: true, memory: next }
    } catch (error) {
      if (params.signal?.aborted || isAiBookAbortError(error)) {
        return { ok: false, aborted: true, error: '已停止更新', memory: current }
      }
      return recordChapterFailure(params.book, current, getErrorMessage(error))
    } finally {
      updatingChapterKeys.delete(key)
    }
  }

  async function recordChapterFailure(_book: Book, current: AiBookMemory, message: string): Promise<AiBookChapterAttemptResult> {
    phase.value = 'error'
    statusText.value = message
    return { ok: false, memory: current, error: message }
  }

  function scheduleErrorReset() {
    if (typeof window === 'undefined') return
    window.setTimeout(() => {
      if (phase.value === 'error') {
        phase.value = 'idle'
        statusText.value = ''
      }
    }, 3000)
  }

  function getErrorMessage(error: unknown) {
    return (error as Error)?.message || 'AI 资料更新失败'
  }

  function formatRetryDelay(delayMs: number) {
    const seconds = delayMs / 1000
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} 秒`
  }

  function saveSkippedChapterMemory(book: Book, chapter: BookChapter, current: AiBookMemory) {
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
    return saveAiBookMemory(next).then((saved) => {
      memory.value = saved
      return saved
    })
  }

  async function redrawMap(book: Book, prompt?: string, sourceChapterIndex?: number, currentMemory?: AiBookMemory) {
    const currentConfig = refreshConfig()
    const current = currentMemory || memory.value || await load(book)
    const resolvedPrompt = prompt || current.map?.prompt || buildFallbackMapPrompt(current, book)
    phase.value = 'map'
    statusText.value = '生成世界地图...'
    try {
      const image = await requestAiBookMapImage({
        config: currentConfig,
        prompt: resolvedPrompt,
      })
      const imageUrl = await uploadGeneratedMap({
        b64Json: image.b64Json,
        imageUrl: image.imageUrl,
        filename: `${Date.now()}-${slugify(book.name || 'map')}.png`,
        useBackendProxy: currentConfig.useBackendProxy || currentConfig.modelSource === 'server',
      })
      const next = applyMapToMemory(current, {
        imageUrl,
        prompt: resolvedPrompt,
        updatedAt: Date.now(),
        sourceChapterIndex,
      })
      memory.value = await saveAiBookMemory(next)
      phase.value = 'idle'
      statusText.value = ''
      return memory.value
    } catch (error) {
      const message = (error as Error).message || '地图生成失败'
      const fallback = applyMapFallbackToMemory(current, {
        prompt: resolvedPrompt,
        reason: `${message}，已显示关系图`,
        sourceChapterIndex,
      })
      memory.value = await saveAiBookMemory(fallback).catch(() => fallback)
      phase.value = 'idle'
      statusText.value = '图片地图不可用，已显示关系图'
      window.setTimeout(() => {
        if (statusText.value === '图片地图不可用，已显示关系图') {
          statusText.value = ''
        }
      }, 3000)
      return memory.value
    }
  }

  return {
    memory,
    loading,
    phase,
    statusText,
    isBusy,
    isUpdating,
    isStopping,
    updateLedger,
    ledgerSyncError,
    config,
    serverModelConfig,
    canUseServerModel,
    isServerModelAdmin,
    loadServerModelConfig,
    loadUpdateLedger,
    refreshConfig,
    persistConfig,
    load,
    save,
    setEnabled,
    reset,
    autoUpdateCompletedChapter,
    updateToCurrent,
    stopUpdate,
    redrawMap,
  }
})

const AI_BOOK_UPDATE_CHECKPOINT_PREFIX = 'reader-ai-book-update-checkpoint:'

function aiBookUpdateCheckpointStorageKey(username: string, bookUrl: string) {
  return `${AI_BOOK_UPDATE_CHECKPOINT_PREFIX}${username}:${bookUrl}`
}

function readAiBookUpdateCheckpoint(key: string): AiBookUpdateCheckpoint | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AiBookUpdateCheckpoint>
    if (parsed.version !== 1 || !Array.isArray(parsed.messages)) return null
    return parsed as AiBookUpdateCheckpoint
  } catch {
    return null
  }
}

function writeAiBookUpdateCheckpoint(key: string, checkpoint: AiBookUpdateCheckpoint) {
  try {
    localStorage.setItem(key, JSON.stringify(checkpoint))
  } catch {
    // A full or disabled localStorage must not prevent chapter retries.
  }
}

function clearAiBookUpdateCheckpoint(username: string, bookUrl: string) {
  try {
    localStorage.removeItem(aiBookUpdateCheckpointStorageKey(username, bookUrl))
  } catch {
    // Ignore unavailable storage during cleanup.
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

function slugify(value: string) {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'map'
}
