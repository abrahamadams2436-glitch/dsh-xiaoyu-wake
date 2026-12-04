// 事件层（v4）：append-only、幂等、写后读回、跨重启续号。
// 约定：一条事件 = 他或我说的一句话；id = 设备 : 会话 : 序号（序号跨重启延续）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
import { dayOf } from './time.mjs'
export { dayOf }
export const hashOf = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)

export function openStore(root) {
  const dir = join(root, 'events')
  mkdirSync(dir, { recursive: true })
  const fileOf = (day) => join(dir, `${day}.jsonl`)

  function readDay(day) {
    const f = fileOf(day)
    if (!existsSync(f)) return { events: [], bad: 0 }
    const out = []
    let bad = 0
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        if (!e || !e.id) throw new Error('no id')
        out.push(e)
      } catch { bad += 1 }
    }
    return { events: out, bad }
  }

  const days = () => {
    try { return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort() } catch { return [] }
  }

  function idsOf(prefix) {
    const s = new Set()
    for (const day of days()) for (const e of readDay(day).events) if (String(e.id).startsWith(prefix)) s.add(e.id)
    return s
  }

  // 跨重启续号：扫库里同会话的最大序号，接着编
  function nextSeq(device, session) {
    const prefix = `${device}:${session}:`
    let max = 0
    for (const day of days()) {
      for (const e of readDay(day).events) {
        if (!String(e.id).startsWith(prefix)) continue
        const n = Number(String(e.id).slice(prefix.length))
        if (Number.isFinite(n) && n > max) max = n
      }
    }
    return max + 1
  }

  function append(events) {
    const clean = []
    const seen = new Set()
    let dup = 0
    for (const e of events) {
      if (!e || !e.id) throw new Error('事件缺 id')
      if (!DAY_RE.test(dayOf(e.ts))) throw new Error(`时间不合法：${e.ts}`)
      if (seen.has(e.id)) { dup += 1; continue }
      seen.add(e.id)
      clean.push(e)
    }
    const byDay = new Map()
    for (const e of clean) {
      const d = dayOf(e.ts)
      if (!byDay.has(d)) byDay.set(d, [])
      byDay.get(d).push(e)
    }
    let appended = 0
    let skipped = dup
    for (const [day, list] of byDay) {
      const have = idsOfDay(day)
      const novel = list.filter((e) => !have.has(e.id))
      skipped += list.length - novel.length
      if (!novel.length) continue
      appendFileSync(fileOf(day), novel.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
      appended += novel.length
      const back = readDay(day).events
      if (back[back.length - 1].id !== novel[novel.length - 1].id) throw new Error(`写后读回失败：${day}`)
    }
    if (appended) markPending(clean)
    return { appended, skipped }
  }

  function idsOfDay(day) {
    const s = new Set()
    for (const e of readDay(day).events) s.add(e.id)
    return s
  }

  function stats() {
    let total = 0
    let bad = 0
    for (const day of days()) { const r = readDay(day); total += r.events.length; bad += r.bad }
    return { days: days().length, events: total, bad }
  }

  // 序号持久化：文件丢了也不会重号（前车之鉴：删文件后 id 被复用，顶掉一条旧消息）
  const seqFile = join(root, 'state', 'seq.json')
  function loadSeq() {
    try { return JSON.parse(readFileSync(seqFile, 'utf8')) } catch { return {} }
  }
  function nextSeqPersist(device, session) {
    const all = loadSeq()
    const key = `${device}:${session}`
    const fromFiles = nextSeq(device, session) - 1
    const n = Math.max(fromFiles, Number(all[key]) || 0) + 1
    all[key] = n
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(seqFile, JSON.stringify(all), 'utf8')
    return n
  }

  // pending：哪些事件还没传上云端。传成功才清，失败留着等下次。
  const pendFile = join(root, 'state', 'pending.json')
  function readPending() {
    try { return JSON.parse(readFileSync(pendFile, 'utf8')) } catch { return [] }
  }
  function markPending(events) {
    const cur = readPending()
    const have = new Set(cur.map((x) => x.id))
    for (const e of events) if (!have.has(e.id)) cur.push({ id: e.id, day: dayOf(e.ts) })
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(pendFile, JSON.stringify(cur), 'utf8')
  }
  function clearPending(ids) {
    const drop = new Set(ids)
    const left = readPending().filter((x) => !drop.has(x.id))
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(pendFile, JSON.stringify(left), 'utf8')
    return left.length
  }

  return { root, dir, fileOf, append, readDay, days, nextSeq, nextSeqPersist, stats, readPending, markPending, clearPending }
}

export function makeEvent({ device, session, seq, ts = Date.now(), role = 'user', text, meta = {} }) {
  const iso = typeof ts === 'number' ? new Date(ts).toISOString() : ts
  const e = { device, session, seq, ts: iso, role, text: String(text ?? ''), meta }
  e.id = `${device}:${session}:${seq}`
  return e
}
