/**
 * Удаление сессии в истории расходов: запись НЕ стирается, а помечается.
 *
 * Маршрут `POST /api/dsh-expenses/session-deleted` (необязательная интеграция с
 * dsh-sessions) присылает `{ids, deletedAt?, deletedBy?}`. Здесь — чистая часть:
 * нормализация входа, идемпотентная пометка и чистка архива, которая удалённые
 * записи не выбрасывает.
 *
 * Пометка идемпотентна: первая запись `deletedAt`/`deletedBy` остаётся, повтор
 * события не меняет ни дату, ни сумму, ни название. Неизвестные id не
 * создаются — они возвращаются в `missing`.
 */

/** Сколько id принимает один вызов маршрута. */
export const MAX_DELETED_IDS = 500

/** Подпись автора, когда удаление пришло без идентификатора устройства. */
export const DELETED_BY_UNKNOWN = 'unknown'

/** Длина `deletedBy`: id устройства короткий, длинную строку не храним. */
export const DELETED_BY_LIMIT = 120

/** Время пометки: ISO-строка; принимаем и число (ms), и что-то разбираемое `Date`. */
export function normalizeDeletedAt(value, now = Date.now()) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date(now).toISOString()
}

/** Автор удаления: `deviceId`, `owner`, `sync`, `unknown`; пустое — `unknown`. */
export function normalizeDeletedBy(value) {
  if (typeof value !== 'string') return DELETED_BY_UNKNOWN
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/gu, '').slice(0, DELETED_BY_LIMIT)
  return text === '' ? DELETED_BY_UNKNOWN : text
}

/** Уже помеченная запись? */
export function isDeletedRecord(record) {
  return record !== null && typeof record === 'object' && record.deleted === true
}

/** Непустая дата из записи архива (строка или ms); '' — даты нет. */
function existingDeletedAt(record) {
  const raw = record?.deletedAt
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  return ''
}

/** Непустой автор из записи архива; '' — автора нет. */
function existingDeletedBy(record) {
  if (typeof record?.deletedBy !== 'string') return ''
  const text = record.deletedBy.trim()
  return text === '' ? '' : text
}

/**
 * Разобрать `ids` из тела события: массив (≤500), без дублей и пустых строк.
 * @returns {{ids: string[], error: string}} `error` — текст ошибки для 400.
 */
export function normalizeDeletedIds(value) {
  if (!Array.isArray(value)) return { ids: [], error: 'ids must be an array' }
  if (value.length > MAX_DELETED_IDS) return { ids: [], error: `ids limit is ${MAX_DELETED_IDS}` }
  const ids = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return { ids, error: '' }
}

/**
 * Ключи архива, под которыми может лежать сессия: сам id и его форма с/без
 * префикса `session-`. В истории встречаются оба варианта (DSH и зеркало
 * называют сессии по-разному), поэтому ищем точное совпадение, затем пару.
 */
function archiveKeysFor(id) {
  if (id.startsWith('session-')) return [id, id.slice('session-'.length)]
  return [id, `session-${id}`]
}

/**
 * Пометить записи удалёнными. Архив мутируется: сумма, название и прочие поля
 * остаются, добавляются только `deleted`/`deletedAt`/`deletedBy`.
 *
 * @param {{sessions?: object}} store — разобранный `sessions.json`.
 * @param {string[]} ids — id сессий в порядке события.
 * @param {{deletedAt?: string|number, deletedBy?: string, now?: number}} options
 * @returns {{marked: string[], missing: string[], changed: number}}
 */
export function markDeletedRecords(store, ids, options = {}) {
  const sessions = store !== null && typeof store === 'object'
    && store.sessions !== null && typeof store.sessions === 'object'
    ? store.sessions
    : null
  const list = Array.isArray(ids) ? ids : []
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const at = normalizeDeletedAt(options.deletedAt, now)
  const by = normalizeDeletedBy(options.deletedBy)
  const marked = []
  const missing = []
  let changed = 0
  for (const rawId of list) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (id === '') continue
    if (sessions === null) {
      missing.push(id)
      continue
    }
    const key = archiveKeysFor(id).find(candidate => sessions[candidate] !== null && typeof sessions[candidate] === 'object')
    if (key === undefined) {
      missing.push(id)
      continue
    }
    const record = sessions[key]
    const patch = {}
    if (record.deleted !== true) patch.deleted = true
    if (existingDeletedAt(record) === '') patch.deletedAt = at
    if (existingDeletedBy(record) === '') patch.deletedBy = by
    if (Object.keys(patch).length > 0) {
      sessions[key] = { ...record, ...patch }
      changed += 1
    }
    marked.push(id)
  }
  return { marked, missing, changed }
}

