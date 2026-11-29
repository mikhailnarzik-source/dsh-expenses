/**
 * Миграция «made-local без deleted» в истории расходов.
 *
 * Скрипт живёт в `.tools/fix-expenses-made-local-2026-11-29.mjs` (не входит
 * в пакет плагина), поэтому импортируется по относительному пути. Проверяем:
 * снятие `deleted*` только у made-local, сохранение ручного удаления, неизменность
 * суммы и количества, идемпотентность и бэкап при `--apply`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DELETED_FIELDS,
  applyMadeLocalMigration,
  backupPathFor,
  normalizeId,
  planMadeLocalMigration,
  totalsOf,
  tombstoneIndex,
} from '../../../.tools/fix-expenses-made-local-2026-11-29.mjs'

const SCRIPT = fileURLToPath(new URL('../../../.tools/fix-expenses-made-local-2026-11-29.mjs', import.meta.url))

function record(id, overrides = {}) {
  return {
    id,
    title: `Сессия ${id}`,
    createdAt: 1_795_000_000_000,
    updatedAt: 1_795_000_000_000,
    requests: 1,
    costUsd: 0.5,
    ...overrides,
  }
}

/** Данные как в реальном архиве: ключи без префикса, метки — с `session-`. */
function fixture() {
  const sessions = {
    // Сделано локальной, но старый код поставил deleted* → очистить.
    '11111111-1111-4111-8111-111111111111': record('11111111-1111-4111-8111-111111111111', {
      local: true, deleted: true, deletedAt: '2026-11-25T19:59:34.634Z', deletedBy: 'owner', deleteReason: 'made-local',
    }),
    // Метка made-local без local → очистить deleted* и добавить local.
    '22222222-2222-4222-8222-222222222222': record('22222222-2222-4222-8222-222222222222', {
      deleted: true, deletedAt: '2026-11-25T07:39:26.823Z', deletedBy: 'owner', deleteReason: 'made-local',
    }),
    // Сделано локальной, но удалена вручную: deleted остаётся, local тоже.
    '33333333-3333-4333-8333-333333333333': record('33333333-3333-4333-8333-333333333333', {
      local: true, deleted: true, deletedAt: '2026-11-29T16:17:49.495Z', deletedBy: 'owner', deleteReason: 'manual',
    }),
    // Настоящее удаление (manual) — не трогаем.
    '44444444-4444-4444-8444-444444444444': record('44444444-4444-4444-8444-444444444444', {
      deleted: true, deletedAt: '2026-11-20T05:47:05.197Z', deletedBy: 'owner', deleteReason: 'manual',
    }),
    // Локальная без удаления — не трогаем.
    '55555555-5555-4555-8555-555555555555': record('55555555-5555-4555-8555-555555555555', { local: true }),
    // Удаление по другой причине (children) — не трогаем.
    '66666666-6666-4666-8666-666666666666': record('66666666-6666-4666-8666-666666666666', {
      deleted: true, deletedBy: 'sync', deleteReason: 'children',
    }),
  }
  const tombstones = {
    sessions: {
      'session-11111111-1111-4111-8111-111111111111': { at: '2026-11-25T19:59:34.634Z', reason: 'made-local', by: 'owner' },
      'session-22222222-2222-4222-8222-222222222222': { at: '2026-11-25T07:39:26.823Z', reason: 'made-local', by: 'owner' },
      'session-33333333-3333-4333-8333-333333333333': { at: '2026-11-25T19:22:51.375Z', reason: 'made-local', by: 'owner' },
      'session-44444444-4444-4444-8444-444444444444': { at: '2026-11-20T05:47:05.197Z', reason: 'manual', by: 'owner' },
      'session-66666666-6666-4666-8666-666666666666': { at: '2026-11-21T10:00:00.000Z', reason: 'children', by: 'sync' },
    },
  }
  return { store: { version: 1, sessions }, tombstones }
}

