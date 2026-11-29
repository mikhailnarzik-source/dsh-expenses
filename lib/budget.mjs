/**
 * Бюджет «Расходов»: настройки лимитов, расчёт периодов и уведомления.
 *
 * Модуль чистый (без fs/сети): host-половина хранит настройки в
 * `~/.dsh/dsh-expenses/budget.json`, считает суммы по уже готовой агрегации
 * обзора и отдаёт решение клиенту и единому каналу dsh-notify. Здесь же
 * детерминированные ключи дедупликации — один и тот же порог за один период
 * не уходит повторно ни при опросе панели, ни после перезапуска хоста.
 *
 * Периоды:
 * - день — локальные сутки, сумма берётся из `totals.today` (фактические траты
 *   за сегодня, включая субагентов, уже свёрнутых в родителя);
 * - неделя — текущая календарная неделя с понедельника 00:00;
 * - месяц — текущий календарный месяц с 1-го числа.
 * Неделя и месяц считаются по дате создания логической сессии: так их сумма
 * совпадает с агрегацией обзора, где копии не складываются, а субагенты
 * входят в родителя.
 */

/** Периоды бюджета в порядке отображения и проверки. */
export const BUDGET_PERIODS = Object.freeze(['day', 'week', 'month'])

/** Человеческие подписи периодов: карточка, push-сообщение. */
export const BUDGET_PERIOD_LABELS = Object.freeze({
  day: 'День',
  week: 'Неделя',
  month: 'Месяц',
})

/** Названия лимитов в уведомлении. */
export const BUDGET_PERIOD_ADJECTIVES = Object.freeze({
  day: 'дневной',
  week: 'недельный',
  month: 'месячный',
})

/** Уровни состояния периода. */
export const BUDGET_LEVELS = Object.freeze(['off', 'ok', 'warn', 'over'])

/** Версия формата файла настроек. */
export const BUDGET_SETTINGS_VERSION = 1

/** Порог по умолчанию: 80 % лимита. */
export const BUDGET_DEFAULT_THRESHOLD_PCT = 80

/** Публичный маршрут единого канала уведомлений. */
export const BUDGET_PUSH_PATH = '/api/dsh-notify/push'

/** Источник уведомлений «Расходов» в dsh-notify. */
export const BUDGET_PUSH_SOURCE = 'dsh-expenses'

/** Один и тот же dedupeKey не повторяется неделю: настройка зеркалит dsh-notify. */
export const BUDGET_PUSH_DEDUPE_MS = 7 * 24 * 60 * 60 * 1000

/** Сравнение сумм: копеечные float-погрешности не должны давать «превышение». */
const BUDGET_EPSILON = 1e-9

/** Настройки по умолчанию: лимиты не заданы, порог 80 %. */
export const BUDGET_DEFAULT_SETTINGS = Object.freeze({
  version: BUDGET_SETTINGS_VERSION,
  enabled: true,
  limits: Object.freeze({ day: 0, week: 0, month: 0 }),
  threshold: Object.freeze({ mode: 'percent', value: BUDGET_DEFAULT_THRESHOLD_PCT }),
})

/** Округлить сумму до четырёх знаков: хватает для долларов и не копит хвосты. */
function roundAmount(value) {
  return Math.round(value * 10_000) / 10_000
}

/** Положительное конечное число или 0: лимит «не задан» — это ноль. */
export function normalizeBudgetLimit(value) {
  if (value === null || value === undefined || value === '') return 0
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 0
  return roundAmount(Math.min(number, 1_000_000_000))
}

/**
 * Нормализовать порог предупреждения.
 * @param raw - `{mode: 'percent'|'usd', value: number}` любой формы.
 * @returns `percent` в диапазоне 1–100 (по умолчанию 80) либо сумма в USD (0 — не задан).
 */
export function normalizeBudgetThreshold(raw) {
  const mode = raw !== null && typeof raw === 'object' && raw.mode === 'usd' ? 'usd' : 'percent'
  const number = raw !== null && typeof raw === 'object' ? Number(raw.value) : Number.NaN
  if (mode === 'usd') return { mode, value: normalizeBudgetLimit(number) }
  const percent = Number.isFinite(number) ? Math.min(100, Math.max(1, number)) : BUDGET_DEFAULT_THRESHOLD_PCT
  return { mode, value: roundAmount(percent) }
}

/**
 * Нормализовать настройки бюджета: битые поля заменяются значениями по умолчанию,
 * лишние отбрасываются. Настройки всегда возвращаются новым объектом.
 */
