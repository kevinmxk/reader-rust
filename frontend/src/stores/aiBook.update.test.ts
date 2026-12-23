import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  deleteAiBookMemory,
  getAiBookMemory,
  getReaderUserConfig,
  saveAiBookMemory,
  saveReaderUserConfig,
} from '../api/aiBook'
import { getAiModelConfig } from '../api/aiModel'
import { requestAiBookMemoryUpdate } from '../utils/aiBookGeneration'
import type { AiBookMemory, Book, BookChapter } from '../types'
import { DEFAULT_AI_BOOK_CONFIG, saveAiBookConfig } from '../utils/aiBookConfig'
import { useAiBookStore } from './aiBook'

vi.mock('../api/aiModel', () => ({
  getAiModelConfig: vi.fn(),
}))

vi.mock('../api/aiBook', () => ({
  getAiBookMemory: vi.fn(),
  saveAiBookMemory: vi.fn(),
  deleteAiBookMemory: vi.fn(),
  getReaderUserConfig: vi.fn(),
  saveReaderUserConfig: vi.fn(),
}))

vi.mock('../utils/aiBookGeneration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/aiBookGeneration')>()
  return {
    ...actual,
    requestAiBookMemoryUpdate: vi.fn(),
  }
})

const getAiModelConfigMock = vi.mocked(getAiModelConfig)
const getAiBookMemoryMock = vi.mocked(getAiBookMemory)
const saveAiBookMemoryMock = vi.mocked(saveAiBookMemory)
const deleteAiBookMemoryMock = vi.mocked(deleteAiBookMemory)
const getReaderUserConfigMock = vi.mocked(getReaderUserConfig)
const saveReaderUserConfigMock = vi.mocked(saveReaderUserConfig)
const requestAiBookMemoryUpdateMock = vi.mocked(requestAiBookMemoryUpdate)

const book: Book = {
  name: '测试小说',
  author: '测试作者',
  bookUrl: 'book://store-update-test',
  origin: 'source://store-update-test',
  durChapterIndex: 2,
}

function createChapters(count: number): BookChapter[] {
  return Array.from({ length: count }, (_, index) => ({
    title: `第${index + 1}章`,
    url: `chapter://${index}`,
    index,
  }))
}

function createMemory(processedChapterIndex = 0): AiBookMemory {
  return {
    bookUrl: book.bookUrl,
    bookName: book.name,
    author: book.author,
    enabled: false,
    processedChapterIndex,
    processedChapterTitle: processedChapterIndex >= 0 ? `第${processedChapterIndex + 1}章` : undefined,
    updatedAt: 0,
    summary: '',
    worldview: [],
    characters: [],
    relationships: [],
    locations: [],
  }
}

