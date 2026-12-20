import type { AiBookConfig, AiBookMemory, Book, BookChapter } from '../types'

export interface AiBookUpdatePolicy {
  retryIntervalMs: number
  maxAttempts: number
  maxChapters: number
}

export interface AiBookUpdateRange {
  startIndex: number
  endIndex: number
  targetIndex: number
  totalChapters: number
}

export interface AiBookChapterAttemptContext {
  book: Book
  chapter: BookChapter
  index: number
  attempt: number
  memory: AiBookMemory
  signal: AbortSignal
}

export type AiBookChapterAttemptResult =
  | { ok: true; memory: AiBookMemory; skipped?: boolean }
  | { ok: false; memory: AiBookMemory; error: string; aborted?: boolean }

export type AiBookUpdateEvent =
  | { type: 'attempt'; index: number; chapter: BookChapter; attempt: number }
  | { type: 'success'; index: number; chapter: BookChapter; attempt: number }
  | {
    type: 'retry-wait'
    index: number
    chapter: BookChapter
    attempt: number
    nextAttempt: number
    delayMs: number
    error: string
  }
  | { type: 'failed'; index: number; chapter: BookChapter; attempts: number; error: string }

export interface AiBookUpdateResult {
  outcome: 'completed' | 'stopped' | 'failed' | 'nothing'
  memory: AiBookMemory
  processedChapters: number
  startIndex: number
  endIndex: number
  targetIndex: number
  reachedTarget: boolean
  attempts: number
  stoppedAtIndex?: number
  error?: string
}

export interface RunAiBookUpdateParams {
  book: Book
  chapters: BookChapter[]
  memory: AiBookMemory
  targetIndex: number
  policy: AiBookUpdatePolicy
  signal: AbortSignal
  attemptChapter: (context: AiBookChapterAttemptContext) => Promise<AiBookChapterAttemptResult>
  onEvent?: (event: AiBookUpdateEvent) => void
  waitForRetry?: (delayMs: number, signal: AbortSignal) => Promise<void>
}

export function getAiBookUpdatePolicy(
  config: Pick<AiBookConfig, 'updateRetryIntervalSeconds' | 'updateMaxAttempts' | 'updateMaxChapters'>,
): AiBookUpdatePolicy {
  return {
    retryIntervalMs: normalizeInteger(config.updateRetryIntervalSeconds, 1, 600, 5) * 1000,
    maxAttempts: normalizeInteger(config.updateMaxAttempts, 0, 1000, 0),
    maxChapters: normalizeInteger(config.updateMaxChapters, 0, 100000, 200),
  }
}

export function resolveAiBookUpdateRange(
  memory: Pick<AiBookMemory, 'processedChapterIndex'>,
  targetIndex: number,
  chapterCount: number,
  maxChapters: number,
): AiBookUpdateRange {
  const normalizedTarget = chapterCount > 0
    ? Math.min(Math.max(0, normalizeInteger(targetIndex, 0, chapterCount - 1, 0)), chapterCount - 1)
    : -1
  if (normalizedTarget < 0) {
    return { startIndex: 0, endIndex: -1, targetIndex: -1, totalChapters: 0 }
  }

  const startIndex = Math.max(0, normalizeInteger(memory.processedChapterIndex, -1, Number.MAX_SAFE_INTEGER, -1) + 1)
  if (startIndex > normalizedTarget) {
    return { startIndex, endIndex: normalizedTarget, targetIndex: normalizedTarget, totalChapters: 0 }
  }

  const limit = normalizeInteger(maxChapters, 0, 100000, 0)
  const endIndex = limit > 0
    ? Math.min(normalizedTarget, startIndex + limit - 1)
    : normalizedTarget
  return {
    startIndex,
    endIndex,
    targetIndex: normalizedTarget,
    totalChapters: endIndex - startIndex + 1,
  }
}

export function createAiBookAbortError() {
  const error = new Error('已停止更新')
  error.name = 'AbortError'
  return error
}

