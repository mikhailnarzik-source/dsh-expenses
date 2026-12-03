/**
 * P3-1 (O5): подсказка про пополнения в карточке «Пополнения» и кнопка
 * «Как пополнить» при известной ссылке провайдера.
 *
 * client.js исполняется в vm с поддельным React (хуки — начальные значения),
 * поэтому проверяется реальная разметка и CSS без браузера.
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

/** Загрузить client.js как браузерный модуль; словари и CSS доступны через __test. */
async function loadClient() {
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const storage = new Map()
  const locales = []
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
    fetch: async () => {
      throw new Error('fetch не должен вызываться при рендере')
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
      register(namespace, language, dictionary) {
        locales.push({ namespace, language, dictionary })
      },
      bind() {
        return key => key
      },
    },
    slots: {
      inject(_name, callback) {
        try {
          return callback()
        } catch {
          return undefined
        }
      },
      register() {
        return () => {}
      },
    },
  })
  const t = key => module.__test.DICT[key] ?? key
  return { test: module.__test, locales, t }
}

/** Две записи истории пополнений: список и футер отрисуются как в живом UI. */
function topUpEntries() {
  const now = Date.now()
  return [
    { at: now, currency: 'USD', amount: 10 },
    { at: now - 1000, currency: 'USD', amount: 5 },
  ]
}

/** Баланс с подключённой ссылкой пополнения — как отдаёт Host. */
const BALANCE_WITH_LINK = {
  status: 'ready',
  updatedAt: 0,
  data: {
    status: 'ready',
    wallets: [{ currency: 'USD', balance: '12.5' }],
    bonusWallets: [],
    links: { topUpUrl: 'https://platform.deepseek.com/top_up' },
  },
}

test('client: тексты подсказки и кнопки есть в словаре обеих локалей и не пустые', async () => {
  const { test: api, locales } = await loadClient()
  const hint = api.DICT.topUpsFlowHint
  const action = api.DICT.topUpHowTo

  assert.equal(typeof hint, 'string')
  assert.ok(hint !== '', 'подсказка не пустая')
  assert.match(hint, /Пополнения фиксируются по росту баланса/)
  assert.match(hint, /только цифры и точка/)
  assert.match(hint, /запятая и кириллица не поддерживаются/)
  assert.equal(action, 'Как пополнить')

  // Существующие ключи карточки не тронуты.
  assert.equal(typeof api.DICT.topUpsHint, 'string')
  assert.ok(api.DICT.topUpsHint !== '')
  assert.ok(api.DICT.topUpsTotal !== '')
  assert.ok(api.DICT.topUpsEmpty !== '')

  // DICT регистрируется и для ru, и для en: панель намеренно остаётся русской,
  // поэтому новые ключи резолвятся в обеих локалях (известное ограничение плагина).
  const ru = locales => locales.filter(entry => entry.language === 'ru')
  const en = locales => locales.filter(entry => entry.language === 'en')
  assert.equal(ru(locales).length, 1)
  assert.equal(en(locales).length, 1)
  for (const entry of [ru(locales)[0], en(locales)[0]]) {
    assert.equal(entry.dictionary.topUpsFlowHint, hint)
    assert.equal(entry.dictionary.topUpHowTo, action)
  }
})

test('client: подсказка видна в карточке пополнений и оформлена как hint', async () => {
  const { test: api, t } = await loadClient()
  const entries = topUpEntries()

  for (const embedded of [false, true]) {
    const tree = render(api.components.TopUps({ entries, t, embedded }))
    const hints = withClass(tree, 'dsh-exp-topups-flow-hint')
    assert.equal(hints.length, 1, `подсказка есть (embedded=${embedded})`)
    const hint = hints[0]
    assert.equal(hint.type, 'p')
    assert.match(texts(hint).join(''), /только цифры и точка/)
    assert.match(hint.props.className, /dsh-exp-card-note/, 'оформлена общей заметкой, а не заголовком')
    assert.equal(elements(hint.props.children).length, 0, 'внутри подсказки нет жирных/акцентных элементов')
  }

  // Подсказка стоит в карточке, а не отдельным блоком страницы.
  const card = render(api.components.TopUps({ entries, t }))
  assert.equal(card.type, 'section')
  assert.match(card.props.className, /dsh-exp-topups/)
  assert.ok(withClass(card, 'dsh-exp-topups-flow').length === 1)

  // Подсказка видна на странице: архив пополнений лежит в «Дополнительно».
  const page = render(api.components.ExpensesPage({}))
  const more = withClass(page, 'dsh-exp-acc').find(acc => texts(acc).join(' ').includes('Дополнительно'))
  assert.ok(more, 'аккордеон «Дополнительно» на странице')
  assert.match(texts(more).join(' '), /Пополнения фиксируются по росту баланса/)
  assert.equal(withClass(more, 'dsh-exp-topups-flow-hint').length, 1)
  // В карточке «Баланс» архива больше нет — она показывает только суммы и «Пополнить».
  const balanceCard = render(api.components.BalanceCard({
    balance: BALANCE_WITH_LINK,
    topUps: entries,
    todayCost: null,
    weekCost: null,
    averageCost: null,
    rateText: 'Курс недоступен',
    symbol: '$',
    t,
  }))
  assert.equal(withClass(balanceCard, 'dsh-exp-topups-flow-hint').length, 0, 'история и её подсказка — в «Дополнительно»')
  assert.doesNotMatch(texts(balanceCard).join(' '), /Пополнения фиксируются по росту баланса/)
})

