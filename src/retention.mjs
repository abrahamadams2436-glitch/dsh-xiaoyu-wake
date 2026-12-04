// 保留期（v4 ⑥）：本机流水 14 天、云端原文 90 天。
// 原则：删之前必须确认「云端已有副本」；没有副本的走冷静期，不在这里删。
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dayOf } from './time.mjs'

const DAY = 86400000

/** 本机流水清理：只删「已全部上传」且超过保留期的日文件 */
export function pruneFlow(root, { days = 14, now = Date.now(), dryRun = false } = {}) {
  const dir = join(root, 'events')
  if (!existsSync(dir)) return { removed: [], kept: 0 }
  let pending
  try { pending = JSON.parse(readFileSync(join(root, 'state', 'pending.json'), 'utf8')) } catch { pending = [] }
  const pendingDays = new Set(pending.map((x) => x.day))
  const cutoff = now - days * DAY
  const removed = []
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
  for (const f of files) {
    const day = f.slice(0, -6)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const t = Date.parse(`${day}T23:59:59`)
    if (!(t < cutoff)) continue
    if (pendingDays.has(day)) continue // 还没传完，不删
    if (!dryRun) rmSync(join(dir, f), { force: true })
    removed.push(day)
  }
  return { removed, kept: files.length - removed.length }
}

/** 云端原文清理：按日期删自己前缀下的 archive 对象 */
export async function pruneCloud(cloud, { device, days = 90, now = Date.now(), dryRun = false } = {}) {
  if (!cloud.listAbs || !cloud.deleteAbs) return { removed: [], reason: '云端不支持删除' }
  const prefix = `xiaoyu/mem-v4/archive/events/${device}/`
  const keys = await cloud.listAbs(prefix)
  const cutoff = now - days * DAY
  const removed = []
  for (const key of keys) {
    const m = key.match(/(\d{4}-\d{2}-\d{2})/)
    if (!m) continue
    const t = Date.parse(`${m[1]}T23:59:59`)
    if (!(t < cutoff)) continue
    if (!dryRun) await cloud.deleteAbs(key)
    removed.push(key)
  }
  return { removed }
}
