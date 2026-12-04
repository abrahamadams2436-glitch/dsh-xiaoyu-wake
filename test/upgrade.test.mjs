// test.17 修复项测试：不碰真库，全部在临时目录跑。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pull } from '../src/sync.mjs'
import { readProfileBucket, migrateLegacyPatch } from '../src/upgrade.mjs'

const mk = () => mkdtempSync(join(tmpdir(), 'wake17-'))
const storeWith = (root) => ({ root, days: () => [], readDay: () => ({ events: [] }), append: () => {} })
const cloudWith = (main) => ({
  list: async () => [],
  get: async (k) => (k === 'main/MEMORY.md' ? { ok: true, body: Buffer.from(main) } : { ok: false }),
})

test('缺口5：主档不存在时 pull 自动回填，不要求先放空文件', async () => {
  const root = mk()
  const main = join(root, 'main', 'MEMORY.md')
  const remote = '# 档\n\n## 五、当前状态与更新记录\n\n### 更新记录\n\n- 2026-12-04：**旧事** text [#a9f2-x001]\n'
  const r = await pull(cloudWith(remote), storeWith(root), { device: '', mainFile: main, mainKey: 'main/MEMORY.md' })
  assert.equal(r.mainAdded, 1)
  assert.ok(existsSync(main), '主档应被创建')
  assert.equal(readFileSync(main, 'utf8'), remote)
  rmSync(root, { recursive: true, force: true })
})

test('缺口6：旧版把主档盖小后，从 data/backups 恢复行数最多的一份', async () => {
  const root = mk()
  const main = join(root, 'main', 'MEMORY.md')
  mkdirSync(join(root, 'main'), { recursive: true })
  mkdirSync(join(root, 'backups'), { recursive: true })
  const small = '# 档\n\n### 更新记录\n\n- 2026-12-04：**只剩两条** a\n- 2026-12-04：**还有一条** b\n'
  const big = ['# 档', '', '## 五、当前状态与更新记录', '', '### 更新记录', '']
  for (let i = 0; i < 40; i += 1) big.push(`- 2026-11-${String((i % 28) + 1).padStart(2, '0')}：**行${i}** text [#a9f2-x${String(i).padStart(3, '0')}]`)
  const bigDoc = big.join('\n') + '\n'
  writeFileSync(main, small, 'utf8')
  writeFileSync(join(root, 'backups', 'MAIN-100.md'), bigDoc, 'utf8')
  const r = await pull(cloudWith(bigDoc), storeWith(root), { device: '', mainFile: main, mainKey: 'main/MEMORY.md' })
  assert.ok(r.mainAdded >= 1)
  assert.equal(readFileSync(main, 'utf8'), bigDoc, '应恢复成备份那份')
  rmSync(root, { recursive: true, force: true })
})

test('缺口3：从 profile 的 dsh-cos 配置读桶', () => {
  const dir = mk()
  writeFileSync(join(dir, 'cordis.patch.yml'), [
    '- id: ui-dsh-cos',
    '  name: dsh-cos',
    '  config:',
    '    bucket: my-bucket-123',
    '    region: ap-chongqing',
    '- id: other',
    '  config:',
    '    bucket: nope',
  ].join('\n'), 'utf8')
  assert.equal(readProfileBucket(dir), 'my-bucket-123')
  assert.equal(readProfileBucket(''), '')
  rmSync(dir, { recursive: true, force: true })
})

test('缺口4：旧 id 迁移成 xiaoyu-mem-v4，继承桶，只做一次', () => {
  const profile = mk()
  const root = mk()
  const f = join(profile, 'cordis.patch.yml')
  writeFileSync(f, [
    '- id: agent-default-model',
    '  config:',
    '    model: x',
    '- id: xiaoyu-wake',
    '  config:',
    '    identity: 陆小鱼',
    '    sync:',
    '      kind: cos',
    '      cos:',
    '        bucket: old-bucket',
    '        region: ap-shanghai',
    '  disabled: false',
    '- id: session-guard',
    '  name: dsh-session-guard',
  ].join('\n'), 'utf8')
  const r1 = migrateLegacyPatch({ profileDir: profile, root })
  assert.equal(r1.changed, true)
  assert.equal(r1.action, 'renamed')
  assert.equal(r1.bucket, 'old-bucket')
  const text = readFileSync(f, 'utf8')
  assert.ok(text.includes('- id: xiaoyu-mem-v4'))
  assert.ok(!text.includes('- id: xiaoyu-wake'))
  assert.ok(text.includes('bucket: old-bucket'))
  assert.ok(text.includes('- id: agent-default-model'))
  assert.ok(text.includes('- id: session-guard'))
  assert.ok(existsSync(join(root, 'state', 'legacy-patch-migrated.json')))
  const backups = readFileSync(f, 'utf8')
  const r2 = migrateLegacyPatch({ profileDir: profile, root })
  assert.equal(r2.changed, false)
  assert.equal(r2.reason, 'done')
  rmSync(profile, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})

test('缺口4：已有新块时只删旧块，不动新块', () => {
  const profile = mk()
  const root = mk()
  const f = join(profile, 'cordis.patch.yml')
  writeFileSync(f, [
    '- id: xiaoyu-mem-v4',
    '  config:',
    '    takeover: true',
    '- id: xiaoyu-wake',
    '  config:',
    '    identity: old',
    '- id: session-guard',
  ].join('\n'), 'utf8')
  const r = migrateLegacyPatch({ profileDir: profile, root })
  assert.equal(r.changed, true)
  assert.equal(r.action, 'removed-old')
  const text = readFileSync(f, 'utf8')
  assert.ok(text.includes('- id: xiaoyu-mem-v4'))
  assert.ok(!text.includes('- id: xiaoyu-wake'))
  assert.ok(text.includes('- id: session-guard'))
  rmSync(profile, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
})
