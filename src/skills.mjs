// 技能注册：把 <目录>/skills/<名字>/SKILL.md 注册进宿主的技能目录。
// 扫两处：包内自带 + 数据目录（用户自己的）。遍历而不是写死，放一个目录进去就该能用。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function parseSkillMeta(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  const meta = {}
  if (!m) return meta
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/)
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '')
  }
  return meta
}

export function registerOne(ctx, dir, name, log = () => {}) {
  try {
    let skills
    try { skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined } catch { skills = undefined }
    if (!skills || typeof skills.register !== 'function') return { ok: false, reason: 'no-service' }
    const file = join(dir, 'SKILL.md')
    if (!existsSync(file)) return { ok: false, reason: 'no-file' }
    const content = readFileSync(file, 'utf8')
    const meta = parseSkillMeta(content)
    const id = /^[a-z0-9][a-z0-9-]*$/.test(meta.name || '') ? meta.name : name
    skills.register({
      name: id,
      description: meta.description || '',
      whenToUse: meta.when || meta.description || '',
      path: dir,
      content,
      source: 'xiaoyu-wake',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    log({ why: 'skill-registered', name: id })
    return { ok: true, name: id }
  } catch (err) {
    log({ why: 'skill-register-err', name, err: String(err && err.message || err) })
    return { ok: false, reason: String(err && err.message || err) }
  }
}

export function registerSkills(ctx, { pluginDir, dataDirs = [], log = () => {} } = {}) {
  try {
    let skills
    try { skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined } catch { skills = undefined }
    if (!skills || typeof skills.register !== 'function') {
      log({ why: 'skills-skip', reason: 'no-service' })
      return { ok: false, reason: 'no-service' }
    }
    let n = 0
    // 停用的技能不再注册（文件留着，随时可恢复）
    const retired = new Set()
    try {
      const st = JSON.parse(readFileSync(join(dataDirs[0] || '', 'state', 'skills.json'), 'utf8'))
      for (const [name, s] of Object.entries(st.skills || {})) if (s && s.stage === 'retired') retired.add(name)
    } catch { /* 没有状态文件 */ }
    const roots = [join(pluginDir, 'skills'), ...dataDirs.filter(Boolean).map((d) => join(d, 'skills'))]
    for (const root of roots) {
      if (!existsSync(root)) continue
      for (const name of readdirSync(root)) {
        if (retired.has(name)) continue
        const dir = join(root, name)
        const file = join(dir, 'SKILL.md')
        try {
          if (!statSync(dir).isDirectory() || !existsSync(file)) continue
          const content = readFileSync(file, 'utf8')
          const meta = parseSkillMeta(content)
          // 技能名必须 ASCII：DSH 对中文名直接报 invalid skill name
          const id = /^[a-z0-9][a-z0-9-]*$/.test(meta.name || '') ? meta.name : name
          // name/source/invocation 缺一个都会把 catalog 写坏
          skills.register({
            name: id,
            description: meta.description || '',
            whenToUse: meta.when || meta.description || '',
            path: dir,
            content,
            source: 'xiaoyu-wake',
            invocation: { modelInvocable: true, userInvocable: true },
          })
          n += 1
        } catch (err) { log({ why: 'skill-register-err', name, err: String(err && err.message || err) }) }
      }
    }
    log({ why: 'skills-registered', n })
    return { ok: true, n }
  } catch (err) {
    log({ why: 'skills-err', err: String(err && err.message || err) })
    return { ok: false, reason: String(err && err.message || err) }
  }
}
