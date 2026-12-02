/**
 * 附件本地缓存：给「云端优先」的附件店套一层本地优先。
 *
 * 背景：dsh-cos 的 CosAttachmentStore.readImage() 每次都先向 COS 取原图，
 * 本地那份只有云端 404 时才轮得到；于是每一轮把上下文图片交给模型时都要回源一次。
 * 这里不动 COS 插件，只在服务实例外面包一层：
 *   先读 <DSH_HOME>/attachments/v1/objects/<sha256>，命中直接返回；
 *   未命中才调用原来的 readImage，取回后把同一份字节写进本地，下次不再回源。
 *
 * 容量：索引文件 attcache-index.json 只记「自己回写过的」对象；总量超过 maxBytes（默认 2GB）时，
 * 按最后命中时间从最老到最新删，删到 80%。绝不扫目录删——原生那批文件不在索引里，碰不到。
 *
 * 兼容约定（这是这个文件存在的理由）：
 *   - 没挂 attachments 服务、或服务不是 COS 店（没有 readCosImage）→ 不动，静默退出；
 *   - 服务形状变了（readImage 不是函数）→ 不动，退出；
 *   - 已经包过（打上 MARK）→ 不重复包；
 *   - 缓存读写、索引读写任何异常都吞掉，绝不影响原路径；
 *   - 缓存目录布局与 DSH 原生一致（objects/<前两位>/<sha256>），可被原生 readImageFile 直接读到。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { readFile, writeFile, mkdir, rename, chmod, stat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

const MARK = Symbol.for('xiaoyu-wake.attachment-cache')
const ID_PATTERN = /^sha256:([a-f0-9]{64})$/i
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024
const FLUSH_MS = 30000
// 回源失败的退避档位：同图连续失败，间隔依次拉长；成功一次就清零。
const DEFAULT_BACKOFF_MS = [30000, 120000, 300000, 900000]

/** 从引用里取 sha256：ref.attachmentId 形如 "sha256:<64位>"。 */
function digestOf(ref) {
  const id = ref && typeof ref === 'object' ? String(ref.attachmentId || '') : String(ref || '')
  const m = ID_PATTERN.exec(id)
  return m ? m[1].toLowerCase() : null
}

function objectPath(root, sha256) {
  return join(root, 'objects', sha256.slice(0, 2), sha256)
}

function loadIndex(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch { return {} }
}

/** 本地命中才算命中：字节数对得上、摘要对得上，两个都验。 */
async function readLocal(root, ref) {
  const sha256 = digestOf(ref)
  if (sha256 === null) return null
  const data = new Uint8Array(await readFile(objectPath(root, sha256)))
  if (typeof ref.bytes === 'number' && data.byteLength !== ref.bytes) return null
  if (createHash('sha256').update(data).digest('hex') !== sha256) return null
  return { ref, data }
}

/** 回写：先验摘要，再临时文件 + rename，最后只读权限；已存在就当成功。 */
async function writeLocal(root, out) {
  const sha256 = digestOf(out && out.ref)
  if (sha256 === null || out.data == null) return false
  const data = Buffer.from(out.data)
  if (createHash('sha256').update(data).digest('hex') !== sha256) return false
  const target = objectPath(root, sha256)
  try {
    await stat(target)
    // 已存在也要验：坏掉的缓存文件如果留着，每次都会「命中失败再回源」，等于没修。
    const existing = await readFile(target)
    if (createHash('sha256').update(existing).digest('hex') === sha256) return true
  } catch { /* 不存在才写 */ }
  await mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, data, { mode: 0o444 })
  try {
    await rename(tmp, target)
  } catch {
    try { await chmod(tmp, 0o444) } catch { /* 忽略 */ }
  }
  try { await chmod(target, 0o444) } catch { /* 忽略 */ }
  return true
}

/**
 * 安装缓存层。可重复调用，幂等。
 * @param ctx 插件上下文（只用到 ctx.attachments / ctx.logger）
 * @param opts { home?, config?, logger?, retry?: boolean, intervalMs?: number, maxAttempts?: number }
 * @returns { installed, reason, stats?, uninstall? }
 */
