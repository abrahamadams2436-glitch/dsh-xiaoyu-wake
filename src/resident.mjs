// 常驻规则（每轮进卡）：卡片唯一读取的规则表。
// mem_remember(rule:true) 写进来的规则走这里；满了要被明确告知，不能悄悄丢。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dayOf } from './time.mjs'

export const RULE_MAX_CHARS = 420
export const RULE_MAX_COUNT = 14
export const residentFile = (root) => join(root, 'resident-rules.json')

export function readResident(root) {
  try { return JSON.parse(readFileSync(residentFile(root), 'utf8')) }
  catch { return { version: 1, maxChars: RULE_MAX_CHARS, rules: [] } }
}

export const activeRules = (doc) =>
  (doc && Array.isArray(doc.rules) ? doc.rules : []).filter((r) => r && r.retired !== true && String(r.text || '').trim())

export function activeChars(doc) {
  return activeRules(doc).reduce((n, r) => n + [...String(r.text).trim()].length, 0)
}

/** 往常驻规则里加一条；加了、重复了、满了，三种结果都带回来说清楚。 */
export function addResidentRule(root, { text = '', source = '' } = {}) {
  const t = String(text).trim()
  if (!t) return { ok: false, reason: '规则文本为空' }
  const doc = readResident(root)
  const active = activeRules(doc)
  const cap = Number(doc.maxChars) || RULE_MAX_CHARS
  const used = activeChars(doc)
  const dup = active.find((r) => String(r.text).trim() === t)
  if (dup) return { ok: true, added: false, duplicate: true, id: dup.id, count: active.length, chars: used, maxChars: cap }
  if (active.length >= RULE_MAX_COUNT) {
    return { ok: false, reason: `常驻规则已满 ${RULE_MAX_COUNT} 条（活跃 ${active.length}）`, count: active.length, chars: used, maxChars: cap }
  }
  const len = [...t].length
  if (used + len > cap) {
    return { ok: false, reason: `常驻规则字数不够：已用 ${used}/${cap}，这条 ${len} 字`, count: active.length, chars: used, maxChars: cap }
  }
  const ids = new Set(active.map((r) => r.id))
  let n = 1
  while (ids.has(`R${n}`)) n += 1
  const rule = { id: `R${n}`, text: t, addedAt: dayOf(new Date()), ...(source ? { source } : {}) }
  doc.version = doc.version || 1
  doc.maxChars = cap
  doc.updatedAt = new Date().toISOString()
  doc.rules = [...(doc.rules || []), rule]
  writeFileSync(residentFile(root), JSON.stringify(doc, null, 2), 'utf8')
  const chk = readResident(root)
  if (!activeRules(chk).some((r) => r.id === rule.id && String(r.text).trim() === t)) {
    return { ok: false, reason: '写入后校验失败' }
  }
  return { ok: true, added: true, id: rule.id, count: active.length + 1, chars: used + len, maxChars: cap }
}
