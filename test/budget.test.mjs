/**
 * Бюджет «Расходов»: расчёт периодов, порог/превышение, push в dsh-notify
 * с dedupeKey и отсутствие спама при повторных проверках.
 *
 * Host-часть проверяется напрямую: чистые функции `lib/budget.mjs`, файлы
 * настроек и состояния дедупликации через DSH_HOME во временном каталоге,
 * а также диспетчеризация push в общий Fetch-мост без HTTP и cookie.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUDGET_DEFAULT_SETTINGS,
  BUDGET_PERIODS,
  BUDGET_PUSH_DEDUPE_MS,
  BUDGET_PUSH_PATH,
  budgetNotifications,
  budgetSpent,
  budgetThresholdUsd,
  budgetWindow,
  emptyBudgetPushState,
  evaluateBudget,
  markBudgetPushed,
  normalizeBudgetSettings,
  normalizeBudgetThreshold,
  pruneBudgetPushState,
  shouldPushBudget,
} from '../lib/budget.mjs'
import {
  BUDGET_PATH,
  budgetForOverview,
  loadBudgetPushState,
  loadBudgetSettings,
  notifyBudget,
  saveBudgetPushState,
  saveBudgetSettings,
  sendBudgetPush,
} from '../index.js'

/** Фиксированный момент: воскресенье 29.11.2026, 15:00 по локальной зоне. */
const NOW = new Date(2026, 10, 29, 15, 0, 0).getTime()