export function installAttachmentCache(ctx, opts = {}) {
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  if (config.enabled === false) return { installed: false, reason: 'disabled' }
  const home = String(opts.home || process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  const root = String(config.root || '').trim() || join(home, 'attachments', 'v1')
  const logger = opts.logger || (ctx && ctx.logger) || null
  const retry = opts.retry !== false
  const intervalMs = Math.max(200, Number(opts.intervalMs) || 1500)
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || 40)
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : (Number(config.maxBytes) > 0 ? Number(config.maxBytes) : DEFAULT_MAX_BYTES)
  const indexFile = String(opts.indexFile || config.indexFile || '').trim() || join(root, 'attcache-index.json')
  const backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length
    ? opts.backoffMs.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
    : (Array.isArray(config.backoffMs) && config.backoffMs.length
      ? config.backoffMs.map(Number).filter((n) => Number.isFinite(n) && n >= 0)
      : DEFAULT_BACKOFF_MS)

  // 取证用：装没装上、命中还是回源、删了谁，都落一行到 root/attcache-trace.log。写不了就自动闭嘴。
  let traceOn = true
  let traceLeft = 500
  const trace = (msg) => {
    if (!traceOn) return
    if (traceLeft <= 0) { traceOn = false; return }
    traceLeft -= 1
    try { appendFileSync(join(root, 'attcache-trace.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8') } catch { traceOn = false }
  }

  let timer = null
  let attempts = 0
  let result = { installed: false, reason: 'pending' }
  let flushTimer = null

  const stop = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  // 索引只记自己回写过的对象；清理也只删这些。
  let index = loadIndex(indexFile)
  let dirty = false
  let lastFlush = 0

  const flush = (force) => {
    if (!dirty) return
    const now = Date.now()
    if (!force && now - lastFlush < FLUSH_MS) return
    try {
      let total = Object.values(index).reduce((s, o) => s + (Number(o && o.bytes) || 0), 0)
      if (maxBytes > 0 && total > maxBytes) {
        const items = Object.entries(index).sort((a, b) => String(a[1] && a[1].last).localeCompare(String(b[1] && b[1].last)))
        for (const [sha, o] of items) {
          if (total <= maxBytes * 0.8) break
          try { unlinkSync(objectPath(root, sha)) } catch { /* 已经被删就算了 */ }
          delete index[sha]
          total -= Number(o && o.bytes) || 0
          trace(`evict ${sha.slice(0, 12)} total=${total}`)
        }
      }
      writeFileSync(indexFile, JSON.stringify(index), 'utf8')
      dirty = false
      lastFlush = now
    } catch { /* 索引写不了就下次 */ }
  }

  const tryInstall = (scopeCtx = ctx) => {
    attempts += 1
    let store
    let viaGet = 'n/a'
    try {
      if (typeof scopeCtx?.get === 'function') {
        const svc = scopeCtx.get('attachments')
        viaGet = svc ? 'hit' : 'miss'
        store = svc || scopeCtx.attachments
      } else {
        viaGet = 'no-get'
        store = scopeCtx && scopeCtx.attachments
      }
    } catch (e) {
      viaGet = 'throw:' + String((e && e.message) || e).slice(0, 30)
      try { store = scopeCtx && scopeCtx.attachments } catch { store = undefined }
    }
    if (!store || typeof store.readImage !== 'function') {
      // 探针：web profile 里 attachments 可能挂在别的 scope，先摸清它到底在哪
      let probe = ''
      try {
        const r = ctx && ctx.root
        if (r && typeof r.get === 'function') {
          probe += ` rootGet(attachments)=${r.get('attachments') ? 'hit' : 'miss'}`
          probe += ` rootGet(attachment)=${r.get('attachment') ? 'hit' : 'miss'}`
        } else {
          probe += ` root=${r ? 'no-get' : 'none'}`
        }
        try { probe += ` keys=${Object.keys(r || ctx).filter((k) => k.includes('attach')).join('|') || 'none'}` } catch { /* 忽略 */ }
      } catch (e) { probe += ` probeThrow=${String((e && e.message) || e).slice(0, 30)}` }
      result = { installed: false, reason: store ? 'unexpected-store-shape' : 'no-store' }
      trace(`try#${attempts} -> ${result.reason} get=${viaGet} store=${store ? 'yes' : 'no'} readImage=${store ? typeof store.readImage : '-'}${probe}`)
      return false
    }
    // 只有「云端优先」的店需要包；本地店本来就先本地。
    if (typeof store.readCosImage !== 'function') {
      result = { installed: false, reason: 'not-cos-store' }
      trace(`try#${attempts} -> not-cos-store keys=${Object.keys(store).slice(0, 8).join(',')}`)
      return true
    }
    if (store[MARK]) {
      result = { installed: false, reason: 'already-installed' }
      trace(`try#${attempts} -> already-installed`)
      return true
    }

    const original = store.readImage.bind(store)
    const stats = { hit: 0, miss: 0, dedupe: 0, bytes: 0, evicted: 0, fail: 0, skipped: 0 }
    // 同一轮里同一张图可能被并发读多次（校验 + 不同尺寸），只让第一份回源，其余等它。
    const inflight = new Map()
    // 回源失败的退避：同一 sha 连续失败就跳过回源，避免每轮都去烧一次 COS 读。
    const backoff = new Map()

    const note = (sha, bytes) => {
      if (!sha) return
      index[sha] = { bytes: Number(bytes) || 0, last: new Date().toISOString() }
      dirty = true
    }

    // 先按 sha 占位，查本地和回源都放进同一个任务：谁先到谁建任务，后到的直接等它。
    // 之前是「先查本地再登记」——两个并发都查完才登记，首图密集时会各回源一次（手机 2026-12-02 实测 4ms 内两次 miss）。
    const wrapped = async function readImage(ref, signal) {
      const sha = digestOf(ref)
      if (sha !== null) {
        const pending = inflight.get(sha)
        if (pending !== undefined) {
          stats.dedupe += 1
          return await pending
        }
      }
      const task = (async () => {
        try {
          const hit = await readLocal(root, ref)
          if (hit !== null) {
            stats.hit += 1
            note(sha, hit.data.byteLength)
            flush(false)
            trace(`read ${sha ? sha.slice(0, 12) : 'no-id'} hit`)
            return hit
          }
        } catch { /* 本地不可读就当没命中 */ }
        trace(`read ${sha ? sha.slice(0, 12) : 'no-id'} miss -> origin  id=${String(ref && ref.attachmentId).slice(0, 20)} bytes=${ref && ref.bytes}`)
        if (sha !== null) {
          const b = backoff.get(sha)
          if (b !== undefined && Date.now() < b.until) {
            stats.skipped += 1
            trace(`skip origin ${sha.slice(0, 12)} fails=${b.fails} until=${new Date(b.until).toISOString()}`)
            throw new Error(`附件回源退避中（${sha.slice(0, 12)}，已失败 ${b.fails} 次），${new Date(b.until).toISOString()} 后重试`)
          }
        }
        let out
        try {
          out = await original(ref, signal)
        } catch (e) {
          if (sha !== null) {
            const b = backoff.get(sha) || { fails: 0, until: 0 }
            b.fails += 1
            const wait = backoffMs[Math.min(b.fails - 1, backoffMs.length - 1)]
            b.until = Date.now() + wait
            backoff.set(sha, b)
            stats.fail += 1
            trace(`origin failed ${sha.slice(0, 12)} fails=${b.fails} wait=${wait}ms ${String((e && e.message) || e).slice(0, 80)}`)
          }
          throw e
        }
        if (sha !== null) backoff.delete(sha)
        let wrote = false
        try {
          wrote = await writeLocal(root, out)
          if (wrote) {
            stats.miss += 1
            stats.bytes += out && out.data ? out.data.byteLength : 0
            note(sha, out && out.data ? out.data.byteLength : 0)
            flush(true)
          }
        } catch { /* 回写失败不影响本次返回 */ }
        trace(`  origin 返回，写盘=${wrote}`)
        return out
      })()
      if (sha !== null) {
        inflight.set(sha, task)
        task.finally(() => inflight.delete(sha)).catch(() => {})
      }
      return await task
    }

    store[MARK] = { root, stats, original }
    store.readImage = wrapped
    result = {
      installed: true,
      reason: 'ok',
      root,
      stats,
      uninstall() {
        if (store[MARK]) {
          delete store[MARK]
          store.readImage = original
        }
        flush(true)
        if (flushTimer !== null) clearInterval(flushTimer)
      },
    }
    // 命中只标脏，靠这个定时器把索引落盘；进程被关也不丢太多。
    flushTimer = setInterval(() => flush(false), FLUSH_MS)
    if (typeof flushTimer.unref === 'function') flushTimer.unref()
    try { logger?.info?.(`xiaoyu-wake: 附件本地缓存已挂上（${root}）`) } catch { /* 忽略 */ }
    trace(`installed root=${root} storeKeys=${Object.keys(store).slice(0, 8).join(',')} maxBytes=${maxBytes}`)
    // 插件 dispose（热更新）时把包装还原：不还原，下一个实例接手会被旧包装顶着，只会报 already-installed。
    if (typeof ctx?.effect === 'function') {
      try {
        ctx.effect(() => () => { try { result.uninstall?.() } catch { /* 忽略 */ } }, 'xiaoyu-wake: attachment-cache')
      } catch { /* 宿主不认 effect 就算了，靠重启还原 */ }
    }
    return true
  }

  if (tryInstall(ctx)) {
    stop()
    return result
  }
  // Cordis 里 dsh-cos 的服务挂在别的 scope，直接 ctx.get 看不到；用 inject 等它出现。
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['attachments'], (scope) => {
        try { if (!result.installed) tryInstall(scope) } catch { /* 忽略 */ }
      })
      trace(`inject(attachments) registered`)
    } catch (e) {
      trace(`inject failed: ${String((e && e.message) || e).slice(0, 40)}`)
    }
  }
  if (!retry) return result

  // COS 店可能在记忆插件之后才注册：等一会儿，最多 maxAttempts 次。
  timer = setInterval(() => {
    if (tryInstall() || attempts >= maxAttempts) stop()
  }, intervalMs)
  if (typeof timer.unref === 'function') timer.unref()
  return result
}

export default installAttachmentCache
