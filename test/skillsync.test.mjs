// 技能同步的测试：假云端，不碰真 COS。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pushSkills, pullSkills, readSkillConflicts, addTombstones } from '../src/skill-sync.mjs'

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

test('墓碑：进墓碑的名字不上传，本地还留着也跳过', async () => {
  const root = mk()
  writeSkill(root, 'keep', '---\nname: keep\n---\nKEEP')
  writeSkill(root, 'gone', '---\nname: gone\n---\nGONE')
  const cloud = fakeCloud()
  const names = await addTombstones(cloud, root, ['gone'])
  assert.deepEqual(names, ['gone'])
  assert.ok(cloud.m.has('state/skill-tombstones.json'), '墓碑要写到云端')
  const r = await pushSkills(cloud, root)
  assert.equal(r.uploaded, 1, '只传没进墓碑的那个')
  assert.ok(cloud.m.has('skills/keep.md'))
  assert.equal(cloud.m.has('skills/gone.md'), false)
  rmSync(root, { recursive: true, force: true })
})

test('墓碑：云端被别的设备推回来也不接收，并删掉本地目录', async () => {
  const root = mk()
  const cloud = fakeCloud()
  await addTombstones(cloud, root, ['gone'])
  writeSkill(root, 'gone', '---\nname: gone\n---\nLOCAL OLD')
  cloud.m.set('skills/gone.md', Buffer.from('---\nname: gone\n---\nLOCAL OLD'))
  const r = await pullSkills(cloud, root, { conflictDir: join(root, 'conflicts') })
  assert.equal(r.added, 0)
  assert.equal(r.conflicts, 0, '墓碑命中的不报冲突')
  assert.equal(r.removed, 1)
  assert.equal(existsSync(join(root, 'skills', 'gone')), false, '本地目录要被删掉')
  rmSync(root, { recursive: true, force: true })
})