/**
 * Создать архивные записи для удалённых сессий, которых ещё нет в истории.
 *
 * Правило экосистемы: удаление сессии не должно терять её историю. Если у
 * сессии не было расхода (нулевая стоимость), создаём запись с нулями и
 * пометкой `deleted`; существующие записи не трогаем.
 *
 * @param {{sessions?: object}} store — разобранный `sessions.json`
 * @param {string[]} ids — id удалённых сессий
 * @param {{deletedAt?: string|number, deletedBy?: string, titles?: object, now?: number}} options
 * @returns {{created: string[]}}
 */
export function createMissingDeletedRecords(store, ids, options = {}) {
  const sessions = store !== null && typeof store === 'object'
    && store.sessions !== null && typeof store.sessions === 'object'
    ? store.sessions
    : null
  if (sessions === null) return { created: [] }
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const at = normalizeDeletedAt(options.deletedAt, now)
  const by = normalizeDeletedBy(options.deletedBy)
  const titles = options.titles !== null && typeof options.titles === 'object' ? options.titles : {}
  const created = []
  for (const rawId of Array.isArray(ids) ? ids : []) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (id === '') continue
    const raw = id.replace(/^session-/, '')
    if (archiveKeysFor(raw).some(key => sessions[key] !== null && typeof sessions[key] === 'object')) continue
    const fromTombstone = titles[id] ?? titles[raw] ?? ''
    const title = typeof fromTombstone === 'string' && fromTombstone.trim() !== ''
      ? fromTombstone.trim().slice(0, 200)
      : `Удалённая сессия ${raw.slice(0, 8)}`
    const stamp = Number(Date.parse(at))
    sessions[raw] = {
      id: raw,
      title,
      createdAt: Number.isFinite(stamp) ? stamp : now,
      updatedAt: Number.isFinite(stamp) ? stamp : now,
      input: 0,
      cacheHit: 0,
      output: 0,
      requests: 0,
      toolCalls: 0,
      costUsd: 0,
      todayInput: 0,
      todayCacheHit: 0,
      todayOutput: 0,
      todayRequests: 0,
      todayToolCalls: 0,
      todayCostUsd: 0,
      subagent: false,
      error: false,
      titleSource: 'session/title',
      firstMessage: '',
      local: false,
      deleted: true,
      deletedAt: at,
      deletedBy: by,
      deleteReason: 'manual',
      deletedDevice: by,
    }
    created.push(raw)
  }
  return { created }
}

/**
 * Ограничить архив, не выбрасывая удалённые записи: сначала уходят самые
 * старые живые, удалённые сохраняются (их история — то, ради чего архив и
 * существует). Если удалённых больше лимита, превышение допускается.
 *
 * @param {{sessions?: object}} store
 * @param {number} limit
 * @returns {string[]} удалённые ключи
 */
export function pruneArchiveSessions(store, limit) {
  const sessions = store !== null && typeof store === 'object'
    && store.sessions !== null && typeof store.sessions === 'object'
    ? store.sessions
    : null
  if (sessions === null) return []
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.trunc(Number(limit)) : 0
  const keys = Object.keys(sessions)
  if (max === 0 || keys.length <= max) return []
  const removable = keys
    .filter(key => !isDeletedRecord(sessions[key]))
    .sort((left, right) => (Number(sessions[left]?.updatedAt) || 0) - (Number(sessions[right]?.updatedAt) || 0))
  const removed = removable.slice(0, keys.length - max)
  for (const key of removed) delete sessions[key]
  return removed
}