export function isAiBookAbortError(error: unknown) {
  return typeof error === 'object'
    && error !== null
    && 'name' in error
    && (error as { name?: unknown }).name === 'AbortError'
}

export function throwIfAiBookAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw createAiBookAbortError()
}

export function waitForAiBookRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAiBookAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAiBookAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, delayMs))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runAiBookUpdate(params: RunAiBookUpdateParams): Promise<AiBookUpdateResult> {
  const { book, chapters, targetIndex, policy, signal, attemptChapter, onEvent } = params
  const waitForRetry = params.waitForRetry || waitForAiBookRetry
  const range = resolveAiBookUpdateRange(params.memory, targetIndex, chapters.length, policy.maxChapters)
  let memory = params.memory
  let processedChapters = 0
  let attempts = 0
  const snapshot = {
    startIndex: range.startIndex,
    endIndex: range.endIndex,
    targetIndex: range.targetIndex,
    reachedTarget: false,
  }

  if (range.totalChapters === 0) {
    return {
      ...snapshot,
      outcome: 'nothing',
      memory,
      processedChapters,
      attempts,
      reachedTarget: range.startIndex > range.targetIndex,
    }
  }

  for (let index = range.startIndex; index <= range.endIndex; index += 1) {
    const chapter = chapters[index]
    if (!chapter) {
      return {
        ...snapshot,
        outcome: 'failed',
        memory,
        processedChapters,
        attempts,
        stoppedAtIndex: index,
        error: `找不到第 ${index + 1} 章的目录信息，已停止更新`,
      }
    }

    let attempt = 0
    while (true) {
      if (signal.aborted) {
        return {
          ...snapshot,
          outcome: 'stopped',
          memory,
          processedChapters,
          attempts,
          stoppedAtIndex: index,
        }
      }

      attempt += 1
      attempts += 1
      onEvent?.({ type: 'attempt', index, chapter, attempt })

      let result: AiBookChapterAttemptResult
      try {
        result = await attemptChapter({ book, chapter, index, attempt, memory, signal })
      } catch (error) {
        result = {
          ok: false,
          memory,
          error: getErrorMessage(error),
        }
      }
      memory = result.memory

      if (result.ok) {
        processedChapters += 1
        onEvent?.({ type: 'success', index, chapter, attempt })
        break
      }

      if (result.aborted || signal.aborted) {
        return {
          ...snapshot,
          outcome: 'stopped',
          memory,
          processedChapters,
          attempts,
          stoppedAtIndex: index,
        }
      }

      const error = result.error || 'AI 资料更新失败'
      const canRetry = policy.maxAttempts <= 0 || attempt < policy.maxAttempts
      if (!canRetry) {
        onEvent?.({ type: 'failed', index, chapter, attempts: attempt, error })
        return {
          ...snapshot,
          outcome: 'failed',
          memory,
          processedChapters,
          attempts,
          stoppedAtIndex: index,
          error,
        }
      }

      onEvent?.({
        type: 'retry-wait',
        index,
        chapter,
        attempt,
        nextAttempt: attempt + 1,
        delayMs: policy.retryIntervalMs,
        error,
      })
      try {
        await waitForRetry(policy.retryIntervalMs, signal)
      } catch (waitError) {
        if (isAiBookAbortError(waitError) || signal.aborted) {
          return {
            ...snapshot,
            outcome: 'stopped',
            memory,
            processedChapters,
            attempts,
            stoppedAtIndex: index,
          }
        }
        throw waitError
      }
    }
  }

  return {
    ...snapshot,
    outcome: 'completed',
    memory,
    processedChapters,
    attempts,
    reachedTarget: range.endIndex >= range.targetIndex,
  }
}

function normalizeInteger(value: unknown, min: number, max: number, fallback: number) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function getErrorMessage(error: unknown) {
  return (error as Error)?.message || 'AI 资料更新失败'
}
