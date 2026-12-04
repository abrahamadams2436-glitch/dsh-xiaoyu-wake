// folder 导出 / mirror 双向同步的测试，全部在临时目录跑。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { folderCloud } from '../src/folder-cloud.mjs'
import { exportToFolder } from '../src/sync.mjs'
import { migrateLegacyPatch } from '../src/upgrade.mjs'

const mk = () => mkdtempSync(join(tmpdir(), 'wake17f-'))

test('folderCloud：put/get/list/head/delete 与条件写', async () => {
  const root = mk()
  const c = folderCloud(root)
  await c.put('archive/events/dev/2026-12-04.jsonl', Buffer.from('{"a":1}\n'))
  const g = await c.get('archive/events/dev/2026-12-04.jsonl')
  assert.equal(g.ok, true)
  assert.equal(g.body.toString(), '{"a":1}\n')
  assert.deepEqual(await c.list('archive/'), ['archive/events/dev/2026-12-04.jsonl'])
  const h = await c.head('archive/events/dev/2026-12-04.jsonl')
  assert.equal(h.ok, true)
  const bad = await c.put('archive/events/dev/2026-12-04.jsonl', Buffer.from('x'), { ifMatch: 'deadbeef' })
  assert.equal(bad.status, 412)
  const ok = await c.put('archive/events/dev/2026-12-04.jsonl', Buffer.from('y'), { ifMatch: h.etag })
  assert.equal(ok.ok, true)
  await c.delete('archive/events/dev/2026-12-04.jsonl')
  assert.equal(existsSync(join(root, 'archive/events/dev/2026-12-04.jsonl')), false)
  rmSync(root, { recursive: true, force: true })
})

test('folderCloud：Abs 变体与相对版同义', async () => {
  const root = mk()
  const c = folderCloud(root)
  await c.putAbs('xiaoyu/anchors/a.md', Buffer.from('# a'))
  assert.equal(existsSync(join(root, 'xiaoyu/anchors/a.md')), true)
  assert.deepEqual(await c.listAbs('xiaoyu/anchors/'), ['xiaoyu/anchors/a.md'])
  rmSync(root, { recursive: true, force: true })
})

test('exportToFolder：导主档和锚点，第二次不重写没变的', () => {
  const dir = mk()
  const main = join(dir, 'MEMORY.md')
  const anchors = join(dir, 'anchors')
  const out = join(dir, 'export')
  writeFileSync(main, '# 档\n')
  mkdirSync(anchors, { recursive: true })
  writeFileSync(join(anchors, 'a.md'), '# a')
  const r = exportToFolder({ mainFile: main, anchorsDir: anchors, dir: out })
  assert.equal(r.ok, true)
  assert.equal(r.files, 2)
  assert.equal(readFileSync(join(out, 'MEMORY.md'), 'utf8'), '# 档\n')
  assert.equal(readFileSync(join(out, 'anchors', 'a.md'), 'utf8'), '# a')
  const r2 = exportToFolder({ mainFile: main, anchorsDir: anchors, dir: out })
  assert.equal(r2.ok, true)
  assert.equal(r2.files, 1, '锚点没变就不该重写，只剩主档')
  rmSync(dir, { recursive: true, force: true })
})

test('迁移：旧 folder 客户迁成 sync.kind=folder + folder，mirror 保旧语义', () => {
  const profile = mk()
  const root = mk()
  const f = join(profile, 'cordis.patch.yml')
  writeFileSync(f, [
    '- id: xiaoyu-wake',
    '  config:',
    '    sync:',
    '      kind: folder',
    '      folder: D:/OneDrive/xiaoyu',
    '      mirror: D:/backup/xiaoyu',
    '  disabled: false',
  ].join('\n'), 'utf8')
  const r = migrateLegacyPatch({ profileDir: profile, root })
  assert.equal(r.changed, true)
  assert.equal(r.sync.kind, 'folder')
  assert.equal(r.sync.folder, 'D:/OneDrive/xiaoyu')
  assert.equal(r.sync.mirror, 'D:/backup/xiaoyu')
  assert.ok(!('mirrorMode' in r.sync))
  const text = readFileSync(f, 'utf8')
  assert.ok(text.includes('kind: folder'))
  assert.ok(text.includes('folder: "D:/OneDrive/xiaoyu"'))
  assert.ok(text.includes('mirror: "D:/backup/xiaoyu"'))
  assert.ok(!text.includes('mirrorMode'))
  rmSync(profile, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})

test('迁移：旧 automation 里的存档/读档关键词带过来', () => {
  const profile = mk()
  const root = mk()
  const f = join(profile, 'cordis.patch.yml')
  writeFileSync(f, [
    '- id: xiaoyu-wake',
    '  config:',
    '    automation:',
    '      saveKeywords:',
    '        - 记住',
    '        - 存一下',
    '      loadKeywords:',
    '        - 读档',
    '  disabled: false',
  ].join('\n'), 'utf8')
  migrateLegacyPatch({ profileDir: profile, root })
  const text = readFileSync(f, 'utf8')
  assert.ok(text.includes('saveKeywords:'))
  assert.ok(text.includes('- "记住"'))
  assert.ok(text.includes('- "存一下"'))
  assert.ok(text.includes('loadKeywords:'))
  assert.ok(text.includes('- "读档"'))
  rmSync(profile, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})
