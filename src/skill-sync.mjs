// 技能同步：走云端 <prefix>/skills/<name>.md（扁平）。
// 并集拉取；同名内容不同不覆盖，落 conflicts/ 让卡里问；删除靠墓碑。
// 墓碑：state/skill-tombstones.json（本地 root/state/，云端 <prefix>/state/）。名字进了墓碑就
// 不再上传、不再拉回，本地若还有目录就删掉——这样删一次就够，别的设备也不会补回来。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const PREFIX = 'skills/'
const TOMB_KEY = 'state/skill-tombstones.json'
const TOMB_FILE = () => join('state', 'skill-tombstones.json')

/** 本地墓碑（root/state/skill-tombstones.json） */
export function readTombstones(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, TOMB_FILE()), 'utf8'))
    return new Set((j.names || []).map(String))
  } catch { return new Set() }
}

/** 云端墓碑；读不到就当空 */
export async function readCloudTombstones(cloud) {
  try {
    const r = await cloud.get(TOMB_KEY)
    if (!r || !r.ok) return new Set()
    const j = JSON.parse(r.body.toString())
    return new Set((j.names || []).map(String))
  } catch { return new Set() }
}

/** 记名字进墓碑：并集写本地 + 云端，返回合并后的名单 */
export async function addTombstones(cloud, root, names = [], { log = () => {} } = {}) {
  const set = new Set([...readTombstones(root), ...(await readCloudTombstones(cloud)), ...names.map(String)])
  const body = JSON.stringify({ names: [...set].sort(), at: new Date().toISOString() })
  try {
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(join(root, TOMB_FILE()), body, 'utf8')
  } catch { /* 忽略 */ }
  try {
    const r = await cloud.put(TOMB_KEY, Buffer.from(body))
    if (!r || !r.ok) log({ why: 'skills-tombstone-push-fail' })
  } catch { log({ why: 'skills-tombstone-push-fail' }) }
  return [...set]
}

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

/** 上传本地有、云端没有或内容不同的技能；墓碑里的名字跳过 */
export async function pushSkills(cloud, root, { extraDirs = [], log = () => {} } = {}) {
  const tomb = new Set([...readTombstones(root), ...(await readCloudTombstones(cloud))])
  const local = collectLocalSkills(root, extraDirs).filter((s) => !tomb.has(s.name))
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

/** 拉云端技能：本地没有就写；同名内容不同落冲突，不覆盖；墓碑里的名字拉下来也删掉 */
export async function pullSkills(cloud, root, { conflictDir = '', log = () => {} } = {}) {
  const tomb = new Set([...readTombstones(root), ...(await readCloudTombstones(cloud))])
  const keys = await cloud.list(PREFIX)
  let added = 0
  let conflicts = 0
  let removed = 0
  for (const key of keys) {
    if (!key.endsWith('.md')) continue
    const name = key.slice(PREFIX.length, -3)
    if (!name) continue
    if (tomb.has(name)) {
      const d = join(root, 'skills', name)
      if (existsSync(d)) {
        try { rmSync(d, { recursive: true, force: true }); removed += 1 } catch { /* 忽略 */ }
      }
      continue
    }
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
  if (added || conflicts || removed) log({ why: 'skills-pull', added, conflicts, removed })
  if (conflicts) {
    try {
      mkdirSync(join(root, 'state'), { recursive: true })
      writeFileSync(join(root, 'state', 'skill-sync.json'), JSON.stringify({ conflicts, at: Date.now() }))
    } catch { /* 忽略 */ }
  }
  return { added, conflicts, removed }
}

/** 卡里要用的未决冲突数（10 分钟内有效） */
export function readSkillConflicts(root, { maxAgeMs = 10 * 60 * 1000 } = {}) {
  try {
    const j = JSON.parse(readFileSync(join(root, 'state', 'skill-sync.json'), 'utf8'))
    if (Date.now() - Number(j.at) > maxAgeMs) return 0
    return Number(j.conflicts) || 0
  } catch { return 0 }
}
