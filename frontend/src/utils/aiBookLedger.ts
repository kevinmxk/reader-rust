import type {
  AiBookChapterLedgerRecord,
  AiBookChapterUpdateStatus,
  AiBookUpdateLedger,
  AiBookUpdateLedgerDocument,
  BookChapter,
} from '../types'

const VALID_STATUSES: AiBookChapterUpdateStatus[] = ['success', 'skipped', 'failed']
const MAX_ERROR_LENGTH = 500

export function createEmptyAiBookUpdateLedgerDocument(): AiBookUpdateLedgerDocument {
  return { version: 1, books: {} }
}

export function normalizeAiBookUpdateLedgerDocument(raw: unknown): AiBookUpdateLedgerDocument {
  const empty = createEmptyAiBookUpdateLedgerDocument()
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.books)) return empty
  const books: Record<string, AiBookUpdateLedger> = {}
  for (const [bookUrl, rawLedger] of Object.entries(raw.books)) {
    if (!isRecord(rawLedger) || rawLedger.version !== 1 || !isRecord(rawLedger.chapters)) continue
    const chapters: Record<string, AiBookChapterLedgerRecord> = {}
    for (const rawRecord of Object.values(rawLedger.chapters)) {
      if (!isRecord(rawRecord)) continue
      const chapterIndex = toInteger(rawRecord.chapterIndex)
      const status = rawRecord.status as AiBookChapterUpdateStatus
      if (chapterIndex == null || chapterIndex < 0 || !VALID_STATUSES.includes(status)) continue
      chapters[String(chapterIndex)] = {
        chapterIndex,
        chapterTitle: typeof rawRecord.chapterTitle === 'string' ? rawRecord.chapterTitle : '',
        status,
        attempts: Math.max(0, toInteger(rawRecord.attempts) ?? 0),
        updatedAt: toInteger(rawRecord.updatedAt) ?? 0,
        lastError: typeof rawRecord.lastError === 'string' ? rawRecord.lastError.slice(0, MAX_ERROR_LENGTH) : undefined,
        lastErrorAt: toInteger(rawRecord.lastErrorAt),
      }
    }
    books[bookUrl] = {
      version: 1,
      bookUrl: typeof rawLedger.bookUrl === 'string' ? rawLedger.bookUrl : bookUrl,
      bookName: typeof rawLedger.bookName === 'string' ? rawLedger.bookName : undefined,
      updatedAt: toInteger(rawLedger.updatedAt) ?? 0,
      chapters,
    }
  }
  return { version: 1, books }
}

export function recordAiBookChapterOutcome(
  document: AiBookUpdateLedgerDocument,
  params: {
    bookUrl: string
    bookName?: string
    chapter: BookChapter
    status: AiBookChapterUpdateStatus
    error?: string
    at?: number
  },
): AiBookUpdateLedgerDocument {
  const now = params.at ?? Date.now()
  const currentBook = document.books[params.bookUrl]
  const key = String(params.chapter.index)
  const existing = currentBook?.chapters[key]
  const attempts = params.status === 'skipped'
    ? existing?.attempts ?? 0
    : (existing?.attempts ?? 0) + 1
  const error = params.status === 'failed'
    ? (params.error || 'AI 资料更新失败').slice(0, MAX_ERROR_LENGTH)
    : existing?.lastError
  const record: AiBookChapterLedgerRecord = {
    chapterIndex: params.chapter.index,
    chapterTitle: params.chapter.title,
    status: params.status,
    attempts,
    updatedAt: now,
    lastError: error,
    lastErrorAt: params.status === 'failed' ? now : existing?.lastErrorAt,
  }
  const ledger: AiBookUpdateLedger = {
    version: 1,
    bookUrl: params.bookUrl,
    bookName: params.bookName || currentBook?.bookName,
    updatedAt: now,
    chapters: {
      ...(currentBook?.chapters || {}),
      [key]: record,
    },
  }
  return {
    version: 1,
    books: {
      ...document.books,
      [params.bookUrl]: ledger,
    },
  }
}

