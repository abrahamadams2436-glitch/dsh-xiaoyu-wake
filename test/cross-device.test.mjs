// 本机双 dataRoot 跨设备模拟：事件、主档更新记录、锚点、墓碑删除。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../src/store.mjs'
import { push, pull, pushAnchors, pullAnchors } from '../src/sync.mjs'
import { folderCloud } from '../src/folder-cloud.mjs'
import { readTombstones } from '../src/merge.mjs'

test('两台独立 dataRoot：事件/主档/锚点能同步，墓碑删除不会复活', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'xiaoyu-xdev-'))
  try {
    const cloud = folderCloud(join(tmp, 'cloud'))
    const rootA = join(tmp, 'A'), rootB = join(tmp, 'B')
    const storeA = openStore(rootA), storeB = openStore(rootB)
    const mainA = join(tmp, 'mainA.md'), mainB = join(tmp, 'mainB.md')
    const doc = `# 主档\n\n## 一、我是谁\n- 跨设备基线\n\n### 更新记录\n- 2026-12-20：起点 [#A-x001]\n`
    writeFileSync(mainA, doc, 'utf8'); writeFileSync(mainB, doc, 'utf8')

    // A 写事件、主档、锚点
    storeA.append([{ id: 'devA:session-a:1', device: 'devA', session: 'session-a', seq: 1, ts: '2026-12-20T12:00:00.000Z', role: 'user', text: 'A 写的第一句' }])
    writeFileSync(mainA, doc + '- 2026-12-20：A 的更新 [#devA-x002]\n', 'utf8')
    const ancA = join(rootA, 'anchors'); mkdirSync(ancA, { recursive: true })
    writeFileSync(join(ancA, 'xdev-anchor.md'), '# 跨设备锚点\n\nA 设备创建的锚点\n', 'utf8')
    await push(cloud, storeA, { device: 'devA', mainFile: mainA, onlyPending: false })
    await pushAnchors(cloud, ancA, { prefix: 'anchors/' })

    // B 拉到 A 的事件/主档/锚点
    await pull(cloud, storeB, { device: 'devB', mainFile: mainB })
    assert.ok(storeB.days().flatMap((d) => storeB.readDay(d).events).some((e) => e.id === 'devA:session-a:1'))
    assert.ok(readFileSync(mainB, 'utf8').includes('A 的更新'))
    const ancB = join(rootB, 'anchors'); mkdirSync(ancB, { recursive: true })
    await pullAnchors(cloud, ancB, { prefix: 'anchors/' })
    assert.ok(existsSync(join(ancB, 'xdev-anchor.md')))

    // B 写事件/主档，并把 A 的锚点立墓碑
    storeB.append([{ id: 'devB:session-b:1', device: 'devB', session: 'session-b', seq: 1, ts: '2026-12-20T12:01:00.000Z', role: 'user', text: 'B 补一句' }])
    writeFileSync(mainB, readFileSync(mainB, 'utf8') + '- 2026-12-20：B 的更新 [#devB-x001]\n', 'utf8')
    mkdirSync(join(rootB, 'state'), { recursive: true })
    appendFileSync(join(rootB, 'state', 'tombstones.jsonl'), JSON.stringify({ id: 'xdev-anchor.md', why: 'named', at: '2026-12-20T12:02:00.000Z' }) + '\n', 'utf8')
    await push(cloud, storeB, { device: 'devB', mainFile: mainB, onlyPending: false })

    // A 拉回 B 的事件/主档/墓碑，并删掉锚点
    await pull(cloud, storeA, { device: 'devA', mainFile: mainA })
    assert.ok(storeA.days().flatMap((d) => storeA.readDay(d).events).some((e) => e.id === 'devB:session-b:1'))
    assert.ok(readFileSync(mainA, 'utf8').includes('B 的更新'))
    assert.ok(readFileSync(mainA, 'utf8').includes('A 的更新'))
    const tombs = readTombstones(rootA)
    assert.ok(tombs.some((t) => t.id === 'xdev-anchor.md'))
    await pullAnchors(cloud, ancA, { prefix: 'anchors/', tombstones: tombs })
    assert.equal(existsSync(join(ancA, 'xdev-anchor.md')), false)
    // 再拉一次也不能被云端旧文件复活
    await pullAnchors(cloud, ancA, { prefix: 'anchors/', tombstones: readTombstones(rootA) })
    assert.equal(existsSync(join(ancA, 'xdev-anchor.md')), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})