// 巩固（v4）：事件 → episode（一次对话片段）。可整块重算，规则改了重跑不丢原文。
// 2026-12-20 起：本文件的 consolidate() 不再定时写入——段记忆统一由 src/episode.mjs 单写。
// 这里保留 loadItems/切段/抽取函数的实现（历史数据兼容与蒸馏仍读取旧 observation 条目）。
// 铁律：显著度只认事件里「他当场那条」的 meta.gate，绝不在 episode 正文上重跑关键词。
//       上一版就是在这里把 133 条教训文本误判成"他说记住"。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashOf } from './store.mjs'
import { terms } from './schema.mjs'
import { isInjected, gateOf } from './rules.mjs'
import { readTombstoneIds, baseNameOf } from './merge.mjs'

const GAP_MS = 30 * 60 * 1000
// 分段（segment-level）：论文实测优于单轮与整会话；这里按「话题切换 + 长度」双条件切
const MAX_EVENTS = 24
const MAX_SPAN_MS = 45 * 60 * 1000
// 他换话题的信号：提问、新任务、插入请求
const NEW_TOPIC = /(再插一个问题|另外|下一个|换一个|先问|想问|为什么|怎么|能不能|要不要|帮我|查一下|开始吧|动手吧)/
const STOP = new Set(('我们,你们,他们,这个,那个,就是,不是,可以,什么,怎么,因为,所以,但是,如果,然后,现在,已经,还是,一个,一下,这样,那样,时候,自己,没有,知道,觉得,应该,可能,其实,关于,对于,以及,或者,而且,不过,只是,这种,那种,这里,那里,这么,那么,的话,一点,一起').split(','))

// 分词只有一份，在 schema.terms；这里只做「去掉单字与停用词」的业务过滤
function bigrams(text) {
  return terms(text).filter((t) => t.length >= 2)
}

export function topTerms(text, n = 6) {
  const freq = new Map()
  for (const t of bigrams(text)) {
    if (STOP.has(t) || /^\d+$/.test(t)) continue
    freq.set(t, (freq.get(t) || 0) + 1)
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([term, c]) => ({ term, count: c }))
}

