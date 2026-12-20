// 情境按会话分格：同一份 now.json 里多扇窗并存，谁写谁的，互不覆盖。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setDoing, readNow, mergeNow, closeOpen, readClosedIds, migrateClosed, pruneClosed, expireOpen } from '../src/now.mjs'

const mk = () => { const r = mkdtempSync(join(tmpdir(), 'wake-now-')); mkdirSync(join(r, 'state'), { recursive: true }); return r }

test('两扇窗各写 doing：互不覆盖，各读各的', () => {
  const root = mk()
  setDoing(root, '改防抖', 'dev', 'session-aaa')
  setDoing(root, '定皮套', 'dev', 'session-bbb')
  assert.equal(readNow(root, 'session-aaa').doing.text, '改防抖')
  assert.equal(readNow(root, 'session-bbb').doing.text, '定皮套')
  assert.equal(Object.keys(readNow(root).doings).length, 2)
  setDoing(root, '', 'dev', 'session-aaa') // 清掉一扇
  assert.equal(readNow(root, 'session-aaa').doing, null)
  assert.equal(readNow(root, 'session-bbb').doing.text, '定皮套')
  rmSync(root, { recursive: true, force: true })
})

test('老 v1 文件读得出，写一次就升级成 v2，旧悬着的事不丢', () => {
  const root = mk()
  writeFileSync(join(root, 'state', 'now.json'), JSON.stringify({
    doing: { text: '旧事', at: '2026-12-01T00:00:00.000Z', device: 'd' },
    open: [{ id: 'x1', text: '旧账', at: '2026-12-01T00:00:00.000Z' }],
  }))
  assert.equal(readNow(root).doing.text, '旧事')
  assert.equal(readNow(root).open.length, 1)
  setDoing(root, '新事', 'd', 'session-ccc')
  const raw = JSON.parse(readFileSync(join(root, 'state', 'now.json'), 'utf8'))
  assert.equal(raw.v, 2)
  assert.equal(readNow(root, 'session-ccc').doing.text, '新事')
  assert.equal(readNow(root).open.length, 1, '升级不能丢悬着的事')
  rmSync(root, { recursive: true, force: true })
})

test('closeOpen 带 device：关闭档写到设备文件，now 里立刻消失', () => {
  const root = mk()
  writeFileSync(join(root, 'state', 'now.json'), JSON.stringify({
    v: 2, doings: {}, open: [
      { id: 'o1', text: '待办一', at: '2026-12-05T00:00:00.000Z' },
      { id: 'o2', text: '待办二', at: '2026-12-05T01:00:00.000Z' },
    ],
  }))
  assert.equal(closeOpen(root, 'o1', 'devA'), 1)
  assert.equal(readNow(root).open.length, 1)
  assert.equal(readNow(root).open[0].id, 'o2')
  assert.ok(readClosedIds(root).has('o1'))
  assert.ok(existsSync(join(root, 'state', 'now-closed', 'devA.jsonl')))
  assert.ok(!existsSync(join(root, 'state', 'now-closed', '.jsonl')))
  rmSync(root, { recursive: true, force: true })
})

test('expireOpen：超过 24 小时的悬着项自动关并写关闭档，新鲜的保留', () => {
  const root = mk()
  const oldAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString()
  const newAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  writeFileSync(join(root, 'state', 'now.json'), JSON.stringify({
    v: 2, doings: {}, open: [
      { id: 'old', text: '过期了', at: oldAt },
      { id: 'new', text: '还新鲜', at: newAt },
    ],
  }))
  assert.equal(expireOpen(root, 24, 'devA'), 1)
  assert.deepEqual(readNow(root).open.map((x) => x.id), ['new'])
  assert.ok(readClosedIds(root).has('old'))
  assert.ok(existsSync(join(root, 'state', 'now-closed', 'devA.jsonl')))
  assert.equal(expireOpen(root, 24, 'devA'), 0, '再跑不重复关')
  rmSync(root, { recursive: true, force: true })
})

test('旧的空 device 关闭档：迁移到设备档，并清掉 now 里的幽灵 open', () => {
  const root = mk()
  mkdirSync(join(root, 'state', 'now-closed'), { recursive: true })
  writeFileSync(join(root, 'state', 'now-closed', '.jsonl'), JSON.stringify({ id: 'ghost', at: '2026-12-07T00:00:00.000Z' }) + '\n')
  writeFileSync(join(root, 'state', 'now.json'), JSON.stringify({
    v: 2, doings: {}, open: [
      { id: 'ghost', text: '早关了', at: '2026-12-07T00:00:00.000Z' },
      { id: 'live', text: '还开着', at: '2026-12-07T01:00:00.000Z' },
    ],
  }))
  assert.equal(pruneClosed(root), 1)
  assert.deepEqual(readNow(root).open.map((x) => x.id), ['live'])
  assert.equal(migrateClosed(root, 'devA'), 1)
  const own = readdirSync(join(root, 'state', 'now-closed')).find((f) => f === 'devA.jsonl')
  assert.ok(own)
  assert.ok(readFileSync(join(root, 'state', 'now-closed', own), 'utf8').includes('ghost'))
  assert.equal(migrateClosed(root, 'devA'), 0, '迁移不重复追加')
  rmSync(root, { recursive: true, force: true })
})

test('mergeNow：两台设备各自记的 doing 都留，open 去重且能关', () => {
  const local = {
    doings: { 'session-a': { text: 'A 在做', at: '2026-12-05T01:00:00.000Z' } },
    open: [{ id: 'o1', text: '待办一', at: '2026-12-05T00:00:00.000Z' }],
  }
  const remote = {
    doing: { text: 'B 在做', at: '2026-12-05T02:00:00.000Z' },
    open: [{ id: 'o1', text: '待办一', at: '2026-12-05T00:00:00.000Z' }, { id: 'o2', text: '待办二', at: '2026-12-05T01:00:00.000Z' }],
  }
  const m = mergeNow(local, [remote], new Set(['o2']))
  assert.equal(Object.keys(m.doings).sort().join(','), 'legacy,session-a')
  assert.equal(m.open.length, 1)
  assert.equal(m.open[0].id, 'o1')
})