/** Фейковый host-Connection: shared fetch handler записывает запросы. */
function fakeConnection(answer) {
  const calls = []
  const connection = {
    browserPeer: { principal: { kind: 'owner' } },
    createSharedFetchHandler(channel) {
      return {
        fetch: async (request, peer) => {
          const entry = { channel, request, peer, url: request.url, method: request.method }
          try {
            entry.body = JSON.parse(await request.clone().text())
          } catch {
            entry.body = null
          }
          calls.push(entry)
          if (typeof answer === 'function') return answer(request, entry)
          return new Response(JSON.stringify({ ok: true, accepted: true, deduped: false, throttled: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      }
    },
  }
  return { connection, calls }
}

/** Оценка бюджета для тестов уведомлений: день ok, неделя warn, месяц over. */
function sampleEvaluation(now = NOW) {
  const week = budgetWindow('week', now)
  const month = budgetWindow('month', now)
  return evaluateBudget({
    now,
    settings: {
      limits: { day: 5, week: 4.5, month: 5 },
      threshold: { mode: 'percent', value: 80 },
    },
    totals: { today: { costUsd: 1.5 } },
    rows: [
      { createdAt: week.from + 1000, costUsd: 4 },
      { createdAt: week.from + 2000, costUsd: null },
      { createdAt: month.from + 1000, costUsd: 2 },
      { createdAt: month.from - 1000, costUsd: 9 },
    ],
  })
}

test('budget: нормализация настроек — лимиты, порог и мусор', () => {
  assert.deepEqual(normalizeBudgetSettings(undefined), {
    version: 1,
    enabled: true,
    limits: { day: 0, week: 0, month: 0 },
    threshold: { mode: 'percent', value: 80 },
  })
  const parsed = normalizeBudgetSettings({
    limits: { day: '5', week: 0, month: 100.123456, extra: 3 },
    threshold: { mode: 'usd', value: '2,5' },
    enabled: false,
    junk: true,
  })
  assert.deepEqual(parsed.limits, { day: 5, week: 0, month: 100.1235 })
  assert.deepEqual(parsed.threshold, { mode: 'usd', value: 0 }, 'нечисловая сумма порога читается как «не задан»')
  assert.equal(parsed.enabled, false)
  assert.equal('extra' in parsed.limits, false)
  assert.equal('junk' in parsed, false)

  assert.deepEqual(normalizeBudgetSettings({ limits: { day: -5, week: 'abc', month: null } }).limits, { day: 0, week: 0, month: 0 })
  assert.deepEqual(normalizeBudgetThreshold({ mode: 'usd', value: 3 }), { mode: 'usd', value: 3 })
  assert.deepEqual(normalizeBudgetThreshold({ mode: 'percent', value: 150 }), { mode: 'percent', value: 100 })
  assert.deepEqual(normalizeBudgetThreshold({ mode: 'percent', value: 0 }), { mode: 'percent', value: 1 })
  assert.deepEqual(normalizeBudgetThreshold(null), { mode: 'percent', value: 80 })
  assert.deepEqual(BUDGET_DEFAULT_SETTINGS.limits, { day: 0, week: 0, month: 0 })
})

test('budget: окна периодов — сутки, неделя с понедельника, календарный месяц', () => {
  const day = budgetWindow('day', NOW)
  assert.equal(day.key, '2026-11-29')
  assert.equal(day.from, new Date(2026, 10, 29).getTime())
  assert.equal(day.to, new Date(2026, 10, 30).getTime() - 1)

  const week = budgetWindow('week', NOW)
  assert.equal(new Date(week.from).getDay(), 1, 'неделя начинается в понедельник')
  assert.ok(week.from <= NOW && NOW <= week.to)
  assert.equal(week.key, '2026-11-23')
  assert.equal(week.to - week.from, 7 * 24 * 60 * 60 * 1000 - 1)

  const month = budgetWindow('month', NOW)
  assert.equal(month.from, new Date(2026, 10, 1).getTime())
  assert.equal(month.to, new Date(2026, 11, 1).getTime() - 1)
  assert.equal(month.key, '2026-11')

  // Другая дата — другое окно: dedupeKey не схлопывает соседние месяцы.
  assert.equal(budgetWindow('month', new Date(2026, 11, 15).getTime()).key, '2026-12')
})

test('budget: расходы периода — день из итогов, неделя/месяц по дате сессий', () => {
  const week = budgetWindow('week', NOW)
  const month = budgetWindow('month', NOW)
  const rows = [
    { createdAt: week.from + 1000, costUsd: 4 },
    { createdAt: week.from + 2000, costUsd: null },
    { createdAt: month.from + 1000, costUsd: 2 },
    { createdAt: month.from - 1000, costUsd: 9 },
  ]
  const totals = { today: { costUsd: 1.5 } }

  const day = budgetSpent('day', { rows, totals, now: NOW })
  assert.equal(day.spent, 1.5, 'день — фактические траты за сегодня')
  assert.equal(day.unknown, 0)

  const weekSpent = budgetSpent('week', { rows, totals, now: NOW })
  assert.equal(weekSpent.spent, 4)
  assert.equal(weekSpent.unknown, 1, 'строка без цены помечена, но не ломает сумму')

  const monthSpent = budgetSpent('month', { rows, totals, now: NOW })
  assert.equal(monthSpent.spent, 6)

  // Без today в итогах день считается тем же правилом по дате создания.
  const fallback = budgetSpent('day', { rows: [{ createdAt: new Date(2026, 10, 29, 9).getTime(), costUsd: 0.7 }], now: NOW })
  assert.equal(fallback.spent, 0.7)
})

test('budget: порог в процентах и в сумме', () => {
  assert.equal(budgetThresholdUsd(5, { mode: 'percent', value: 80 }), 4)
  assert.equal(budgetThresholdUsd(5, { mode: 'usd', value: 3 }), 3)
  assert.equal(budgetThresholdUsd(5, { mode: 'usd', value: 50 }), 5, 'порог-сумма не выходит за лимит')
  assert.equal(budgetThresholdUsd(0, { mode: 'percent', value: 80 }), 0)
})

test('budget: оценка периодов — ok/warn/over, проценты и остаток', () => {
  const evaluation = sampleEvaluation()
  assert.deepEqual(evaluation.periods.map(period => period.id), [...BUDGET_PERIODS])
  const [day, week, month] = evaluation.periods
  assert.equal(day.level, 'ok')
  assert.equal(day.limit, 5)
  assert.equal(day.thresholdUsd, 4)
  assert.equal(day.percent, 30)
  assert.equal(day.remaining, 3.5)
  assert.equal(week.level, 'warn', 'достигнут порог 80 %')
  assert.equal(week.percent, 88.8889)
  assert.equal(week.remaining, 0.5)
  assert.equal(month.level, 'over')
  assert.equal(month.percent, 120)
  assert.equal(month.remaining, 0)
  assert.equal(evaluation.worst, 'over', 'чип карточки показывает худшее состояние')
  assert.equal(evaluation.activeCount, 3)

  // Порог-сумма: 3 USD от недельного лимита 4.5 — та же неделя остаётся warn.
  const usd = evaluateBudget({
    now: NOW,
    settings: { limits: { day: 5, week: 4.5, month: 0 }, threshold: { mode: 'usd', value: 3 } },
    totals: { today: { costUsd: 1.5 } },
    rows: [{ createdAt: budgetWindow('week', NOW).from + 1000, costUsd: 4 }],
  })
  assert.equal(usd.periods[1].thresholdUsd, 3)
  assert.equal(usd.periods[1].level, 'warn')
  assert.equal(usd.periods[2].level, 'off', 'месяц без лимита — off')

  // Лимитов нет: все периоды off, худшее состояние off, уведомлений нет.
  const empty = evaluateBudget({ now: NOW, settings: {}, totals: { today: { costUsd: 100 } }, rows: [] })
  assert.deepEqual(empty.periods.map(period => period.level), ['off', 'off', 'off'])
  assert.equal(empty.worst, 'off')
  assert.deepEqual(budgetNotifications(empty), [])

  // Выключенный бюджет молчит, даже когда лимиты превышены.
  const disabled = evaluateBudget({ now: NOW, settings: { enabled: false, limits: { day: 1 } }, totals: { today: { costUsd: 100 } } })
  assert.equal(disabled.periods[0].level, 'off')
  assert.deepEqual(budgetNotifications(disabled), [])
})

test('budget: уведомления — тон, текст с суммой/лимитом и dedupeKey по периоду+порогу', () => {
  const notices = budgetNotifications(sampleEvaluation())
  assert.deepEqual(notices.map(notice => notice.level), ['over', 'warn'], 'сначала превышение, потом порог')
  const [month, week] = notices
  assert.equal(month.period, 'month')
  assert.equal(month.tone, 'warn')
  assert.equal(week.period, 'week')
  assert.equal(week.tone, 'info')
  for (const notice of notices) {
    assert.equal(notice.source, 'dsh-expenses')
    assert.deepEqual(notice.actions, [{ type: 'reload', label: 'Перезагрузить' }])
    assert.match(notice.dedupeKey, /^expenses-budget:(day|week|month):(warn|over):/)
  }
  assert.equal(month.dedupeKey, 'expenses-budget:month:over:2026-11')
  assert.match(week.dedupeKey, /^expenses-budget:week:warn:2026-11-23$/)
  assert.match(month.title, /превышение/i)
  assert.match(week.title, /порог/i)
  assert.match(month.message, /потрачено \$6,00 из \$5,00/)
  assert.match(month.message, /Превышение на \$1,00/)
  assert.match(week.message, /Потрачено|потрачено/)
  assert.match(week.message, /Порог \$3,60/)
  assert.equal(month.message.length <= 600, true, 'сообщение влезает в лимит dsh-notify')
  assert.equal(month.title.length <= 160, true)
})

test('budget: dedupe-состояние — повтор не проходит, старые ключи истекают', () => {
  let state = emptyBudgetPushState()
  assert.equal(shouldPushBudget(state, 'expenses-budget:day:over:2026-11-29', NOW), true)
  state = markBudgetPushed(state, 'expenses-budget:day:over:2026-11-29', NOW)
  assert.equal(shouldPushBudget(state, 'expenses-budget:day:over:2026-11-29', NOW), false)
  assert.equal(shouldPushBudget(state, 'expenses-budget:day:warn:2026-11-29', NOW), true, 'другой уровень — другое уведомление')

  const stale = {
    version: 1,
    keys: {
      old: NOW - BUDGET_PUSH_DEDUPE_MS - 1,
      fresh: NOW,
      broken: 'не дата',
    },
  }
  assert.deepEqual(pruneBudgetPushState(stale, NOW).keys, { fresh: NOW })
  assert.equal(shouldPushBudget(stale, 'old', NOW), true, 'ключ старше недели снова актуален')
  assert.equal(shouldPushBudget(stale, 'fresh', NOW), false)
  assert.equal(shouldPushBudget(state, '', NOW), false, 'пустой ключ не отправляется')
})

test('budget: файл настроек и состояния — запись, чтение, битый файл', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-expenses-budget-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    assert.deepEqual(await loadBudgetSettings(), normalizeBudgetSettings(undefined), 'нет файла — умолчания')
    const saved = await saveBudgetSettings({ limits: { day: 5, week: 25, month: 100 }, threshold: { mode: 'usd', value: 2 } })
    assert.equal(saved.limits.week, 25)
    const loaded = await loadBudgetSettings()
    assert.deepEqual(loaded.limits, { day: 5, week: 25, month: 100 })
    assert.deepEqual(loaded.threshold, { mode: 'usd', value: 2 })

    assert.deepEqual((await loadBudgetPushState()).keys, {})
    // Ключ пишем текущим временем: loadBudgetPushState отбрасывает записи старше
    // недели от реального Date.now(), а фиксированный NOW со временем протухает.
    const now = Date.now()
    const key = 'expenses-budget:day:over:2026-11-29'
    const state = markBudgetPushed(emptyBudgetPushState(), key, now)
    await saveBudgetPushState(state)
    const restored = await loadBudgetPushState()
    assert.deepEqual(restored.keys, { [key]: now }, 'дедупликация переживает перезапуск')
  } finally {
    process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

test('budget: обзор — оценка берёт ту же агрегацию, что и панель', () => {
  const overview = {
    sessions: [{ createdAt: budgetWindow('week', NOW).from + 1000, costUsd: 4 }],
    totals: { today: { costUsd: 2 }, all: { costUsd: 4 } },
  }
  const evaluation = budgetForOverview(overview, { limits: { day: 5, week: 4.5, month: 0 } }, NOW)
  assert.equal(evaluation.periods[0].spent, 2)
  assert.equal(evaluation.periods[1].spent, 4)
  assert.equal(evaluation.periods[1].level, 'warn')
  assert.equal(BUDGET_PATH, '/api/expenses.budget')
})

test('budget: push-вызов — POST в dsh-notify как Peer владельца, поля и тишина при сбое', async () => {
  const { connection, calls } = fakeConnection()
  const notice = budgetNotifications(sampleEvaluation())[0]
  const answer = await sendBudgetPush(connection, notice)
  assert.equal(answer.ok, true)
  assert.equal(answer.data.accepted, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `http://dsh.internal${BUDGET_PUSH_PATH}`)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].channel, '/api')
  assert.equal(calls[0].peer, connection.browserPeer, 'запрос идёт от owner-Peer')
  assert.equal(calls[0].body.source, 'dsh-expenses')
  assert.equal(calls[0].body.tone, 'warn')
  assert.equal(calls[0].body.dedupeKey, notice.dedupeKey)

  // Канал не смонтирован: тихо, без исключения.
  assert.deepEqual(await sendBudgetPush(null, notice), { ok: false, skipped: 'connection-missing' })
  const throwing = {
    browserPeer: { principal: { kind: 'owner' } },
    createSharedFetchHandler() { throw new Error('notify is not mounted') },
  }
  assert.deepEqual(await sendBudgetPush(throwing, notice), { ok: false, skipped: 'notify-unavailable' })
  const broken = { browserPeer: { principal: { kind: 'owner' } }, createSharedFetchHandler: () => ({ fetch: async () => new Response('boom', { status: 500 }) }) }
  assert.deepEqual(await sendBudgetPush(broken, notice), { ok: false, skipped: 'notify-unavailable', status: 500 })
})

test('budget: рассылка — один push за проход, повторный ключ не спамит', async () => {
  const evaluation = sampleEvaluation()
  const { connection, calls } = fakeConnection()
  let state = emptyBudgetPushState()
  const saved = []
  const saveState = async (next) => { state = next; saved.push(next) }

  const first = await notifyBudget({ connection, evaluation, state, now: NOW, saveState })
  assert.equal(first.sent, 1)
  assert.equal(first.notice.level, 'over')
  assert.equal(calls.length, 1)
  assert.equal(saved.length, 1, 'состояние дедупликации сохранено')

  const second = await notifyBudget({ connection, evaluation, state, now: NOW, saveState })
  assert.equal(second.sent, 1)
  assert.equal(second.notice.level, 'warn', 'порог недели — отдельный ключ')
  const third = await notifyBudget({ connection, evaluation, state, now: NOW, saveState })
  assert.equal(third.sent, 0)
  assert.equal(third.skipped, 'deduped')
  assert.equal(calls.length, 2, 'два разных порога — ровно два уведомления')

  // Повторные проверки в тех же сутках больше ничего не шлют.
  for (let index = 0; index < 5; index += 1) {
    const again = await notifyBudget({ connection, evaluation, state, now: NOW, saveState })
    assert.equal(again.sent, 0)
  }
  assert.equal(calls.length, 2, 'нет спама при повторных синках')
})

test('budget: рассылка — минутный лимит канала не помечается как отправленное', async () => {
  const evaluation = sampleEvaluation()
  const throttled = fakeConnection(() => new Response(JSON.stringify({ ok: true, accepted: false, deduped: false, throttled: true }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }))
  let state = emptyBudgetPushState()
  const result = await notifyBudget({ connection: throttled.connection, evaluation, state, now: NOW })
  assert.equal(result.sent, 0)
  assert.equal(result.skipped, 'throttled')
  assert.deepEqual(state.keys, {}, 'подавленное уведомление не запоминается — повторим позже')

  const unavailable = fakeConnection(() => { throw new Error('ECONNREFUSED') })
  const silent = await notifyBudget({ connection: unavailable.connection, evaluation, state: emptyBudgetPushState(), now: NOW })
  assert.equal(silent.sent, 0)
  assert.equal(silent.skipped, 'notify-unavailable')

  const nothing = await notifyBudget({ connection: fakeConnection().connection, evaluation: evaluateBudget({ settings: {}, now: NOW }), now: NOW })
  assert.equal(nothing.skipped, 'nothing')
})
