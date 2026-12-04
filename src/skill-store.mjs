// 技能存储：SKILL.md 读写 + state/skills.json。
// 只做数据与校验；注册进宿主由 src/skills.mjs 负责。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const skillsDir = (root) => join(root, 'skills')
export const skillDir = (root, name) => join(skillsDir(root), name)
export const stateFile = (root) => join(root, 'state', 'skills.json')
export const slugOk = (n) => /^[a-z0-9][a-z0-9-]*$/.test(String(n || ''))
const VAGUE = /^(需要时|相关时|必要时|看情况|有需要|适当时候)$/

export function readSkillState(root) {
  try { return JSON.parse(readFileSync(stateFile(root), 'utf8')) } catch { return { skills: {}, candidates: [] } }
}

export function writeSkillState(root, state) {
  mkdirSync(dirname(stateFile(root)), { recursive: true })
  writeFileSync(stateFile(root), JSON.stringify(state, null, 2), 'utf8')
}

export function parseFrontMatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const meta = {}
  if (!m) return meta
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/)
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '')
  }
  return meta
}

export function validateSkill({ name, description, when, body }) {
  if (!slugOk(name)) return { ok: false, reason: 'name 只能是小写字母、数字和连字符（ASCII）' }
  const desc = String(description || '').trim()
  if (!desc) return { ok: false, reason: 'description 不能为空' }
  if ([...desc].length > 80) return { ok: false, reason: 'description 超过 80 字' }
  const w = String(when || '').trim()
  if (!w) return { ok: false, reason: 'when 不能为空：写清楚什么场景该用它' }
  if (VAGUE.test(w)) return { ok: false, reason: 'when 太泛：要写具体场景，不要「需要时」这种' }
  const b = String(body || '')
  if (!/##\s*步骤/.test(b)) return { ok: false, reason: '正文缺「## 步骤」' }
  if (!/##\s*判据/.test(b)) return { ok: false, reason: '正文缺「## 判据」' }
  return { ok: true }
}

export function renderSkill({ name, description, when, scene, body, stage = 'draft', supersedes = '' }) {
  const fm = ['---', `name: ${name}`, `description: ${description}`, `when: ${when}`, `stage: ${stage}`, `since: ${new Date().toISOString()}`, `scene: ${String(scene || '').replace(/\s+/g, ' ').slice(0, 120)}`]
  if (supersedes) fm.push(`supersedes: ${supersedes}`)
  fm.push('---')
  return `${fm.join('\n')}\n\n${String(body).trim()}\n`
}

export function saveSkill(root, opts, { update = false } = {}) {
  const v = validateSkill(opts)
  if (!v.ok) return v
  const dir = skillDir(root, opts.name)
  if (existsSync(dir) && !update) return { ok: false, reason: `技能 ${opts.name} 已存在；要覆盖传 update: true` }
  mkdirSync(dir, { recursive: true })
  const text = renderSkill(opts)
  writeFileSync(join(dir, 'SKILL.md'), text, 'utf8')
  const state = readSkillState(root)
  const prev = state.skills[opts.name] || {}
  state.skills[opts.name] = {
    stage: opts.stage || prev.stage || 'draft',
    created: prev.created || new Date().toISOString(),
    lastUsed: prev.lastUsed || '',
    uses: prev.uses || [],
  }
  writeSkillState(root, state)
  return { ok: true, name: opts.name, dir, stage: state.skills[opts.name].stage }
}

export function listSkills(root, { extraDirs = [] } = {}) {
  const dirs = [skillsDir(root), ...extraDirs.filter(Boolean).map((d) => join(d, 'skills'))]
  const state = readSkillState(root)
  const seen = new Set()
  const rows = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      if (seen.has(name)) continue
      try {
        if (!existsSync(join(dir, name, 'SKILL.md'))) continue
        const meta = parseFrontMatter(readFileSync(join(dir, name, 'SKILL.md'), 'utf8'))
        const st = state.skills[name] || {}
        rows.push({ name, description: meta.description || '', when: meta.when || '', stage: st.stage || meta.stage || 'draft', lastUsed: st.lastUsed || '', uses: (st.uses || []).length })
        seen.add(name)
      } catch { /* 跳过坏目录 */ }
    }
  }
  return rows.sort((a, b) => String(b.lastUsed).localeCompare(String(a.lastUsed)))
}

export function removeSkill(root, name) {
  const dir = skillDir(root, name)
  if (!existsSync(dir)) return { ok: false, reason: '没有这个技能' }
  rmSync(dir, { recursive: true, force: true })
  const state = readSkillState(root)
  delete state.skills[name]
  writeSkillState(root, state)
  return { ok: true, name }
}

/** 记一次复用；返回是否达到 draft→active 的门槛（跨 ≥2 天、成功 ≥2 次） */
export function recordSkillUse(root, name, { ok = true, scene = '' } = {}) {
  const dir = skillDir(root, name)
  if (!existsSync(dir)) return { ok: false, reason: '没有这个技能' }
  const state = readSkillState(root)
  const st = state.skills[name] || { stage: 'draft', created: new Date().toISOString(), uses: [] }
  const at = new Date().toISOString()
  st.uses = [...(st.uses || []), { at, day: at.slice(0, 10), ok: Boolean(ok), scene: String(scene || '').slice(0, 80) }].slice(-50)
  st.lastUsed = at
  const okUses = st.uses.filter((u) => u.ok)
  const days = new Set(okUses.map((u) => u.day)).size
  const promote = st.stage === 'draft' && days >= 2 && okUses.length >= 2
  // 连续两次失败降回 draft
  const last = st.uses.slice(-2)
  const demote = st.stage === 'active' && last.length === 2 && last.every((u) => !u.ok)
  if (demote) st.stage = 'draft'
  if (promote && !demote) st.stage = st.stage // 等人工点头，不自动升
  state.skills[name] = st
  writeSkillState(root, state)
  return { ok: true, name, stage: st.stage, promote, demote, uses: okUses.length, days }
}

/** 人工点头后晋级 / 停用 */
export function setSkillStage(root, name, stage) {
  if (!['draft', 'active', 'stable', 'retired'].includes(stage)) return { ok: false, reason: '未知阶段' }
  const state = readSkillState(root)
  const onDisk = existsSync(join(skillDir(root, name), 'SKILL.md'))
  if (!state.skills[name] && !onDisk) return { ok: false, reason: '没有这个技能' }
  // 目录里本来就有、只是没进过 state 的技能，先补一条再改
  state.skills[name] = state.skills[name] || { stage: 'draft', created: new Date().toISOString(), lastUsed: '', uses: [] }
  state.skills[name].stage = stage
  writeSkillState(root, state)
  return { ok: true, name, stage }
}

/** 「该升了」但还没点头的候选（供卡片提示） */
export function pendingPromotions(root) {
  const state = readSkillState(root)
  const out = []
  for (const [name, st] of Object.entries(state.skills || {})) {
    if (st.stage !== 'draft') continue
    const okUses = (st.uses || []).filter((u) => u.ok)
    if (new Set(okUses.map((u) => u.day)).size >= 2 && okUses.length >= 2) out.push(name)
  }
  return out
}
