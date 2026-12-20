import { describe, expect, it, vi } from 'vitest'
import type { AiBookMemory, Book, BookChapter } from '../types'
import {
  getAiBookUpdatePolicy,
  resolveAiBookUpdateRange,
  runAiBookUpdate,
  waitForAiBookRetry,
} from './aiBookUpdateRunner'
import type { AiBookChapterAttemptResult, AiBookUpdateEvent } from './aiBookUpdateRunner'

const book: Book = {
  name: '测试小说',
  author: '测试作者',
  bookUrl: 'book://runner-test',
  origin: 'source://runner-test',
}

function createMemory(processedChapterIndex = -1): AiBookMemory {
  return {
    bookUrl: book.bookUrl,
    enabled: true,
    processedChapterIndex,
    updatedAt: 0,
    summary: '',
    worldview: [],
    characters: [],
    relationships: [],
    locations: [],
  }
}

function createChapters(count: number): BookChapter[] {
  return Array.from({ length: count }, (_, index) => ({
    title: `第${index + 1}章`,
    url: `chapter://${index}`,
    index,
  }))
}

function completeAttempt(memory: AiBookMemory, index: number): AiBookChapterAttemptResult {
  return {
    ok: true,
    memory: {
      ...memory,
      processedChapterIndex: index,
      processedChapterTitle: `第${index + 1}章`,
      updatedAt: memory.updatedAt + 1,
    },
  }
}

describe('aiBookUpdateRunner', () => {
  it('retries the same chapter without skipping and only advances after success', async () => {
    const calls: Array<{ index: number; attempt: number }> = []
    const events: AiBookUpdateEvent[] = []
    const waitForRetry = vi.fn(async () => {})
    const attemptChapter = vi.fn(async ({ index, attempt, memory }): Promise<AiBookChapterAttemptResult> => {
      calls.push({ index, attempt })
      if (index === 1 && attempt < 3) {
        return { ok: false, memory, error: 'HTTP 429' }
      }
      return completeAttempt(memory, index)
    })

    const result = await runAiBookUpdate({
      book,
      chapters: createChapters(4),
      memory: createMemory(0),
      targetIndex: 2,
      policy: { retryIntervalMs: 5000, maxAttempts: 0, maxChapters: 0 },
      signal: new AbortController().signal,
      attemptChapter,
      onEvent: (event) => events.push(event),
      waitForRetry,
    })

    expect(calls).toEqual([
      { index: 1, attempt: 1 },
      { index: 1, attempt: 2 },
      { index: 1, attempt: 3 },
      { index: 2, attempt: 1 },
    ])
    expect(waitForRetry).toHaveBeenCalledTimes(2)
    expect(waitForRetry).toHaveBeenNthCalledWith(1, 5000, expect.any(AbortSignal))
    expect(events.filter((event) => event.type === 'retry-wait')).toHaveLength(2)
    expect(result).toMatchObject({
      outcome: 'completed',
      processedChapters: 2,
      reachedTarget: true,
      attempts: 4,
    })
    expect(result.memory.processedChapterIndex).toBe(2)
  })

  it('stops after the configured maximum attempts without moving to the next chapter', async () => {
    const attemptChapter = vi.fn(async ({ memory }): Promise<AiBookChapterAttemptResult> => ({
      ok: false,
      memory: { ...memory, lastError: 'HTTP 429' },
      error: 'HTTP 429',
    }))
    const waitForRetry = vi.fn(async () => {})
    const events: AiBookUpdateEvent[] = []

    const result = await runAiBookUpdate({
      book,
      chapters: createChapters(4),
      memory: createMemory(0),
      targetIndex: 3,
      policy: { retryIntervalMs: 7000, maxAttempts: 2, maxChapters: 0 },
      signal: new AbortController().signal,
      attemptChapter,
      onEvent: (event) => events.push(event),
      waitForRetry,
    })

    expect(attemptChapter).toHaveBeenCalledTimes(2)
    expect(attemptChapter.mock.calls.every(([context]) => context.index === 1)).toBe(true)
    expect(waitForRetry).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toMatchObject({ type: 'failed', index: 1, attempts: 2 })
    expect(result).toMatchObject({
      outcome: 'failed',
      processedChapters: 0,
      stoppedAtIndex: 1,
      error: 'HTTP 429',
    })
    expect(result.memory.processedChapterIndex).toBe(0)
  })

  it('caps one run to the configured chapter count without marking the whole target reached', async () => {
    const attemptChapter = vi.fn(async ({ index, memory }: { index: number; memory: AiBookMemory }) => completeAttempt(memory, index))

    const result = await runAiBookUpdate({
      book,
      chapters: createChapters(8),
      memory: createMemory(0),
      targetIndex: 6,
      policy: { retryIntervalMs: 5000, maxAttempts: 0, maxChapters: 2 },
      signal: new AbortController().signal,
      attemptChapter,
    })

    expect(attemptChapter.mock.calls.map(([context]) => context.index)).toEqual([1, 2])
    expect(result).toMatchObject({
      outcome: 'completed',
      processedChapters: 2,
      reachedTarget: false,
      startIndex: 1,
      endIndex: 2,
      targetIndex: 6,
    })
    expect(result.memory.processedChapterIndex).toBe(2)
  })

  it('stops promptly while waiting for the next retry', async () => {
    const controller = new AbortController()
    let notifyWaiting: (() => void) | undefined
    const waiting = new Promise<void>((resolve) => {
      notifyWaiting = resolve
    })
    const attemptChapter = vi.fn(async ({ memory }): Promise<AiBookChapterAttemptResult> => ({
      ok: false,
      memory,
      error: 'HTTP 429',
    }))

    const run = runAiBookUpdate({
      book,
      chapters: createChapters(3),
      memory: createMemory(-1),
      targetIndex: 2,
      policy: { retryIntervalMs: 60000, maxAttempts: 0, maxChapters: 0 },
      signal: controller.signal,
      attemptChapter,
      onEvent: (event) => {
        if (event.type === 'retry-wait') notifyWaiting?.()
      },
    })

    await waiting
    controller.abort()
    const result = await run

    expect(attemptChapter).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      outcome: 'stopped',
      processedChapters: 0,
      stoppedAtIndex: 0,
    })
    expect(result.memory.processedChapterIndex).toBe(-1)
  })

  it('resolves inclusive ranges and normalizes retry policy values', () => {
    expect(resolveAiBookUpdateRange(createMemory(27), 227, 500, 200)).toEqual({
      startIndex: 28,
      endIndex: 227,
      targetIndex: 227,
      totalChapters: 200,
    })
    expect(resolveAiBookUpdateRange(createMemory(27), 28, 500, 200)).toEqual({
      startIndex: 28,
      endIndex: 28,
      targetIndex: 28,
      totalChapters: 1,
    })
    expect(resolveAiBookUpdateRange(createMemory(28), 28, 500, 200)).toMatchObject({ totalChapters: 0 })
    expect(getAiBookUpdatePolicy({
      updateRetryIntervalSeconds: 0,
      updateMaxAttempts: -2,
      updateMaxChapters: 20.8,
    })).toEqual({ retryIntervalMs: 1000, maxAttempts: 0, maxChapters: 20 })
  })

  it('rejects an abortable retry wait when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(waitForAiBookRetry(5000, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
