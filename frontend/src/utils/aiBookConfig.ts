import type { AiBookConfig } from '../types'

export const DEFAULT_AI_BOOK_CONFIG: AiBookConfig = {
  modelSource: 'browser',
  textBaseUrl: '',
  textApiKey: '',
  textModel: 'gpt-4o-mini',
  textUseFullUrl: false,
  imageBaseUrl: '',
  imageApiKey: '',
  imageModel: 'gpt-image-1',
  imageSize: '1024x1024',
  imageUseFullUrl: false,
  useBackendProxy: false,
  updateRetryIntervalSeconds: 5,
  updateMaxAttempts: 0,
  updateMaxChapters: 200,
}

const AI_BOOK_CONFIG_PREFIX = 'reader-ai-book-config:'

function normalizeUsername(username?: string | null) {
  return (username || 'default').trim() || 'default'
}

function storageKey(username?: string | null) {
  return `${AI_BOOK_CONFIG_PREFIX}${normalizeUsername(username)}`
}

type LegacyAiBookConfig = Partial<AiBookConfig> & {
  baseUrl?: string
  apiKey?: string
}

function normalizeBaseUrl(url?: string | null) {
  return (url || '').trim().replace(/\/+$/, '')
}

export function getAiBookConfig(username?: string | null): AiBookConfig {
  try {
    const raw = localStorage.getItem(storageKey(username))
    if (!raw) return { ...DEFAULT_AI_BOOK_CONFIG }
    const parsed = JSON.parse(raw) as LegacyAiBookConfig
    const legacyBaseUrl = normalizeBaseUrl(parsed.baseUrl)
    const legacyApiKey = (parsed.apiKey || '').trim()
    return {
      ...DEFAULT_AI_BOOK_CONFIG,
      modelSource: parsed.modelSource === 'server' ? 'server' : 'browser',
      textBaseUrl: normalizeBaseUrl(parsed.textBaseUrl || legacyBaseUrl || DEFAULT_AI_BOOK_CONFIG.textBaseUrl),
      textApiKey: (parsed.textApiKey || legacyApiKey || DEFAULT_AI_BOOK_CONFIG.textApiKey).trim(),
      textModel: (parsed.textModel || DEFAULT_AI_BOOK_CONFIG.textModel).trim(),
      textUseFullUrl: Boolean(parsed.textUseFullUrl),
      imageBaseUrl: normalizeBaseUrl(parsed.imageBaseUrl || legacyBaseUrl || DEFAULT_AI_BOOK_CONFIG.imageBaseUrl),
      imageApiKey: (parsed.imageApiKey || legacyApiKey || DEFAULT_AI_BOOK_CONFIG.imageApiKey).trim(),
      imageModel: (parsed.imageModel || DEFAULT_AI_BOOK_CONFIG.imageModel).trim(),
      imageSize: (parsed.imageSize || DEFAULT_AI_BOOK_CONFIG.imageSize).trim(),
      imageUseFullUrl: Boolean(parsed.imageUseFullUrl),
      useBackendProxy: Boolean(parsed.useBackendProxy),
      updateRetryIntervalSeconds: normalizeConfigInteger(
        parsed.updateRetryIntervalSeconds,
        1,
        600,
        DEFAULT_AI_BOOK_CONFIG.updateRetryIntervalSeconds,
      ),
      updateMaxAttempts: normalizeConfigInteger(
        parsed.updateMaxAttempts,
        0,
        1000,
        DEFAULT_AI_BOOK_CONFIG.updateMaxAttempts,
      ),
      updateMaxChapters: normalizeConfigInteger(
        parsed.updateMaxChapters,
        0,
        100000,
        DEFAULT_AI_BOOK_CONFIG.updateMaxChapters,
      ),
    }
  } catch {
    return { ...DEFAULT_AI_BOOK_CONFIG }
  }
}

export function saveAiBookConfig(username: string | null | undefined, config: AiBookConfig) {
  const next: AiBookConfig = {
    modelSource: config.modelSource === 'server' ? 'server' : 'browser',
    textBaseUrl: normalizeBaseUrl(config.textBaseUrl),
    textApiKey: config.textApiKey.trim(),
    textModel: config.textModel.trim(),
    textUseFullUrl: Boolean(config.textUseFullUrl),
    imageBaseUrl: normalizeBaseUrl(config.imageBaseUrl),
    imageApiKey: config.imageApiKey.trim(),
    imageModel: config.imageModel.trim(),
    imageSize: config.imageSize.trim(),
    imageUseFullUrl: Boolean(config.imageUseFullUrl),
    useBackendProxy: Boolean(config.useBackendProxy),
    updateRetryIntervalSeconds: normalizeConfigInteger(
      config.updateRetryIntervalSeconds,
      1,
      600,
      DEFAULT_AI_BOOK_CONFIG.updateRetryIntervalSeconds,
    ),
    updateMaxAttempts: normalizeConfigInteger(
      config.updateMaxAttempts,
      0,
      1000,
      DEFAULT_AI_BOOK_CONFIG.updateMaxAttempts,
    ),
    updateMaxChapters: normalizeConfigInteger(
      config.updateMaxChapters,
      0,
      100000,
      DEFAULT_AI_BOOK_CONFIG.updateMaxChapters,
    ),
  }
  localStorage.setItem(storageKey(username), JSON.stringify(next))
  return next
}

export function isAiBookConfigReady(config: AiBookConfig) {
  if (config.modelSource === 'server') return true
  return Boolean(config.textBaseUrl.trim() && config.textModel.trim())
}

export function isAiBookImageConfigReady(config: AiBookConfig) {
  if (config.modelSource === 'server') return true
  return Boolean(config.imageBaseUrl.trim() && config.imageModel.trim())
}

export function aiBookConfigStorageKey(username?: string | null) {
  return storageKey(username)
}

function normalizeConfigInteger(value: unknown, min: number, max: number, fallback: number) {
  if (value === undefined || value === null || value === '') return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
