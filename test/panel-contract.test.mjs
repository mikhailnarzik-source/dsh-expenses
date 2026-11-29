/**
 * Контракт левой панели dsh-expenses: main-страница регистрируется всегда,
 * строка `sidebar.panellist` — только пока панель закреплена в dsh-polish.
 * Состояние: localStorage `dsh-polish:panel-visibility` + событие
 * `dsh-polish:panels-changed`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const KEY = 'dsh-polish:panel-visibility'
const EVENT = 'dsh-polish:panels-changed'

let loaded
const storage = new Map()
const listeners = new Map()
const localStorageStub = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
}
globalThis.localStorage = localStorageStub
globalThis.window = {
  __ModuleLoader__: { load: (entry) => { loaded = entry } },
  localStorage: localStorageStub,
  addEventListener: (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  },
  removeEventListener: (type, fn) => { listeners.get(type)?.delete(fn) },
}
globalThis.document = { head: { appendChild() {} }, body: {}, createElement: () => ({ remove() {} }) }
globalThis.fetch = async () => ({ ok: false, json: async () => ({}), text: async () => '{}' })

// eslint-disable-next-line no-new-func
new Function(SOURCE)()

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useReducer: (reducer, initial) => [initial, () => {}],
}

/** Один apply: свежий массив регистраций. */
function boot() {
  const slots = []
  const exported = loaded.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: (node) => node }
    throw new Error(`неожиданный require: ${id}`)
  })
  exported.apply({
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    locale: {
      bind: () => (key) => key,
      register: () => {},
    },
    slots: {
      inject: (_name, callback) => callback(),
      register: (options, component) => {
        const entry = { options, component }
        slots.push(entry)
        return () => {
          const index = slots.indexOf(entry)
          if (index >= 0) slots.splice(index, 1)
        }
      },
    },
  })
  return { slots }
}

const names = (slots) => slots.map((entry) => entry.options.name)
const row = (slots) => slots.find((entry) => entry.options.name === 'sidebar.panellist')
const fire = () => {
  for (const fn of [...(listeners.get(EVENT) ?? [])]) fn({ type: EVENT })
}

test('main регистрируется всегда, строка по умолчанию — закреплена', () => {
  storage.clear()
  const { slots } = boot()
  const main = slots.find((entry) => entry.options.name === 'main')
  assert.equal(main.options.key, 'plugin-expenses', 'канонический ключ main-панели')
  assert.ok(row(slots), 'по умолчанию строка есть')
  assert.equal(row(slots).options.id, 'plugin-expenses', 'id строки по конвенции plugin-<id>')
  assert.ok(names(slots).includes('plugins.detail.section'), 'карточка на странице «Плагины»')
})

test('выключенная панель: строка снята; событие возвращает и снимает её', () => {
  storage.clear()
  storage.set(KEY, JSON.stringify({ visible: ['calendar'], pinned: ['calendar'], known: ['expenses', 'calendar'] }))
  const { slots } = boot()
  assert.ok(!names(slots).includes('sidebar.panellist'), 'выключенная панель строки не имеет')
  assert.ok(slots.some((entry) => entry.options.name === 'main'), 'страница панели остаётся')

  storage.set(KEY, JSON.stringify({ visible: ['expenses'], pinned: ['expenses'], known: ['expenses'] }))
  fire()
  assert.ok(row(slots), 'после закрепления строка вернулась')

  storage.set(KEY, JSON.stringify({ visible: [], pinned: [], known: ['expenses'] }))
  fire()
  assert.ok(!names(slots).includes('sidebar.panellist'), 'после открепления строка снята')
})
