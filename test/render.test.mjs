import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DAY = 24 * 60 * 60 * 1000

/** Minimal React stand-in: hooks return their initial values and do nothing. */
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

/** Render function components down to plain host elements. */
function render(node) {
  if (node === null || node === undefined) return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node === 'object' && typeof node.type === 'function') return render(node.type(node.props ?? {}))
  if (typeof node === 'object' && node.props !== undefined) {
    return { ...node, props: { ...node.props, children: render(node.props.children) } }
  }
  return node
}

/** Collect every string in a React element tree. */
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

/** Collect every React element (object with a type) in the tree. */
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

/** All elements whose className contains `name`. */
function withClass(tree, name) {
  return elements(tree).filter(node => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(name))
}

/** Load `client.js` the way the browser module loader does. */
async function loadClient(harness = {}) {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const storage = new Map()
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
    fetch: harness.fetch ?? (async () => {
      throw new Error('fetch не должен вызываться при рендере')
    }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured.options !== undefined, 'ModuleLoader.load вызван')
  assert.equal(captured.options.id, 'dsh-expenses')

  const module = captured.options.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`неожиданный модуль ${name}`)
  })
  assert.equal(typeof module.apply, 'function')
  assert.deepEqual([...module.inject], ['slots', 'locale'])

  const registered = []
  const injected = []
  const locales = []
  const ctx = {
    effect: callback => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      register(namespace, language, dictionary) {
        locales.push({ namespace, language, dictionary })
      },
      bind() {
        return key => key
      },
    },
    slots: {
      inject(name, callback) {
        injected.push(name)
        return callback()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.equal(typeof module.__test, 'object', 'наружу отданы чистые помощники для тестов')
  const t = key => module.__test.DICT[key] ?? key
  return { module, registered, injected, locales, t, test: module.__test, storage }
}

/** One Session row fixture; every field the panel reads is present. */
function sessionRow(overrides = {}) {
  return {
    id: 's-1',
    title: 'Сессия',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    input: 100,
    cacheHit: 0,
    output: 50,
    requests: 2,
    toolCalls: 1,
    costUsd: 1,
    todayInput: 100,
    todayCacheHit: 0,
    todayOutput: 50,
    todayRequests: 2,
    todayToolCalls: 1,
    todayCostUsd: 1,
    models: [],
    subagent: false,
    error: false,
    ...overrides,
  }
}

test('client.js: панель регистрируется в тех же слотах', async () => {
  const { registered, injected } = await loadClient()
  // Своего слоя поверх экрана у «Расходов» больше нет: уведомления об
  // обновлении рисует общий канал dsh-notify.
  assert.deepEqual(injected, ['main', 'sidebar.panellist', 'plugins.detail.section'])
  const names = registered.map(entry => entry.options.name)
  assert.deepEqual(names, ['main', 'sidebar.panellist', 'plugins.detail.section'])
  const main = registered.find(entry => entry.options.name === 'main')
  assert.equal(main.options.key, 'plugin-expenses')
  assert.equal(typeof main.component, 'function')
  const rail = registered.find(entry => entry.options.name === 'sidebar.panellist')
  assert.equal(rail.options.id, 'plugin-expenses')
  assert.equal(rail.options.label(), 'Расходы')
  const detail = registered.find(entry => entry.options.name === 'plugins.detail.section')
  assert.equal(detail.options.id, 'dsh-expenses-detail')
})

test('client.js: страница оформлена по единому стилю и адаптиву', async () => {
  const { registered, t } = await loadClient()
  const main = registered.find(entry => entry.options.name === 'main')
  const tree = render(main.component({}))
  assert.equal(tree.type, 'section')
  assert.equal(tree.props.className, 'dsh-exp-page')
  const all = elements(tree)

  const style = all.find(node => node.type === 'style')
  assert.ok(style, 'страница подключает свой стиль')
  const css = String(style.props.children)

  // Центрированный контейнер, иконка-квадрат и шапка.
  assert.match(css, /\.dsh-exp-content\{[^}]*max-width:960px/)
  assert.match(css, /\.dsh-exp-content\{[^}]*margin:0 auto/)
  assert.match(css, /\.dsh-exp-logo\{[^}]*width:52px/)
  assert.match(css, /\.dsh-exp-logo\{[^}]*height:52px/)
  assert.match(css, /\.dsh-exp-heading h1\{[^}]*font-size:20px/)
  assert.match(css, /\.dsh-exp-card,\.dsh-exp-pricing,\.dsh-exp-topups\{[^}]*border:1px solid var\(--dsw-alias-border-l2\)/)
  assert.match(css, /\.dsh-exp-card\{padding:16px/)
  assert.match(css, /:focus-visible/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{6}/, 'в стилях нет жёстких hex-цветов')

  // Кнопки: высота 36, радиус 10, мягкая primary-заливка без белого текста.
  const buttonRule = /\.dsh-exp-button\{([^}]*)\}/.exec(css)
  assert.ok(buttonRule, 'есть общее правило кнопок')
  assert.match(buttonRule[1], /height:36px/)
  assert.match(buttonRule[1], /border-radius:10px/)
  assert.match(buttonRule[1], /display:inline-flex/)
  assert.match(css, /\.dsh-exp-button-primary\{background:color-mix\(in srgb,var\(--dsw-alias-brand-primary\) 18%,transparent\)/)
  assert.match(css, /\.dsh-exp-button-secondary\{background:transparent/)
  assert.match(css, /\.dsh-exp-button-danger\{/)
  assert.doesNotMatch(css, /#fff\b/, 'white-текста на brand-фоне нет')

  // Чипы — 32/10 как кнопки (не пилюли), аккордеоны — 32/10, карточка плагина.
  assert.match(css, /\.dsh-exp-chip\{[^}]*height:32px/, 'чип — 32 px')
  assert.match(css, /\.dsh-exp-chip\{[^}]*border-radius:10px/, 'чип — radius 10')
  assert.doesNotMatch(css, /\.dsh-exp-chip\{[^}]*border-radius:999px/, 'чип — не пилюля')
  assert.match(css, /\.dsh-exp-acc-toggle\{[^}]*min-height:32px/, 'аккордеон — 32 px')
  assert.match(css, /\.dsh-exp-acc-toggle\{[^}]*border-radius:10px/, 'аккордеон — radius 10')
  assert.match(css, /\.dsh-exp-detail\{[^}]*border-radius:14px/, 'карточка плагина — радиус 14')

  // Сетки, выравнивание карточек и футер.
  assert.match(css, /\.dsh-exp-overview\{display:grid;[^}]*align-items:stretch/)
  assert.match(css, /minmax\(min\(100%,320px\),1fr\)/)
  assert.match(css, /\.dsh-exp-card-footer\{[^}]*margin-top:auto/)
  assert.match(css, /\.dsh-exp-table-scroll\{[^}]*overflow-x:auto/)
  assert.match(css, /@media \(max-width:900px\)/)
  assert.match(css, /@media \(max-width:640px\)/)
  assert.match(css, /\.dsh-exp-field\{[^}]*min-width:0/)

  // Шапка: иконка-квадрат 52 с 💰, заголовок, подзаголовок, статус-чип и «Обновить».
  const logo = all.find(node => node.props?.className === 'dsh-exp-logo')
  assert.ok(logo, 'иконка в шапке')
  assert.equal(texts(logo).join(''), '💰')
  const title = all.find(node => node.type === 'h1')
  assert.equal(texts(title).join(''), 'Расходы')
  const subtitle = all.find(node => node.props?.className === 'dsh-exp-sub')
  assert.match(texts(subtitle).join(''), /Токены, запросы/)
  const chip = all.find(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-chip'))
  assert.ok(chip, 'статус-чип в шапке')
  assert.equal(chip.props.role, 'status')

  const refresh = all.find(node => node.type === 'button' && texts(node).join('') === 'Обновить')
  assert.ok(refresh, 'кнопка «Обновить»')
  assert.equal(typeof refresh.props.onClick, 'function', 'обновление подключено')
  assert.match(refresh.props.className, /dsh-exp-button-secondary/)
  assert.doesNotMatch(refresh.props.className, /dsh-exp-button-primary/, 'в шапке secondary-кнопки')

  // Пустое состояние таблицы и прокручиваемая область на месте.
  const page = all.find(node => node.props?.className === 'dsh-exp-scroll')
  assert.ok(page, 'прокручиваемая область')
  const state = all.find(node => node.props?.className === 'dsh-exp-state')
  assert.ok(state, 'пустое состояние загрузки')
  assert.equal(t('today'), 'Сегодня')
})

test('client.js: баланс — кошельки, метрики и «Пополнить», история пополнений — в «Дополнительно»', async () => {
  const { test: api, t } = await loadClient()
  const now = Date.now()
  const balance = {
    status: 'ready',
    updatedAt: now,
    data: {
      status: 'ready',
      wallets: [{ currency: 'USD', balance: '12.5' }],
      bonusWallets: [{ currency: 'USD', balance: '2' }],
      links: { topUpUrl: 'https://platform.deepseek.com/top_up' },
    },
  }
  const topUps = [
    { at: now, currency: 'USD', amount: 10 },
    { at: now - 1000, currency: 'USD', amount: 5 },
  ]
  const tree = render(api.components.BalanceSection({
    balance,
    topUps,
    todayCost: 1.5,
    weekCost: 3,
    averageCost: 0.25,
    rateText: '1 $ = 79,12 ₽',
    symbol: '$',
    t,
  }))
  assert.equal(tree.type, 'div')
  assert.equal(tree.props.className, 'dsh-exp-overview')

  const cards = withClass(tree, 'dsh-exp-card')
  assert.equal(cards.length, 1, 'карточка баланса внутри общей сетки')
  // Архив пополнений больше не занимает вторую колонку — он в «Дополнительно».
  assert.equal(withClass(tree, 'dsh-exp-topups').length, 0, 'истории пополнений в карточке баланса нет')
  assert.equal(withClass(tree, 'dsh-exp-topups-embedded').length, 0)
  assert.equal(withClass(tree, 'dsh-exp-balance-card').length, 1)
  assert.equal(withClass(tree, 'dsh-exp-balance-metrics').length, 1)
  assert.equal(withClass(tree, 'dsh-exp-card-footer').length > 0, true, 'у карточки есть футер')

  const text = texts(tree).join(' ')
  assert.match(text, /Баланс/)
  assert.match(text, /Доллары/)
  assert.match(text, /Пополняемый:\s*\$12,50/)
  assert.match(text, /Бонусный:\s*\$2,00/)
  assert.match(text, /За 7 дней/)
  assert.match(text, /Средний расход/)
  assert.doesNotMatch(text, /1 \$ = 79,12 ₽/, 'курс не дублируется: он в «Дополнительно»')

  const topUp = elements(tree).find(node => node.type === 'a' && texts(node).join('').includes('Пополнить'))
  assert.ok(topUp, 'кнопка «Пополнить» — ссылка на сайт DeepSeek')
  assert.equal(topUp.props.href, 'https://platform.deepseek.com/top_up')
  assert.match(topUp.props.className, /dsh-exp-button-primary/)

  // Без подключённого баланса кнопка остаётся, но неактивна и объясняет почему.
  const emptyTree = render(api.components.BalanceCard({
    balance: { status: 'signed-out', data: null, updatedAt: 0 },
    todayCost: null,
    weekCost: null,
    averageCost: null,
    rateText: 'Курс недоступен',
    symbol: '$',
    t,
  }))
  const emptyText = texts(emptyTree).join(' ')
  assert.match(emptyText, /Аккаунт DeepSeek не подключён/)
  assert.match(emptyText, /Пополнить/)
  const disabledTopUp = elements(emptyTree).find(node => node.type === 'button' && texts(node).join('') === 'Пополнить')
  assert.ok(disabledTopUp, 'кнопка «Пополнить» есть и без баланса')
  assert.equal(disabledTopUp.props.disabled, true)
})

test('client.js: история пополнений — 5 на страницу и пейджер только при >5', async () => {
  const { test: api, t } = await loadClient()
  const now = Date.now()
  const entries = Array.from({ length: 12 }, (_, index) => ({ at: now - index * 1000, currency: 'USD', amount: 1 }))
  const tree = render(api.components.TopUps({ entries, t }))
  assert.equal(withClass(tree, 'dsh-exp-topup').length, 5, 'на первой странице пять записей')
  assert.equal(withClass(tree, 'dsh-exp-pager').length, 1, 'у 12 записей есть пейджер')
  const pagerText = texts(withClass(tree, 'dsh-exp-pager')[0]).join(' ')
  assert.match(pagerText, /Стр\. 1 из 3/)

  const shortTree = render(api.components.TopUps({ entries: entries.slice(0, 3), t }))
  assert.equal(withClass(shortTree, 'dsh-exp-topup').length, 3)
  assert.equal(withClass(shortTree, 'dsh-exp-pager').length, 0, 'до пяти записей пейджера нет')

  const emptyTree = render(api.components.TopUps({ entries: [], t }))
  assert.match(texts(emptyTree).join(' '), /Пополнения, замеченные плагином/)
  assert.equal(withClass(emptyTree, 'dsh-exp-pager').length, 0)
})

test('client.js: пагинация сессий по 30 — страницы, границы и счётчики', async () => {
  const { test: api } = await loadClient()
  assert.equal(api.SESSION_PAGE_SIZE, 30)
  assert.equal(api.TOPUP_PAGE_SIZE, 5)

  const rows = Array.from({ length: 75 }, (_, index) => sessionRow({ id: `s-${index}` }))
  const first = api.paginate(rows, 1, api.SESSION_PAGE_SIZE)
  assert.equal(first.items.length, 30)
  assert.equal(first.pageCount, 3)
  assert.equal(first.from, 1)
  assert.equal(first.to, 30)

  const third = api.paginate(rows, 3, api.SESSION_PAGE_SIZE)
  assert.equal(third.items.length, 15)
  assert.equal(third.from, 61)
  assert.equal(third.to, 75)

  // Номер страницы зажимается в допустимый диапазон вместо пустого экрана.
  assert.equal(api.paginate(rows, 0, 30).page, 1)
  assert.equal(api.paginate(rows, 99, 30).page, 3)
  assert.equal(api.paginate([], 5, 30).page, 1)
  assert.equal(api.paginate([], 5, 30).pageCount, 1)
  assert.equal(api.paginate([], 5, 30).total, 0)
  assert.equal(api.clampPage(-3, 4), 1)
  assert.equal(api.clampPage(7, 4), 4)
})

test('client.js: пейджер рисует «Стр. X из Y» и кнопки ◀ ▶', async () => {
  const { test: api, t } = await loadClient()
  const tree = render(api.components.Pager({ t, page: 2, pageCount: 3, total: 75, range: '31–60 из 75', onPage: () => {} }))
  const text = texts(tree).join(' ')
  assert.match(text, /Стр\. 2 из 3/)
  assert.match(text, /31–60 из 75/)
  const buttons = elements(tree).filter(node => node.type === 'button')
  assert.deepEqual(buttons.map(node => texts(node).join('')), ['◀', '▶'])
  assert.equal(buttons[0].props.disabled, false)
  assert.equal(buttons[1].props.disabled, false)
  assert.equal(typeof buttons[1].props.onClick, 'function')

  const last = render(api.components.Pager({ t, page: 3, pageCount: 3, total: 75, onPage: () => {} }))
  const lastButtons = elements(last).filter(node => node.type === 'button')
  assert.equal(lastButtons[1].props.disabled, true, 'на последней странице «▶» выключена')
  const single = api.components.Pager({ t, page: 1, pageCount: 1, total: 0, onPage: () => {} })
  assert.equal(single, null, 'пустой истории пейджер не нужен')
})

test('client.js: фильтры сессий — период, диапазоны и поиск по названию/модели', async () => {
  const { test: api } = await loadClient()
  const now = Date.now()
  const today = api.startOfLocalDay(now)
  const rows = [
    sessionRow({ id: 'a', title: 'Alpha', createdAt: today + 60_000, input: 100, cacheHit: 0, output: 50, costUsd: 1, models: ['deepseek-v4-flash'] }),
    sessionRow({
      id: 'b',
      title: 'Beta',
      createdAt: today - 3 * DAY,
      input: 0,
      cacheHit: 0,
      output: 0,
      todayInput: 0,
      todayOutput: 0,
      todayRequests: 0,
      todayToolCalls: 0,
      costUsd: 5,
      models: ['deepseek-reasoner'],
      subagent: true,
    }),
    sessionRow({
      id: 'c',
      title: 'Gamma',
      createdAt: today - 40 * DAY,
      input: 1000,
      cacheHit: 1000,
      output: 1000,
      todayInput: 0,
      todayOutput: 0,
      todayRequests: 0,
      todayToolCalls: 0,
      costUsd: null,
      models: [],
    }),
  ]
  const base = { ...api.DEFAULT_FILTERS, ...{} }
  const ids = list => list.map(row => row.id)

  assert.deepEqual(ids(api.filterSessions(rows, api.DEFAULT_FILTERS, { now })), ['a', 'b', 'c'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, period: 'today' }, { now })), ['a'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, period: '7d' }, { now })), ['a', 'b'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, period: '30d' }, { now })), ['a', 'b'])

  const iso = time => new Date(time).toISOString().slice(0, 10)
  const custom = api.filterSessions(rows, {
    ...base,
    period: 'custom',
    dateFrom: iso(today - 4 * DAY),
    dateTo: iso(today - 2 * DAY),
  }, { now })
  assert.deepEqual(ids(custom), ['b'], 'свои даты включают обе границы')

  assert.deepEqual(ids(api.filterSessions(rows, { ...base, costMin: '2', costMax: '10' }, { now })), ['b'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, costMax: '2' }, { now })), ['a'], 'строка без цены выпадает')
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, tokensMin: '1000' }, { now })), ['c'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, tokensMax: '0' }, { now })), ['b'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, mode: 'cloud' }, { now })), ['a', 'b', 'c'], 'облачных не отсекает: режим не задан')
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, mode: 'local' }, { now })), [], 'локальных строк нет')
  assert.deepEqual(ids(api.filterSessions(rows.concat(sessionRow({ id: 'd', title: 'Local', local: true, mode: 'local' })), { ...base, mode: 'local' }, { now })), ['d'])
  assert.deepEqual(ids(api.filterSessions(rows, { ...base, onlyToday: true }, { now })), ['a'])
  const zero = sessionRow({
    id: 'zero',
    title: 'session-12345678-1234-1234-1234-123456789abc',
    input: 0,
    cacheHit: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    todayInput: 0,
    todayCacheHit: 0,
    todayOutput: 0,
    todayRequests: 0,
    todayToolCalls: 0,
    costUsd: 0,
  })
  assert.deepEqual(ids(api.filterSessions(rows.concat(zero), base, { now })), ['a', 'b', 'c'], 'нулевая запись скрыта по умолчанию')
  assert.deepEqual(ids(api.filterSessions(rows.concat(zero), { ...base, showEmpty: true }, { now })), ['a', 'b', 'c', 'zero'], 'нулевую можно показать')
  assert.equal(api.safeSessionTitle(zero, 'Без названия'), 'Без названия', 'технический id не показывается как имя')

  assert.deepEqual(ids(api.filterSessions(rows, base, { now, query: 'alpha' })), ['a'], 'поиск по названию')
  assert.deepEqual(ids(api.filterSessions(rows, base, { now, query: 'REASONER' })), ['b'], 'поиск по модели без учёта регистра')
  assert.deepEqual(ids(api.filterSessions(rows, base, { now, query: 'нет такой' })), [])

  // Диапазон стоимости сравнивается уже в валюте показа, а не в долларах.
  const doubled = api.filterSessions(rows, { ...base, costMin: '9' }, { now, costOf: row => (row.costUsd === null ? null : row.costUsd * 2) })
  assert.deepEqual(ids(doubled), ['b'])
})

