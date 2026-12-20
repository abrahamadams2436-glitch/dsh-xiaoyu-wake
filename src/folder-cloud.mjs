// 文件夹后端：把 mirror 目录当成「本地云」用，接口与 cosCloud 一致。
// 事件按设备分目录，两台设备指同一个同步盘不会互相覆盖；主档用 mtime 当 etag 做近似条件写。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

const norm = (k) => String(k || '').replace(/\\/g, '/').replace(/^\/+/, '')
const safeJoin = (root, key) => {
  const rel = norm(key).replace(/\/+$/, '')
  if (!rel) return null
  if (rel.split('/').some((p) => p === '..' || p === '')) return null
  return join(root, ...rel.split('/'))
}

export function folderCloud(root) {
  const fileOf = (key) => safeJoin(root, key)
  const put = async (key, buf, opts = {}) => {
    const f = fileOf(key)
    if (!f) return { ok: false, status: 400 }
    if (opts.forbidOverwrite && existsSync(f)) return { ok: false, status: 409 }
    mkdirSync(dirname(f), { recursive: true })
    if (opts.ifMatch) {
      try {
        const cur = String(Math.trunc(statSync(f).mtimeMs))
        if (cur !== String(opts.ifMatch)) return { ok: false, status: 412 }
      } catch { /* 文件不存在，没有冲突 */ }
    }
    writeFileSync(f, buf)
    return { ok: true, status: 200 }
  }
  const get = async (key) => {
    const f = fileOf(key)
    if (!f || !existsSync(f)) return { ok: false, status: 404 }
    try { return { ok: true, status: 200, body: readFileSync(f) } } catch { return { ok: false, status: 500 } }
  }
  const head = async (key) => {
    const f = fileOf(key)
    if (!f || !existsSync(f)) return { ok: false, status: 404 }
    try { const s = statSync(f); return { ok: true, status: 200, etag: String(Math.trunc(s.mtimeMs)), size: s.size } } catch { return { ok: false, status: 500 } }
  }
  const list = async (prefix = '') => {
    const rel = norm(prefix)
    const base = rel ? safeJoin(root, rel) : root
    if (!base || !existsSync(base)) return []
    if (statSync(base).isFile()) return [relative(root, base).split(sep).join('/')]
    const out = []
    const walk = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, ent.name)
        if (ent.isDirectory()) walk(p)
        else out.push(relative(root, p).split(sep).join('/'))
      }
    }
    walk(base)
    return out.sort()
  }
  const del = async (key) => {
    const f = fileOf(key)
    if (!f) return { ok: false, status: 400 }
    try { rmSync(f, { force: true }); return { ok: true, status: 200 } } catch { return { ok: false, status: 500 } }
  }
  // Abs 变体与相对版同义：文件夹后端没有桶前缀
  return { put, get, head, list, delete: del, putAbs: put, getAbs: get, headAbs: head, listAbs: list, deleteAbs: del }
}
