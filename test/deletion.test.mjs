/**
 * Задача 48: удаление сессии не стирает запись расходов.
 *
 * Проверяем:
 * 1) чистые функции `lib/deletion.mjs` — пометка, идемпотентность, неизвестный
 *    id, сохранение суммы/названия, чистка архива не выбрасывает удалённые;
 * 2) маршрут `POST /api/dsh-expenses/session-deleted` (лимит 500, тело, ответ
 *    `{ok, marked, missing}`, запись на диск);
 * 3) обзор без dsh-sessions/настроек: строка «удалена» остаётся с суммой;
 * 4) объявление `dsh.profile.files` и слияние newest-wins из профильного слоя
 *    dsh-sessions (если соседний репозиторий доступен): флаг `deleted` приезжает,
 *    сумма берётся у более новой записи.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DELETED_BY_UNKNOWN,
  MAX_DELETED_IDS,
  createMissingDeletedRecords,
  isDeletedRecord,
  markDeletedRecords,
  normalizeDeletedAt,
  normalizeDeletedBy,
  normalizeDeletedIds,
  pruneArchiveSessions,
} from '../lib/deletion.mjs'
import { SESSION_DELETED_PATH, apply, readOverview } from '../index.js'
import { deletionOfRecord } from '../lib/aggregate.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DAY = 24 * 60 * 60 * 1000

/** Запись архива в том виде, в каком её пишет readOverview. */
function record(id, overrides = {}) {
  return {
    id,
    title: `Сессия ${id}`,
    titleSource: 'session/title',
    createdAt: 1_795_000_000_000,
    updatedAt: 1_795_000_000_000,
    input: 1000,
    cacheHit: 0,
    output: 500,
    requests: 3,
    toolCalls: 2,
    costUsd: 1.5,
    todayInput: 0,
    todayCacheHit: 0,
    todayOutput: 0,
    todayRequests: 0,
    todayToolCalls: 0,
    todayCostUsd: 0,
    models: ['deepseek-flash'],
    subagent: false,
    error: false,
    local: false,
    ...overrides,
  }
}

/** Временный DSH_HOME на время теста. */
async function withHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-expenses-deleted-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

/** Записать архив истории. */
async function writeArchive(home, sessions) {
  await mkdir(join(home, 'dsh-expenses'), { recursive: true })
  const file = join(home, 'dsh-expenses', 'sessions.json')
  await writeFile(file, JSON.stringify({ version: 1, sessions }), 'utf8')
  return file
}

/** Поднять host-плагин с фейковым Fetch-мостом; вернуть маршруты и очистку. */
function bootRoutes() {
  const routes = new Map()
  const cleanups = []
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => {
          routes.set(spec.path, spec)
          return () => routes.delete(spec.path)
        },
      },
    },
    effect: (callback) => {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get: () => undefined,
  }
  apply(ctx)
  return {
    routes,
    close: () => {
      for (const dispose of cleanups.splice(0)) dispose()
    },
  }
}

/** Вызвать маршрут с JSON-телом; вернуть статус и разобранный ответ. */
async function callRoute(route, payload) {
  const request = {
    url: `http://127.0.0.1${SESSION_DELETED_PATH}`,
    method: 'POST',
    json: async () => {
      if (payload instanceof Error) throw payload
      return payload
    },
  }
  const response = await route.fetch(request)
  return { status: response.status, body: await response.json() }
}

/** Пустой sessionQuery: живых сессий нет, читается только архив. */
const sessionQuery = {
  async listSessions() { return [] },
  async readTitleSnapshots() { return [] },
  async readSession() { return { events: [], inheritedEventCount: 0 } },
}

/** Прочитать обзор без настроек и без dsh-sessions. */
async function overviewOfArchive() {
  return readOverview({ sessionQuery }, { pricing: [], cache: new Map() })
}

