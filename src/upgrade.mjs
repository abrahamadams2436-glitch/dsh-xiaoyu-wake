// 升级路径：旧 profile patch 迁移（缺口 4）、从 profile 读同步桶（缺口 3）。
// 都只读/只写 profile 的 cordis.patch.yml，不碰其他文件。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/**
 * 找当前 profile 目录。DSH_PROFILE_DIR 只在 shell 调用里有，插件进程常常没有，
 * 所以退回扫 $DSH_HOME/profiles/*，取依赖或 bundles 里含 dsh-xiaoyu-wake 的那个。
 */
export function resolveProfileDir() {
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const profs = join(home, 'profiles')
    if (!existsSync(profs)) return ''
    const names = readdirSync(profs)
    for (const name of names) {
      const dir = join(profs, name)
      const pkg = join(dir, 'package.json')
      if (!existsSync(pkg)) continue
      try {
        const j = JSON.parse(readFileSync(pkg, 'utf8'))
        const deps = j.dependencies || {}
        const bundles = (j.dsh && j.dsh.profile && j.dsh.profile.bundles) || []
        if (deps['dsh-xiaoyu-wake'] || bundles.includes('dsh-xiaoyu-wake')) return dir
      } catch { /* 坏 package.json 跳过 */ }
    }
  } catch { /* 忽略 */ }
  return ''
}

/** profile 里 dsh-cos 配的桶；没有就返回空串 */
export function readProfileBucket(profileDir) {
  try {
    if (!profileDir) return ''
    const f = join(profileDir, 'cordis.patch.yml')
    if (!existsSync(f)) return ''
    const text = readFileSync(f, 'utf8').replace(/^\uFEFF/, '')
    const at = text.indexOf('- id: ui-dsh-cos')
    if (at < 0) return ''
    const block = text.slice(at).split(/\n(?=- )/)[0]
    const m = block.match(/^\s*bucket:\s*['"]?([^'"\s#]+)/m)
    return m ? m[1] : ''
  } catch { return '' }
}

/**
 * 旧版 `- id: xiaoyu-wake` 升级后匹配不到行，loader 只警告并跳过。
 * 迁成 `- id: xiaoyu-mem-v4`：没有新块就替换（继承旧桶/区域），已有新块就只删旧块。
 * 只做一次：marker 在 <root>/state/legacy-patch-migrated.json。
 */
export function migrateLegacyPatch({ profileDir, root, log = () => {} } = {}) {
  try {
    if (!profileDir) return { changed: false, reason: 'no-profile' }
    const marker = join(root, 'state', 'legacy-patch-migrated.json')
    if (existsSync(marker)) return { changed: false, reason: 'done' }
    const f = join(profileDir, 'cordis.patch.yml')
    if (!existsSync(f)) return { changed: false, reason: 'no-patch' }
    const raw = readFileSync(f, 'utf8')
    const text = raw.replace(/^\uFEFF/, '')
    const lines = text.split('\n')
    const start = lines.findIndex((l) => /^- id: xiaoyu-wake\s*$/.test(l))
    const hasNew = lines.some((l) => /^- id: xiaoyu-mem-v4\s*$/.test(l))
    if (start < 0) {
      mkdirSync(dirname(marker), { recursive: true })
      writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), action: 'noop' }))
      return { changed: false, reason: 'no-old' }
    }
    let end = start + 1
    while (end < lines.length && !/^- /.test(lines[end])) end += 1
    const oldBlock = lines.slice(start, end).join('\n')
    const bucket = (oldBlock.match(/^\s*bucket:\s*['"]?([^'"\s#]+)/m) || [])[1] || ''
    const region = (oldBlock.match(/^\s*region:\s*['"]?([^'"\s#]+)/m) || [])[1] || 'ap-chongqing'
    const kind = (oldBlock.match(/^\s*kind:\s*['"]?([^'"\s#]+)/m) || [])[1] || ''
    const folder = (oldBlock.match(/^\s*folder:\s*['"]?([^'"#\n]+?)['"]?\s*$/m) || [])[1] || ''
    const mirror = (oldBlock.match(/^\s*mirror:\s*['"]?([^'"#\n]+?)['"]?\s*$/m) || [])[1] || ''
    const archiveLocal = (oldBlock.match(/^\s*archiveLocal:\s*['"]?([^'"#\n]+?)['"]?\s*$/m) || [])[1] || ''
    const pickList = (key) => {
      const inline = new RegExp(`^\\s*${key}:\\s*\\[(.*)\\]`, 'm').exec(oldBlock)
      if (inline) return inline[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      const at = new RegExp(`^\\s*${key}:\\s*$`, 'm').exec(oldBlock)
      if (!at) return []
      const out = []
      for (const line of oldBlock.slice(at.index + at[0].length).split('\n')) {
        if (!line.trim()) continue
        if (!/^\s*-\s+/.test(line)) break
        const mm = /^\s*-\s+(.+?)\s*$/.exec(line)
        if (mm) out.push(mm[1].replace(/^['"]|['"]$/g, ''))
      }
      return out
    }
    const saveKeywords = pickList('saveKeywords')
    const loadKeywords = pickList('loadKeywords')
    const syncOut = {
      kind: kind === 'folder' ? 'folder' : 'cos',
      bucket: kind === 'folder' ? '' : bucket,
      region,
      folder: kind === 'folder' ? folder : '',
      mirror,
    }
    const action = hasNew ? 'removed-old' : 'renamed'
    if (!hasNew) {
      const block = ['- id: xiaoyu-mem-v4', '  config:', '    takeover: true', '    card: true', '    migrate: true']
      const syncLines = []
      if (syncOut.kind === 'folder') syncLines.push('      kind: folder')
      if (syncOut.folder) syncLines.push(`      folder: ${JSON.stringify(syncOut.folder)}`)
      if (syncOut.bucket) { syncLines.push(`      bucket: ${syncOut.bucket}`, `      region: ${syncOut.region}`) }
      if (syncOut.mirror) syncLines.push(`      mirror: ${JSON.stringify(syncOut.mirror)}`)
      if (syncLines.length) block.push('    sync:', ...syncLines)
      if (saveKeywords.length) block.push('    saveKeywords:', ...saveKeywords.map((x) => `      - ${JSON.stringify(x)}`))
      if (loadKeywords.length) block.push('    loadKeywords:', ...loadKeywords.map((x) => `      - ${JSON.stringify(x)}`))
      lines.splice(start, end - start, ...block)
    } else {
      lines.splice(start, end - start)
    }
    writeFileSync(`${f}.bak-oldid-${Date.now()}`, text, 'utf8')
    const tmp = `${f}.tmp-${Date.now()}`
    writeFileSync(tmp, lines.join('\n'), 'utf8')
    renameSync(tmp, f)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), action, bucket, sync: syncOut, archiveLocal, saveKeywords, loadKeywords }))
    log({ why: 'legacy-patch-migrated', file: f, action, bucket: bucket || '(none)', kind: syncOut.kind, folder: syncOut.folder || '', mirror: syncOut.mirror || '', archiveLocal: archiveLocal || '' })
    return { changed: true, action, bucket, sync: syncOut, archiveLocal, saveKeywords, loadKeywords }
  } catch (err) {
    log({ why: 'legacy-patch-migrate-err', err: String(err && err.message || err) })
    return { changed: false, reason: String(err && err.message || err) }
  }
}
