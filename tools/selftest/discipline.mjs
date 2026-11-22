// 自检：自约束清单不能有双源漂移。
// 判据：json 可解析、id 唯一、条数受控、DISCIPLINE.md 里出现的 id 与 json 完全一致、渲染体积不超预算。
import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const raw = JSON.parse(readFileSync(join(pluginDir, 'discipline.json'), 'utf8'))
const items = Array.isArray(raw.items) ? raw.items : []
const md = readFileSync(join(pluginDir, 'DISCIPLINE.md'), 'utf8')

const ids = items.map((x) => x.id)
const uniq = new Set(ids)
const mdIds = [...md.matchAll(/\*\*([a-z]+-\d+)\*\*/g)].map((m) => m[1])

const { renderDiscipline, disciplineStats } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)
const text = renderDiscipline()
const stats = disciplineStats()

const checks = {
  '条数 ≤ 25': items.length > 0 && items.length <= 25,
  'id 唯一': uniq.size === ids.length,
  '字段齐全': items.every((x) => x.id && x.section && x.text && (x.check === 'ok' || x.check === 'half' || x.check === null)),
  'md 与 json 的 id 一致': mdIds.length === ids.length && ids.every((id) => mdIds.includes(id)),
  '渲染含全部 id': ids.every((id) => text.includes(id)),
  '渲染 < 4000 字': text.length < 4000,
  '不可数占比 ≤ 60%': stats.total > 0 && stats.soft / stats.total <= 0.6,
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`清单 ${stats.total} 条（可数 ${stats.ok} / 半可数 ${stats.half} / 不可数 ${stats.soft}）｜渲染 ${text.length} 字${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
