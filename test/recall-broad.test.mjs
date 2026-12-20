// 检索地基回归：大小写归一、泛指问句的语义命中、上一窗头+尾截断。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildIndex } from '../src/index.mjs'
import { pickRecalls } from '../src/autorecall.mjs'
import { carryLines, usable } from '../src/card.mjs'
import { terms } from '../src/schema.mjs'

test('B站和b站走同一套词', () => {
  assert.deepEqual([...new Set(terms('B站'))].sort(), [...new Set(terms('b站'))].sort())
  assert.ok(terms('QQ群').includes('qq'))
})

test('泛指问句没有稀有词时，高置信语义命中也能进来', () => {
  const item = {
    id: 'ep-sem', title: '翻唱定调', gist: '降一个调', topics: ['翻唱'], entities: ['道姑朋友'],
    tier: 'observation', from: '2026-12-09T10:00:00.000Z', to: '2026-12-09T10:05:00.000Z',
  }
  const index = buildIndex([item])
  const r = pickRecalls({ index, q: '最近那个怎么样了', now: new Date('2026-12-10T00:00:00Z'), vectorRanks: [{ id: 'ep-sem', s: 0.9 }] })
  assert.ok(r.ids.includes('ep-sem'), 'semantic-only candidate should survive rare-term gate')
})

test('群闲置状态和不回标记不算可用记忆', () => {
  assert.equal(usable({ title: '（群里很久没人说话了', gist: '（群里很久没人说话了。' }), false)
  assert.equal(usable({ title: '[[不回]]', gist: '[[不回]]' }), false)
  assert.equal(usable({ title: '看群里的梗先按读音过一遍', gist: '群里看到看不懂的网名' }), true)
})

test('上一窗截断保留尾部：参数/结论在后面也不会被切掉', () => {
  const marker = '参数是≥4字、0.5分、30天'
  const assistant = { text: `${'A'.repeat(1200)}${marker}${'B'.repeat(200)}` }
  const lines = carryLines({ sid: 'session-aaaa', lastTs: Date.now(), turns: [{ user: { text: '这个中间定量怎么取' }, assistant }] })
  assert.ok(lines.join('\n').includes(marker))
})