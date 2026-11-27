// 自检：云端主档键的候选顺序。
// 判据：配置值排第一；prefix 组合、0.0.8 默认 xiaoyu/MEMORY.md、0.0.9 默认 MEMORY.md 都在候选里；
// 候选不重复、不含空串。挡的是「默认值一改就换对象键，老档在云上却读不到」。
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const { candidateArchiveKeys } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)

const cfgOf = (cos) => ({ sync: { kind: 'cos', cos } })

const a = candidateArchiveKeys(cfgOf({ archiveKey: 'MEMORY.md', prefix: 'xiaoyu/' }))
const b = candidateArchiveKeys(cfgOf({ archiveKey: 'xiaoyu/MEMORY.md', prefix: 'xiaoyu/anchors' }))
const c = candidateArchiveKeys(cfgOf({ prefix: '' }))

const checks = {
  '配置值排第一': a[0] === 'MEMORY.md' && b[0] === 'xiaoyu/MEMORY.md',
  '含旧版默认': a.includes('xiaoyu/MEMORY.md') && b.includes('xiaoyu/MEMORY.md'),
  '含新版默认': a.includes('MEMORY.md') && b.includes('MEMORY.md'),
  '含 prefix 组合': a.includes('xiaoyu/MEMORY.md'),
  '无空串': [a, b, c].every((l) => l.every((k) => typeof k === 'string' && k.length > 0)),
  '无重复': [a, b, c].every((l) => new Set(l).size === l.length),
  '空配置也有候选': c.length >= 2 && c.includes('MEMORY.md'),
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`云端键候选 ${a.join(' | ')}${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
