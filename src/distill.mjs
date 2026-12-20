// 第 2 层 · 蒸馏渠道
// 照 EP-WIKI-003（Generative Agents 的 reflection + A-MEM 的演化）：
//   1. 每条记忆打 importance 1–10
//   2. 同一个实体上累积 importance，超过阈值触发
//   3. 触发后合成一条更高层的结论，**带引用**
//   4. 写成 draft，等人点头——不自动进主档
//   5. 不足 2 条来源不许触发（防幻觉）
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const THRESHOLD = 15 // EP 的默认值：平均 5 分约 3 条触发
const MIN_SOURCES = 2
// 一个实体组超过这个条数，就不整组归纳：同一实体可能横跨多天多件事（尤其 DSH/QQ 这种平台名），
// 整组送给模型只会得到一句放之四海皆准的话。拆成同一会话（没有 session 就按日期）的子组再蒸馏。
export const SPLIT_AT = 15

/** 纯数字（QQ 号）、路径片段这类不是实体 */
export function cleanEntity(e) {
  const s = String(e || '').trim()
  if (!s || s.length < 2) return ''
  if (/^\d+$/.test(s)) return '' // 纯数字
  if (/^[A-Za-z]:?[\\/]/.test(s) || /\\|\//.test(s)) return '' // 路径
  if (/^(Users|message|user|成员|不回)$/i.test(s)) return ''
  return s
}

export function entitiesOf(it) {
  return [...new Set((it.entities || []).map(cleanEntity).filter(Boolean))]
}

const PROMPT_SCORE = (items) =>
  `给下面每条记忆打分：**这条记忆有多重要**（1–10）。

1 = 闲聊、寒暄、无信息的复读
5 = 有用的事实、决定、偏好
9–10 = 改变做法或认法的结论、承诺、雷点

只输出 JSON 数组，每项 {"index":序号,"score":整数}，不要解释。

${items.map((x, i) => `${i + 1}. ${String(x.title).slice(0, 40)}：${String(x.gist || '').slice(0, 120)}`).join('\n')}`

const PROMPT_SYNTH = (entity, items, scope = '') =>
  `下面是关于「${entity}」的若干条记忆${scope ? `（分组范围：${scope}）` : ''}。请归纳出一条更高层的结论。

要求：
- 一句话说清这条结论（不超过 30 字）
- 再写依据（不超过 120 字），必须能指出是从哪几条来的
- 只归纳这些记忆里**真的说过**的东西，不要补充记忆里没有的内容
- 如果这条结论能改写成一句以后遇到同类事会照做的规则（不超过 40 字），另外给 rule；不能就留空字符串
- 如果这些记忆之间没有共同规律，就输出 {"skip":true}

记忆：
${items.map((x, i) => `${i + 1}. ${String(x.title).slice(0, 40)}：${String(x.gist || '').slice(0, 150)}`).join('\n')}

只输出 JSON：{"conclusion":"...","evidence":"...","rule":"..."} 或 {"skip":true}`

const FATAL_ASK = new Set(['NO_LLM', 'NO_MODEL', 'NO_ADAPTER', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'])

async function callAsk(ask, prompt, maxTokens = 900) {
  if (typeof ask !== 'function') throw new Error('no-model')
  let last = null
  for (let i = 0; i < 2; i += 1) {
    try {
      const out = String(await ask(prompt, { maxTokens, temperature: 0 }) || '').trim()
      if (out) return out
      last = new Error('模型返回空')
    } catch (err) {
      last = err
      if (err && FATAL_ASK.has(err.code)) break
    }
    await new Promise((s) => setTimeout(s, 600))
  }
  throw last || new Error('模型调用失败')
}

/** 给一批条目打 memWeight（1–10），写回文件。已打过的跳过。 */
export async function scoreItems(root, items, { ask, log = () => {} } = {}) {
  const todo = items.filter((x) => !Number(x.memWeight))
  if (!todo.length) return { scored: 0, skipped: items.length }
  let scored = 0
  let failed = 0
  let error = ''
  for (let i = 0; i < todo.length; i += 5) {
    const batch = todo.slice(i, i + 5)
    let out = ''
    try {
      out = await callAsk(ask, PROMPT_SCORE(batch), 1500)
    } catch (err) {
      failed += batch.length
      if (!error) error = `${err && err.code ? err.code + ': ' : ''}${String((err && err.message) || err)}`
      if (err && FATAL_ASK.has(err.code)) break
      continue
    }
    const m = out.match(/\[[\s\S]*\]/)
    if (!m) { failed += batch.length; log(`  第 ${i / 5 + 1} 批无 JSON（${out.slice(0, 40)}）`); continue }
    let arr = []
    try { arr = JSON.parse(m[0]) } catch { continue }
    for (const x of arr) {
      const idx = Number(x.index)
      const score = Number(x.score)
      if (!Number.isInteger(idx) || idx < 1 || idx > batch.length) continue
      if (!Number.isFinite(score) || score < 1 || score > 10) continue
      const it = batch[idx - 1]
      const file = join(root, 'consolidated', `${it.id}.json`)
      if (!existsSync(file)) continue
      try {
        const j = JSON.parse(readFileSync(file, 'utf8'))
        j.memWeight = score
        writeFileSync(file, JSON.stringify(j), 'utf8')
        scored += 1
      } catch {}
    }
    log(`  打分 ${Math.min(i + 5, todo.length)}/${todo.length}`)
  }
  return { scored, failed, skipped: items.length - todo.length, ...(error ? { error } : {}) }
}

function scopeOf(it) {
  const s = String(it.session || '').trim()
  if (s) return s
  const d = String(it.from || '').slice(0, 10)
  return d || 'unknown'
}

function shortScope(scope) {
  const s = String(scope || 'unknown')
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const m = s.match(/(?:session-)?([0-9a-zA-Z]{6,})$/)
  if (m) return m[1].slice(-8)
  const tail = s.split(/[:\-_/\\.]+/).filter(Boolean).pop() || s
  return tail.slice(-8)
}

/**
 * 按实体分组，累积 memWeight。
 * 超过 splitAbove 条的大组再按会话（无 session 按日期）拆，子组仍要满足 minSources 和 threshold。
 * 返回的组带 key（唯一，账本/草案去重）/label（给人看）/scope（拆分依据）。
 */
export function dueGroups(items, { threshold = THRESHOLD, minSources = MIN_SOURCES, splitAbove = SPLIT_AT } = {}) {
  const groups = new Map()
  for (const it of items) {
    if (!Number(it.memWeight)) continue
    for (const e of entitiesOf(it)) {
      if (!groups.has(e)) groups.set(e, { entity: e, items: [], sum: 0 })
      const g = groups.get(e)
      g.items.push(it)
      g.sum += Number(it.memWeight)
    }
  }
  const out = []
  for (const g of groups.values()) {
    if (g.items.length > splitAbove) {
      const buckets = new Map()
      for (const it of g.items) {
        const scope = scopeOf(it)
        if (!buckets.has(scope)) buckets.set(scope, [])
        buckets.get(scope).push(it)
      }
      for (const [scope, list] of buckets) {
        const sum = list.reduce((a, x) => a + Number(x.memWeight), 0)
        if (list.length < minSources || sum < threshold) continue
        const short = shortScope(scope)
        out.push({ entity: g.entity, key: `${g.entity}@${scope}`, label: `${g.entity}·${short}`, scope, scopeLabel: short, items: list, sum })
      }
    } else if (g.items.length >= minSources && g.sum >= threshold) {
      out.push({ ...g, key: g.entity, label: g.entity, scope: '', scopeLabel: '' })
    }
  }
  return out.sort((a, b) => b.sum - a.sum)
}

export function draftDir(root) {
  return join(root, 'pending', 'reflections')
}

/** 已经出过草案的实体：记住当时用到的来源 id；删了草案也不会原地再长一遍。 */
const ledgerFile = (root) => join(root, 'state', 'distill-ledger.json')
export function readLedger(root) {
  try { return JSON.parse(readFileSync(ledgerFile(root), 'utf8')) } catch { return {} }
}
function saveLedger(root, ledger) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(ledgerFile(root), JSON.stringify(ledger, null, 2), 'utf8')
}

function stableHash(s) {
  let h = 2166136261
  for (const ch of String(s || '')) {
    h ^= ch.codePointAt(0)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function cleanRule(s) {
  let t = String(s || '').trim()
  t = t.replace(/^规则[:：]\s*/, '').replace(/^[“"']+|[”"']+$/g, '').trim()
  if (!t || /^(无|none|null|空)$/i.test(t)) return ''
  return t.slice(0, 60)
}

/** 合成一条候选结论，写成 draft（不写主档） */
export async function synthesize(root, group, { ask, maxSources = 15 } = {}) {
  // 来源太多会把 prompt 撑爆，也归纳不出东西；按分数取最能代表这个实体的那几条
  const picked = [...group.items].sort((a, b) => Number(b.memWeight) - Number(a.memWeight)).slice(0, maxSources)
  const out = await callAsk(ask, PROMPT_SYNTH(group.entity, picked, group.scopeLabel || ''))
  const m = out.match(/\{[\s\S]*\}/)
  if (!m) return null
  let j
  try { j = JSON.parse(m[0]) } catch { return null }
  if (j.skip || !j.conclusion) return null
  const dir = draftDir(root)
  mkdirSync(dir, { recursive: true })
  const key = group.key || group.entity
  const id = `rf-${key.replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 12)}-${stableHash(key)}-${Date.now().toString(36)}`
  const ruleText = cleanRule(j.rule)
  const draft = {
    id,
    key,
    entity: group.entity,
    label: group.label || group.entity,
    scope: group.scope || '',
    conclusion: String(j.conclusion).slice(0, 60),
    evidence: String(j.evidence || '').slice(0, 200),
    ruleDraft: ruleText ? { text: ruleText, sourceIds: group.items.map((x) => x.id) } : null,
    sources: group.items.map((x) => ({ id: x.id, title: x.title, weight: x.memWeight })),
    sum: group.sum,
    at: new Date().toISOString(),
    status: 'draft',
  }
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(draft, null, 2), 'utf8')
  return draft
}

export function listDrafts(root) {
  const dir = draftDir(root)
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    try { return JSON.parse(readFileSync(join(dir, f), 'utf8')) } catch { return null }
  }).filter(Boolean)
}

/**
 * 完整跑一轮：先滤掉低分，再按实体累积，够条件的合成 draft。
 *
 * minScore=8 是实测出来的：低分记忆里很多是 1–3 分的群聊复读，
 * 不滤的话「同族」全是噪音，合成出来的就是「某人多次发消息」这种废话。
 */
export async function runDistill(root, { ask, minScore = 8, threshold = THRESHOLD, maxSyntheses = 5, log = () => {}, splitAbove = SPLIT_AT } = {}) {
  const { loadItems } = await import('./consolidate.mjs')
  const all = loadItems(root).filter((x) => x.tier !== 'episode')
  const hi = all.filter((x) => Number(x.memWeight) >= minScore)
  if (!hi.length) return { scored: 0, due: 0, created: [], skipped: 0 }

  const due = dueGroups(hi, { threshold, splitAbove })
  const created = []
  let skipped = 0
  const drafts = listDrafts(root)
  const keyOf = (x) => x.key || x.entity
  const draftKeys = new Set(drafts.map((d) => d.key || d.entity))
  const ledger = readLedger(root)
  const pending = due.filter((g) => {
    const k = keyOf(g)
    if (draftKeys.has(k)) { skipped += 1; return false } // 同一个组只出一次，等点头
    const rec = ledger[k]
    if (rec && Array.isArray(rec.itemIds) && g.items.every((it) => rec.itemIds.includes(it.id))) { skipped += 1; return false }
    return true
  })
  let error = ''
  for (const g of pending.slice(0, maxSyntheses)) {
    let d = null
    try {
      d = await synthesize(root, g, { ask, maxSources: 15 })
    } catch (err) {
      if (!error) error = `${err && err.code ? err.code + ': ' : ''}${String((err && err.message) || err)}`
      if (err && FATAL_ASK.has(err.code)) break
    }
    if (d) {
      created.push(d)
      const k = keyOf(g)
      ledger[k] = { at: new Date().toISOString(), draftId: d.id, conclusion: d.conclusion, itemIds: g.items.map((x) => x.id) }
      saveLedger(root, ledger)
      log(`  ${g.label || g.entity}：${d.conclusion}`)
    } else skipped += 1
  }
  return { total: all.length, high: hi.length, due: due.length, created, skipped, ...(error ? { error } : {}) }
}