export function mergeAiBookUpdateLedgerDocuments(
  base: AiBookUpdateLedgerDocument,
  extra: AiBookUpdateLedgerDocument,
): AiBookUpdateLedgerDocument {
  const out = normalizeAiBookUpdateLedgerDocument(base)
  for (const [bookUrl, extraBook] of Object.entries(extra.books || {})) {
    if (!extraBook) continue
    const existing = out.books[bookUrl]
    if (!existing) {
      out.books[bookUrl] = {
        ...extraBook,
        chapters: { ...extraBook.chapters },
      }
      continue
    }
    existing.updatedAt = Math.max(existing.updatedAt || 0, extraBook.updatedAt || 0)
    if (extraBook.bookName) existing.bookName = extraBook.bookName
    for (const [key, record] of Object.entries(extraBook.chapters || {})) {
      const prev = existing.chapters[key]
      if (!prev || (record.updatedAt || 0) >= (prev.updatedAt || 0)) {
        existing.chapters[key] = { ...record, attempts: Math.max(record.attempts || 0, prev?.attempts || 0) }
      }
    }
  }
  return out
}

export function removeAiBookUpdateLedger(
  document: AiBookUpdateLedgerDocument,
  bookUrl: string,
): AiBookUpdateLedgerDocument {
  if (!document.books[bookUrl]) return document
  const books = { ...document.books }
  delete books[bookUrl]
  return { ...document, books }
}

export type AiBookLedgerDisplayStatus = AiBookChapterUpdateStatus | 'pending' | 'legacy' | 'unread'

export interface AiBookLedgerSummaryRow {
  index: number
  title: string
  status: AiBookLedgerDisplayStatus
  record?: AiBookChapterLedgerRecord
}

export interface AiBookLedgerSummary {
  totalChapters: number
  processedIndex: number
  readingIndex: number
  counts: Record<AiBookLedgerDisplayStatus, number>
  rows: AiBookLedgerSummaryRow[]
  notUpdated: AiBookLedgerSummaryRow[]
  recorded: AiBookLedgerSummaryRow[]
  skipped: AiBookLedgerSummaryRow[]
  failed: AiBookLedgerSummaryRow[]
}

export function buildAiBookLedgerSummary(params: {
  ledger?: AiBookUpdateLedger | null
  chapters: BookChapter[]
  processedChapterIndex?: number
  readingIndex: number
}): AiBookLedgerSummary {
  const processedIndex = typeof params.processedChapterIndex === 'number' ? params.processedChapterIndex : -1
  const readingIndex = Math.max(0, params.readingIndex)
  const counts: Record<AiBookLedgerDisplayStatus, number> = {
    success: 0,
    skipped: 0,
    failed: 0,
    pending: 0,
    legacy: 0,
    unread: 0,
  }
  const rows: AiBookLedgerSummaryRow[] = params.chapters.map((chapter, index) => {
    const record = params.ledger?.chapters[String(index)]
    let status: AiBookLedgerDisplayStatus
    if (record) {
      status = record.status
    } else if (index <= processedIndex) {
      status = 'legacy'
    } else if (index <= readingIndex) {
      status = 'pending'
    } else {
      status = 'unread'
    }
    counts[status] += 1
    return {
      index,
      title: chapter.title || record?.chapterTitle || `第 ${index + 1} 章`,
      status,
      record,
    }
  })
  return {
    totalChapters: params.chapters.length,
    processedIndex,
    readingIndex: Math.min(readingIndex, Math.max(0, params.chapters.length - 1)),
    counts,
    rows,
    notUpdated: rows.filter((row) => row.status === 'pending' || row.status === 'failed'),
    recorded: rows.filter((row) => Boolean(row.record)).sort((a, b) => (b.record?.updatedAt || 0) - (a.record?.updatedAt || 0)),
    skipped: rows.filter((row) => row.status === 'skipped'),
    failed: rows.filter((row) => row.status === 'failed'),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toInteger(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : undefined
}