test('модель: normalizeDeletedAt/By/Ids — ISO, deviceId, unknown, лимит 500', () => {
  const now = Date.parse('2026-12-07T12:00:00.000Z')
  assert.equal(normalizeDeletedAt('2026-11-20T05:47:05.197Z', now), '2026-11-20T05:47:05.197Z')
  assert.equal(normalizeDeletedAt(Date.parse('2026-11-21T10:00:00.000Z'), now), '2026-11-21T10:00:00.000Z')
  assert.equal(normalizeDeletedAt('битая дата', now), '2026-12-07T12:00:00.000Z')
  assert.equal(normalizeDeletedAt(undefined, now), '2026-12-07T12:00:00.000Z')
  assert.equal(normalizeDeletedAt('', now), '2026-12-07T12:00:00.000Z')

  assert.equal(normalizeDeletedBy('device-abc'), 'device-abc')
  assert.equal(normalizeDeletedBy(' owner '), 'owner')
  assert.equal(normalizeDeletedBy('   '), DELETED_BY_UNKNOWN)
  assert.equal(normalizeDeletedBy(null), DELETED_BY_UNKNOWN)

  assert.deepEqual(normalizeDeletedIds(['a', 'b']), { ids: ['a', 'b'], error: '' })
  assert.deepEqual(normalizeDeletedIds(['a', 'a', ' ', 42, null, 'b']), { ids: ['a', 'b'], error: '' })
  assert.equal(normalizeDeletedIds(undefined).error, 'ids must be an array')
  assert.equal(normalizeDeletedIds('a').error, 'ids must be an array')
  const many = Array.from({ length: MAX_DELETED_IDS + 1 }, (_, index) => `id-${index}`)
  assert.match(normalizeDeletedIds(many).error, /500/)
  assert.equal(normalizeDeletedIds(many.slice(0, MAX_DELETED_IDS)).error, '')
})

test('пометка: запись остаётся, сумма и название целы, повтор идемпотентен', () => {
  const at = '2026-12-07T09:00:00.000Z'
  const store = {
    version: 1,
    sessions: {
      'session-dead': record('session-dead', { costUsd: 4.25, title: 'Удалённая' }),
      'session-live': record('session-live'),
    },
  }
  const first = markDeletedRecords(store, ['session-dead'], { deletedAt: at, deletedBy: 'device-a' })
  assert.deepEqual(first, { marked: ['session-dead'], missing: [], changed: 1 })
  const dead = store.sessions['session-dead']
  assert.equal(dead.deleted, true)
  assert.equal(dead.deletedAt, at)
  assert.equal(dead.deletedBy, 'device-a')
  assert.equal(dead.costUsd, 4.25, 'сумма сохраняется')
  assert.equal(dead.title, 'Удалённая', 'название сохраняется')
  assert.equal(dead.requests, 3, 'прочие поля не теряются')
  assert.equal(isDeletedRecord(dead), true)

  const before = JSON.stringify(store.sessions['session-dead'])
  const again = markDeletedRecords(store, ['session-dead'], {
    deletedAt: '2027-01-01T00:00:00.000Z',
    deletedBy: 'device-b',
  })
  assert.deepEqual(again, { marked: ['session-dead'], missing: [], changed: 0 })
  assert.equal(JSON.stringify(store.sessions['session-dead']), before, 'повтор не меняет ни дату, ни сумму, ни автора')
  assert.equal(store.sessions['session-live'].deleted, undefined, 'живая запись не тронута')
})

test('пометка: неизвестный id в missing, старая метка без автора дополняется', () => {
  const store = {
    sessions: {
      legacy: record('legacy', { deleted: true, deletedAt: '2026-11-01T00:00:00.000Z', costUsd: 2 }),
    },
  }
  const result = markDeletedRecords(store, ['legacy', 'no-such'], {
    deletedAt: '2026-12-07T09:00:00.000Z',
    deletedBy: 'device-a',
  })
  assert.deepEqual(result.marked, ['legacy'])
  assert.deepEqual(result.missing, ['no-such'])
  assert.equal(store.sessions['no-such'], undefined, 'неизвестная запись не создаётся')
  const legacy = store.sessions.legacy
  assert.equal(legacy.deletedAt, '2026-11-01T00:00:00.000Z', 'старая дата не перезаписывается')
  assert.equal(legacy.deletedBy, 'device-a', 'недостающий автор дополняется')
  assert.equal(legacy.costUsd, 2)
})

test('пометка: id с префиксом session- находит запись без префикса и наоборот', () => {
  const store = { sessions: { 'a-b-c': record('a-b-c'), 'session-d-e-f': record('session-d-e-f') } }
  const result = markDeletedRecords(store, ['session-a-b-c', 'd-e-f'], { deletedBy: 'device-a' })
  assert.deepEqual(result, { marked: ['session-a-b-c', 'd-e-f'], missing: [], changed: 2 })
  assert.equal(store.sessions['a-b-c'].deleted, true)
  assert.equal(store.sessions['session-d-e-f'].deleted, true)
})