test('client.js: помощники фильтров — числа, даты и период', async () => {
  const { test: api } = await loadClient()
  assert.equal(api.parseFilterNumber('1,5'), 1.5)
  assert.equal(api.parseFilterNumber(' 2 '), 2)
  assert.equal(api.parseFilterNumber('2 000'), 2000)
  assert.equal(api.parseFilterNumber(''), null)
  assert.equal(api.parseFilterNumber('abc'), null)
  assert.equal(api.parseFilterNumber(null), null)

  const parsed = api.parseDateInput('2026-01-15')
  assert.ok(Number.isFinite(parsed))
  assert.equal(new Date(parsed).getFullYear(), 2026)
  assert.equal(new Date(parsed).getMonth(), 0)
  assert.equal(new Date(parsed).getDate(), 15)
  assert.equal(api.parseDateInput('2026-02-31'), null, 'несуществующая дата не принимается')
  assert.equal(api.parseDateInput('15.01.2026'), null)

  const now = Date.now()
  const range = api.periodRange({ period: 'custom', dateFrom: '2026-01-01', dateTo: '2026-01-31' }, now)
  assert.equal(new Date(range.from).getDate(), 1)
  assert.equal(new Date(range.to).getDate(), 31)
  assert.equal(api.periodRange({ period: 'all' }, now), null)
  assert.equal(api.periodRange({ period: 'custom', dateFrom: '', dateTo: '' }, now), null)
})

