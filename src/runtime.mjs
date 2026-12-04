// 运行时资产（onnxruntime + 模型）以压缩形式随包分发，首次运行解压到 DSH_HOME。
// 不依赖外部 zstd/tar：gunzip 用 node:zlib，解 tar 自己读（ustar）。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
export const runtimeDir = () => join(HOME, 'xiaoyu-wake', 'runtime')

/** 极简 tar 解包：只处理 ustar 普通文件与目录，够用且无外部依赖 */
export function untar(buf, dest) {
  let off = 0
  let count = 0
  let pendingName = '' // GNU 长文件名扩展：'L' 条目下一块才是真名
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512)
    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    if (!nameRaw) break
    const sizeRaw = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    const size = parseInt(sizeRaw, 8) || 0
    const type = String.fromCharCode(header[156] || 0)
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    let name = prefix ? `${prefix}/${nameRaw}` : nameRaw
    off += 512
    // GNU LongLink：本条数据就是下一文件的名字
    if (type === 'L') {
      pendingName = buf.subarray(off, off + size).toString('utf8').replace(/\0.*$/, '')
      off += Math.ceil(size / 512) * 512
      continue
    }
    if (pendingName) { name = pendingName; pendingName = '' }
    const data = buf.subarray(off, off + size)
    off += Math.ceil(size / 512) * 512
    if (name.includes('..')) continue // 路径穿越防护
    const target = join(dest, name)
    if (type === '5' || name.endsWith('/')) { mkdirSync(target, { recursive: true }); continue }
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, data)
    count += 1
  }
  return { files: count }
}

/** 首次运行时解压；已有同版本就跳过，版本变了才换。失败不抛，交给上层降级成纯 BM25。 */
export function ensureRuntime({ assetFile, log, version } = {}) {
  const dir = runtimeDir()
  const marker = join(dir, '.ready')
  let ready = null
  try { ready = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : null } catch { ready = null }
  const sameVersion = ready && (!version || ready.version === version)
  if (sameVersion) return { ok: true, dir, reused: true }
  if (!assetFile || !existsSync(assetFile)) return { ok: false, reason: '没有资产包' }
  // 解到临时目录，成功再替换，解压失败不弄丢上一版
  const tmp = `${dir}.new-${process.pid}`
  try {
    const t0 = Date.now()
    rmSync(tmp, { recursive: true, force: true })
    mkdirSync(tmp, { recursive: true })
    const raw = gunzipSync(readFileSync(assetFile))
    const r = untar(raw, tmp)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(join(dir, '..'), { recursive: true })
    renameSync(tmp, dir)
    writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), version: version || '', files: r.files, sha: createHash('sha256').update(raw).digest('hex').slice(0, 16) }), 'utf8')
    const msg = `运行环境解压完成：${r.files} 个文件，${Date.now() - t0}ms`
    log?.({ why: 'runtime-unpack', files: r.files, ms: Date.now() - t0, version })
    return { ok: true, dir, files: r.files, fresh: true, msg }
  } catch (err) {
    try { rmSync(tmp, { recursive: true, force: true }) } catch { /* 忽略 */ }
    log?.({ why: 'runtime-unpack-err', err: String(err && err.message || err) })
    return { ok: false, reason: String(err && err.message || err) }
  }
}