test('client: «Как пополнить» — кнопка 32/10 при наличии URL и безопасный target', async () => {
  const { test: api, t } = await loadClient()
  const entries = topUpEntries()

  for (const embedded of [false, true]) {
    const tree = render(api.components.TopUps({
      entries,
      t,
      embedded,
      topUpUrl: 'https://platform.deepseek.com/top_up',
    }))
    const links = elements(tree).filter(node => node.type === 'a' && texts(node).join('').includes('Как пополнить'))
    assert.equal(links.length, 1, `ссылка рендерится (embedded=${embedded})`)
    const link = links[0]
    assert.equal(link.props.href, 'https://platform.deepseek.com/top_up')
    assert.equal(link.props.target, '_blank', 'открывается в новой вкладке')
    assert.match(String(link.props.rel), /noreferrer/)
    assert.match(String(link.props.rel), /noopener/)
    assert.match(link.props.className, /dsh-exp-button/)
    assert.match(link.props.className, /dsh-exp-button-small/, 'маленькая кнопка 32 px')
    assert.match(link.props.className, /dsh-exp-button-secondary/, 'secondary, не primary в карточке')
  }
})

test('client: без ссылки провайдера кнопки «Как пополнить» нет, а подсказка остаётся', async () => {
  const { test: api, t } = await loadClient()
  const entries = topUpEntries()

  for (const topUpUrl of [undefined, null, '', 42]) {
    const tree = render(api.components.TopUps({ entries, t, topUpUrl }))
    assert.equal(
      elements(tree).filter(node => node.type === 'a' && texts(node).join('').includes('Как пополнить')).length,
      0,
      `нет ссылки при topUpUrl=${String(topUpUrl)}`,
    )
    assert.equal(withClass(tree, 'dsh-exp-topups-flow-hint').length, 1, 'подсказка на месте')
  }

  // Страница без подключённого аккаунта: подсказка в «Дополнительно» есть, ссылки нет.
  const page = render(api.components.ExpensesPage({}))
  const more = withClass(page, 'dsh-exp-acc').find(acc => texts(acc).join(' ').includes('Дополнительно'))
  assert.ok(more, 'аккордеон «Дополнительно»')
  assert.equal(withClass(more, 'dsh-exp-topups-flow-hint').length, 1)
  assert.equal(
    elements(page).filter(node => node.type === 'a' && texts(node).join('').includes('Как пополнить')).length,
    0,
  )
})

test('client: CSS подсказки и кнопки — 32/10, перенос строк и tertiary-цвет', async () => {
  const { test: api } = await loadClient()

  // Кнопка «Как пополнить» использует общую систему: 36/32 px и radius 10.
  assert.match(api.CSS, /\.dsh-exp-button-small\{height:32px/)
  assert.match(api.CSS, /\.dsh-exp-button\{[^}]*border-radius:10px/)
  // Подсказка — мелкая tertiary-заметка без жирности.
  assert.match(api.CSS, /\.dsh-exp-topups-flow-hint\{[^}]*color:var\(--dsw-alias-label-tertiary\)/)
  assert.match(api.CSS, /\.dsh-exp-topups-flow-hint\{[^}]*font-size:12px/)
  assert.match(api.CSS, /\.dsh-exp-topups-flow-hint\{[^}]*font-weight:400/)
  assert.doesNotMatch(api.CSS, /\.dsh-exp-topups-flow-hint\{[^}]*font-weight:600/)
  // Узкий экран: контейнер переносит строки и не распирает колонку.
  assert.match(api.CSS, /\.dsh-exp-topups-flow\{[^}]*flex-wrap:wrap/)
  assert.match(api.CSS, /\.dsh-exp-topups-flow\{[^}]*min-width:0/)
  // Встроенный режим скрывает старую справочную строку, но не новую подсказку.
  assert.match(api.CSS, /\.dsh-exp-topups-embedded \.dsh-exp-topups-hint\{display:none\}/)
  assert.doesNotMatch(api.CSS, /\.dsh-exp-topups-embedded \.dsh-exp-topups-flow/)
})