test('client.js: сортировка по дате, цене и токенам в обе стороны', async () => {
  const { test: api } = await loadClient()
  const rows = [
    sessionRow({ id: 'mid', createdAt: 2000, costUsd: 2, input: 10, output: 0 }),
    sessionRow({ id: 'new', createdAt: 3000, costUsd: 1, input: 100, output: 0 }),
    sessionRow({ id: 'old', createdAt: 1000, costUsd: 3, input: 1, output: 0 }),
    sessionRow({ id: 'free', createdAt: 1500, costUsd: null, input: 50, output: 0 }),
  ]
  const ids = list => list.map(row => row.id)
  assert.deepEqual(ids(api.sortRows(rows, 'date', 'asc')), ['old', 'free', 'mid', 'new'])
  assert.deepEqual(ids(api.sortRows(rows, 'date', 'desc')), ['new', 'mid', 'free', 'old'])
  assert.deepEqual(ids(api.sortRows(rows, 'cost', 'asc')), ['new', 'mid', 'old', 'free'], 'без цены — всегда внизу')
  assert.deepEqual(ids(api.sortRows(rows, 'cost', 'desc')), ['old', 'mid', 'new', 'free'])
  assert.deepEqual(ids(api.sortRows(rows, 'input', 'asc')), ['old', 'mid', 'free', 'new'])
  assert.deepEqual(ids(api.sortRows(rows, 'input', 'desc')), ['new', 'free', 'mid', 'old'])
})