test('чистка архива: при лимите уходят старые живые, удалённые остаются', () => {
  const sessions = {}
  for (let index = 0; index < 5; index += 1) {
    sessions[`live-${index}`] = record(`live-${index}`, { updatedAt: 1000 + index })
  }
  sessions['dead-old'] = record('dead-old', { updatedAt: 1, deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' })
  sessions['dead-new'] = record('dead-new', { updatedAt: 2, deleted: true, deletedAt: '2026-06-01T00:00:00.000Z' })
  const store = { version: 1, sessions }
  const removed = pruneArchiveSessions(store, 4)
  assert.deepEqual(removed.sort(), ['live-0', 'live-1', 'live-2'], 'сначала уходят самые старые живые')
  assert.ok(store.sessions['dead-old'], 'удалённая запись не выбрасывается чисткой')
  assert.ok(store.sessions['dead-new'])
  assert.equal(Object.keys(store.sessions).length, 4)

  // Удалённых больше лимита — превышение допускается, истории не теряем.
  const onlyDeleted = {
    sessions: {
      'd-1': record('d-1', { deleted: true }),
      'd-2': record('d-2', { deleted: true }),
      'd-3': record('d-3', { deleted: true }),
    },
  }
  assert.deepEqual(pruneArchiveSessions(onlyDeleted, 1), [])
  assert.equal(Object.keys(onlyDeleted.sessions).length, 3)
})

test('host: маршрут session-deleted помечает запись, неизвестные — в missing', async () => {
  await withHome(async (home) => {
    const file = await writeArchive(home, {
      'session-dead': record('session-dead', { costUsd: 3.75, title: 'Удалённая сессия' }),
      'session-live': record('session-live', { costUsd: 1 }),
    })
    const { routes, close } = bootRoutes()
    try {
      const route = routes.get(SESSION_DELETED_PATH)
      assert.ok(route, 'маршрут зарегистрирован')
      assert.deepEqual(route.methods, ['POST'])

      const answer = await callRoute(route, {
        ids: ['session-dead', 'unknown-id'],
        deletedAt: '2026-12-07T09:30:00.000Z',
        deletedBy: 'device-abc',
      })
      assert.equal(answer.status, 200)
      assert.deepEqual(answer.body, { ok: true, marked: ['session-dead'], created: ['unknown-id'], missing: [] })

      const saved = JSON.parse(await readFile(file, 'utf8'))
      const dead = saved.sessions['session-dead']
      assert.equal(dead.deleted, true)
      assert.equal(dead.deletedAt, '2026-12-07T09:30:00.000Z')
      assert.equal(dead.deletedBy, 'device-abc')
      assert.equal(dead.costUsd, 3.75, 'сумма не изменилась')
      assert.equal(dead.title, 'Удалённая сессия', 'название не изменилось')
      assert.equal(saved.sessions['session-live'].deleted, undefined)
      assert.equal(saved.sessions['unknown-id'].deleted, true, 'неизвестная запись создана как удалённая');
      assert.equal(saved.sessions['unknown-id'].costUsd, 0, 'нулевая стоимость без выдуманных трат')

      // Повтор с другими датой/автором ничего не переписывает.
      const again = await callRoute(route, {
        ids: ['session-dead'],
        deletedAt: '2027-02-02T00:00:00.000Z',
        deletedBy: 'device-other',
      })
      assert.deepEqual(again.body, { ok: true, marked: ['session-dead'], created: [], missing: [] })
      const afterRepeat = JSON.parse(await readFile(file, 'utf8'))
      assert.deepEqual(afterRepeat.sessions['session-dead'], dead, 'идемпотентность: повтор не меняет запись')
    } finally {
      close()
    }
  })
})

test('host: два одновременных события не затирают метки друг друга', async () => {
  await withHome(async (home) => {
    const file = await writeArchive(home, {
      'session-a': record('session-a'),
      'session-b': record('session-b'),
    })
    const { routes, close } = bootRoutes()
    try {
      const route = routes.get(SESSION_DELETED_PATH)
      const [first, second] = await Promise.all([
        callRoute(route, { ids: ['session-a'], deletedBy: 'device-1' }),
        callRoute(route, { ids: ['session-b'], deletedBy: 'device-2' }),
      ])
      assert.equal(first.status, 200)
      assert.equal(second.status, 200)
      assert.deepEqual(first.body, { ok: true, marked: ['session-a'], created: [], missing: [] })
      assert.deepEqual(second.body, { ok: true, marked: ['session-b'], created: [], missing: [] })
      const saved = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(saved.sessions['session-a'].deleted, true, 'метка первого события сохранена')
      assert.equal(saved.sessions['session-b'].deleted, true, 'метка второго события сохранена')
      assert.equal(saved.sessions['session-a'].deletedBy, 'device-1')
      assert.equal(saved.sessions['session-b'].deletedBy, 'device-2')
    } finally {
      close()
    }
  })
})

test('host: маршрут session-deleted — лимит 500 и понятные ошибки тела', async () => {
  await withHome(async (home) => {
    await writeArchive(home, { 'session-a': record('session-a') })
    const { routes, close } = bootRoutes()
    try {
      const route = routes.get(SESSION_DELETED_PATH)
      const tooMany = await callRoute(route, { ids: Array.from({ length: MAX_DELETED_IDS + 1 }, (_, index) => `id-${index}`) })
      assert.equal(tooMany.status, 400)
      assert.match(tooMany.body.error, /500/)

      const notArray = await callRoute(route, { ids: 'session-a' })
      assert.equal(notArray.status, 400)

      const notObject = await callRoute(route, ['session-a'])
      assert.equal(notObject.status, 400)

      const badJson = await callRoute(route, new Error('bad json'))
      assert.equal(badJson.status, 400)
      assert.match(badJson.body.error, /JSON/)

      const empty = await callRoute(route, { ids: [] })
      assert.deepEqual(empty.body, { ok: true, marked: [], created: [], missing: [] })
    } finally {
      close()
    }
  })
})

test('обзор без dsh-sessions и настроек: запись «удалена» с суммой в итогах', async () => {
  await withHome(async (home) => {
    const at = '2026-12-07T09:45:00.000Z'
    const file = await writeArchive(home, {
      'session-dead': record('session-dead', {
        title: 'Удалённая',
        costUsd: 4,
        deleted: true,
        deletedAt: at,
        deletedBy: 'device-abc',
        archived: true,
      }),
      'session-live': record('session-live', { title: 'Живая', costUsd: 2 }),
    })
    // Никаких dsh-sync/tombstones/settings — плагин работает сам по себе.
    const overview = await overviewOfArchive()
    const rows = new Map(overview.sessions.map(session => [session.id, session]))
    assert.equal(rows.size, 2, 'обе записи в истории')
    const dead = rows.get('session-dead')
    assert.equal(dead.deleted, true)
    assert.equal(dead.deletedAt, at)
    assert.equal(dead.deletedBy, 'device-abc')
    assert.equal(dead.costUsd, 4, 'стоимость удалённой в строке')
    assert.deepEqual(overview.totals.deleted, { count: 1, costUsd: 4 })
    assert.equal(overview.totals.all.costUsd, 6, 'удалённая входит в общие итоги')
    assert.equal(overview.diagnostics.deleted, 1)
    // Архив после обзора сохранил и автора, и сумму.
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.sessions['session-dead'].deletedBy, 'device-abc')
    assert.equal(saved.sessions['session-dead'].costUsd, 4)
    assert.equal(saved.sessions['session-dead'].deleted, true)
  })
})

test('агрегация: deletedBy из маршрута (deviceId/unknown) не подменяется владельцем', () => {
  assert.equal(deletionOfRecord({ deleted: true, deletedBy: 'device-abc' }, null).deletedBy, 'device-abc')
  assert.equal(deletionOfRecord({ deleted: true }, null).deletedBy, 'owner', 'старая запись без автора — как раньше')
  assert.equal(deletionOfRecord(null, { deleted: true, deletedBy: 'unknown' }).deletedBy, 'unknown')
})

test('профиль: sessions.json объявлен как byId по id с лимитом 500', async () => {
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const files = manifest?.dsh?.profile?.files
  assert.ok(Array.isArray(files), 'dsh.profile.files есть')
  const entry = files.find(item => item.path === 'dsh-expenses/sessions.json')
  assert.ok(entry, 'история расходов объявлена')
  assert.equal(entry.merge, 'byId')
  assert.equal(entry.key, 'id')
  assert.equal(entry.limit, 500)
})

// Профильное слияние живёт в dsh-sessions; здесь проверяем её контракт, если
// соседний репозиторий доступен (в CI пакета его нет — тест пропускается).
let mergeDeclaredFile = null
try {
  ;({ mergeDeclaredFile } = await import('../../dsh-sessions-plugin/lib/profile.mjs'))
} catch {
  mergeDeclaredFile = null
}

test('sync двух устройств: deleted-флаг приезжает, newest-wins сохраняет сумму', {
  skip: mergeDeclaredFile === null ? 'соседний dsh-sessions-plugin недоступен (CI пакета)' : false,
}, async () => {
  // Спецификация слияния берётся из настоящего объявления package.json.
  const manifest = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const spec = manifest.dsh.profile.files.find(item => item.path === 'dsh-expenses/sessions.json')
  assert.ok(spec, 'объявление истории расходов на месте')
  const at = '2026-12-07T10:00:00.000Z'
  // Устройство A: запись без метки; устройство B: та же запись новее и удалена.
  const deviceA = { version: 1, sessions: { 'session-a': { id: 'session-a', updatedAt: 1000, costUsd: 1 } } }
  const deviceB = {
    version: 1,
    sessions: { 'session-a': { id: 'session-a', updatedAt: 2000, costUsd: 2, deleted: true, deletedAt: at, deletedBy: 'device-b' } },
  }
  const pulled = mergeDeclaredFile(deviceA, deviceB, spec, 'right')
  const merged = pulled.sessions['session-a']
  assert.equal(merged.deleted, true, 'флаг удаления приехал')
  assert.equal(merged.deletedAt, at)
  assert.equal(merged.deletedBy, 'device-b')
  assert.equal(merged.costUsd, 2, 'сумма от более новой записи')
  assert.equal(deviceA.sessions['session-a'].deleted, undefined, 'исходное состояние не мутируется')

  // Обратный обмен: локальная удалённая запись уезжает в зеркало и не теряет флаг
  // даже если удалённая копия в зеркале старше.
  const mirror = { version: 1, sessions: { 'session-a': { id: 'session-a', updatedAt: 500, costUsd: 1 } } }
  const pushed = mergeDeclaredFile(mirror, {
    version: 1,
    sessions: { 'session-a': { id: 'session-a', updatedAt: 1000, costUsd: 1, deleted: true, deletedAt: at, deletedBy: 'device-a' } },
  }, spec, 'left')
  assert.equal(pushed.sessions['session-a'].deleted, true)
  assert.equal(pushed.sessions['session-a'].deletedBy, 'device-a')
  assert.equal(pushed.sessions['session-a'].costUsd, 1, 'сумма не изменилась')
})

test('удалённая сессия без записи расходов создаётся в истории с нулями', () => {
  const store = { sessions: {} }
  const result = createMissingDeletedRecords(store, ['raw-id-1234'], {
    deletedAt: '2026-12-08T12:00:00.000Z',
    deletedBy: 'device-home',
    titles: { 'raw-id-1234': 'Старая сессия' },
  })
  assert.deepEqual(result.created, ['raw-id-1234'])
  const record = store.sessions['raw-id-1234']
  assert.equal(record.deleted, true)
  assert.equal(record.title, 'Старая сессия')
  assert.equal(record.costUsd, 0)
  assert.equal(record.deletedAt, '2026-12-08T12:00:00.000Z')
  assert.equal(record.deletedBy, 'device-home')
  // Повтор не создаёт дубль.
  assert.deepEqual(createMissingDeletedRecords(store, ['raw-id-1234']).created, [])
})

// `DAY` нужен, чтобы тест не считался пустым при будущем сокращении: граница
// «сегодня» в обзоре не зависит от удаления, но фиксируем факт явно.
test('удаление не сдвигает даты записи', () => {
  const store = { sessions: { s: record('s', { updatedAt: 1_795_000_000_000 }) } }
  markDeletedRecords(store, ['s'], { now: 1_795_000_000_000 + DAY })
  assert.equal(store.sessions.s.updatedAt, 1_795_000_000_000, 'updatedAt не подменяется временем удаления')
  assert.equal(store.sessions.s.createdAt, 1_795_000_000_000)
})
