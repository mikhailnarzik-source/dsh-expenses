/**
 * Карточка «Бюджет»: поля лимитов 34/9, прогресс-полосы, состояния
 * «в пределах / порог / превышение», сохранение через Host-маршрут.
 *
 * client.js исполняется в vm с поддельным React (хуки — начальные значения)
 * и fetch-заглушкой, поэтому проверяется реальная разметка и CSS без браузера.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Минимальный React-стенд: хуки возвращают начальные значения и ничего не делают. */
const fakeReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: {
      ...(props ?? {}),
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    },
  }),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useReducer: (_reducer, initial) => [initial, () => {}],
  useRef: initial => ({ current: initial }),
  useEffect: () => {},
  useCallback: callback => callback,
  useMemo: factory => factory(),
}

/** Развернуть компоненты до простых host-элементов. */
function render(node) {
  if (node === null || node === undefined) return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node === 'object' && typeof node.type === 'function') return render(node.type(node.props ?? {}))
  if (typeof node === 'object' && node.props !== undefined) {
    return { ...node, props: { ...node.props, children: render(node.props.children) } }
  }
  return node
}

/** Собрать все строки дерева. */
function texts(node, found = []) {
  if (node === null || node === undefined) return found
  if (typeof node === 'string' || typeof node === 'number') {
    found.push(String(node))
    return found
  }
  if (Array.isArray(node)) {
    for (const item of node) texts(item, found)
    return found
  }
  if (typeof node === 'object' && node.props !== undefined) texts(node.props.children, found)
  return found
}

/** Собрать все элементы дерева. */
function elements(node, found = []) {
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) {
    for (const item of node) elements(item, found)
    return found
  }
  if (typeof node === 'object' && node.type !== undefined) {
    found.push(node)
    elements(node.props?.children, found)
  }
  return found
}

/** Элементы, у которых className содержит класс. */
function withClass(tree, name) {
  return elements(tree).filter(node => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(name))
}

/** Загрузить client.js как браузерный модуль; fetch-заглушка пишет вызовы. */
async function loadClient(harness = {}) {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const storage = new Map()
  const calls = []
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(options) {
          captured.options = options
        },
      },
      localStorage: {
        getItem: key => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: key => storage.delete(key),
      },
      location: { reload: () => {} },
    },
    console: { error: () => {}, warn: () => {}, log: () => {} },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} })
      if (typeof harness.fetch === 'function') return harness.fetch(String(url), init)
      return { ok: true, status: 200, json: async () => ({ ok: true, evaluation: null }) }
    },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured.options !== undefined, 'ModuleLoader.load вызван')
  const module = captured.options.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`неожиданный модуль ${name}`)
  })
  module.apply({
    effect: callback => {
      callback()
      return () => {}
    },
    locale: {
      register() {},
      bind() { return key => key },
    },
    slots: {
      inject(_name, callback) {
        try {
          return callback()
        } catch {
          return undefined
        }
      },
      register() { return () => {} },
    },
  })
  const t = key => module.__test.DICT[key] ?? key
  return { module, test: module.__test, calls, t }
}

/** Оценка бюджета: день ok, неделя warn (порог 80 %), месяц over. */
const EVALUATION = {
  settings: {
    version: 1,
    enabled: true,
    limits: { day: 5, week: 4.5, month: 5 },
    threshold: { mode: 'percent', value: 80 },
  },
  enabled: true,
  periods: [
    { id: 'day', key: '2026-11-29', limit: 5, spent: 1.5, thresholdUsd: 4, percent: 30, remaining: 3.5, level: 'ok', unknown: 0 },
    { id: 'week', key: '2026-11-23', limit: 4.5, spent: 4, thresholdUsd: 3.6, percent: 88.8889, remaining: 0.5, level: 'warn', unknown: 1 },
    { id: 'month', key: '2026-11', limit: 5, spent: 6, thresholdUsd: 4, percent: 120, remaining: 0, level: 'over', unknown: 0 },
  ],
  worst: 'over',
  activeCount: 3,
  generatedAt: 0,
}

