// 段记忆已改为用注入的宿主模型入口；没有模型时返回明确错误。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDayEpisodes } from '../src/episode.mjs'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'xiaoyu-episode-'))
  mkdirSync(join(root, 'events'), { recursive: true })
  const ev = (i, ts, role, text) => JSON.stringify({ id: `d:s:${i}`, device: 'd', session: 's', seq: i, ts, role, text })
  writeFileSync(join(root, 'events', '2026-12-20.jsonl'), [
    ev(1, '2026-12-20T10:00:00.000Z', 'user', '第一句'),
    ev(2, '2026-12-20T10:01:00.000Z', 'assistant', '回答'),
    ev(3, '2026-12-20T10:02:00.000Z', 'user', '第二句'),
  ].join('\n') + '\n', 'utf8')
  return root
}

test('段记忆走注入的宿主模型入口并落库', async () => {
  const root = setup()
  let calls = 0
  try {
    const r = await buildDayEpisodes({
      dataRoot: root,
      day: '2026-12-20',
      now: Date.parse('2026-12-21T00:00:00.000Z'),
      ask: async (prompt) => { calls += 1; assert.ok(prompt.includes('下面是一段对话')); return '测试标题\n测试摘要' },
    })
    assert.equal(r.created, 1)
    assert.equal(r.failed, 0)
    assert.equal(r.error, undefined)
    assert.equal(calls, 1)
    const file = readdirSync(join(root, 'consolidated')).find((f) => f.endsWith('.json'))
    assert.ok(file)
    const item = JSON.parse(readFileSync(join(root, 'consolidated', file), 'utf8'))
    assert.equal(item.title, '测试标题')
    assert.equal(item.tier, 'observation')
    assert.ok(item.rawText.includes('第一句'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('没有模型入口时明确返回 no-model', async () => {
  const root = setup()
  try {
    const r = await buildDayEpisodes({ dataRoot: root, day: '2026-12-20', now: Date.parse('2026-12-21T00:00:00.000Z') })
    assert.equal(r.error, 'no-model')
    assert.ok(!existsSync(join(root, 'consolidated')) || readdirSync(join(root, 'consolidated')).length === 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})