export const entitiesOf = (text) => {
  const s = new Set()
  for (const m of String(text).matchAll(/[「“"《]([^」”"》]{1,12})[」”"》]/g)) s.add(m[1])
  for (const m of String(text).matchAll(/\b[A-Z][A-Za-z0-9_-]{1,20}\b/g)) s.add(m[0])
  return [...s].slice(0, 8)
}

const looksLikeJunk = (t) => !t || t.trim().length < 6 || /^(重启了|继续|好的|嗯|开始吧|下一项吧|看你自己|行)$/.test(t.trim())

const bestTitle = (events) => {
  // 标题优先用「他说的话」：一段记忆的名字应该由他定
  const his = events.filter((e) => e.role === 'user')
  for (const e of his) {
    const t = String(e.text || '').trim()
    if (looksLikeJunk(t)) continue
    return gistOf(t).replace(/\s+/g, ' ').replace(/[。！？；]+$/, '').slice(0, 24)
  }
  for (const e of events) {
    const t = String(e.text || '').trim()
    if (looksLikeJunk(t)) continue
    return gistOf(t).replace(/\s+/g, ' ').replace(/[。！？；]+$/, '').slice(0, 24)
  }
  return gistOf(events.map((e) => e.text).join(' ')).slice(0, 24)
}

const gistOf = (text) => {
  const clean = String(text).replace(/\s+/g, ' ').trim()
  if (clean.length <= 80) return clean
  const sents = clean.split(/(?<=[。！？!?；;])/).filter(Boolean)
  const first = sents[0] || clean.slice(0, 80)
  return first.length <= 80 ? first : first.slice(0, 80)
}

export function splitEpisodes(events, { maxEvents = MAX_EVENTS, maxSpanMs = MAX_SPAN_MS, topicShift = false } = {}) {
  const by = new Map()
  for (const e of events) {
    const k = `${e.device}|${e.session}`
    if (!by.has(k)) by.set(k, [])
    by.get(k).push(e)
  }
  const eps = []
  for (const list of by.values()) {
    list.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.seq - b.seq)
    let cur = null
    let last = 0
    for (const e of list) {
      const t = Date.parse(e.ts)
      const tooLong = cur && (cur.events.length >= maxEvents || t - Date.parse(cur.events[0].ts) > maxSpanMs)
      // 他提出新话题、且当前段已有几轮 → 从这里断开（不在同一段里混两个主题）
      const shifted = topicShift && cur && e.role === 'user' && NEW_TOPIC.test(String(e.text || '')) && cur.events.length >= 4
      if (!cur || t - last > GAP_MS || tooLong || shifted) {
        if (cur) eps.push(cur)
        cur = { events: [e] }
      } else cur.events.push(e)
      last = t
    }
    if (cur) eps.push(cur)
  }
  return eps
}

export function consolidate(store, { rebuild = false, maxEvents, maxSpanMs, topicShift } = {}) {
  const dir = join(store.root, 'consolidated')
  mkdirSync(dir, { recursive: true })
  if (rebuild) {
    // 重算必须先把上一轮由事件派生的条目清掉，否则旧文件会残留在索引里（实测过：97 段却留 127 条）
    for (const f of readdirSync(dir)) {
      if (f.startsWith('ep-') && f.endsWith('.json')) rmSync(join(dir, f), { force: true })
    }
  }
  const events = []
  const skippedInjected = []
  for (const day of store.days()) {
    for (const e of store.readDay(day).events) {
      // 防御：历史事件里可能残留系统注入文本，巩固时剔除，不当作他说的话
      if (isInjected(e.text)) { skippedInjected.push(e.id); continue }
      events.push(e)
    }
  }
  const eps = splitEpisodes(events, { maxEvents, maxSpanMs, topicShift })

  let created = 0
  let skipped = 0
  const items = []
  for (const ep of eps) {
    const id = `ep-${hashOf(ep.events[0].id)}`
    const file = join(dir, `${id}.json`)
    if (existsSync(file) && !rebuild) { skipped += 1; continue }

    const text = ep.events.map((e) => e.text).join('\n')
    const terms = topTerms(text)
    // 闸门只来自事件；不在正文上重跑
    // 闸门按「他单条消息」判定；事件没标过就现算（历史数据也能补齐），不拿整段跑关键词
    const gatesOf = (e) => {
      if (e.role !== 'user') return { signals: [], importance: 0 }
      if (e.meta && e.meta.importedFrom) return { signals: [], importance: 0 } // 历史导入不补算，避免把旧叙事当要求
      if (e.meta && e.meta.gate && e.meta.gate.length) return { signals: e.meta.gate, importance: Number(e.meta.importance) || 0 }
      const g = gateOf(e.text)
      return { signals: g.signals, importance: g.importance }
    }
    const gated = ep.events.filter((e) => gatesOf(e).signals.length)
    const signals = [...new Set(gated.flatMap((e) => gatesOf(e).signals))]
    const importance = gated.reduce((a, e) => Math.max(a, gatesOf(e).importance), 0)

    const first = ep.events[0]
    const item = {
      id,
      rulesVersion: 1,
      session: `${first.device}:${first.session}`,
      from: first.ts,
      to: ep.events[ep.events.length - 1].ts,
      n: ep.events.length,
      gist: gistOf(text),
      title: gated.length && String(gated[0].text).trim().length >= 8 ? gistOf(gated[0].text).slice(0, 24) : bestTitle(ep.events),
      signalText: gated.length ? String(gated[0].text) : '',
      topics: terms.map((t) => t.term),
      entities: entitiesOf(text),
      scene: first.meta?.scene || '',
      question: ep.events.find((e) => e.meta?.question)?.meta.question || '',
      salience: gated.length ? 'high' : 'low',
      importance,
      // 分层：锚点=反思；有显著度的段落=观察；其余=原文（默认不参与召回）
      // 分层定义：原文=每句话（在事件层）；巩固产出的段落=观察。锚点=反思（另有来源标记）。
      tier: 'observation',
      signals,
      cue: [...terms.slice(0, 3).map((t) => t.term), String(first.ts).slice(0, 10)],
      sources: ep.events.map((e) => e.id),
      text,
      // 我的话里也有结论：抽出来单独成一维，权重略低，但绝不丢
      noteText: (() => {
        const markers = /(不支持|必须|结论|根因|原因是|所以要|注意|判据|规则是|实测|导致|因此|不能)/
        const sents = ep.events.filter((e) => e.role !== 'user')
          .flatMap((e) => String(e.text).replace(/\s+/g, ' ').split(/(?<=[。！？；])/))
          .map((x) => x.trim()).filter((x) => x.length >= 10 && markers.test(x))
        return [...new Set(sents)].join(' ').slice(0, 240)
      })(),
      // 检索用的文本：以「他说的话」为主，我的话见 noteText（只收结论句）
      indexText: (() => {
        const his = ep.events.filter((e) => e.role === 'user').map((e) => String(e.text).replace(/\s+/g, ' ').trim())
        const mine = ep.events.filter((e) => e.role !== 'user').map((e) => String(e.text).replace(/\s+/g, ' ').trim().slice(0, 120))
        return [...his, ...(his.length ? [] : mine)].join(' ｜ ').slice(0, 600)
      })(),
    }
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(item), 'utf8')
    renameSync(tmp, file)
    items.push(item)
    created += 1
  }

  writeFileSync(join(dir, '_state.json'), JSON.stringify({ rulesVersion: 1, episodes: eps.length, at: new Date().toISOString() }), 'utf8')
  return { episodes: eps.length, created, skipped, injected: skippedInjected.length }
}

export function loadItems(root, { report } = {}) {
  const dir = join(root, 'consolidated')
  const out = []
  let bad = 0
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json') || f.startsWith('_')) continue
      try { out.push(JSON.parse(readFileSync(join(dir, f), 'utf8'))) } catch { bad += 1 }
    }
  }
  // 墓碑是唯一删除口径：条目 id、锚点文件名、来源 file: 都要认（沉默删除不能靠删文件）
  const dead = readTombstoneIds(root)
  let live = out
  if (dead.size) {
    live = out.filter((it) => {
      if (!it) return false
      if (dead.has(String(it.id || ''))) return false
      if (it.file && (dead.has(String(it.file)) || dead.has(baseNameOf(it.file)))) return false
      for (const s of (Array.isArray(it.sources) ? it.sources : [])) {
        const v = String(s)
        if (dead.has(v) || dead.has(v.replace(/^file:/, '')) || dead.has(baseNameOf(v))) return false
      }
      return true
    })
  }
  if (report && typeof report === 'object') { report.bad = bad; report.total = live.length }
  return live
}

/** 隔离坏文件：移到 consolidated/_bad/，不再参与索引，但保留证据 */
export function quarantineBad(root) {
  const dir = join(root, 'consolidated')
  const badDir = join(dir, '_bad')
  if (!existsSync(dir)) return { moved: 0 }
  let moved = 0
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json') || f.startsWith('_')) continue
    try { JSON.parse(readFileSync(join(dir, f), 'utf8')) } catch {
      mkdirSync(badDir, { recursive: true })
      renameSync(join(dir, f), join(badDir, f))
      moved += 1
    }
  }
  return { moved }
}
