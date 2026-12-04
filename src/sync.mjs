// 同步（v4）：push 只写自己的目录；pull 先删（墓碑）再并（并集）。
// 不共享任何可写文件，所以冲突不是靠协商，是结构上没有。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mergeEvents, mergeMainDoc, applyTombstones } from './merge.mjs'
import { readNow, mergeNow, readClosed, appendClosed } from './now.mjs'

export async function push(cloud, store, { device, mainFile, conflictDir = '', chunkBytes = 16 * 1024 * 1024, mainKey = 'main/MEMORY.md', mainAbsolute = false, onlyPending = true }) {
  let conflicts = 0
  const conflictDetails = []
  let uploaded = 0
  // 只传「有未上传内容」的天，避免每次把整天重传（实测一天能到 850 次 PUT）
  const pendingDays = onlyPending && store.readPending ? new Set(store.readPending().map((x) => x.day)) : null
  for (const day of store.days()) {
    if (pendingDays && !pendingDays.has(day)) continue
    const dayEvents = store.readDay(day).events
    if (!dayEvents.length) continue
    // 分块：单块不超过 chunkBytes，只传这个块里的内容
    const chunks = []
    let cur = []
    let size = 0
    for (const e of dayEvents) {
      const line = JSON.stringify(e) + '\n'
      if (cur.length && size + line.length > chunkBytes) { chunks.push(cur); cur = []; size = 0 }
      cur.push(e)
      size += line.length
    }
    if (cur.length) chunks.push(cur)
    // 分块存则删掉整日文件：两者覆盖同一批事件，留着必然算两遍（实测云端 2707 vs 本地 1999）
    if (chunks.length > 1) {
      const baseKey = `archive/events/${device}/${day}.jsonl`
      const del = cloud.deleteAbs ? (k) => cloud.deleteAbs(k) : cloud.delete ? (k) => cloud.delete(k) : null
      if (del) { try { await del(baseKey) } catch { /* 忽略 */ } }
    }

    for (let i = 0; i < chunks.length; i += 1) {
      const list = chunks[i]
      const body = Buffer.from(list.map((e) => JSON.stringify(e)).join('\n') + '\n')
      const key = chunks.length === 1
        ? `archive/events/${device}/${day}.jsonl`
        : `archive/events/${device}/${day}-${String(i + 1).padStart(4, '0')}.jsonl`
      const head = cloud.head ? await cloud.head(key) : { ok: false }
      const r = await cloud.put(key, body, head.ok && head.etag ? { ifMatch: head.etag } : {})
      if (r.ok) {
        uploaded += 1
        if (store.clearPending) store.clearPending(list.map((e) => e.id))
      } else if (r.status === 412 && conflictDir) {
        mkdirSync(conflictDir, { recursive: true })
        writeFileSync(join(conflictDir, `conflict-${device}-${day}-${Date.now()}.jsonl`), body)
        conflicts += 1
      }
    }
  }
  // 自己的「正在进行/悬着」推上去（按设备一份，pull 时合并）
  if (device) {
    try {
      const own = readNow(store.root)
      const key = `state/now/${device}.json`
      await cloud.put(key, Buffer.from(JSON.stringify(own)))
      const cf = join(store.root, 'state', 'now-closed', `${device}.jsonl`)
      if (existsSync(cf)) await cloud.put(`state/now-closed/${device}.jsonl`, readFileSync(cf))
    } catch { /* 状态推不上不挡同步 */ }
  }
  if (mainFile && existsSync(mainFile)) {
    // 不能整体覆盖：先与云端并集，否则后推的会把先推的行盖掉
    let doc = readFileSync(mainFile, 'utf8')
    const getK = mainAbsolute && cloud.getAbs ? (k) => cloud.getAbs(k) : (k) => cloud.get(k)
    const headK = mainAbsolute && cloud.headAbs ? (k) => cloud.headAbs(k) : (k) => cloud.head(k)
    const putK = mainAbsolute && cloud.putAbs ? (k, b) => cloud.putAbs(k, b) : (k, b, o) => cloud.put(k, b, o)
    const r0 = await getK(mainKey)
    if (r0.ok) {
      const m = mergeMainDoc(doc, r0.body.toString('utf8'))
      if (m.added > 0) doc = m.doc
    }
    // 墓碑必须在并集之后应用：先删再并，云端旧版本会把行加回来（实测过）
    const tombFile = join(store.root, 'state', 'tombstones.jsonl')
    if (existsSync(tombFile)) {
      const tombs = readFileSync(tombFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      if (tombs.length) doc = applyTombstones(doc, [], tombs).doc
    }
    if (mainFile && doc !== readFileSync(mainFile, 'utf8')) writeFileSync(mainFile, doc, 'utf8')
    // COS 在开版本控制的桶上不支持 If-Match / forbid-overwrite（实测 200 覆盖），
    // 所以冲突检测只能靠“写完回读”：云端少了我们写的行，就说明被人抢先覆盖了。
    const r = await putK(mainKey, Buffer.from(doc))
    if (r.ok) {
      uploaded += 1
      try {
        const back = await getK(mainKey)
        if (back.ok) {
          const cloudDoc = back.body.toString('utf8')
          const mine = doc.split('\n').filter((l) => /^- \d{4}-\d{2}-\d{2}：/.test(l))
          const lost = mine.filter((l) => !cloudDoc.includes(l))
          if (lost.length) {
            conflicts += 1
            conflictDetails.push(...lost.slice(0, 3))
            if (conflictDir) {
              mkdirSync(conflictDir, { recursive: true })
              writeFileSync(join(conflictDir, `conflict-main-${Date.now()}.md`), doc)
            }
          }
        }
      } catch { /* 回读失败不算冲突 */ }
    }
  }
  const tomFile = join(store.root, 'state', 'tombstones.jsonl')
  if (existsSync(tomFile)) await cloud.put(`state/${device}/tombstones.jsonl`, readFileSync(tomFile))
  return { uploaded, conflicts, conflictDetails }
}

async function readJsonl(cloud, key) {
  const r = await cloud.get(key)
  if (!r.ok) return []
  const out = []
  for (const line of r.body.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 坏行忽略并计数可加 */ }
  }
  return out
}

