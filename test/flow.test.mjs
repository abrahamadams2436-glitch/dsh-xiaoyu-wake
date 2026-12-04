// 流程候选提取的测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flowScore, signatureOf, extractFlows, listFlows, dismissFlow, acceptFlow, addTrajectoryCandidate } from '../src/flow-extract.mjs'
import { readSkillState } from '../src/skill-store.mjs'

const mk = () => mkdtempSync(join(tmpdir(), 'wake-flow-'))
const item = (id, day, text, title = '') => ({ id, title, text, gist: text.slice(0, 40), to: `${day}T10:00:00Z`, from: `${day}T09:00:00Z` })
const FLOW = '先读档案，如果对不上就重试，最后检查条目数对不对；每次都要先确认备份'

test('打分：流程 ≥4，纯事 <4，对话体不算流程', () => {
  assert.ok(flowScore(FLOW) >= 4)
  assert.ok(flowScore('今天他让我看了会儿视频') < 4)
  const dialog = '他说「这样对吗」，我答「对」，他问「那下一步呢」，我说先放着吧'
  assert.ok(flowScore(dialog) < 4, '对话体不该算流程')
})

test('签名：动作序列相同就同签名，日期数字不影响', () => {
  const a = signatureOf('2026-12-04 先读档案再重试最后检查')
  const b = signatureOf('12月5日 先读档案 再重试 最后检查')
  assert.equal(a, b)
})

test('首现只 pending，跨天才进候选', () => {
  const root = mk()
  extractFlows(root, [item('e1', '2026-12-04', FLOW)])
  assert.equal(listFlows(root).length, 0, '首现不算候选')
  extractFlows(root, [item('e2', '2026-12-05', FLOW)])
  assert.equal(listFlows(root).length, 1, '跨天之后进候选')
  const st = readSkillState(root)
  assert.deepEqual(st.candidates[0].days, ['2026-12-04', '2026-12-05'])
  rmSync(root, { recursive: true, force: true })
})

test('同一天重复不推进', () => {
  const root = mk()
  extractFlows(root, [item('e1', '2026-12-04', FLOW)])
  extractFlows(root, [item('e2', '2026-12-04', FLOW)])
  assert.equal(listFlows(root).length, 0)
  const st = readSkillState(root)
  assert.equal(st.candidates[0].days.length, 1)
  rmSync(root, { recursive: true, force: true })
})

test('驳回后再出现一次就重提', () => {
  const root = mk()
  extractFlows(root, [item('e1', '2026-12-04', FLOW), item('e2', '2026-12-05', FLOW)])
  const id = listFlows(root)[0].id
  dismissFlow(root, id)
  assert.equal(listFlows(root).length, 0, '驳回后不再列')
  extractFlows(root, [item('e3', '2026-12-06', FLOW)])
  assert.equal(listFlows(root).length, 1, '再出现一次就重提')
  rmSync(root, { recursive: true, force: true })
})

test('成功轨迹：工具集合像的并成一条', () => {
  const root = mk()
  addTrajectoryCandidate(root, { tools: ['pwsh', 'skill', 'edit', 'pwsh', 'edit', 'pwsh'], text: 'x', day: '2026-12-04' })
  assert.equal(listFlows(root).length, 1)
  // 多一个 write、一个 cos —— 小集合被大集合包含，应该并进去而不是新建
  const r = addTrajectoryCandidate(root, { tools: ['pwsh', 'skill', 'edit', 'write', 'tencentcloud_cos_storage_manage', 'pwsh'], text: 'y', day: '2026-12-04' })
  assert.equal(r.merged, true)
  assert.equal(listFlows(root).length, 1, '相似流程不重复开一条')
  rmSync(root, { recursive: true, force: true })
})

test('成功轨迹：3 种以上工具进候选，同日不重复', () => {
  const root = mk()
  const r1 = addTrajectoryCandidate(root, { tools: ['pwsh', 'edit', 'read', 'pwsh', 'edit', 'write'], text: 'x', day: '2026-12-04' })
  assert.equal(r1.ok, true)
  assert.equal(listFlows(root).length, 1)
  assert.ok(listFlows(root)[0].id.startsWith('flow-'))
  const r2 = addTrajectoryCandidate(root, { tools: ['read', 'write', 'pwsh', 'edit'], text: 'y', day: '2026-12-04' })
  assert.equal(r2.ok, true)
  assert.equal(listFlows(root).length, 1, '同一天同一套工具不重复')
  rmSync(root, { recursive: true, force: true })
})

test('接受后进 accepted，不再出现在候选列表', () => {
  const root = mk()
  extractFlows(root, [item('e1', '2026-12-04', FLOW), item('e2', '2026-12-05', FLOW)])
  const id = listFlows(root)[0].id
  acceptFlow(root, id)
  assert.equal(listFlows(root).length, 0)
  const st = readSkillState(root)
  assert.equal(st.candidates.find((c) => c.id === id).status, 'accepted')
  rmSync(root, { recursive: true, force: true })
})
