// 时间显示回归：底层时间保持 UTC，但展示/文件名必须走本地时区。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dayOf, ymdhm, stampOf, localIso, tzOffset } from '../src/time.mjs'

test('午夜后不串日期：本地 00:30 的锚点文件名/展示仍是本地当天', () => {
  const d = new Date(2026, 11, 20, 0, 30, 0)
  assert.equal(dayOf(d), '2026-12-20')
  assert.equal(ymdhm(d), '2026-12-20 00:30')
  assert.ok(stampOf(d).startsWith('2026-12-20T00-30-00'), stampOf(d))
  assert.ok(localIso(d).startsWith('2026-12-20T00:30:00'), localIso(d))
  assert.match(tzOffset(d), /^[+-]\d\d:\d\d$/)
})

test('localIso 带偏移，解析回同一时刻', () => {
  const d = new Date(2026, 11, 19, 23, 59, 30)
  assert.equal(Date.parse(localIso(d)), d.getTime())
})