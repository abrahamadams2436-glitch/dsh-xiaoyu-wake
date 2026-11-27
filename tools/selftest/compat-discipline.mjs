// 自检：升级机器不能丢掉旧版的自约束条目。
// 判据：旧版 23 条留在 templates/discipline-v1.json；合并按 id 去重、主份在前；
// 合并后的条数不少于旧版。（挡的是「包里只剩 9 条，升级静默少 14 条」）
import { readFileSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const legacyPath = join(pluginDir, 'templates', 'discipline-v1.json')
const { mergeDiscipline } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)

const base = JSON.parse(readFileSync(join(pluginDir, 'discipline.json'), 'utf8')).items || []
const legacy = existsSync(legacyPath) ? (JSON.parse(readFileSync(legacyPath, 'utf8')).items || []) : []
const merged = mergeDiscipline(base, legacy)

const checks = {
  '旧版模板在': existsSync(legacyPath),
  '旧版至少 23 条': legacy.length >= 23,
  '合并后不少于旧版': merged.length >= legacy.length,
  '合并后不少于新版': merged.length >= base.length,
  'id 不重复': new Set(merged.map((x) => x.id)).size === merged.length,
  '主份在前': merged.slice(0, base.length).every((x, i) => x.id === base[i].id),
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`清单迁移 旧版 ${legacy.length} 条 / 新版 ${base.length} 条 / 合并 ${merged.length} 条${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