test('client.js: строка сессии показывает модель в подсказке и стоимость', async () => {
  const { test: api, t } = await loadClient()
  const row = sessionRow({
    title: 'Разбор задачи',
    costUsd: 1.25,
    models: ['deepseek-v4-flash', 'deepseek-reasoner'],
    createdAt: Date.now(),
  })
  const tree = render(api.components.SessionRow({ row, cost: 1.25, symbol: '$', t }))
  const text = texts(tree).join(' ')
  assert.match(text, /Разбор задачи/)
  assert.match(text, /1,25 \$/)
  assert.match(String(tree.props.title), /Модель: deepseek-v4-flash, deepseek-reasoner/)

  const broken = render(api.components.SessionRow({ row: sessionRow({ error: true, costUsd: null }), cost: null, symbol: '$', t }))
  assert.equal(broken.props.title, 'Лог сессии недоступен')
})

test('client.js: страница держит баланс, итоги и таблицу в одном контейнере', async () => {
  const { registered } = await loadClient()
  const main = registered.find(entry => entry.options.name === 'main')
  const tree = render(main.component({}))
  const all = elements(tree)
  assert.equal(withClass(tree, 'dsh-exp-overview').length, 1, 'одна карточка «Баланс»')
  assert.equal([].concat(withClass(tree, 'dsh-exp-overview')[0].props.children).length, 1)
  const balanceCard = withClass(tree, 'dsh-exp-balance-card')[0]
  assert.ok(balanceCard, 'карточка баланса')
  assert.equal(withClass(balanceCard, 'dsh-exp-balance-columns').length, 1, 'кошельки и метрики в одной колонке')
  assert.equal(withClass(balanceCard, 'dsh-exp-topups-embedded').length, 0, 'архив не в карточке баланса')
  // Без данных таблица не рисуется, но блок итогов и «Дополнительно» на месте.
  assert.ok(all.some(node => node.props?.className === 'dsh-exp-cards'))
  assert.ok(all.some(node => node.props?.className === 'dsh-exp-pricing'), 'цены внутри «Дополнительно»')
  assert.equal(withClass(tree, 'dsh-exp-table-scroll').length, 0)
  // «Дополнительно» держит справку, архив пополнений и обслуживание.
  const more = withClass(tree, 'dsh-exp-acc').find(acc => texts(acc).join(' ').includes('Дополнительно'))
  assert.ok(more, 'аккордеон «Дополнительно»')
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-topups'), 'архив пополнений в «Дополнительно»')
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-service'), 'обслуживание в «Дополнительно»')
  // Лимиты бюджета свёрнуты в карточке «Бюджет», статусы периодов — на виду.
  const budgetCard = withClass(tree, 'dsh-exp-budget-card')[0]
  assert.ok(budgetCard, 'карточка бюджета на странице')
  assert.equal(withClass(budgetCard, 'dsh-exp-budget-row').length, 3, 'статусы периодов видны')
  assert.equal(withClass(budgetCard, 'dsh-exp-acc').length, 1, 'поля лимитов — в свёрнутом блоке')
})