describe('aiBook store chapter update loop', () => {
  beforeEach(() => {
    installLocalStorage()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.useFakeTimers()
    getAiModelConfigMock.mockResolvedValue({
      canUseServerModel: false,
      isAdmin: false,
      config: {
        text: { enabled: false, baseUrl: '', apiKey: '', model: '', useFullUrl: false },
        image: { enabled: false, baseUrl: '', apiKey: '', model: '', imageSize: '1024x1024', useFullUrl: false },
        speech: { enabled: false, baseUrl: '', apiKey: '', model: '', voice: 'alloy', responseFormat: 'mp3', useFullUrl: false },
      },
    })
    getAiBookMemoryMock.mockResolvedValue(null)
    deleteAiBookMemoryMock.mockResolvedValue({ deleted: true })
    getReaderUserConfigMock.mockResolvedValue({})
    saveReaderUserConfigMock.mockResolvedValue('')
    saveAiBookMemoryMock.mockImplementation(async (next) => next)
    saveAiBookConfig('default', {
      ...DEFAULT_AI_BOOK_CONFIG,
      textBaseUrl: 'http://localhost:8825',
      textModel: 'story-model',
      updateRetryIntervalSeconds: 1,
      updateMaxAttempts: 0,
      updateMaxChapters: 0,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries the failed chapter with a checkpoint, saves progress only on success, and then advances', async () => {
    let failures = 0
    const seenCheckpointSteps: number[] = []
    requestAiBookMemoryUpdateMock.mockImplementation(async (params) => {
      seenCheckpointSteps.push(params.checkpoint?.nextStep ?? -1)
      if (params.chapter.index === 1 && failures < 2) {
        failures += 1
        if (params.checkpoint) {
          params.checkpoint.nextStep = failures
          params.checkpoint.messages = [{ role: 'user', content: '已完成的中间步骤' }]
        }
        throw new Error('HTTP 429')
      }
      return {
        memory: {
          ...params.memory,
          processedChapterIndex: params.chapter.index,
          processedChapterTitle: params.chapter.title,
          updatedAt: params.memory.updatedAt + 1,
          lastError: undefined,
        },
        shouldRegenerateMap: false,
      }
    })
    const store = useAiBookStore()
    store.memory = createMemory(0)
    const getChapterContent = vi.fn(async (_index: number, _chapter: BookChapter) => '章节正文')
    const pending = store.updateToCurrent({
      book,
      chapters: createChapters(4),
      targetIndex: 2,
      getChapterContent,
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(requestAiBookMemoryUpdateMock).toHaveBeenCalledTimes(1)
    expect(store.phase).toBe('waiting')
    expect(store.isUpdating).toBe(true)
    expect(store.memory?.processedChapterIndex).toBe(0)
    expect(store.statusText).toContain('1 秒后自动重试同一章')
    const checkpointKey = `reader-ai-book-update-checkpoint:default:${book.bookUrl}`
    expect(JSON.parse(localStorage.getItem(checkpointKey) || '{}')).toMatchObject({
      chapterIndex: 1,
      nextStep: 1,
    })

    await vi.advanceTimersByTimeAsync(1000)
    expect(requestAiBookMemoryUpdateMock).toHaveBeenCalledTimes(2)
    expect(store.memory?.processedChapterIndex).toBe(0)

    await vi.advanceTimersByTimeAsync(1000)
    const result = await pending

    expect(result).toMatchObject({ outcome: 'completed', processedChapters: 2, reachedTarget: true })
    expect(requestAiBookMemoryUpdateMock.mock.calls.map(([params]) => params.chapter.index)).toEqual([1, 1, 1, 2])
    expect(seenCheckpointSteps).toEqual([0, 1, 2, 0])
    expect(getChapterContent.mock.calls.map(([index]) => index)).toEqual([1, 1, 1, 2])
    expect(saveAiBookMemoryMock.mock.calls.map(([memory]) => memory.processedChapterIndex)).toEqual([1, 2])
    expect(saveAiBookMemoryMock.mock.calls.every(([memory]) => !memory.lastError)).toBe(true)
    expect(store.memory?.processedChapterIndex).toBe(2)
    expect(store.phase).toBe('idle')
    expect(store.isUpdating).toBe(false)
    expect(store.statusText).toBe('')
    expect(localStorage.getItem(checkpointKey)).toBeNull()
    expect(saveReaderUserConfigMock).toHaveBeenCalledTimes(4)
    const persisted = saveReaderUserConfigMock.mock.calls.at(-1)?.[0] as {
      aiBookUpdateLedgers: { books: Record<string, { chapters: Record<string, unknown> }> }
    }
    const chapters = persisted.aiBookUpdateLedgers.books[book.bookUrl].chapters
    expect(Object.keys(chapters)).toEqual(['1', '2'])
    expect(chapters['1']).toMatchObject({ status: 'success', attempts: 3, lastError: 'HTTP 429' })
    expect(chapters['2']).toMatchObject({ status: 'success', attempts: 1 })
  })

  it('cancels a pending retry from the stop control without advancing or deleting completed progress', async () => {
    requestAiBookMemoryUpdateMock.mockRejectedValue(new Error('HTTP 429'))
    const store = useAiBookStore()
    store.memory = createMemory(0)
    const pending = store.updateToCurrent({
      book,
      chapters: createChapters(4),
      targetIndex: 2,
      getChapterContent: vi.fn(async () => '章节正文'),
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(store.phase).toBe('waiting')
    store.stopUpdate()
    expect(store.isStopping).toBe(true)
    const result = await pending

    expect(result).toMatchObject({ outcome: 'stopped', processedChapters: 0, stoppedAtIndex: 1 })
    expect(requestAiBookMemoryUpdateMock).toHaveBeenCalledTimes(1)
    expect(store.memory?.processedChapterIndex).toBe(0)
    expect(store.phase).toBe('idle')
    expect(store.isUpdating).toBe(false)
    expect(store.isStopping).toBe(false)
    expect(store.statusText).toContain('已停止更新')
    expect(saveReaderUserConfigMock).toHaveBeenCalledTimes(1)
    expect(store.updateLedger.books[book.bookUrl].chapters['1']).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'HTTP 429',
    })
  })

  it('stops on the current chapter after the configured attempt limit', async () => {
    saveAiBookConfig('default', {
      ...DEFAULT_AI_BOOK_CONFIG,
      textBaseUrl: 'http://localhost:8825',
      textModel: 'story-model',
      updateRetryIntervalSeconds: 1,
      updateMaxAttempts: 2,
      updateMaxChapters: 0,
    })
    requestAiBookMemoryUpdateMock.mockRejectedValue(new Error('HTTP 429'))
    const store = useAiBookStore()
    store.memory = createMemory(0)
    const pending = store.updateToCurrent({
      book,
      chapters: createChapters(4),
      targetIndex: 3,
      getChapterContent: vi.fn(async () => '章节正文'),
    })

    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1000)
    const result = await pending

    expect(result).toMatchObject({ outcome: 'failed', attempts: 2, stoppedAtIndex: 1, error: 'HTTP 429' })
    expect(requestAiBookMemoryUpdateMock).toHaveBeenCalledTimes(2)
    expect(requestAiBookMemoryUpdateMock.mock.calls.every(([params]) => params.chapter.index === 1)).toBe(true)
    expect(store.memory?.processedChapterIndex).toBe(0)
    expect(store.phase).toBe('error')
    expect(store.isUpdating).toBe(false)
    expect(store.statusText).toContain('已尝试 2 次，已停止')
    expect(saveReaderUserConfigMock).toHaveBeenCalledTimes(2)
    expect(store.updateLedger.books[book.bookUrl].chapters['1']).toMatchObject({
      status: 'failed',
      attempts: 2,
      lastError: 'HTTP 429',
    })
    expect(store.updateLedger.books[book.bookUrl].chapters['2']).toBeUndefined()
    expect(saveAiBookMemoryMock).toHaveBeenCalledTimes(1)
    expect(saveAiBookMemoryMock.mock.calls[0][0]).toMatchObject({
      processedChapterIndex: 0,
      lastError: 'HTTP 429',
    })
  })

  it('merges fresh server config and concurrent runner ledger entries before saving', async () => {
    requestAiBookMemoryUpdateMock.mockRejectedValue(new Error('HTTP 429'))
    const otherChapter = { title: '第99章', url: 'chapter://98', index: 98 }
    getReaderUserConfigMock.mockResolvedValue({
      aiBookRunnerToken: 'keep-me',
      aiBookUpdateLedgers: {
        version: 1,
        books: {
          [book.bookUrl]: {
            version: 1,
            bookUrl: book.bookUrl,
            updatedAt: 500,
            chapters: {
              '98': {
                chapterIndex: 98,
                chapterTitle: otherChapter.title,
                status: 'success',
                attempts: 1,
                updatedAt: 500,
              },
            },
          },
        },
      },
    })
    const store = useAiBookStore()
    store.memory = createMemory(0)
    const pending = store.updateToCurrent({
      book,
      chapters: createChapters(4),
      targetIndex: 2,
      getChapterContent: vi.fn(async () => '章节正文'),
    })
    await vi.advanceTimersByTimeAsync(0)
    store.stopUpdate()
    await pending

    const persisted = saveReaderUserConfigMock.mock.calls.at(-1)?.[0] as {
      aiBookRunnerToken?: string
      aiBookUpdateLedgers: { books: Record<string, { chapters: Record<string, { status: string }> }> }
    }
    expect(persisted.aiBookRunnerToken).toBe('keep-me')
    expect(persisted.aiBookUpdateLedgers.books[book.bookUrl].chapters['98']).toMatchObject({ status: 'success' })
    expect(persisted.aiBookUpdateLedgers.books[book.bookUrl].chapters['1']).toMatchObject({ status: 'failed' })
  })
})

function installLocalStorage() {
  const memory = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => memory.get(key) || null,
      setItem: (key: string, value: string) => memory.set(key, value),
      removeItem: (key: string) => memory.delete(key),
      clear: () => memory.clear(),
    },
    configurable: true,
  })
}