test('миграция: снимает deleted* только у made-local, сумму и количество не меняет', () => {
  const { store, tombstones } = fixture()
  const plan = planMadeLocalMigration(store, tombstones)
  assert.deepEqual(plan.changes.map(change => change.id).sort(), [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
  ])
  assert.deepEqual(plan.kept.map(item => item.id), ['33333333-3333-4333-8333-333333333333'])
  assert.equal(plan.changes[0].fields.includes('deleted'), true)
  assert.equal(plan.kept[0].deleteReason, 'manual', 'ручная причина названа в отчёте')
  assert.equal(plan.costPreserved, true)
  assert.deepEqual(plan.before, plan.after, 'количество, сумма и записи без цены совпадают')

  const cleared = plan.nextSessions['11111111-1111-4111-8111-111111111111']
  for (const field of DELETED_FIELDS) assert.equal(field in cleared, false, `поле ${field} снято`)
  assert.equal(cleared.local, true)
  const clearedNoLocal = plan.nextSessions['22222222-2222-4222-8222-222222222222']
  for (const field of DELETED_FIELDS) assert.equal(field in clearedNoLocal, false)
  assert.equal(clearedNoLocal.local, true, 'local проставлен, даже если его не было')

  const manuallyDeleted = plan.nextSessions['33333333-3333-4333-8333-333333333333']
  assert.equal(manuallyDeleted.deleted, true, 'ручное удаление сохранено')
  assert.equal(manuallyDeleted.deleteReason, 'manual')
  assert.equal(manuallyDeleted.local, true, 'локальный режим тоже сохранён')
  assert.equal(plan.nextSessions['44444444-4444-4444-8444-444444444444'].deleted, true)
  assert.equal(plan.nextSessions['66666666-6666-4666-8666-666666666666'].deleted, true)
  assert.equal(plan.nextSessions['55555555-5555-4555-8555-555555555555'].deleted, undefined)

  // Второй прогон по уже очищенным данным ничего не находит: миграция идемпотентна.
  const again = planMadeLocalMigration({ version: 1, sessions: plan.nextSessions }, tombstones)
  assert.equal(again.changed, false)
  assert.equal(again.changes.length, 0)
  assert.deepEqual(again.before, again.after)
  assert.equal(again.kept.length, 1, 'ручное удаление на made-local остаётся видимым в отчёте')
})