test('client.js: аккордеоны свёрнуты — «Лимиты и порог» в бюджете, «Дополнительно», «Опасная зона» внизу', async () => {
  const { registered } = await loadClient()
  const main = registered.find(entry => entry.options.name === 'main')
  const tree = render(main.component({}))
  const accordions = withClass(tree, 'dsh-exp-acc')
  assert.equal(accordions.length, 3, 'без данных: лимиты бюджета, «Дополнительно» и опасная зона')
  const more = accordions.find(acc => texts(acc).join(' ').includes('Дополнительно'))
  assert.ok(more, 'аккордеон «Дополнительно»')
  const danger = accordions.find(acc => acc.props.className.includes('is-danger'))
  assert.ok(danger, 'опасная зона выделена красным')
  assert.match(texts(danger).join(' '), /Опасная зона/, 'опасная зона внизу')
  assert.equal(accordions.at(-1), danger, 'опасная зона — последний аккордеон страницы')
  for (const accordion of accordions) {
    const toggle = elements(accordion).find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined)
    assert.ok(toggle, 'у аккордеона есть кнопка-заголовок')
    assert.equal(toggle.props['aria-expanded'], 'false', 'по умолчанию свёрнуто')
    const body = elements(accordion).find(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-acc-body'))
    assert.ok(body, 'тело аккордеона')
    assert.equal(body.props.hidden, true, 'тело скрыто атрибутом hidden')
  }
  // «Дополнительно» содержит цены DeepSeek, курс, архив и обслуживание.
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-pricing'))
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-rate'))
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-topups'))
  assert.ok(elements(more).some(node => node.props?.className === 'dsh-exp-service'))
})

