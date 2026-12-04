// 技能存储与生命周期的测试，全部在临时目录跑。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveSkill, listSkills, recordSkillUse, setSkillStage, readSkillState, writeSkillState, pendingPromotions } from '../src/skill-store.mjs'
import { appendRule } from '../src/maindoc.mjs'

const mk = () => mkdtempSync(join(tmpdir(), 'wake-sk-'))
const base = { name: 'memory-audit', description: '查记忆有没有漏', when: '他说「记忆乱了吗」时', body: '## 触发\n\n## 步骤\n1. 列事件\n2. 对锚点\n\n## 判据\n条数对得上\n\n## 边界\n云端拉不到时不算' }

test('校验：slug / 描述 / 泛词 when / 缺段', () => {
  const root = mk()
  assert.equal(saveSkill(root, { ...base, name: '中文名' }).ok, false)
  assert.equal(saveSkill(root, { ...base, description: '' }).ok, false)
  assert.equal(saveSkill(root, { ...base, when: '需要时' }).ok, false)
  assert.equal(saveSkill(root, { ...base, body: '## 步骤\n1.' }).ok, false)
  rmSync(root, { recursive: true, force: true })
})

test('保存：写文件、状态、同名拒绝、update 覆盖', () => {
  const root = mk()
  const r = saveSkill(root, base)
  assert.equal(r.ok, true)
  assert.ok(existsSync(join(root, 'skills', 'memory-audit', 'SKILL.md')))
  const text = readFileSync(join(root, 'skills', 'memory-audit', 'SKILL.md'), 'utf8')
  assert.ok(text.includes('stage: draft'))
  assert.ok(text.includes('## 步骤'))
  assert.equal(saveSkill(root, base).ok, false)
  const up = saveSkill(root, { ...base, description: '改过的描述' }, { update: true })
  assert.equal(up.ok, true)
  assert.ok(readFileSync(join(root, 'skills', 'memory-audit', 'SKILL.md'), 'utf8').includes('改过的描述'))
  rmSync(root, { recursive: true, force: true })
})

test('列表：带阶段与次数', () => {
  const root = mk()
  saveSkill(root, base)
  const rows = listSkills(root)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'memory-audit')
  assert.equal(rows[0].stage, 'draft')
  rmSync(root, { recursive: true, force: true })
})

test('晋级：跨两天成功两次 → 只标记 promote，不自动升', () => {
  const root = mk()
  saveSkill(root, base)
  const st = readSkillState(root)
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString()
  st.skills['memory-audit'].uses = [
    { at: day(2), day: day(2).slice(0, 10), ok: true, scene: 'a' },
    { at: day(1), day: day(1).slice(0, 10), ok: true, scene: 'b' },
  ]
  writeSkillState(root, st)
  const r = recordSkillUse(root, 'memory-audit', { ok: true, scene: 'c' })
  assert.equal(r.promote, true)
  assert.equal(r.stage, 'draft', '不自动升，等人工点头')
  assert.deepEqual(pendingPromotions(root), ['memory-audit'])
  const s = setSkillStage(root, 'memory-audit', 'active')
  assert.equal(s.ok, true)
  assert.equal(readSkillState(root).skills['memory-audit'].stage, 'active')
  assert.deepEqual(pendingPromotions(root), [])
  rmSync(root, { recursive: true, force: true })
})

test('规则区：追加进主档「规则」节，同名去重', () => {
  const root = mk()
  const main = join(root, 'MEMORY.md')
  writeFileSync(main, '# 档\n\n## 五、当前状态与更新记录\n\n### 更新记录\n\n## 六、索引\n', 'utf8')
  const r = appendRule(main, { at: '2026-12-04', title: '先量再改', body: '同一问题两次不过就停手', root })
  assert.equal(r.appended, true)
  const text = readFileSync(main, 'utf8')
  assert.ok(text.includes('## 规则'))
  assert.ok(text.includes('**先量再改**'))
  const r2 = appendRule(main, { at: '2026-12-04', title: '先量再改', body: '重复', root })
  assert.equal(r2.appended, false)
  const r3 = appendRule(main, { at: '2026-12-05', title: '新规矩', body: '旧行不动', root, supersedes: '先量再改' })
  assert.equal(r3.appended, true)
  assert.ok(readFileSync(main, 'utf8').includes('（已被改口）'))
  rmSync(root, { recursive: true, force: true })
})

test('降级：连续两次失败 → 回 draft', () => {
  const root = mk()
  saveSkill(root, base)
  setSkillStage(root, 'memory-audit', 'active')
  recordSkillUse(root, 'memory-audit', { ok: false })
  const r = recordSkillUse(root, 'memory-audit', { ok: false })
  assert.equal(r.demote, true)
  assert.equal(r.stage, 'draft')
  rmSync(root, { recursive: true, force: true })
})
