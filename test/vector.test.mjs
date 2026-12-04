// 技能向量工具函数的测试（不依赖真实模型）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cos, competitionHints } from '../src/skill-vector.mjs'
import { setSkillStage, saveSkill, readSkillState } from '../src/skill-store.mjs'

test('cos：同向 1、反向 -1、零向量 0、长度不等 0', () => {
  assert.equal(cos([1, 0], [1, 0]), 1)
  assert.equal(cos([1, 0], [-1, 0]), -1)
  assert.equal(cos([0, 0], [1, 0]), 0)
  assert.equal(cos([1], [1, 0]), 0)
})

test('竞争：同簇技能按成功率给出提示', () => {
  const root = mkdtempSync(join(tmpdir(), 'wake-vec-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'skill-vectors.json'), JSON.stringify({
    a: { v: [1, 0] },
    b: { v: [0.99, 0.14] },
    c: { v: [0, 1] },
  }))
  writeFileSync(join(root, 'state', 'skills.json'), JSON.stringify({
    skills: {
      a: { uses: [{ ok: true }, { ok: true }] },
      b: { uses: [{ ok: false }, { ok: false }, { ok: false }] },
      c: { uses: [] },
    },
  }))
  const rows = competitionHints(root)
  assert.equal(rows.length, 1, '只有 a 和 b 同簇')
  assert.equal(rows[0].a, 'a')
  assert.equal(rows[0].rateA, 1)
  assert.equal(rows[0].rateB, 0)
  rmSync(root, { recursive: true, force: true })
})

test('阶段：可以人工停用 retired', () => {
  const root = mkdtempSync(join(tmpdir(), 'wake-ret-'))
  saveSkill(root, { name: 'x-skill', description: 'd', when: '当需要时', body: '## 步骤\n1.\n\n## 判据\n对' })
  const r = setSkillStage(root, 'x-skill', 'retired')
  assert.equal(r.ok, true)
  assert.equal(readSkillState(root).skills['x-skill'].stage, 'retired')
  rmSync(root, { recursive: true, force: true })
})