test('client.js: аккордеон «Фильтры» — свёрнут, бейдж активных, сохранение рядом', async () => {
  const { test: api, t } = await loadClient()
  const base = { ...api.DEFAULT_FILTERS }
  const collapsed = render(api.components.FiltersAccordion({
    t,
    applied: base,
    draft: base,
    dirty: false,
    onDraft: () => {},
    onSave: () => {},
    onRevert: () => {},
  }))
  assert.equal(collapsed.props.className, 'dsh-exp-acc')
  const toggle = elements(collapsed).find(node => node.type === 'button' && node.props['aria-expanded'] !== undefined)
  assert.equal(toggle.props['aria-expanded'], 'false')
  assert.match(texts(collapsed).join(' '), /Фильтры/)
  const badge = elements(collapsed).find(node => node.props?.className === 'dsh-exp-acc-badge')
  assert.equal(texts(badge).join(''), 'не активны')
  const body = elements(collapsed).find(node => node.props?.className === 'dsh-exp-acc-body')
  assert.equal(body.props.hidden, true)
  // Поля и кнопки сохранения лежат в теле аккордеона.
  const fields = elements(collapsed).filter(node => node.props?.className === 'dsh-exp-field')
  assert.ok(fields.length >= 4, 'поля фильтров внутри аккордеона')
  const apply = elements(collapsed).find(node => node.type === 'button' && texts(node).join('') === t('filtersApply'))
  assert.ok(apply, 'кнопка «Применить фильтры» рядом с полями')
  assert.equal(apply.props.disabled, true, 'без правок кнопка неактивна')

  const active = { ...base, mode: 'cloud', period: '7d', costMin: '2' }
  const withActive = render(api.components.FiltersAccordion({
    t,
    applied: active,
    draft: { ...active, tokensMax: '900' },
    dirty: true,
    onDraft: () => {},
    onSave: () => {},
    onRevert: () => {},
  }))
  const activeBadge = elements(withActive).find(node => node.props?.className === 'dsh-exp-acc-badge')
  assert.equal(texts(activeBadge).join(''), 'активны: 3')
  const dirtyBadge = elements(withActive).find(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-save-badge'))
  assert.equal(dirtyBadge.props.className, 'dsh-exp-save-badge is-dirty')
  assert.equal(texts(dirtyBadge).join(''), 'есть изменения')
  assert.equal(elements(withActive).find(node => node.type === 'button' && texts(node).join('') === t('filtersApply')).props.disabled, false)
})

test('client.js: активные фильтры считаются для бейджа', async () => {
  const { test: api } = await loadClient()
  assert.equal(api.activeFilterCount(api.DEFAULT_FILTERS), 0)
  assert.equal(api.activeFilterCount({ ...api.DEFAULT_FILTERS, mode: 'cloud', period: '7d' }), 2)
  assert.equal(api.activeFilterCount({ ...api.DEFAULT_FILTERS, onlyToday: true, costMin: '2', tokensMax: '900' }), 3)
  // Даты учитываются только при своём периоде.
  assert.equal(api.activeFilterCount({ ...api.DEFAULT_FILTERS, period: 'custom', dateFrom: '2026-01-01' }), 2)
  assert.equal(api.activeFilterCount({ ...api.DEFAULT_FILTERS, dateFrom: '2026-01-01' }), 0)
})

test('client.js: Accordion раскрывается и сохраняет состояние', async () => {
  const { test: api, storage } = await loadClient()
  const collapsed = render(api.components.Accordion({ title: 'Фильтры', children: 'тело' }))
  assert.equal(collapsed.props.className, 'dsh-exp-acc')
  const collapsedToggle = elements(collapsed).find(node => node.type === 'button')
  assert.equal(collapsedToggle.props['aria-expanded'], 'false')
  const collapsedBody = elements(collapsed).find(node => node.props?.hidden !== undefined)
  assert.equal(collapsedBody.props.hidden, true)

  const open = render(api.components.Accordion({ title: 'Фильтры', defaultOpen: true, children: 'тело' }))
  const openToggle = elements(open).find(node => node.type === 'button')
  assert.equal(openToggle.props['aria-expanded'], 'true')
  assert.equal(elements(open).find(node => node.props?.hidden !== undefined).props.hidden, false)

  // Персистентность: заголовок пишет состояние в localStorage.
  const persisted = render(api.components.Accordion({ title: 'Фильтры', storageKey: 'dsh-expenses:test-open', children: 'тело' }))
  elements(persisted).find(node => node.type === 'button').props.onClick()
  assert.equal(storage.get('dsh-expenses:test-open'), '1', 'раскрытие запомнено')
})

test('client.js: SaveRow показывает «есть изменения» и блокирует кнопки без правок', async () => {
  const { test: api } = await loadClient()
  const dirty = render(api.components.SaveRow({ dirty: true, saveLabel: 'Применить фильтры' }))
  assert.equal(dirty.props.className, 'dsh-exp-save-row')
  const badge = elements(dirty).find(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-save-badge'))
  assert.equal(badge.props.className, 'dsh-exp-save-badge is-dirty')
  assert.equal(texts(badge).join(''), 'есть изменения')
  const buttons = elements(dirty).filter(node => node.type === 'button')
  assert.deepEqual(buttons.map(node => texts(node).join('')), ['Отменить', 'Применить фильтры'])
  assert.equal(buttons[0].props.disabled, false, 'есть что отменять')

  const clean = render(api.components.SaveRow({ dirty: false }))
  const cleanBadge = elements(clean).find(node => typeof node.props?.className === 'string' && node.props.className.startsWith('dsh-exp-save-badge'))
  assert.equal(cleanBadge.props.className, 'dsh-exp-save-badge')
  assert.equal(texts(cleanBadge).join(''), 'изменений нет')
  for (const button of elements(clean).filter(node => node.type === 'button')) {
    assert.equal(button.props.disabled, true, 'без изменений кнопки неактивны')
  }
})

test('client.js: таблица — фиксированная шапка и прокрутка внутри', async () => {
  const { test: api } = await loadClient()
  assert.match(api.CSS, /\.dsh-exp-table thead th\{position:sticky;top:0/)
  assert.match(api.CSS, /\.dsh-exp-table-scroll\{[^}]*max-height:min\(72vh,640px\)/)
  assert.match(api.CSS, /\.dsh-exp-table-scroll\{[^}]*overflow-y:auto/)
  assert.match(api.CSS, /\.dsh-exp-acc-body\[hidden\]\{display:none\}/)
  assert.match(api.CSS, /\.dsh-exp-balance-columns\{display:grid;grid-template-columns:minmax\(0,1fr\)/)
  assert.match(api.CSS, /\.dsh-exp-budget-card \.dsh-exp-acc\{margin-top:2px\}/, 'лимиты бюджета — свёрнутый блок в карточке')
  assert.match(api.CSS, /\.dsh-exp-save-badge\.is-dirty\{[^}]*state-warn-primary/)
  assert.ok(api.CSS.includes('.dsh-exp-balance-columns{grid-template-columns:minmax(0,1fr)}'), 'на 900 колонки становятся одной')
})

test('client.js: строки фильтров и пейджера есть в словаре', async () => {
  const { locales, test: api } = await loadClient()
  const required = [
    'period', 'periodAll', 'periodToday', 'period7', 'period30', 'periodCustom',
    'dateFrom', 'dateTo', 'costFrom', 'costTo', 'tokensFrom', 'tokensTo',
    'page', 'prevPage', 'nextPage', 'week', 'averageSession', 'topUpUnavailable',
    'search', 'resetFilters', 'model', 'statusReady', 'statusLoading', 'statusError', 'refresh',
  ]
  for (const key of required) {
    assert.equal(typeof api.DICT[key], 'string', `в словаре есть ${key}`)
    assert.ok(api.DICT[key] !== '', `${key} не пустой`)
  }
  assert.match(api.DICT.search, /модел/i)
  assert.match(api.DICT.week, /7/)
  const ru = locales.filter(entry => entry.language === 'ru')
  assert.equal(ru.length, 1)
  assert.equal(ru[0].dictionary.period, 'Период')
})

test('client.js: «только удалённые», бейдж «удалена» и подсказка с датой/кем/причиной', async () => {
  const { test: api, t } = await loadClient()
  const now = Date.now()
  const rows = [
    sessionRow({ id: 'live', title: 'Живая' }),
    sessionRow({
      id: 'dead',
      title: 'Удалённая',
      deleted: true,
      deletedAt: '2026-11-20T05:47:05.197Z',
      deletedBy: 'owner',
      deleteReason: 'manual',
      archived: true,
    }),
  ]
  const ids = list => list.map(row => row.id)
  assert.deepEqual(ids(api.filterSessions(rows, api.DEFAULT_FILTERS, { now })), ['live', 'dead'], 'по умолчанию удалённые видны')
  assert.deepEqual(ids(api.filterSessions(rows, { ...api.DEFAULT_FILTERS, onlyDeleted: true }, { now })), ['dead'])
  assert.equal(api.activeFilterCount({ ...api.DEFAULT_FILTERS, onlyDeleted: true }), 1)
  assert.equal(api.DICT.onlyDeleted, 'Только удалённые')

  const tree = render(api.components.SessionRow({ row: rows[1], cost: 1, symbol: '$', t }))
  const badge = elements(tree).find(node => typeof node.props?.className === 'string' && node.props.className.includes('dsh-exp-badge-deleted'))
  assert.ok(badge, 'бейдж удалённой')
  assert.equal(texts(badge).join(''), 'удалена')
  const hint = String(badge.props.title)
  assert.match(hint, /^удалено 20\.11\.2026 · владелец · вручную$/)
  assert.match(String(tree.props.title), /удалено 20\.11\.2026/)

  // Автор и причина из синхронизации тоже подписаны.
  const sync = sessionRow({
    id: 'sync',
    deleted: true,
    deletedAt: '2026-11-21T10:00:00.000Z',
    deletedBy: 'sync',
    deleteReason: 'made-local',
    archived: true,
  })
  const syncHint = api.deletionHint(sync, t)
  assert.match(syncHint, /синхронизация/)
  assert.match(syncHint, /переведена в локальные/)
  assert.equal(api.deletionHint(sessionRow({ id: 'plain' }), t), '')
  assert.equal(api.deletionOf(sessionRow({ id: 'plain' })), null)
  assert.equal(api.deletionReasonText('superseded', t), 'заменена новой копией')

  // Удалённый субагент в разбивке тоже с бейджем и подсказкой.
  const parent = sessionRow({
    id: 'parent',
    subagentCount: 1,
    subagents: [{
      id: 'sub-dead',
      title: 'Задача',
      depth: 1,
      costUsd: 1,
      copies: 0,
      subagents: 0,
      deleted: true,
      deletedAt: '2026-11-22T10:00:00.000Z',
      deletedBy: 'owner',
      deleteReason: 'children',
    }],
  })
  const expanded = render(api.components.SessionRow({ row: parent, cost: 1, symbol: '$', breakdownExpanded: true, t }))
  const subBadge = withClass(expanded, 'dsh-exp-badge-deleted')[0]
  assert.ok(subBadge, 'бейдж удалённого субагента')
  assert.match(String(subBadge.props.title), /вместе с родителем/)
})

test('client.js: автор удаления — deviceId/unknown; фильтр и сортировка удалённых', async () => {
  const { test: api, t } = await loadClient()
  const device = sessionRow({
    id: 'device-dead',
    deleted: true,
    deletedAt: '2026-12-01T10:00:00.000Z',
    deletedBy: 'device-abc',
    costUsd: 2,
    archived: true,
  })
  const unknown = sessionRow({ id: 'unknown-dead', deleted: true, deletedBy: 'unknown', archived: true })
  assert.match(api.deletionHint(device, t), /device-abc/, 'deviceId показывается как есть')
  assert.doesNotMatch(api.deletionHint(device, t), /владелец/, 'deviceId не подменяется владельцем')
  assert.match(api.deletionHint(unknown, t), /неизвестно/)
  assert.equal(api.deletionOf(device).by, 'device-abc')
  assert.equal(api.deletionOf(unknown).by, 'unknown')

  // Фильтр «только удалённые» и сортировка работают с любым автором.
  const rows = [device, unknown, sessionRow({ id: 'live', costUsd: 5 })]
  const now = Date.now()
  assert.deepEqual(api.filterSessions(rows, api.DEFAULT_FILTERS, { now }).map(row => row.id), ['device-dead', 'unknown-dead', 'live'])
  assert.deepEqual(
    api.filterSessions(rows, { ...api.DEFAULT_FILTERS, onlyDeleted: true }, { now }).map(row => row.id),
    ['device-dead', 'unknown-dead'],
  )
  assert.deepEqual(api.sortRows(rows, 'cost', 'desc').map(row => row.id), ['live', 'device-dead', 'unknown-dead'])
  assert.equal(api.sortRows(rows, 'cost', 'desc').at(-1).deleted, true, 'удалённая строка не выпадает из сортировки')
})

test('client.js: итоги — «в том числе удалённые: N · сумма» и счётчик в шапке', async () => {
  const { test: api, t } = await loadClient()
  const totals = { input: 100, cacheHit: 0, output: 50, requests: 2, toolCalls: 1 }
  const tree = render(api.components.TotalCard({
    title: 'За всё время',
    totals,
    cost: 3.5,
    deleted: { count: 2, costUsd: 1.25 },
    deletedCost: 1.25,
    symbol: '$',
    t,
  }))
  const text = texts(tree).join(' ')
  assert.match(text, /в том числе удалённые: 2 · 1,25 \$/)
  const note = withClass(tree, 'dsh-exp-deleted-note')[0]
  assert.ok(note, 'строка про удалённые в карточке итогов')
  assert.match(String(note.props.title), /удалена/)

  const without = render(api.components.TotalCard({ title: 'За всё время', totals, cost: 3.5, symbol: '$', t }))
  assert.equal(texts(without).join(' ').includes('в том числе удалённые'), false)

  assert.equal(api.deletedCounterText(3, t), 'удалённых: 3')
  assert.equal(api.deletedCounterText(0, t), '')
  assert.equal(api.deletedTotalText({ count: 1 }, null, '$', t), 'в том числе удалённые: 1 · —')
  assert.match(api.CSS, /\.dsh-exp-chip\.is-deleted\{/)
  assert.match(api.CSS, /\.dsh-exp-badge-deleted\{/)
  assert.match(api.CSS, /\.dsh-exp-deleted-note\{/)
})

test('client.js: словарь удаления и фильтра заполнен', async () => {
  const { test: api } = await loadClient()
  const required = [
    'deleted', 'deletedHint', 'deletedTotal', 'deletedCount', 'onlyDeleted',
    'deletedByOwner', 'deletedBySync', 'deletedByUnknown', 'deletedAtPrefix',
    'reasonManual', 'reasonChildren', 'reasonDuplicate', 'reasonMadeLocal',
    'reasonSuperseded', 'reasonPrune', 'reasonExpired', 'reasonReplaced', 'deleteReasonUnknown',
  ]
  for (const key of required) {
    assert.equal(typeof api.DICT[key], 'string', `в словаре есть ${key}`)
    assert.ok(api.DICT[key] !== '', `${key} не пустой`)
  }
  assert.match(api.DICT.onlyDeleted, /удалённые/i)
})

test('client.js: обновление — строка карточки «Обслуживание», своей плашки нет', async () => {
  const { test: api, t } = await loadClient()
  let checks = 0
  let installs = 0
  const tree = render(api.components.MaintenanceCard({
    t,
    update: {
      status: 'ready',
      error: null,
      data: { available: true, installedVersion: '0.4.17', latestVersion: '0.4.18', behind: 3, notes: ['новый отчёт'] },
    },
    result: null,
    note: '',
    busy: false,
    onCheck: () => { checks += 1 },
    onInstall: () => { installs += 1 },
    onReload: () => {},
  }))
  assert.equal(tree.props.className, 'dsh-exp-service', 'карточка «Обслуживание»')
  assert.equal(tree.props['aria-label'], 'Обслуживание')
  assert.equal(texts(withClass(tree, 'dsh-exp-service-title')[0]).join(''), 'Обслуживание')
  assert.equal(texts(withClass(tree, 'dsh-exp-service-row-title')[0]).join(''), 'Обновления плагина')
  const desc = texts(withClass(tree, 'dsh-exp-service-row-desc')[0]).join('')
  assert.match(desc, /плагин «Расходы»: 0\.4\.17 → 0\.4\.18/)
  assert.match(desc, /позади на 3/)
  assert.match(texts(tree).join(' '), /dsh-notify/, 'подсказка про единый канал')

  const buttons = elements(tree).filter(node => node.type === 'button')
  const check = buttons.find(node => texts(node).join('') === 'Проверить обновления')
  const install = buttons.find(node => texts(node).join('') === 'Установить')
  assert.ok(check, 'кнопка «Проверить обновления» в строке')
  assert.ok(install, 'кнопка «Установить» в строке')
  check.props.onClick()
  install.props.onClick()
  assert.equal(checks, 1, 'проверка запускается из карточки')
  assert.equal(installs, 1, 'установка запускается из карточки')

  // После установки строка просит перезагрузить страницу.
  const installedTree = render(api.components.MaintenanceCard({
    t,
    update: { status: 'ready', error: null, data: { available: false, installedVersion: '0.4.17', latestVersion: '0.4.18' } },
    result: { ok: true, restartRequired: true },
    note: '',
    busy: false,
    onCheck: () => {},
    onInstall: () => {},
    onReload: () => {},
  }))
  const reload = elements(installedTree).find(node => node.type === 'button' && texts(node).join('') === 'Перезагрузить')
  assert.ok(reload, 'кнопка «Перезагрузить» после установки')
})

test('client.js: в исходнике нет собственных position:fixed и тоста обновления', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  assert.ok(!source.includes('position:fixed'), 'ни одного position:fixed')
  assert.ok(!source.includes('dsh-exp-update-toast'), 'нет собственного тоста обновления')
  assert.ok(!source.includes('UpdateOverlay'), 'нет оверлея обновления')
  assert.ok(!source.includes('shell.overlay'), 'слот оверлея не регистрируется')
})

test('client.js: push в dsh-notify — поля, dedupeKey и тишина при недоступном канале', async () => {
  const calls = []
  const { test: api } = await loadClient({
    fetch: async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: true, deduped: false, throttled: false }) }
    },
  })
  assert.equal(api.NOTIFY_PUSH_ROUTE, '/api/dsh-notify/push')

  const sent = await api.pushUpdateNotice({ available: true, installedVersion: '0.4.17', latestVersion: '0.4.18' })
  assert.equal(sent, true, 'уведомление отправлено')
  assert.equal(calls.length, 1, 'один POST')
  assert.equal(calls[0].url, '/api/dsh-notify/push')
  assert.equal(calls[0].init.method, 'POST')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.source, 'dsh-expenses')
  assert.equal(body.tone, 'info')
  assert.equal(body.dedupeKey, 'expenses-update:0.4.18')
  assert.deepEqual(body.actions, [{ type: 'reload', label: 'Перезагрузить' }])
  assert.match(body.title, /обновление/i)
  assert.match(body.message, /0\.4\.17 → 0\.4\.18|0\.4\.18/)

  // Повтор того же релиза в этой странице второй запрос не шлёт.
  await api.pushUpdateNotice({ available: true, installedVersion: '0.4.17', latestVersion: '0.4.18' })
  assert.equal(calls.length, 1, 'дедупликация по версии на странице')

  // Нет доступного обновления — запроса нет.
  assert.equal(await api.pushUpdateNotice({ available: false }), false)
  assert.equal(calls.length, 1)

  // Канал недоступен: ответ не ok — тихо, без исключения, попытка не запоминается.
  const offlineCalls = []
  const offline = await loadClient({
    fetch: async () => {
      offlineCalls.push(1)
      return { ok: false, status: 404, json: async () => ({}) }
    },
  })
  assert.equal(await offline.test.pushUpdateNotice({ available: true, latestVersion: '0.4.19' }), false)
  assert.equal(await offline.test.pushUpdateNotice({ available: true, latestVersion: '0.4.19' }), false)
  assert.equal(offlineCalls.length, 2, 'неудача не запоминается — следующий опрос повторит тихо')
  // Сеть упала — тоже тихо.
  const broken = await loadClient({
    fetch: async () => { throw new Error('ECONNREFUSED') },
  })
  assert.equal(await broken.test.pushUpdateNotice({ available: true, latestVersion: '0.4.20' }), false)
})

test('client.js: при загрузке панель не рисует свою плашку и не зовёт сеть', async () => {
  // Дефолтный fetch в песочнице падает, если его вызвали: apply прошёл без запросов.
  const { registered } = await loadClient()
  assert.equal(registered.some(entry => entry.options.name === 'shell.overlay'), false, 'слоя поверх экрана нет')
})

test('client.js: без битых символов в исходнике', async () => {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  assert.ok(!source.includes('\uFFFD'), 'нет символа замены U+FFFD')
  assert.ok(!/Р[ЃЂ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ]/.test(source), 'нет мохито-кодировки cp1251')
})
