// 升级迁移：把旧版（dsh-xiaoyu-wake ≤0.0.12）的数据接进新版库。
// 规则：先备份旧库 → 导入锚点/journal/collect → 写 marker（只做一次）→ 幂等可重入。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { importAnchors, importJournal, writeImported } from './importer.mjs'
import { readCollectDir, toEvents } from './importer-collect.mjs'
import { openStore } from './store.mjs'
import { loadItems } from './consolidate.mjs'
import { readDevice, saveDevice } from './device.mjs'
import { textHash } from './importer-collect.mjs'

export const legacyDir = (homedirOverride) => join(homedirOverride || homedir(), '.dsh', 'xiaoyu-wake')
const markerOf = (root) => join(root, 'state', 'migrated.json')

export function migrationState(root) {
  try { return JSON.parse(readFileSync(markerOf(root), 'utf8')) } catch { return null }
}

/** 旧库里有没有值得迁的东西 */
export function hasLegacyData(dir) {
  if (!existsSync(dir)) return false
  const a = existsSync(join(dir, 'anchors')) ? readdirSync(join(dir, 'anchors')).filter((f) => f.endsWith('.md')).length : 0
  const j = existsSync(join(dir, 'journal')) ? readdirSync(join(dir, 'journal')).filter((f) => f.endsWith('.md')).length : 0
  const c = existsSync(join(dir, 'collect')) ? readdirSync(join(dir, 'collect')).length : 0
  return a + j + c > 0
}

export function backupLegacy(dir, root) {
  try {
    const out = join(root, 'backups', `legacy-${Date.now()}.tgz`)
    mkdirSync(join(root, 'backups'), { recursive: true })
    execFileSync('tar', ['czf', out, '-C', join(dir, '..'), dir.split('/').pop()], { stdio: 'ignore' })
    return out
  } catch { return '' }
}

/**
 * 执行迁移。返回各步计数；已有 marker 则直接返回 {skipped:true}。
 * @param {object} p
 * @param {string} p.root 新库目录
 * @param {string} [p.legacy] 旧库目录
 * @param {boolean} [p.force] 忽略 marker（演练用）
 */
export function migrate({ root, legacy, force = false, log } = {}) {
  const dir = legacy || legacyDir()
  const state = migrationState(root)
  if (state && !force) return { skipped: true, at: state.at }
  if (!hasLegacyData(dir)) return { skipped: true, reason: '旧库没有可迁数据' }

  const t0 = Date.now()
  const backup = backupLegacy(dir, root)

  // 1 锚点 → 条目
  const anchors = importAnchors(join(dir, 'anchors'))
  const w = writeImported(root, { items: anchors })

  // 2 journal → 事件
  const store = openStore(root)
  const journalEvents = importJournal(join(dir, 'journal'), 'legacy')
  const jr = store.append(journalEvents)

  // 3 collect 原料 → 事件（按文本指纹去重，避免和 journal 重复）
  const existing = new Set()
  for (const day of store.days()) for (const e of store.readDay(day).events) existing.add(textHash(e.text))
  const collectItems = readCollectDir(join(dir, 'collect'))
  const collectEvents = toEvents(collectItems, { device: 'collect', existing })
  const cr = store.append(collectEvents)

  // 4 设备号：旧库有就用旧的（今天已踩过"认错设备"）
  let device = readDevice(root)?.code || ''
  if (!device) {
    const legacyDev = detectLegacyDevice(dir)
    if (legacyDev) { saveDevice(root, legacyDev, { source: 'migrated' }); device = legacyDev }
  }

  const result = {
    at: new Date().toISOString(),
    legacy: dir,
    backup,
    anchors: anchors.length,
    journal: jr.appended,
    collect: cr.appended,
    events: store.stats().events,
    items: loadItems(root).length,
    device,
    ms: Date.now() - t0,
  }
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(markerOf(root), JSON.stringify(result, null, 2), 'utf8')
  log?.({ why: 'migrate', ...result })
  return result
}

/** 旧库里认定设备号：主档行编号 / REFS.json */
export function detectLegacyDevice(dir) {
  try {
    const refs = JSON.parse(readFileSync(join(dir, 'REFS.json'), 'utf8'))
    const code = refs.device || refs.deviceCode || refs.machine
    if (code && /^[a-z0-9]{2,8}$/.test(String(code))) return String(code)
  } catch { /* 没有就算了 */ }
  try {
    const main = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
    const m = main.match(/\[#([a-z0-9]{2,8})-x\d{3,}\]/)
    if (m) return m[1]
  } catch { /* 忽略 */ }
  // 锚点里的「设备：xxxx」也是线索（新版写的锚点带这个字段）
  try {
    for (const f of readdirSync(join(dir, 'anchors')).filter((x) => x.endsWith('.md')).sort().reverse().slice(0, 50)) {
      const raw = readFileSync(join(dir, 'anchors', f), 'utf8')
      const m = raw.match(/^>\s*设备[：:]\s*([a-z0-9]{2,8})\s*$/m)
      if (m) return m[1]
    }
  } catch { /* 忽略 */ }
  return ''
}
