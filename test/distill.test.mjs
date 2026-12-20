// 蒸馏第 2 层：大组按会话/日期拆子组；结论可附规则草案但只写 pending。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dueGroups, synthesize, listDrafts, runDistill } from '../src/distill.mjs'

const mk = (id, entity, session, from = '2026-12-01T00:00:00.000Z', weight = 2) => ({
  id, title: id, gist: 'g', entities: [entity], memWeight: weight, session, from,
})
const askWith = (content) => async () => content

test('超过阈值的实体组按会话拆，小组合仍按原实体', () => {
  const a = Array.from({ length: 8 }, (_, i) => mk(`a${i}`, 'DSH', 'session-aaaaaa'))
  const b = Array.from({ length: 8 }, (_, i) => mk(`b${i}`, 'DSH', 'session-bbbbbb'))
  const qq = Array.from({ length: 3 }, (_, i) => mk(`q${i}`, 'QQ', 'session-cccccc', '2026-12-01T00:00:00.000Z', 5))
  const groups = dueGroups([...a, ...b, ...qq], { threshold: 15, minSources: 2 })
  const dsh = groups.filter((g) => g.entity === 'DSH')
  assert.equal(dsh.length, 2)
  assert.deepEqual(dsh.map((g) => g.key).sort(), ['DSH@session-aaaaaa', 'DSH@session-bbbbbb'])
  assert.ok(dsh.every((g) => g.label.startsWith('DSH·')))
  const q = groups.find((g) => g.key === 'QQ')
  assert.ok(q, '小组合用原实体做 key')
  assert.equal(q.label, 'QQ')
})

test('没有 session 的大组按日期拆', () => {
  const d1 = Array.from({ length: 8 }, (_, i) => mk(`d1-${i}`, 'XX', undefined, '2026-12-01T00:00:00.000Z'))
  const d2 = Array.from({ length: 8 }, (_, i) => mk(`d2-${i}`, 'XX', undefined, '2026-12-02T00:00:00.000Z'))
  const gs = dueGroups([...d1, ...d2], { threshold: 15, minSources: 2 })
  assert.deepEqual(gs.map((g) => g.key).sort(), ['XX@2026-12-01', 'XX@2026-12-02'])
})

test('结论里的规则只进 draft，不写常驻', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaoyu-distill-'))
  try {
    const group = {
      entity: 'DSH', key: 'DSH@session-aaaaaa', label: 'DSH·aaaaaa', scope: 'session-aaaaaa', scopeLabel: 'aaaaaa', sum: 18,
      items: [mk('x1', 'DSH', 'session-aaaaaa', undefined, 9), mk('x2', 'DSH', 'session-aaaaaa', undefined, 9)],
    }
    const draft = await synthesize(root, group, { ask: askWith(JSON.stringify({ conclusion: '测试结论', evidence: '测试依据', rule: '下次先查日志再动手。' })) })
    assert.equal(draft.key, 'DSH@session-aaaaaa')
    assert.equal(draft.label, 'DSH·aaaaaa')
    assert.equal(draft.ruleDraft.text, '下次先查日志再动手。')
    assert.equal(listDrafts(root).length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runDistill 拆组后用 key 记账本，第二轮不重出', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaoyu-distill-run-'))
  mkdirSync(join(root, 'consolidated'), { recursive: true })
  const a = Array.from({ length: 8 }, (_, i) => mk(`ra${i}`, 'DSH', 'session-aaaaaa', '2026-12-01T00:00:00.000Z', 8))
  const b = Array.from({ length: 8 }, (_, i) => mk(`rb${i}`, 'DSH', 'session-bbbbbb', '2026-12-02T00:00:00.000Z', 8))
  for (const it of [...a, ...b]) writeFileSync(join(root, 'consolidated', `${it.id}.json`), JSON.stringify(it), 'utf8')
  let calls = 0
  const ask = async () => {
    calls += 1
    return JSON.stringify({ conclusion: 'c', evidence: 'e', rule: '先查再动。' })
  }
  try {
    const r1 = await runDistill(root, { ask, maxSyntheses: 5 })
    assert.equal(r1.due, 2)
    assert.equal(r1.created.length, 2)
    assert.deepEqual(r1.created.map((d) => d.key).sort(), ['DSH@session-aaaaaa', 'DSH@session-bbbbbb'])
    assert.ok(r1.created.every((d) => d.ruleDraft && d.ruleDraft.text === '先查再动。'))
    const ledger = JSON.parse(readFileSync(join(root, 'state', 'distill-ledger.json'), 'utf8'))
    assert.ok(ledger['DSH@session-aaaaaa'])
    const r2 = await runDistill(root, { ask, maxSyntheses: 5 })
    assert.equal(r2.created.length, 0)
    assert.equal(calls, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没有模型时返回错误而不是静默成功', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xiaoyu-distill-nomodel-'))
  mkdirSync(join(root, 'consolidated'), { recursive: true })
  const a = Array.from({ length: 8 }, (_, i) => mk(`na${i}`, 'DSH', 'session-aaaaaa', '2026-12-01T00:00:00.000Z', 8))
  for (const it of a) writeFileSync(join(root, 'consolidated', `${it.id}.json`), JSON.stringify(it), 'utf8')
  try {
    const r = await runDistill(root, { ask: async () => { const e = new Error('没有模型'); e.code = 'NO_MODEL'; throw e } })
    assert.ok(r.error && /NO_MODEL/.test(r.error))
    assert.equal(r.created.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})