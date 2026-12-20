// COS 版云端适配：把 put/get/list 接口套到真实对象存储上。
// 所有键都在自己的前缀下（默认 xiaoyu/mem-v4/），不碰权威键 xiaoyu/MEMORY.md。
import { deleteObject, getObject, listObjects, putObject } from './cos.mjs'

export function cosCloud({ secretId, secretKey, bucket, region, prefix = 'xiaoyu/mem-v4/' }) {
  const full = (k) => `${prefix}${k}`
  return {
    async put(key, buf, opts = {}) { return putObject({ secretId, secretKey, bucket, region, key: full(key), body: buf, ifMatch: opts.ifMatch || '', forbidOverwrite: Boolean(opts.forbidOverwrite) }) },
    async get(key) {
      const r = await getObject({ secretId, secretKey, bucket, region, key: full(key) })
      return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status }
    },
    async list(p) {
      const r = await listObjects({ secretId, secretKey, bucket, region, prefix: full(p) })
      if (!r.ok) return []
      return r.keys.map((k) => k.slice(prefix.length)).sort()
    },
    async head(key) { const r = await listObjects({ secretId, secretKey, bucket, region, prefix: full(key), max: 1 }); return r },
    // 绝对键：不加前缀。权威键 xiaoyu/MEMORY.md 就靠这组方法，别用上面那组。
    async putAbs(key, buf, opts = {}) { return putObject({ secretId, secretKey, bucket, region, key, body: buf, ifMatch: opts.ifMatch || '', forbidOverwrite: Boolean(opts.forbidOverwrite) }) },
    async getAbs(key) {
      const r = await getObject({ secretId, secretKey, bucket, region, key })
      return r.ok ? { ok: true, body: r.body } : { ok: false, status: r.status }
    },
    async headAbs(key) { const r = await listObjects({ secretId, secretKey, bucket, region, prefix: key, max: 1 }); return r },
    async deleteAbs(key) { return deleteObject({ secretId, secretKey, bucket, region, key }) },
    async listAbs(p) { const r = await listObjects({ secretId, secretKey, bucket, region, prefix: p, max: 1000 }); return r.ok ? r.keys.sort() : [] },
  }
}
