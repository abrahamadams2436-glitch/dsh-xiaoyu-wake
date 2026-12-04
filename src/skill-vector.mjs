// 技能向量：用于触发提示、去重合并、同簇竞争。
// 基建跟条目检索共用一套（bge-small-zh + embed.mjs），技能只有几条到几十条，开销可忽略。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { embed } from './embed.mjs'

const file = (root) => join(root, 'state', 'skill-vectors.json')
const hintFile = (root) => join(root, 'state', 'skill-hint.json')

export function readSkillVectors(root) {
  try { return JSON.parse(readFileSync(file(root), 'utf8')) } catch { return {} }
}

export function writeSkillVectors(root, v) {
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(file(root), JSON.stringify(v), 'utf8')
}

export function cos(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0
  let d = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return na && nb ? d / Math.sqrt(na * nb) : 0
}

export async function ensureSkillVector(root, name, text) {
  const all = readSkillVectors(root)
  if (all[name] && Array.isArray(all[name].v)) return all[name].v
  try {
    const [vec] = await embed([String(text).slice(0, 200)])
    if (!vec) return null
    all[name] = { v: Array.from(vec), at: new Date().toISOString() }
    writeSkillVectors(root, all)
    return all[name].v
  } catch { return null }
}

/** 每轮问一句：这几条技能像不像用得上。写 state/skill-hint.json 给卡读。 */
export async function hintSkills(root, text, { limit = 3, floor = 0.55 } = {}) {
  const all = readSkillVectors(root)
  const names = Object.keys(all)
  if (!names.length) return []
  let vec
  try { [vec] = await embed([String(text).slice(0, 200)]) } catch { return [] }
  if (!vec) return []
  const scored = names
    .map((n) => ({ name: n, score: Number(cos(vec, all[n].v).toFixed(3)) }))
    .filter((x) => x.score >= floor)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
  if (scored.length) {
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(hintFile(root), JSON.stringify({ names: scored, at: Date.now() }))
  }
  return scored
}

export function readSkillHint(root, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  try {
    const h = JSON.parse(readFileSync(hintFile(root), 'utf8'))
    if (Date.now() - Number(h.at) > maxAgeMs) return []
    return h.names || []
  } catch { return [] }
}

/** 同名/同簇技能的比较：按真实成功率，供卡里提示停用或合并（不自动动手）。 */
export function competitionHints(root, { floor = 0.7 } = {}) {
  const vecs = readSkillVectors(root)
  const names = Object.keys(vecs)
  if (names.length < 2) return []
  let state = { skills: {} }
  try { state = JSON.parse(readFileSync(join(root, 'state', 'skills.json'), 'utf8')) } catch { /* 没有状态 */ }
  const rateOf = (n) => {
    const u = (state.skills[n] && state.skills[n].uses) || []
    if (!u.length) return null
    return Number((u.filter((x) => x.ok).length / u.length).toFixed(2))
  }
  const out = []
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const a = names[i]
      const b = names[j]
      const sim = cos(vecs[a].v, vecs[b].v)
      if (sim < floor) continue
      out.push({ a, b, sim: Number(sim.toFixed(2)), rateA: rateOf(a), rateB: rateOf(b) })
    }
  }
  return out.sort((x, y) => y.sim - x.sim).slice(0, 3)
}

/** 新技能和已有技能像不像；>0.7 提示合并，不自动合。 */
export async function duplicateOf(root, text, { floor = 0.7 } = {}) {
  const all = readSkillVectors(root)
  const names = Object.keys(all)
  if (!names.length) return []
  let vec
  try { [vec] = await embed([String(text).slice(0, 200)]) } catch { return [] }
  if (!vec) return []
  return names
    .map((n) => ({ name: n, score: Number(cos(vec, all[n].v).toFixed(3)) }))
    .filter((x) => x.score >= floor)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
}