test('миграция: ключи меток с префиксом session- и без него находятся одинаково', () => {
  const index = tombstoneIndex({
    'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': { reason: 'made-local' },
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': { reason: 'manual' },
  })
  // Ключи карты нормализованы: `session-` снят, поэтому запись находится по id
  // в любом виде — так это и делает planMadeLocalMigration.
  assert.equal(index.get(normalizeId('session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))?.reason, 'made-local')
  assert.equal(index.get(normalizeId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'))?.reason, 'made-local')
  assert.equal(index.get(normalizeId('session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'))?.reason, 'manual')
  assert.equal(index.get(normalizeId('нет-такой')), undefined)
})

test('миграция: apply пишет бэкап и архив, повторный apply ничего не меняет', () => {
  const { store, tombstones } = fixture()
  const home = mkdtempSync(join(tmpdir(), 'dsh-expenses-made-local-apply-'))
  const archivePath = join(home, 'dsh-expenses', 'sessions.json')
  const tombstonesPath = join(home, 'dsh-sync', 'repo', 'tombstones.json')
  const backupDir = join(home, 'backup')
  mkdirSync(join(home, 'dsh-expenses'), { recursive: true })
  mkdirSync(join(home, 'dsh-sync', 'repo'), { recursive: true })
  writeFileSync(archivePath, JSON.stringify(store), 'utf8')
  writeFileSync(tombstonesPath, JSON.stringify(tombstones), 'utf8')
  const beforeText = JSON.stringify(store.sessions)
  const before = totalsOf(store.sessions)

  const plan = planMadeLocalMigration(store, tombstones)
  const result = applyMadeLocalMigration({
    store,
    plan,
    archivePath,
    tombstonesPath,
    backupDir,
    now: new Date('2026-11-29T17:00:00.000Z'),
  })
  assert.equal(result.applied, true)
  assert.equal(result.backupPath, backupPathFor(backupDir, '2026-11-29T17:00:00.000Z'))
  assert.equal(existsSync(result.backupPath), true)
  const backup = JSON.parse(readFileSync(result.backupPath, 'utf8'))
  assert.equal(backup.kind, 'expenses-made-local')
  assert.equal(JSON.stringify(backup.sessions), beforeText, 'бэкап хранит полную старую карту')
  assert.equal(backup.changes.length, 2)

  const saved = JSON.parse(readFileSync(archivePath, 'utf8'))
  const after = totalsOf(saved.sessions)
  assert.deepEqual(before, after, 'сумма и количество не изменились')
  assert.equal(saved.sessions['11111111-1111-4111-8111-111111111111'].deleted, undefined)
  assert.equal(saved.sessions['11111111-1111-4111-8111-111111111111'].local, true)
  assert.equal(saved.sessions['33333333-3333-4333-8333-333333333333'].deleted, true)
  assert.equal(saved.sessions['33333333-3333-4333-8333-333333333333'].local, true)
  assert.equal(saved.sessions['44444444-4444-4444-8444-444444444444'].deleteReason, 'manual')

  // Повторный прогон: изменений нет, второй бэкап не создаётся.
  const again = planMadeLocalMigration(saved, tombstones)
  assert.equal(again.changed, false)
  const second = applyMadeLocalMigration({ store: saved, plan: again, archivePath, tombstonesPath, backupDir })
  assert.equal(second.applied, false)
  assert.equal(second.backupPath, null)
})

test('скрипт: dry-run по умолчанию ничего не пишет, --apply пишет с бэкапом', () => {
  const { store, tombstones } = fixture()
  const home = mkdtempSync(join(tmpdir(), 'dsh-expenses-made-local-cli-'))
  const archivePath = join(home, 'dsh-expenses', 'sessions.json')
  const tombstonesPath = join(home, 'dsh-sync', 'repo', 'tombstones.json')
  const backupDir = join(home, 'backup')
  mkdirSync(join(home, 'dsh-expenses'), { recursive: true })
  mkdirSync(join(home, 'dsh-sync', 'repo'), { recursive: true })
  writeFileSync(archivePath, JSON.stringify(store), 'utf8')
  writeFileSync(tombstonesPath, JSON.stringify(tombstones), 'utf8')
  const original = readFileSync(archivePath, 'utf8')

  const dry = execFileSync(process.execPath, [SCRIPT, '--home', home, '--backup-dir', backupDir], { encoding: 'utf8' })
  assert.match(dry, /dry-run/u)
  assert.match(dry, /ничего не записано/u)
  assert.equal(readFileSync(archivePath, 'utf8'), original, 'dry-run не меняет архив')
  assert.equal(existsSync(backupDir), false, 'dry-run не создаёт бэкап')

  const applied = execFileSync(process.execPath, [SCRIPT, '--home', home, '--backup-dir', backupDir, '--apply'], { encoding: 'utf8' })
  assert.match(applied, /бэкап:/u)
  const saved = JSON.parse(readFileSync(archivePath, 'utf8'))
  assert.equal(saved.sessions['11111111-1111-4111-8111-111111111111'].deleted, undefined)
  assert.equal(totalsOf(saved.sessions).cost, totalsOf(store.sessions).cost)
  assert.equal(readFileSync(archivePath, 'utf8') === original, false, '--apply меняет архив')
  const backups = readdirSync(backupDir).filter(name => name.startsWith('expenses-made-local-'))
  assert.equal(backups.length, 1, 'бэкап один и назван по шаблону')
  assert.match(backups[0], /^expenses-made-local-\d{4}-\d{2}-\d{2}T/u)
  assert.equal(existsSync(join(backupDir, backups[0])), true)
})
