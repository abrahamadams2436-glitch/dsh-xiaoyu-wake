// 情节层（2026-12-20 起是段记忆的唯一写入层）：把一天的事件聚成段，用模型压成标题+摘要。
// 一段 = 同会话 + 间隔 <20 分钟 + 每 8 条 user；段 id 用「天+会话+段起始时刻」，重跑幂等。
// 只写完整段：还在长的最后一段等它闭合（20 分钟没有新事件，或后面已开新段）再写；
// 已存在的段如果后来又有事件，就重写同一个 id，不再「文件存在就跳过」。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gateOf } from './rules.mjs'
import { dayOf } from './time.mjs'
import { entitiesOf, topTerms } from './consolidate.mjs'

const GAP = 20 * 60 * 1000
const PER_SEG = 8 // 每 8 条 user 切一段
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export function listEventDays(dataRoot) {
  try {
    return readdirSync(join(dataRoot, 'events')).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).filter((d) => DAY_RE.test(d)).sort()
  } catch { return [] }
}

export function readDayEvents(dataRoot, day) {
  const f = join(dataRoot, 'events', `${day}.jsonl`)
  if (!existsSync(f)) return []
  const out = []
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && e.id && e.ts) out.push(e)
    } catch {}
  }
  return out.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
}

// 切段：同会话内，间隔超过 20 分钟、或攒够 PER_SEG 条 user，就切一段
export function segmentDay(events) {
  const bySession = new Map()
  for (const e of events) {
    if (!bySession.has(e.session)) bySession.set(e.session, [])
    bySession.get(e.session).push(e)
  }
  const segs = []
  for (const [session, list] of bySession) {
    let cur = []
    let users = 0
    const flush = () => {
      if (!cur.length) return
      const u = cur.filter((x) => x.role === 'user')
      if (u.length >= 2) segs.push({ session, events: cur, users: u })
      cur = []
      users = 0
    }
    for (const e of list) {
      if (cur.length && Date.parse(e.ts) - Date.parse(cur[cur.length - 1].ts) > GAP) flush()
      else if (e.role === 'user' && users >= PER_SEG) flush()
      cur.push(e)
      if (e.role === 'user') users += 1
    }
    flush()
  }
  return segs
}

// id 用「天 + 会话 + 段起始时刻」，跟切段顺序无关——重跑一百次也是同一个 id，幂等才真的成立
export function segId(seg) {
  const ts = String(seg.events[0].ts)
  const day = ts.slice(0, 10).replace(/-/g, '')
  const hms = ts.slice(11, 19).replace(/:/g, '')
  const sess = String(seg.session || '').replace(/[^a-z0-9]/gi, '').slice(-6)
  return `ep-${day}-${sess}-${hms}`
}

export function segRaw(seg) {
  return seg.events
    .map((e) => `${e.role === 'user' ? '他' : '我'}：${String(e.text).replace(/\s+/g, ' ').slice(0, 200)}`)
    .join('\n')
}

const PROMPT = (text) =>
  '下面是一段对话。用两行回答：\n第一行：这段在聊什么（不超过 20 字，要能被人用口语想起来）。\n第二行：这段的结论或决定（不超过 80 字）。\n不要写「他问」「我答」这种结构词。\n\n' +
  text.slice(0, 1200)

