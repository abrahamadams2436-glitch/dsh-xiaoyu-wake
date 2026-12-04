// 设备短码（v4 ⑨）：4 位、每用户命名空间内唯一。
// 规则：已有码就沿用（换码等于换身份）；没有才生成，生成前查云端已有目录。
import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
const fileOf = (root) => join(root, 'state', 'device.json')

export function readDevice(root) {
  try { return JSON.parse(readFileSync(fileOf(root), 'utf8')) } catch { return null }
}

export function saveDevice(root, code, { source = 'generated' } = {}) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(fileOf(root), JSON.stringify({ code, source, at: new Date().toISOString() }), 'utf8')
  return code
}

export const genCode = (len = 4) => Array.from({ length: len }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')

/** 从云端 state/ 下已有的设备目录里取出已被占用的码 */
export async function takenCodes(cloud, { prefix = 'xiaoyu/mem-v4/state/' } = {}) {
  const out = new Set()
  if (!cloud || !cloud.listAbs) return out
  try {
    for (const key of await cloud.listAbs(prefix)) {
      const m = key.slice(prefix.length).match(/^([a-z0-9]{2,8})\//)
      if (m) out.add(m[1])
    }
  } catch { /* 云端不可用就当没有占用 */ }
  return out
}

/**
 * 取定设备码：优先沿用已有；否则生成 4 位并避开云端已占用的。
 * 返回 { code, source } —— source 说明是沿用、生成还是配置指定。
 */
export async function ensureDevice(root, cloud, { configured = '', len = 4, tries = 20 } = {}) {
  if (configured) { saveDevice(root, configured, { source: 'configured' }); return { code: configured, source: 'configured' } }
  const existing = readDevice(root)
  if (existing && existing.code) return { code: existing.code, source: existing.source || 'existing' }
  // 老库没有 device.json：从事件里认回自己，不能因为升级就换身份
  const legacy = detectDeviceFromEvents(root)
  if (legacy) { saveDevice(root, legacy, { source: 'adopted' }); return { code: legacy, source: 'adopted' } }
  const taken = await takenCodes(cloud)
  for (let i = 0; i < tries; i += 1) {
    const code = genCode(len)
    if (!taken.has(code)) { saveDevice(root, code); return { code, source: 'generated' } }
  }
  const code = genCode(len) // 极端情况：试满仍撞，也要能返回一个
  saveDevice(root, code)
  return { code, source: 'generated-fallback' }
}

/** 从已有事件里认出这台设备的码（老库没有 device.json 时用），取出现最多的那个 */
/** 导入来源里出现过的伪设备号，绝不能当成"这台机器" */
const IMPORT_LABELS = new Set(['collect', 'legacy', 'import', 'journal', 'pending'])

export function detectDeviceFromEvents(root) {
  const dir = join(root, 'events')
  if (!existsSync(dir)) return ''
  const count = new Map()
  const latest = new Map()
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    let txt = ''
    try { txt = readFileSync(join(dir, f), 'utf8') } catch { continue }
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (!e.device) continue
        if (IMPORT_LABELS.has(e.device)) continue          // 导入标签不算
        if (e.meta && e.meta.importedFrom) continue        // 导入事件不算
        count.set(e.device, (count.get(e.device) || 0) + 1)
        latest.set(e.device, String(e.ts || ''))
      } catch { /* 坏行 */ }
    }
  }
  if (!count.size) return ''
  // 先比出现次数，平手看谁更新
  let best = ''
  let n = -1
  let t = ''
  for (const [k, v] of count.entries()) {
    const ts = latest.get(k) || ''
    if (v > n || (v === n && ts > t)) { best = k; n = v; t = ts }
  }
  return best
}