export function normalizeBudgetSettings(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const limits = { day: 0, week: 0, month: 0 }
  const rawLimits = source.limits !== null && typeof source.limits === 'object' ? source.limits : {}
  for (const period of BUDGET_PERIODS) limits[period] = normalizeBudgetLimit(rawLimits[period])
  return {
    version: BUDGET_SETTINGS_VERSION,
    enabled: source.enabled !== false,
    limits,
    threshold: normalizeBudgetThreshold(source.threshold),
  }
}

/** Локальный ключ суток `YYYY-MM-DD`. */
export function budgetDayKey(time) {
  const date = new Date(Number(time) || 0)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Окно одного периода: начало, конец и стабильный ключ окна.
 * Ключ входит в dedupeKey уведомления, поэтому новый день/неделя/месяц — новое уведомление.
 * @param period - `day`, `week` или `month`.
 * @param now - момент расчёта (мс).
 */
export function budgetWindow(period, now = Date.now()) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const date = new Date(at)
  const year = date.getFullYear()
  const month = date.getMonth()
  const day = date.getDate()
  if (period === 'week') {
    // getDay(): 0 — воскресенье; сдвиг даёт 0 для понедельника.
    const weekday = (date.getDay() + 6) % 7
    const from = new Date(year, month, day - weekday).getTime()
    const to = new Date(year, month, day - weekday + 7).getTime() - 1
    return { period, from, to, key: budgetDayKey(from) }
  }
  if (period === 'month') {
    const from = new Date(year, month, 1).getTime()
    const to = new Date(year, month + 1, 1).getTime() - 1
    return { period, from, to, key: `${year}-${String(month + 1).padStart(2, '0')}` }
  }
  const from = new Date(year, month, day).getTime()
  const to = new Date(year, month, day + 1).getTime() - 1
  return { period: 'day', from, to, key: budgetDayKey(from) }
}

/**
 * Сумма периода по готовой агрегации обзора.
 * @param period - период.
 * @param options.rows - логические строки обзора (`overview.sessions`).
 * @param options.totals - итоги обзора (`overview.totals`); для дня их `today.costUsd` точнее.
 * @param options.now - момент расчёта.
 * @returns `{spent, unknown, window}`; `unknown` — строки периода без известной цены.
 */
export function budgetSpent(period, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const window = budgetWindow(period, now)
  const rows = Array.isArray(options.rows) ? options.rows : []
  if (period === 'day') {
    const todayCost = options.totals !== null && typeof options.totals === 'object'
      ? options.totals.today?.costUsd
      : undefined
    if (Number.isFinite(Number(todayCost))) {
      return { spent: roundAmount(Number(todayCost)), unknown: 0, window }
    }
  }
  let spent = 0
  let unknown = 0
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const created = Number(row.createdAt) || 0
    if (created < window.from || created > window.to) continue
    const cost = row.costUsd === null || row.costUsd === undefined ? Number.NaN : Number(row.costUsd)
    if (!Number.isFinite(cost)) {
      unknown += 1
      continue
    }
    spent += cost
  }
  return { spent: roundAmount(spent), unknown, window }
}

/**
 * Сумма в USD, на которой начинается предупреждение.
 * Порог-процент считается от лимита («80 % от $5 = $4»), порог-сумма берётся как есть.
 */
export function budgetThresholdUsd(limit, threshold) {
  const normalizedLimit = normalizeBudgetLimit(limit)
  if (normalizedLimit <= 0) return 0
  const normalized = normalizeBudgetThreshold(threshold)
  if (normalized.mode === 'usd') return Math.min(normalizedLimit, normalized.value)
  return roundAmount(normalizedLimit * normalized.value / 100)
}

/**
 * Собрать оценку бюджета по текущей агрегации.
 * @param options.settings - сохранённые настройки (любая форма).
 * @param options.rows - логические строки обзора.
 * @param options.totals - итоги обзора.
 * @param options.now - момент расчёта.
 * @returns настройки, массив периодов и общий `worst` для чипа карточки.
 */