/** Карточка с готовой оценкой и черновиком; колбэки по умолчанию пустые. */
function cardProps(api, t, overrides = {}) {
  return {
    t,
    evaluation: EVALUATION,
    draft: api.budgetDraftFromSettings(EVALUATION.settings),
    dirty: false,
    busy: false,
    note: '',
    currency: '$',
    symbol: '$',
    toDisplay: value => value,
    onDraft: () => {},
    onSave: () => {},
    onRevert: () => {},
    onCurrency: () => {},
    ...overrides,
  }
}

/** Вернуть vm-значение в обычный объект этого realm: deepEqual сравнивает прототипы. */
const plain = value => JSON.parse(JSON.stringify(value))

test('клиент: черновик бюджета — поля, запятая, проценты 1–100 и нули', async () => {
  const { test: api } = await loadClient()
  assert.equal(api.BUDGET_ROUTE, '/api/expenses.budget')
  assert.deepEqual([...api.BUDGET_PERIODS], ['day', 'week', 'month'])

  const draft = api.budgetDraftFromSettings(EVALUATION.settings)
  assert.deepEqual(plain(draft.limits), { day: '5', week: '4.5', month: '5' })
  assert.deepEqual(plain(draft.threshold), { mode: 'percent', value: '80' })

  const usd = api.budgetDraftFromSettings({ limits: { day: 0, week: 25 }, threshold: { mode: 'usd', value: 2 } })
  assert.deepEqual(plain(usd.limits), { day: '', week: '25', month: '' }, 'ноль — пустое поле «лимит не задан»')
  assert.deepEqual(plain(usd.threshold), { mode: 'usd', value: '2' })

  assert.deepEqual(plain(api.emptyBudgetDraft()), { limits: { day: '', week: '', month: '' }, threshold: { mode: 'percent', value: '80' } })

  const parsed = api.budgetSettingsFromDraft({
    limits: { day: '2,5', week: '', month: '100' },
    threshold: { mode: 'percent', value: '150' },
  })
  assert.deepEqual(plain(parsed.limits), { day: 2.5, week: 0, month: 100 })
  assert.deepEqual(plain(parsed.threshold), { mode: 'percent', value: 100 }, 'процент зажимается в 100')
  const fallback = api.budgetSettingsFromDraft({ limits: {}, threshold: { mode: 'percent', value: '' } })
  assert.equal(fallback.threshold.value, 80, 'пустой процент — умолчание 80')
  assert.deepEqual(plain(api.budgetSettingsFromDraft({ limits: {}, threshold: { mode: 'usd', value: '' } }).threshold), { mode: 'usd', value: 0 })

  assert.equal(api.budgetProgressWidth(120), 100)
  assert.equal(api.budgetProgressWidth(48.6), 49)
  assert.equal(api.budgetProgressWidth(-3), 0)
  assert.equal(api.budgetProgressWidth('abc'), 0)
  assert.equal(api.budgetLevelText('ok', t => t), 'budgetStateOk')
  assert.equal(api.budgetLevelClass('over'), 'is-bad')
  assert.equal(api.budgetLevelClass('warn'), 'is-warn')
  assert.equal(api.budgetPeriodLabel('month', key => ({ budgetMonth: 'Месяц' }[key] ?? key)), 'Месяц')
})

