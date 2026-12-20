// 测试用的「假云端」：一个本地目录，key 就是相对路径。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createHash } from 'node:crypto'
const etagOf = (buf) => createHash('md5').update(buf).digest('hex')

export function fsCloud(root) {
  const p = (k) => join(root, k)
  return {
    async put(key, buf, { ifMatch, forbidOverwrite } = {}) {
      const cur = existsSync(p(key)) ? readFileSync(p(key)) : null
      const curEtag = cur ? etagOf(cur) : null
      if (forbidOverwrite && cur) return { ok: false, status: 409 }
      if (ifMatch && curEtag && ifMatch !== curEtag) return { ok: false, status: 412 }
      mkdirSync(dirname(p(key)), { recursive: true })
      writeFileSync(p(key), buf)
      return { ok: true, etag: etagOf(buf) }
    },
    async head(key) {
      if (!existsSync(p(key))) return { ok: false, status: 404 }
      return { ok: true, status: 200, etag: etagOf(readFileSync(p(key))) }
    },
    async get(key) {
      if (!existsSync(p(key))) return { ok: false, status: 404 }
      return { ok: true, body: readFileSync(p(key)) }
    },
    // 绝对键：假云端没有前缀概念，与相对键同义，仅供测试替身对齐真实接口
    async putAbs(key, buf, opts = {}) { return this.put(key, buf, opts) },
    async getAbs(key) { return this.get(key) },
    async headAbs(key) { return this.head(key) },
    async listAbs(p) { return this.list(p) },
    async deleteAbs(key) {
      if (!existsSync(p(key))) return { ok: false, status: 404 }
      rmSync(p(key), { force: true })
      return { ok: true, status: 204 }
    },
    async list(prefix) {
      const out = []
      const walk = (d) => {
        if (!existsSync(d)) return
        for (const f of readdirSync(d)) {
          const full = join(d, f)
          if (statSync(full).isDirectory()) walk(full)
          else {
            const rel = full.slice(root.length + 1).split('\\').join('/')
            if (rel.startsWith(prefix)) out.push(rel)
          }
        }
      }
      walk(root)
      return out.sort()
    },
  }
}