export function evaluateBudget(options = {}) {
  const settings = normalizeBudgetSettings(options.settings)
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const periods = []
  for (const id of BUDGET_PERIODS) {
    const limit = settings.limits[id]
    const thresholdUsd = budgetThresholdUsd(limit, settings.threshold)
    const measured = budgetSpent(id, { rows: options.rows, totals: options.totals, now })
    const percent = limit > 0 ? roundAmount(measured.spent / limit * 100) : 0
    let level = 'off'
    if (settings.enabled && limit > 0) {
      if (measured.spent > limit + BUDGET_EPSILON) level = 'over'
      else if (measured.spent >= thresholdUsd - BUDGET_EPSILON) level = 'warn'
      else level = 'ok'
    }
    periods.push({
      id,
      key: measured.window.key,
      from: measured.window.from,
      to: measured.window.to,
      limit,
      spent: measured.spent,
      unknown: measured.unknown,
      thresholdUsd,
      percent,
      remaining: limit > 0 ? roundAmount(Math.max(0, limit - measured.spent)) : 0,
      level,
    })
  }
  const active = periods.filter(period => period.level !== 'off')
  const worst = !settings.enabled || active.length === 0
    ? 'off'
    : active.some(period => period.level === 'over')
      ? 'over'
      : active.some(period => period.level === 'warn')
        ? 'warn'
        : 'ok'
  return {
    settings,
    enabled: settings.enabled,
    periods,
    worst,
    activeCount: active.length,
    generatedAt: now,
  }
}

/** Сумма в формате push-сообщения: «$5,00». */
function formatUsd(value) {
  const number = Number(value)
  const text = Number.isFinite(number)
    ? new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number)
    : '—'
  return `$${text}`
}

/**
 * Уведомления для dsh-notify: только порог и превышение, самые важные первыми.
 * dedupeKey = период + уровень + окно, поэтому повторный синк в тех же сутках
 * (и даже перезапуск хоста) не даёт второго уведомления.
 * @returns массив готовых payload'ов маршрута `/api/dsh-notify/push`.
 */
export function budgetNotifications(evaluation) {
  if (evaluation === null || typeof evaluation !== 'object' || evaluation.enabled !== true) return []
  const periods = Array.isArray(evaluation.periods) ? evaluation.periods : []
  const notices = []
  for (const period of periods) {
    if (period === null || typeof period !== 'object') continue
    if (period.level !== 'warn' && period.level !== 'over') continue
    const over = period.level === 'over'
    const remaining = Math.max(0, Number(period.remaining) || 0)
    const tail = over
      ? `Превышение на ${formatUsd(Number(period.spent) - Number(period.limit))} (${Math.round(Number(period.percent) || 0)} % лимита).`
      : `Порог ${formatUsd(period.thresholdUsd)} · осталось ${formatUsd(remaining)}.`
    notices.push({
      period: period.id,
      level: period.level,
      dedupeKey: `expenses-budget:${period.id}:${period.level}:${period.key}`,
      source: BUDGET_PUSH_SOURCE,
      tone: over ? 'warn' : 'info',
      title: over ? 'Расходы: превышение бюджета' : 'Расходы: порог бюджета',
      message: `${BUDGET_PERIOD_LABELS[period.id] ?? period.id} · ${BUDGET_PERIOD_ADJECTIVES[period.id] ?? ''} лимит: потрачено ${formatUsd(period.spent)} из ${formatUsd(period.limit)}. ${tail}`.replace(/\s+/gu, ' ').trim(),
      actions: [{ type: 'reload', label: 'Перезагрузить' }],
    })
  }
  const severity = level => (level === 'over' ? 0 : 1)
  const order = period => BUDGET_PERIODS.indexOf(period)
  return notices.sort((left, right) => severity(left.level) - severity(right.level)
    || order(left.period) - order(right.period))
}

/** Пустое состояние дедупликации push-уведомлений бюджета. */
export function emptyBudgetPushState() {
  return { version: 1, keys: {} }
}

/** Убрать из состояния ключи старше недели: файл не растёт бесконечно. */
export function pruneBudgetPushState(state, now = Date.now()) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const next = emptyBudgetPushState()
  const keys = state !== null && typeof state === 'object' && state.keys !== null && typeof state.keys === 'object'
    ? state.keys
    : {}
  for (const [key, value] of Object.entries(keys)) {
    const pushedAt = Number(value)
    if (!Number.isFinite(pushedAt)) continue
    if (at - pushedAt >= BUDGET_PUSH_DEDUPE_MS) continue
    next.keys[key] = pushedAt
  }
  return next
}

/** Нужно ли отправлять уведомление с этим ключом (ключа ещё нет в окне недели). */
export function shouldPushBudget(state, dedupeKey, now = Date.now()) {
  if (typeof dedupeKey !== 'string' || dedupeKey === '') return false
  const pruned = pruneBudgetPushState(state, now)
  return pruned.keys[dedupeKey] === undefined
}

/** Запомнить отправленное уведомление; состояние не мутируется. */
export function markBudgetPushed(state, dedupeKey, now = Date.now()) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const next = pruneBudgetPushState(state, at)
  if (typeof dedupeKey === 'string' && dedupeKey !== '') next.keys[dedupeKey] = at
  return next
}