export async function pull(cloud, store, { device, mainFile, mainKey = 'main/MEMORY.md', mainAbsolute = false, log = () => {} } = {}) {
  // 1 先删：汇总所有设备的墓碑
  const tombs = []
  for (const k of await cloud.list('state/')) {
    if (!k.endsWith('/tombstones.jsonl')) continue
    tombs.push(...(await readJsonl(cloud, k)))
  }

  // 2 再并：事件
  const remote = []
  // 长期保存区优先，同时兼容早期的 events/ 路径。
  // 同一天若同时存在整日文件与分块，只读整日文件，否则同一批事件会被读两遍（实测翻倍）
  const keys = [...(await cloud.list('archive/events/')), ...(await cloud.list('events/'))]
  const groups = new Map()
  for (const k of keys) {
    const m = String(k).split('/').pop().match(/^(\d{4}-\d{2}-\d{2})(?:-(\d{4}))?\.jsonl$/)
    if (!m) continue
    const base = String(k).replace(/-\d{4}\.jsonl$/, '.jsonl')
    const g = groups.get(base) || { base: null, chunks: [] }
    if (m[2]) g.chunks.push(k)
    else g.base = k
    groups.set(base, g)
  }
  if (groups.size === 0) {
    for (const k of keys) remote.push(...(await readJsonl(cloud, k)))
  } else {
    for (const g of groups.values()) {
      if (g.base) { remote.push(...(await readJsonl(cloud, g.base))); continue }
      g.chunks.sort()
      for (const k of g.chunks) remote.push(...(await readJsonl(cloud, k)))
    }
  }
  const local = []
  for (const day of store.days()) local.push(...store.readDay(day).events)
  const merged = mergeEvents(local, remote)
  const have = new Set(local.map((e) => e.id))
  const fresh = merged.events.filter((e) => !have.has(e.id))
  if (fresh.length) store.append(fresh)

  // 2b 状态合并：自己的 + 各设备的，按时间取最新 doing，open 取并集并去掉已关
  if (device) {
    try {
      const closed = new Set()
      for (const k of await cloud.list('state/now-closed/')) for (const r of await readJsonl(cloud, k)) if (r.id) closed.add(r.id)
      const remotes = []
      for (const k of await cloud.list('state/now/')) {
        if (!k.endsWith('.json')) continue
        const r = await cloud.get(k)
        if (r.ok) { try { remotes.push(JSON.parse(r.body.toString('utf8'))) } catch { /* 忽略 */ } }
      }
      const merged = mergeNow(readNow(store.root), remotes, closed)
      mkdirSync(join(store.root, 'state'), { recursive: true })
      writeFileSync(join(store.root, 'state', 'now.json'), JSON.stringify(merged), 'utf8')
    } catch { /* 忽略 */ }
  }

  // 3 主档并集
  let mainAdded = 0
  let conflicts = 0
  const r = await (mainAbsolute && cloud.getAbs ? cloud.getAbs(mainKey) : cloud.get(mainKey))
  let mainAdopted = false
  const remoteDoc = r.ok ? r.body.toString('utf8') : ''
  if (r.ok && mainFile && !existsSync(mainFile)) {
    // 主档缺失不再要求用户先建空文件：直接采用云端整份
    mkdirSync(dirname(mainFile), { recursive: true })
    if (remoteDoc) {
      writeFileSync(mainFile, remoteDoc, 'utf8')
      mainAdopted = true
      mainAdded = 1
    }
  }
  if (r.ok && mainFile && existsSync(mainFile) && !mainAdopted) {
    const localDoc = readFileSync(mainFile, 'utf8')
    // 新设备第一次回填：本地还是空骨架，就直接采用云端整份文档
    // （合并只处理「更新记录」节，其他节的条目会被丢掉——演练实测 12/93）
    const localEntries = localDoc.split('\n').filter((l) => /^- \d{4}-\d{2}-\d{2}：/.test(l)).length
    if (localEntries === 0 && remoteDoc.length > localDoc.length) {
      writeFileSync(mainFile, remoteDoc, 'utf8')
      mainAdopted = true
      mainAdded = 1
    }
  }
  if (r.ok && mainFile && existsSync(mainFile) && !mainAdopted) {
    // 旧版整份覆盖会把主档改小；v4 管不了旧版，只能在发现时从本地备份恢复（缺口 6）
    const rec = recoverMainIfLost({ root: store.root, mainFile, remoteDoc, log })
    if (rec.restored) {
      mainAdded += 1
      conflicts += 1
    }
    const m = mergeMainDoc(readFileSync(mainFile, 'utf8'), remoteDoc)
    if (m.added > 0) {
      writeFileSync(mainFile, m.doc, 'utf8')
      mainAdded = m.added
      conflicts = m.conflicts
    }
  }

  // 4 应用墓碑（删除主档行）
  let removed = 0
  if (tombs.length && mainFile && existsSync(mainFile)) {
    const a = applyTombstones(readFileSync(mainFile, 'utf8'), [], tombs)
    if (a.removed) {
      writeFileSync(mainFile, a.doc, 'utf8')
      removed = a.removed
    }
  }

  return { eventsAdded: fresh.length, mainAdded, conflicts, removed, tombstones: tombs.length }
}

