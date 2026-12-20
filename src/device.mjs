// 设备短码（v4 ⑨）：4 位、每用户命名空间内唯一。
// 规则：已有码就沿用（换码等于换身份）；没有才生成，生成前查云端已有目录。
// v2：设备码在云端认领。同一台机器沿用同一 instance；克隆来的 device.json / 事件会认领失败并换新码。
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
const fileOf = (root) => join(root, 'state', 'device.json')
const claimKey = (code) => `device-claims/${code}.json`
const hostOf = () => createHash('sha256').update(`${hostname() || 'unknown'}|${homedir() || ''}`).digest('hex').slice(0, 16)
const newInstance = () => randomBytes(8).toString('hex')

export function readDevice(root) {
  try { return JSON.parse(readFileSync(fileOf(root), 'utf8')) } catch { return null }
}

export function saveDevice(root, code, { source = 'generated', instance = '', host = '', rotatedFrom = '' } = {}) {
  const prev = readDevice(root) || {}
  const data = {
    code,
    source,
    at: prev.code === code && prev.at ? prev.at : new Date().toISOString(),
  }
  const inst = instance || prev.instance
  const h = host || prev.host
  if (inst) data.instance = inst
  if (h) data.host = h
  if (rotatedFrom) data.rotatedFrom = rotatedFrom
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(fileOf(root), JSON.stringify(data), 'utf8')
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
  try {
    for (const key of await cloud.list('device-claims/')) {
      const m = String(key).match(/^device-claims\/([a-z0-9]{2,8})\.json$/)
      if (m) out.add(m[1])
    }
  } catch { /* 认领目录不可用 */ }
  return out
}

async function readClaim(cloud, code) {
  if (!cloud || typeof cloud.get !== 'function') return null
  try {
    const r = await cloud.get(claimKey(code))
    if (!r || !r.ok) return null
    const j = JSON.parse(String(r.body))
    return j && typeof j === 'object' ? j : null
  } catch { return null }
}

async function writeClaim(cloud, code, instance, host) {
  if (!cloud || typeof cloud.put !== 'function') return { ok: false, unsupported: true }
  try {
    const body = Buffer.from(JSON.stringify({ code, instance, host, at: new Date().toISOString() }))
    const r = await cloud.put(claimKey(code), body, { forbidOverwrite: true })
    return { ok: !!(r && r.ok), status: r && r.status }
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) }
  }
}

/** 旧码是否仍归这台设备：云端没有认领则原子认领；有认领但不是本机就换码。 */
async function claimExisting(cloud, code, instance, host) {
  const claim = await readClaim(cloud, code)
  if (claim) {
    if (claim.instance === instance && (!claim.host || claim.host === host)) return { keep: true }
    return { keep: false }
  }
  const wr = await writeClaim(cloud, code, instance, host)
  if (wr.ok) return { keep: true }
  const again = await readClaim(cloud, code)
  if (again) {
    if (again.instance === instance && (!again.host || again.host === host)) return { keep: true }
    return { keep: false }
  }
  // 网络抖动时宁可暂时沿用旧码；下次启动会再认领。
  return { keep: true, unknown: true }
}

async function freshCode(cloud, { instance, host, len = 4, tries = 20 } = {}) {
  const taken = await takenCodes(cloud)
  for (let i = 0; i < tries; i += 1) {
    const code = genCode(len)
    if (taken.has(code)) continue
    if (cloud) {
      const c = await readClaim(cloud, code)
      if (c) continue
      const wr = await writeClaim(cloud, code, instance, host)
      if (!wr.ok) continue
    }
    return code
  }
  return genCode(len)
}

/**
 * 取定设备码：优先沿用已有；否则生成 4 位并避开云端已占用的。
 * 同一份 dataRoot 被克隆到第二台设备时，第二台会在新版本认领冲突后换新码。
 * 返回 { code, source, rotatedFrom? } —— source 说明是沿用、生成、换码还是配置指定。
 */
export async function ensureDevice(root, cloud, { configured = '', len = 4, tries = 20 } = {}) {
  const host = hostOf()
  if (configured) {
    const prev = readDevice(root) || {}
    const instance = prev.instance || newInstance()
    saveDevice(root, configured, { source: 'configured', instance, host })
    return { code: configured, source: 'configured' }
  }

  let existing = readDevice(root)
  if (!existing || !existing.code) {
    // 老库没有 device.json：从事件里认回自己，不能因为升级就换身份
    const legacy = detectDeviceFromEvents(root)
    if (legacy) {
      existing = { code: legacy, source: 'adopted' }
    } else {
      const instance = newInstance()
      const code = await freshCode(cloud, { instance, host, len, tries })
      saveDevice(root, code, { source: 'generated', instance, host })
      return { code, source: 'generated' }
    }
  }

  const instance = existing.instance || newInstance()
  if (cloud && typeof cloud.get === 'function' && typeof cloud.put === 'function') {
    const r = await claimExisting(cloud, existing.code, instance, host)
    if (!r.keep) {
      const code = await freshCode(cloud, { instance, host, len, tries })
      saveDevice(root, code, { source: 'rotated', instance, host, rotatedFrom: existing.code })
      return { code, source: 'rotated', rotatedFrom: existing.code }
    }
  }
  saveDevice(root, existing.code, { source: existing.source || 'existing', instance, host })
  return { code: existing.code, source: existing.source || 'existing' }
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
