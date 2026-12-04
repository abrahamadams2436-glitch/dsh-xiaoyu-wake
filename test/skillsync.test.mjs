// 技能同步的测试：假云端，不碰真 COS。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pushSkills, pullSkills, readSkillConflicts } from '../src/skill-sync.mjs'

const mk = () => mkdtempSync(join(tmpdir(), 'wake-sksync-'))
const fakeCloud = () => {
  const m = new Map()
  return {
    m,
    async put(key, buf) { m.set(key, Buffer.from(buf)); return { ok: true } },
    async get(key) { return m.has(key) ? { ok: true, body: m.get(key) } : { ok: false, status: 404 } },
    async list(prefix = '') { return [...m.keys()].filter((k) => k.startsWith(prefix)).sort() },
  }
}
const writeSkill = (root, name, body) => {
  mkdirSync(join(root, 'skills', name), { recursive: true })
  writeFileSync(join(root, 'skills', name, 'SKILL.md'), body, 'utf8')
}

test('push：上传本地技能，内容没变不重传', async () => {
  const root = mk()
  writeSkill(root, 'a', '---\nname: a\n---\nbody a')
  writeSkill(root, 'b', '---\nname: b\n---\nbody b')
  const cloud = fakeCloud()
  const r1 = await pushSkills(cloud, root)
  assert.equal(r1.uploaded, 2)
  assert.ok(cloud.m.has('skills/a.md'))
  const r2 = await pushSkills(cloud, root)
  assert.equal(r2.uploaded, 0, '内容没变不重传')
  rmSync(root, { recursive: true, force: true })
})

test('pull：本地没有就写，同名不同内容落冲突不覆盖', async () => {
  const root = mk()
  const cloud = fakeCloud()
  cloud.m.set('skills/new.md', Buffer.from('---\nname: new\n---\nREMOTE'))
  cloud.m.set('skills/dup.md', Buffer.from('---\nname: dup\n---\nREMOTE DUP'))
  writeSkill(root, 'dup', '---\nname: dup\n---\nLOCAL DUP')
  const r = await pullSkills(cloud, root, { conflictDir: join(root, 'conflicts') })
  assert.equal(r.added, 1)
  assert.equal(r.conflicts, 1)
  assert.ok(existsSync(join(root, 'skills', 'new', 'SKILL.md')))
  assert.equal(readFileSync(join(root, 'skills', 'dup', 'SKILL.md'), 'utf8').includes('LOCAL'), true, '本地不被覆盖')
  assert.equal(readSkillConflicts(root), 1)
  rmSync(root, { recursive: true, force: true })
})

test('pull：内容相同不产生冲突', async () => {
  const root = mk()
  const cloud = fakeCloud()
  const body = '---\nname: same\n---\nSAME'
  cloud.m.set('skills/same.md', Buffer.from(body))
  writeSkill(root, 'same', body)
  const r = await pullSkills(cloud, root, { conflictDir: join(root, 'conflicts') })
  assert.equal(r.added, 0)
  assert.equal(r.conflicts, 0)
  rmSync(root, { recursive: true, force: true })
})