test('клиент: карточка «Бюджет» — лимиты, прогресс и три состояния периода', async () => {
  const { test: api, t } = await loadClient()
  const tree = render(api.components.BudgetCard(cardProps(api, t)))

  assert.equal(tree.type, 'section')
  assert.equal(tree.props.className, 'dsh-exp-card dsh-exp-budget-card')
  assert.equal(tree.props['aria-label'], 'Бюджет')
  assert.match(texts(tree).join(' '), /Бюджет/)

  // Общий чип карточки показывает худшее состояние.
  const headChip = withClass(tree, 'dsh-exp-chip').find(node => node.props.role === 'status')
  assert.ok(headChip, 'чип состояния в шапке карточки')
  assert.equal(texts(headChip).join(''), 'превышение')
  assert.match(headChip.props.className, /is-bad/)

  // Три периода с прогресс-полосами; ширина и цвет — по уровню.
  const rows = withClass(tree, 'dsh-exp-budget-row')
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map(row => row.props['data-budget-period']), ['day', 'week', 'month'])
  assert.deepEqual(rows.map(row => row.props['data-budget-state']), ['ok', 'warn', 'over'])
  const rowChips = rows.map(row => withClass(row, 'dsh-exp-chip')[0])
  assert.deepEqual(rowChips.map(chip => texts(chip).join('')), ['в пределах', 'порог', 'превышение'])
  assert.match(rowChips[2].props.className, /is-bad/)

  const bars = elements(tree).filter(node => node.props?.role === 'progressbar')
  assert.equal(bars.length, 3)
  assert.deepEqual(bars.map(bar => bar.props['aria-valuenow']), [30, 89, 100])
  const fills = withClass(tree, 'dsh-exp-budget-fill')
  assert.deepEqual(fills.map(fill => fill.props.style.width), ['30%', '89%', '100%'])
  assert.match(fills[0].props.className, /is-ok/)
  assert.match(fills[1].props.className, /is-warn/)
  assert.match(fills[2].props.className, /is-bad/)

  // Цифры и подсказки: сумма из лимита, порог, остаток, строки без цены.
  const figures = withClass(tree, 'dsh-exp-budget-figures').map(node => texts(node).join(''))
  assert.match(figures[0], /1,50 \$ из 5,00 \$ · 30 %/)
  assert.match(figures[1], /4,00 \$ из 4,50 \$ · 89 %/)
  assert.match(figures[2], /6,00 \$ из 5,00 \$ · 120 %/)
  const notes = withClass(tree, 'dsh-exp-budget-row-note').map(node => texts(node).join(''))
  assert.match(notes[0], /Порог 80 % · 4,00 \$/)
  assert.match(notes[0], /осталось 3,50 \$/)
  assert.match(notes[1], /Порог 80 % · 3,60 \$/)
  assert.match(notes[1], /без цены: 1/)
  assert.match(notes[2], /осталось 0,00 \$/)

  // Поля лимитов 34/9 и порог — рядом, «Сохранить бюджет» в общем SaveRow.
  const inputs = elements(tree).filter(node => node.type === 'input')
  assert.equal(inputs.length, 4, 'три лимита + значение порога')
  const labels = elements(tree).filter(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-field'))
  assert.ok(labels.some(node => texts(node).join('').includes('День · лимит, $')))
  assert.ok(labels.some(node => texts(node).join('').includes('Неделя · лимит, $')))
  assert.ok(labels.some(node => texts(node).join('').includes('Месяц · лимит, $')))
  const selects = elements(tree).filter(node => node.type === 'select')
  assert.equal(selects.length, 2, 'валюта отображения + режим порога')
  assert.deepEqual(Array.from(selects[0].props.children).map(option => texts(option).join('')), ['₽', '$', '¥'])
  assert.equal(selects[0].props.value, '$')
  const save = elements(tree).find(node => node.type === 'button' && texts(node).join('') === 'Сохранить бюджет')
  assert.ok(save, 'кнопка сохранения бюджета')
  assert.equal(save.props.disabled, true, 'без правок кнопка неактивна')
  assert.match(texts(tree).join(' '), /dsh-notify/, 'подсказка про единый канал')

  // Подсказка-результат сохранения видна; ошибка красная, успех зелёный.
  const withNote = render(api.components.BudgetCard(cardProps(api, t, { note: 'Бюджет сохранён' })))
  assert.match(texts(withClass(withNote, 'dsh-exp-budget-note')[0]).join(''), /Бюджет сохранён/)
  assert.doesNotMatch(withClass(withNote, 'dsh-exp-budget-note')[0].props.className, /is-error/)
  const failedNote = render(api.components.BudgetCard(cardProps(api, t, { note: 'Не удалось сохранить бюджет: boom', noteError: true })))
  assert.match(withClass(failedNote, 'dsh-exp-budget-note')[0].props.className, /is-error/)
  assert.match(api.CSS, /\.dsh-exp-budget-note\.is-error\{color:var\(--dsw-alias-state-error-primary\)/)
})

test('клиент: карточка «Бюджет» — пустые лимиты и режим порога-суммы', async () => {
  const { test: api, t } = await loadClient()
  const empty = render(api.components.BudgetCard(cardProps(api, t, { evaluation: null, draft: api.emptyBudgetDraft() })))
  const headChip = withClass(empty, 'dsh-exp-chip').find(node => node.props.role === 'status')
  assert.equal(texts(headChip).join(''), 'лимиты не заданы')
  const rows = withClass(empty, 'dsh-exp-budget-row')
  assert.equal(rows.length, 3, 'три периода видны и без сохранённых лимитов')
  assert.deepEqual(rows.map(row => row.props['data-budget-state']), ['off', 'off', 'off'])
  assert.deepEqual(withClass(empty, 'dsh-exp-budget-row-note').map(node => texts(node).join('')), [
    'лимит не задан',
    'лимит не задан',
    'лимит не задан',
  ])
  const bars = elements(empty).filter(node => node.props?.role === 'progressbar')
  assert.deepEqual(bars.map(bar => bar.props['aria-valuenow']), [0, 0, 0])
  assert.equal(withClass(empty, 'dsh-exp-budget-fill')[0].props.style.width, '0%')

  const usdSettings = { limits: { day: 5 }, threshold: { mode: 'usd', value: 3 } }
  const usd = render(api.components.BudgetCard(cardProps(api, t, {
    evaluation: {
      settings: usdSettings,
      enabled: true,
      periods: [
        { id: 'day', key: '2026-11-29', limit: 5, spent: 1, thresholdUsd: 3, percent: 20, remaining: 4, level: 'ok', unknown: 0 },
        { id: 'week', key: '2026-11-23', limit: 0, spent: 0, thresholdUsd: 0, percent: 0, remaining: 0, level: 'off', unknown: 0 },
        { id: 'month', key: '2026-11', limit: 0, spent: 0, thresholdUsd: 0, percent: 0, remaining: 0, level: 'off', unknown: 0 },
      ],
      worst: 'ok',
    },
    draft: api.budgetDraftFromSettings(usdSettings),
  })))
  const dayNote = withClass(usd, 'dsh-exp-budget-row-note')[0]
  assert.match(texts(dayNote).join(''), /Порог 3,00 \$/, 'порог-сумма подписан суммой')
  const thresholdMode = elements(usd).filter(node => node.type === 'select')[1]
  assert.equal(thresholdMode.props.value, 'usd')
})

test('клиент: карточка «Бюджет» — правки полей и сохранение', async () => {
  const { test: api, t } = await loadClient()
  const edits = []
  const tree = render(api.components.BudgetCard(cardProps(api, t, {
    dirty: true,
    onDraft: (section, key, value) => edits.push([section, key, value]),
    onCurrency: value => edits.push(['currency', value]),
    onSave: () => edits.push(['save']),
    onRevert: () => edits.push(['revert']),
  })))
  const inputs = elements(tree).filter(node => node.type === 'input')
  inputs[0].props.onChange({ target: { value: '7' } })
  assert.deepEqual(edits[0], ['limits', 'day', '7'], 'поле дня редактирует черновик')
  inputs[3].props.onChange({ target: { value: '90' } })
  assert.deepEqual(edits[1], ['threshold', 'value', '90'])
  const selects = elements(tree).filter(node => node.type === 'select')
  selects[0].props.onChange({ target: { value: '₽' } })
  assert.deepEqual(edits[2], ['currency', '₽'])
  selects[1].props.onChange({ target: { value: 'usd' } })
  assert.deepEqual(edits[3], ['threshold', 'mode', 'usd'])

  const buttons = elements(tree).filter(node => node.type === 'button'
    && typeof node.props?.className === 'string' && node.props.className.includes('dsh-exp-button'))
  assert.deepEqual(buttons.map(node => texts(node).join('')), ['Отменить', 'Сохранить бюджет'])
  buttons[1].props.onClick()
  assert.deepEqual(edits[4], ['save'])
  buttons[0].props.onClick()
  assert.deepEqual(edits[5], ['revert'])
})

test('клиент: карточка «Бюджет» — поля лимитов свёрнуты в «Лимиты и порог»', async () => {
  const { test: api, t } = await loadClient()
  const tree = render(api.components.BudgetCard(cardProps(api, t)))
  const accordions = withClass(tree, 'dsh-exp-acc')
  assert.equal(accordions.length, 1, 'поля лимитов живут в одном свёрнутом блоке')
  const accordion = accordions[0]
  const toggle = elements(accordion).find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined)
  assert.ok(toggle, 'кнопка-заголовок «Лимиты и порог»')
  assert.match(texts(toggle).join(' '), /Лимиты и порог/)
  assert.equal(toggle.props['aria-expanded'], 'false', 'по умолчанию свёрнуто')
  const body = elements(accordion).find(node => node.props?.className === 'dsh-exp-acc-body')
  assert.equal(body.props.hidden, true, 'тело с полями скрыто атрибутом hidden')
  // Статусы бюджетов остаются на виду: три строки и полосы — вне свёрнутого блока.
  assert.equal(withClass(tree, 'dsh-exp-budget-row').length, 3)
  assert.equal(elements(tree).filter(node => node.props?.role === 'progressbar').length, 3)
})

