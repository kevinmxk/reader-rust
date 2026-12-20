import { describe, expect, it, vi } from 'vitest'
import type { AiBookMemory, Book, BookChapter } from '../types'
import { DEFAULT_AI_BOOK_CONFIG } from './aiBookConfig'
import {
  createAiBookUpdateCheckpoint,
  isAiBookUpdateCheckpointReusable,
  requestAiBookMemoryUpdate,
} from './aiBookGeneration'

const config = {
  ...DEFAULT_AI_BOOK_CONFIG,
  textBaseUrl: 'http://localhost:8825',
  textModel: 'story-model',
}
const book: Book = {
  name: '测试小说',
  author: '测试作者',
  bookUrl: 'book://checkpoint-test',
  origin: 'source://checkpoint-test',
}
const chapter: BookChapter = {
  title: '第二章',
  url: 'chapter://2',
  index: 1,
}
const memory: AiBookMemory = {
  bookUrl: book.bookUrl,
  enabled: true,
  processedChapterIndex: 0,
  updatedAt: 0,
  summary: '旧资料摘要',
  worldview: [],
  characters: [],
  relationships: [],
  locations: [],
}

describe('AI book update checkpoint', () => {
  it('continues from the last successful tool-call round after a rate limit', async () => {
    const firstRound = {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            tool_calls: [
              {
                id: 'call-memory',
                type: 'function',
                function: { name: 'get_current_memory', arguments: '{}' },
              },
              {
                id: 'call-chapter',
                type: 'function',
                function: { name: 'get_completed_chapter', arguments: '{}' },
              },
            ],
          },
        }],
      }),
    }
    const rateLimited = {
      ok: false,
      status: 429,
      headers: {
        get: (name: string) => name.toLowerCase() === 'content-type' ? 'application/json' : null,
      },
      json: async () => ({ error: { message: '429 rate limited' } }),
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(firstRound)
      .mockResolvedValueOnce(rateLimited)
    const checkpoint = createAiBookUpdateCheckpoint({ config, book, chapter, memory })

    await expect(requestAiBookMemoryUpdate({
      config,
      book,
      chapter,
      chapterContent: '主角在本章抵达北境。',
      memory,
      fetchImpl: fetchMock as unknown as typeof fetch,
      checkpoint,
    })).rejects.toThrow('429 rate limited')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(checkpoint.nextStep).toBe(1)
    expect(checkpoint.messages).toHaveLength(5)
    expect(isAiBookUpdateCheckpointReusable(checkpoint, { config, book, chapter, memory })).toBe(true)
    const failedRetryBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))
    expect(failedRetryBody.messages).toHaveLength(5)

    const finalRound = {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            tool_calls: [{
              id: 'call-save',
              type: 'function',
              function: {
                name: 'save_memory_patch',
                arguments: JSON.stringify({
                  memory: {
                    summary: '主角抵达北境。',
                    worldview: [],
                    characters: [],
                    relationships: [],
                    locations: [],
                  },
                  shouldRegenerateMap: false,
                }),
              },
            }],
          },
        }],
      }),
    }
    const resumedFetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => finalRound)
    const update = await requestAiBookMemoryUpdate({
      config,
      book,
      chapter,
      chapterContent: '主角在本章抵达北境。',
      memory,
      fetchImpl: resumedFetch as unknown as typeof fetch,
      checkpoint,
    })

    expect(resumedFetch).toHaveBeenCalledTimes(1)
    const resumedBody = JSON.parse(String((resumedFetch.mock.calls[0]?.[1] as RequestInit).body))
    expect(resumedBody.messages).toHaveLength(5)
    expect(JSON.stringify(resumedBody.messages)).toContain('旧资料摘要')
    expect(JSON.stringify(resumedBody.messages)).toContain('主角在本章抵达北境。')
    expect(update.memory.summary).toBe('主角抵达北境。')
    expect(update.memory.processedChapterIndex).toBe(1)
    expect(checkpoint.chapterIndex).toBe(-1)
    expect(checkpoint.nextStep).toBe(0)
    expect(isAiBookUpdateCheckpointReusable(checkpoint, { config, book, chapter, memory })).toBe(false)
  })

  it('passes the abort signal to model requests and does not fetch after an abort', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetchMock = vi.fn()
    await expect(requestAiBookMemoryUpdate({
      config,
      book,
      chapter,
      chapterContent: '正文',
      memory,
      fetchImpl: fetchMock as unknown as typeof fetch,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('forwards the signal to an in-flight model fetch', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal)
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                memory: {
                  summary: '正文摘要',
                  worldview: [],
                  characters: [],
                  relationships: [],
                  locations: [],
                },
                shouldRegenerateMap: false,
              }),
            },
          }],
        }),
      }
    })

    const update = await requestAiBookMemoryUpdate({
      config,
      book,
      chapter,
      chapterContent: '正文',
      memory,
      fetchImpl: fetchMock as unknown as typeof fetch,
      signal: controller.signal,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(update.memory.summary).toBe('正文摘要')
  })
})