/** 锚点上传：只传云端还没有的；同名已存在就不动（锚点只增不改）。 */
export async function pushAnchors(cloud, dir, { prefix = 'xiaoyu/anchors/' } = {}) {
  if (!existsSync(dir)) return { uploaded: 0, skipped: 0 }
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  const listAbs = cloud.listAbs ? await cloud.listAbs(prefix) : []
  const have = new Set(listAbs.map((k) => k.slice(prefix.length)))
  let uploaded = 0
  let skipped = 0
  for (const f of files) {
    if (have.has(f)) { skipped += 1; continue }
    const body = readFileSync(join(dir, f))
    const r = cloud.putAbs ? await cloud.putAbs(`${prefix}${f}`, body) : await cloud.put(`anchors/${f}`, body)
    if (r.ok) uploaded += 1
  }
  return { uploaded, skipped }
}

/** 锚点下载：只补本地没有的，绝不覆盖本地文件。 */
export async function pullAnchors(cloud, dir, { prefix = 'xiaoyu/anchors/', tombstones = [] } = {}) {
  mkdirSync(dir, { recursive: true })
  const dead = new Set((tombstones || []).map((t) => String(t && t.id ? t.id : t)).filter((x) => x.endsWith('.md')))
  const listAbs = cloud.listAbs ? await cloud.listAbs(prefix) : []
  let added = 0
  for (const key of listAbs) {
    const name = key.slice(prefix.length)
    if (!name || !name.endsWith('.md')) continue // 只收锚点文件，别把 MANIFEST 之类拉进来
    if (dead.has(name)) {
      // 已被墓碑点名删除：本地若有也删掉，且不再从云端拉回（否则删了会复活）
      if (existsSync(join(dir, name))) rmSync(join(dir, name), { force: true })
      continue
    }
    if (existsSync(join(dir, name))) continue
    const r = cloud.getAbs ? await cloud.getAbs(key) : await cloud.get(key)
    if (r.ok) { writeFileSync(join(dir, name), r.body); added += 1 }
  }
  return { added }
}