const FATAL_LLM = new Set(['NO_LLM', 'NO_MODEL', 'NO_ADAPTER', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'])

async function callModel(ask, text) {
  if (typeof ask !== 'function') throw new Error('no-model')
  let last = null
  for (let i = 0; i < 3; i += 1) {
    try {
      const out = String(await ask(PROMPT(text), { maxTokens: 400, temperature: 0.3 }) || '').trim()
      if (out) return out
      last = new Error('模型返回空')
    } catch (err) {
      last = err
      if (err && FATAL_LLM.has(err.code)) break
    }
    await new Promise((s) => setTimeout(s, 800))
  }
  throw last || new Error('模型调用失败')
}

/** 段里「他当面说的那条」带的闸门；历史事件没标过就现算（与 consolidate 同一口径）。 */
function gateInfo(seg) {
  const cache = new Map()
  const of = (e) => {
    if (cache.has(e)) return cache.get(e)
    let r = { signals: [], importance: 0 }
    if (e.role === 'user' && !(e.meta && e.meta.importedFrom)) {
      if (e.meta && Array.isArray(e.meta.gate) && e.meta.gate.length) {
        r = { signals: e.meta.gate, importance: Number(e.meta.importance) || 0 }
      } else {
        const g = gateOf(e.text)
        r = { signals: g.signals, importance: g.importance }
      }
    }
    cache.set(e, r)
    return r
  }
  const gated = seg.events.filter((e) => of(e).signals.length)
  return {
    gated,
    signals: [...new Set(gated.flatMap((e) => of(e).signals))],
    importance: gated.reduce((a, e) => Math.max(a, of(e).importance), 0),
  }
}

/** 统一的段记忆条目：旧观察层的字段 + 情节层的摘要/原文。tier 用 observation，蒸馏与旧库同路。 */
function segmentItem(seg, { id, title, gist, raw }) {
  const first = seg.events[0]
  const last = seg.events[seg.events.length - 1]
  const from = first.ts
  const to = last.ts
  const terms = topTerms(raw)
  const gate = gateInfo(seg)
  const text = `${gist} ${raw.slice(0, 300)}`.trim()
  return {
    id,
    rulesVersion: 2,
    session: `${first.device || ''}:${first.session || ''}`,
    from, to, n: seg.events.length,
    title: title.slice(0, 30),
    gist,
    text,
    rawText: raw.slice(0, 1200),
    topics: terms.map((t) => t.term),
    entities: entitiesOf(raw),
    scene: first.meta?.scene || '',
    question: seg.events.find((e) => e.meta?.question)?.meta.question || '',
    salience: gate.gated.length ? 'high' : 'low',
    importance: gate.importance,
    tier: 'observation',
    signals: gate.signals,
    cue: [...terms.slice(0, 3).map((t) => t.term), String(from).slice(0, 10)],
    category: '情节',
    sources: ['file:episode', ...seg.events.map((e) => e.id)],
    indexText: text,
    noteText: '',
  }
}

/**
 * 给一天生成段。只写已闭合的段；已存在但内容旧了的段（缺后来的消息）重写同 id。
 * @returns {{day:string, created:number, updated:number, skipped:number, open:number, failed:number, error?:string}}
 */
export async function buildDayEpisodes({ dataRoot, ask, day, log = () => {}, now = Date.now() }) {
  const conDir = join(dataRoot, 'consolidated')
  mkdirSync(conDir, { recursive: true })
  const empty = { day, created: 0, updated: 0, skipped: 0, open: 0, failed: 0 }
  if (typeof ask !== 'function') return { ...empty, error: 'no-model' }

  const events = readDayEvents(dataRoot, day)
  if (!events.length) return empty
  const segs = segmentDay(events)
  const lastSeg = new Map()
  for (const seg of segs) lastSeg.set(seg.session, seg) // segmentDay 按会话顺序产出，最后一个是该会话最后一段
  const past = day < dayOf(now)

  let created = 0
  let updated = 0
  let skipped = 0
  let open = 0
  let failed = 0
  let error = ''
  for (const seg of segs) {
    const isLast = lastSeg.get(seg.session) === seg
    const lastTs = Date.parse(seg.events[seg.events.length - 1].ts) || 0
    const closed = past || !isLast || (now - lastTs > GAP)
    if (!closed) { open += 1; continue }
    const id = segId(seg)
    const to = seg.events[seg.events.length - 1].ts
    const file = join(conDir, id + '.json')
    const existed = existsSync(file)
    if (existed) {
      let old = null
      try { old = JSON.parse(readFileSync(file, 'utf8')) } catch { old = null }
      if (old && old.to === to) { skipped += 1; continue }
    }
    const raw = segRaw(seg)
    let out = ''
    try {
      out = await callModel(ask, raw)
    } catch (err) {
      failed += 1
      if (!error) error = `${err && err.code ? err.code + ': ' : ''}${String((err && err.message) || err)}`
      if (err && FATAL_LLM.has(err.code)) break
      continue
    }
    if (!out) { failed += 1; if (!error) error = '模型返回空'; continue }
    const [title = '', ...rest] = out.split('\n').filter(Boolean)
    if (!title) { failed += 1; if (!error) error = '模型没有给标题'; continue }
    const gist = rest.join(' ').slice(0, 120)
    const item = segmentItem(seg, { id, title, gist, raw })
    writeFileSync(file, JSON.stringify(item), 'utf8')
    if (existed) updated += 1
    else created += 1
    log(`  ${existed ? '更新' : '新建'} ${id} ${title.slice(0, 20)}`)
  }
  return { day, created, updated, skipped, open, failed, ...(error ? { error } : {}) }
}

/** 补跑：最近 N 天里还没有新格式段的补；已有新格式段的也回去补闭合/缺消息。只含旧命名的日子不动。 */
export async function backfillEpisodes({ dataRoot, ask, days = 3, log = () => {}, now = Date.now() }) {
  const conDir = join(dataRoot, 'consolidated')
  const fileDays = new Map() // day -> { newer: boolean }
  try {
    for (const f of readdirSync(conDir)) {
      let m = f.match(/^ep-(\d{8})-.*\.json$/)
      let newer = true
      if (!m) {
        m = f.match(/^ep-(\d{8})\d{6}\.json$/)
        newer = false
      }
      if (!m) continue
      const d = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}`
      const rec = fileDays.get(d) || { newer: false }
      if (newer) rec.newer = true
      fileDays.set(d, rec)
    }
  } catch {}
  const all = listEventDays(dataRoot).slice(-Math.max(1, days))
  const todo = all.filter((d) => {
    const rec = fileDays.get(d)
    if (!rec) return true
    return rec.newer // 旧命名-only 的日子不动，避免跟历史重复
  })
  const results = []
  for (const day of todo) results.push(await buildDayEpisodes({ dataRoot, ask, day, log, now }))
  return results
}
