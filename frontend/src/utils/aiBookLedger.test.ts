import { describe, expect, it } from 'vitest'
import type { BookChapter } from '../types'
import {
  buildAiBookLedgerSummary,
  createEmptyAiBookUpdateLedgerDocument,
  normalizeAiBookUpdateLedgerDocument,
  recordAiBookChapterOutcome,
  removeAiBookUpdateLedger,
} from './aiBookLedger'

const chapters: BookChapter[] = Array.from({ length: 6 }, (_, index) => ({
  title: `第${index + 1}章`,
  url: `chapter://${index}`,
  index,
}))
const bookUrl = 'book://ledger-test'

describe('aiBookLedger', () => {
  it('records each attempt and keeps success, skip, failure, attempts, last error and time', () => {
    let ledger = createEmptyAiBookUpdateLedgerDocument()
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, bookName: '测试小说', chapter: chapters[1], status: 'failed', error: 'HTTP 429', at: 100 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, bookName: '测试小说', chapter: chapters[1], status: 'failed', error: 'HTTP 429 again', at: 200 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[1], status: 'success', at: 300 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[3], status: 'skipped', at: 400 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[4], status: 'failed', error: 'timeout', at: 500 })

    expect(ledger.books[bookUrl].chapters['1']).toEqual({
      chapterIndex: 1,
      chapterTitle: '第2章',
      status: 'success',
      attempts: 3,
      updatedAt: 300,
      lastError: 'HTTP 429 again',
      lastErrorAt: 200,
    })
    expect(ledger.books[bookUrl].chapters['3']).toMatchObject({ status: 'skipped', attempts: 0 })
    expect(ledger.books[bookUrl].chapters['4']).toMatchObject({
      status: 'failed', attempts: 1, lastError: 'timeout', lastErrorAt: 500,
    })
  })

  it('normalizes persisted data defensively and removes a book ledger', () => {
    const normalized = normalizeAiBookUpdateLedgerDocument({
      version: 1,
      books: {
        [bookUrl]: {
          version: 1,
          bookUrl,
          updatedAt: 500,
          chapters: {
            '1': { chapterIndex: 1, chapterTitle: '第二章', status: 'success', attempts: 2, updatedAt: 400, lastError: '429', lastErrorAt: 300 },
            bad: { chapterIndex: 'x', status: 'success' },
            '2': { chapterIndex: 2, chapterTitle: '第三章', status: 'unknown' },
          },
        },
      },
    })
    expect(Object.keys(normalized.books[bookUrl].chapters)).toEqual(['1'])
    expect(normalized.books[bookUrl].chapters['1']).toMatchObject({ status: 'success', attempts: 2, lastError: '429' })
    expect(normalizeAiBookUpdateLedgerDocument({ version: 99, books: {} })).toEqual(createEmptyAiBookUpdateLedgerDocument())
    expect(removeAiBookUpdateLedger(normalized, bookUrl).books).toEqual({})
  })

  it('separates verified records from legacy coverage, pending reading chapters, failures and unread chapters', () => {
    let ledger = createEmptyAiBookUpdateLedgerDocument()
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[1], status: 'success', at: 100 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[3], status: 'skipped', at: 200 })
    ledger = recordAiBookChapterOutcome(ledger, { bookUrl, chapter: chapters[4], status: 'failed', error: 'HTTP 429', at: 300 })
    const summary = buildAiBookLedgerSummary({
      ledger: ledger.books[bookUrl],
      chapters,
      processedChapterIndex: 3,
      readingIndex: 4,
    })
    expect(summary.counts).toEqual({ success: 1, skipped: 1, failed: 1, pending: 0, legacy: 2, unread: 1 })
    expect(summary.notUpdated.map((row) => [row.index, row.status])).toEqual([[4, 'failed']])
    expect(summary.failed.map((row) => row.index)).toEqual([4])
    expect(summary.skipped.map((row) => row.index)).toEqual([3])
    expect(summary.recorded.map((row) => row.index)).toEqual([4, 3, 1])
    expect(summary.rows[2]).toMatchObject({ status: 'legacy' })
  })

  it('reports chapters already read but not yet processed as pending', () => {
    const summary = buildAiBookLedgerSummary({
      ledger: createEmptyAiBookUpdateLedgerDocument().books[bookUrl],
      chapters,
      processedChapterIndex: 1,
      readingIndex: 4,
    })
    expect(summary.counts).toEqual({ success: 0, skipped: 0, failed: 0, pending: 3, legacy: 2, unread: 1 })
    expect(summary.notUpdated.map((row) => [row.index, row.status])).toEqual([[2, 'pending'], [3, 'pending'], [4, 'pending']])
  })
})