/**
 * 缺口 6：旧版整份覆盖主档会丢行，v4 拦不住旧版写入。
 * 发现本地主档明显少于云端时，从 data/backups/MAIN-*.md 里取行数最多的一份恢复。
 * 只恢复、不删备份；动作写 plugin.log。
 */
export function recoverMainIfLost({ root, mainFile, remoteDoc, log = () => {} }) {
  try {
    if (!mainFile || !remoteDoc) return { restored: false }
    const count = (t) => String(t).split('\n').filter((l) => l.trim()).length
    const localDoc = existsSync(mainFile) ? readFileSync(mainFile, 'utf8') : ''
    const localN = count(localDoc)
    const remoteN = count(remoteDoc)
    if (!remoteN || localN >= Math.floor(remoteN * 0.9)) return { restored: false }
    const dir = join(root, 'backups')
    if (!existsSync(dir)) return { restored: false }
    const picks = readdirSync(dir)
      .filter((f) => /^MAIN-\d+\.md$/.test(f))
      .map((f) => { const t = readFileSync(join(dir, f), 'utf8'); return { f, t, n: count(t) } })
      .filter((x) => x.n >= Math.floor(remoteN * 0.9))
      .sort((a, b) => b.n - a.n)
    if (!picks.length) return { restored: false }
    const best = picks[0]
    writeFileSync(mainFile, best.t, 'utf8')
    log({ why: 'main-restored', from: best.f, lines: best.n, local: localN, cloud: remoteN })
    return { restored: true, from: best.f, lines: best.n }
  } catch (err) {
    log({ why: 'main-restore-err', err: String(err && err.message || err) })
    return { restored: false }
  }
}

/**
 * folder 单向导出（对齐旧版语义）：把主档和锚点抄到指定目录，不拉回、不参与合并。
 * 跨设备同步走 mirror，不走这里。
 */
export function exportToFolder({ mainFile, anchorsDir, dir, log = () => {} }) {
  try {
    if (!dir) return { ok: false, reason: 'no-dir' }
    mkdirSync(dir, { recursive: true })
    let files = 0
    if (mainFile && existsSync(mainFile)) {
      writeFileSync(join(dir, 'MEMORY.md'), readFileSync(mainFile))
      files += 1
    }
    if (anchorsDir && existsSync(anchorsDir)) {
      const outDir = join(dir, 'anchors')
      mkdirSync(outDir, { recursive: true })
      for (const f of readdirSync(anchorsDir).filter((x) => x.endsWith('.md'))) {
        const src = join(anchorsDir, f)
        const dst = join(outDir, f)
        if (existsSync(dst) && statSync(src).mtimeMs <= statSync(dst).mtimeMs) continue
        writeFileSync(dst, readFileSync(src))
        files += 1
      }
    }
    if (files) log({ why: 'export-folder', dir, files })
    return { ok: true, files }
  } catch (err) {
    log({ why: 'export-folder-err', err: String(err && err.message || err) })
    return { ok: false, reason: String(err && err.message || err) }
  }
}