test('клиент: сохранение бюджета — POST настроек и чтение оценки; ошибка без падения', async () => {
  const { test: api, calls } = await loadClient({
    fetch: async (url, init) => {
      if (String(url) === '/api/expenses.budget' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, settings: body.settings, evaluation: EVALUATION }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, settings: EVALUATION.settings, evaluation: EVALUATION }) }
    },
  })

  const fetched = await api.fetchBudget()
  assert.equal(fetched.evaluation.worst, 'over')
  assert.equal(calls[0].url, '/api/expenses.budget')
  assert.equal(calls[0].init.method ?? 'GET', 'GET')

  const posted = await api.postBudget({ limits: { day: 5, week: 25, month: 100 }, threshold: { mode: 'percent', value: 80 } })
  assert.equal(posted.evaluation.periods.length, 3)
  const postCall = calls.find(call => call.init.method === 'POST')
  assert.ok(postCall, 'POST на маршрут бюджета')
  assert.equal(JSON.parse(String(postCall.init.body)).settings.limits.week, 25)

  const failing = await loadClient({
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'boom' }) }),
  })
  await assert.rejects(() => failing.test.postBudget({}), /boom/)
  await assert.rejects(() => failing.test.fetchBudget(), /HTTP 500/)
})

test('клиент: «Бюджет» — карточка на странице и адаптив стилей', async () => {
  const { module, test: api, t } = await loadClient()
  const main = module.apply
  assert.equal(typeof main, 'function')
  const page = render(module.__test.components.ExpensesPage({}))
  assert.equal(withClass(page, 'dsh-exp-budget-card').length, 1, 'карточка бюджета есть на странице')
  assert.match(texts(page).join(' '), /Бюджет/)

  assert.match(api.CSS, /\.dsh-exp-budget-card\{[^}]*margin-bottom:16px/)
  assert.match(api.CSS, /\.dsh-exp-budget-bar\{[^}]*height:8px/, 'полоса прогресса — тонкая, не кнопка 32/10')
  assert.match(api.CSS, /\.dsh-exp-budget-bar\{[^}]*border-radius:4px/)
  assert.match(api.CSS, /\.dsh-exp-budget-fill\.is-warn\{background:var\(--dsw-alias-state-warn-primary\)/)
  assert.match(api.CSS, /\.dsh-exp-budget-fill\.is-bad\{background:var\(--dsw-alias-state-error-primary\)/)
  assert.match(api.CSS, /\.dsh-exp-budget-fields \.dsh-exp-field\{flex:0 1 132px/, 'поля лимитов узкие, ряд переносится')
  assert.match(api.CSS, /@media \(max-width:640px\)/)
  assert.match(api.CSS, /\.dsh-exp-budget-fields \.dsh-exp-field\{flex:1 1 45%/, 'адаптив 640: поля в две колонки')
  assert.match(api.CSS, /\.dsh-exp-budget-row-note\{[^}]*text-align:justify/)
  // Поля 34/9 — общий стиль .dsh-exp-input, отдельного «кнопочного» размера нет.
  assert.match(api.CSS, /\.dsh-exp-input,\.dsh-exp-select\{[^}]*height:34px/)
  assert.match(api.CSS, /\.dsh-exp-input,\.dsh-exp-select\{[^}]*border-radius:9px/)
  assert.equal(t('budgetTitle'), 'Бюджет')
  assert.equal(api.DICT.budgetStateOver, 'превышение')
})
