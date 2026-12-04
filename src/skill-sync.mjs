// 技能同步：走云端 <prefix>/skills/<name>.md（扁平）。
// 并集拉取；同名内容不同不覆盖，落 conflicts/ 让卡里问；删除靠墓碑（后续接）。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PREFIX = 'skills/'

export function collectLocalSkills(root, extraDirs = []) {
  const out = []
  const dirs = [join(root, 'skills'), ...extraDirs.filter(Boolean).map((d) => join(d, 'skills'))]
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir)) {
      const f = join(dir, name, 'SKILL.md')
      if (!existsSync(f)) continue
      if (out.some((x) => x.name === name)) continue
      try { out.push({ name, body: readFileSync(f, 'utf8') }) } catch { /* 跳过坏文件 */ }
    }
  }
  return out
}

/** 上传本地有、云端没有或内容不同的技能 */
export async function pushSkills(cloud, root, { extraDirs = [], log = () => {} } = {}) {
  const local = collectLocalSkills(root, extraDirs)
  if (!local.length) return { uploaded: 0 }
  const have = new Set(await cloud.list(PREFIX))
  let uploaded = 0
  for (const s of local) {
    const key = `${PREFIX}${s.name}.md`
    let need = !have.has(key)
    if (!need) {
      const r = await cloud.get(key)
      need = !r.ok || r.body.toString() !== s.body
    }
    if (!need) continue
    const r = await cloud.put(key, Buffer.from(s.body))
    if (r.ok) uploaded += 1
  }
  if (uploaded) log({ why: 'skills-push', uploaded })
  return { uploaded }
}

/** 拉云端技能：本地没有就写；同名内容不同落冲突，不覆盖 */
export async function pullSkills(cloud, root, { conflictDir = '', log = () => {} } = {}) {
  const keys = await cloud.list(PREFIX)
  let added = 0
  let conflicts = 0
  for (const key of keys) {
    if (!key.endsWith('.md')) continue
    const name = key.slice(PREFIX.length, -3)
    if (!name) continue
    const r = await cloud.get(key)
    if (!r.ok) continue
    const remote = r.body.toString()
    const file = join(root, 'skills', name, 'SKILL.md')
    if (!existsSync(file)) {
      mkdirSync(join(root, 'skills', name), { recursive: true })
      writeFileSync(file, remote, 'utf8')
      added += 1
      continue
    }
    let localBody = ''
    try { localBody = readFileSync(file, 'utf8') } catch { localBody = '' }
    if (localBody.trim() === remote.trim()) continue
    if (conflictDir) {
      mkdirSync(conflictDir, { recursive: true })
      writeFileSync(join(conflictDir, `skill-${name}-${Date.now()}.md`), remote, 'utf8')
    }
    conflicts += 1
  }
  if (added || conflicts) log({ why: 'skills-pull', added, conflicts })
  if (conflicts) {
    try {
      mkdirSync(join(root, 'state'), { recursive: true })
      writeFileSync(join(root, 'state', 'skill-sync.json'), JSON.stringify({ conflicts, at: Date.now() }))
    } catch { /* 忽略 */ }
  }
  return { added, conflicts }
}

/** 卡里要用的未决冲突数（10 分钟内有效） */
export function readSkillConflicts(root, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  try {
    const j = JSON.parse(readFileSync(join(root, 'state', 'skill-sync.json'), 'utf8'))
    if (Date.now() - Number(j.at) > maxAgeMs) return 0
    return Number(j.conflicts) || 0
  } catch { return 0 }
}
