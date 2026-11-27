// A2/A3 验收：直接调插件里真实的 buildCueIndex / findHints，不等会话。
// 2026-11-27 改成自包含：造临时 DSH_HOME 与临时锚点库，不碰真实数据。
// 原来的写法会删用户生产环境里的 _cue_index.json，而且断言依赖「这台机器上恰好有哪几条锚点」，
// 换台机器就红——测试不该拿真实记忆当夹具。
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = mkdtempSync(join(tmpdir(), 'wake-cue-'))
process.env.DSH_HOME = root

const anchors = join(root, 'xiaoyu-wake', 'anchors')
mkdirSync(anchors, { recursive: true })

const manualFile = '2026-11-01T00-00-00-000Z-索引机制-线索表.md'
writeFileSync(
  join(anchors, manualFile),
  '# 索引机制-线索表\n\n> 线索：索引,线索表,联想,检索,拍错\n\n正文随便写点什么都可以。\n',
  'utf8',
)

const autoFile = '2026-11-03T00-00-00-000Z-验收方案怎么写.md'
writeFileSync(
  join(anchors, autoFile),
  '# 验收方案怎么写\n\n验收方案要写清谁在什么时候做什么，验收方案不能只有结论。\n',
  'utf8',
)

const pronounFile = '2026-11-04T00-00-00-000Z-代词线索要被挡掉.md'
writeFileSync(
  join(anchors, pronounFile),
  '# 代词线索要被挡掉\n\n> 线索：我,你,他,她,它\n\n这条的手填线索全是代词，应当被过滤后回落到自动抽取。\n',
  'utf8',
)

const { buildCueIndex, findHints } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)
const cfg = { anchorsDir: anchors }
const idxPath = join(root, 'xiaoyu-wake', '_cue_index.json')

const checks = {}
try {
  const idx = buildCueIndex(cfg)
  const byTitle = (t) => idx.entries.find((e) => e.title.includes(t))

  checks['索引落盘'] = existsSync(idxPath)
  checks['索引可解析'] = JSON.parse(readFileSync(idxPath, 'utf8')).anchors === idx.n
  checks['条目数对'] = idx.n === 3

  const manual = byTitle('索引机制-线索表')
  // 「联想」在停用词表里（太常见），手填也会被挡——这是预期，不是丢词。
  checks['手填原样进索引'] = Boolean(manual) && manual.cues.join(',') === '索引,线索表,检索,拍错'

  const auto = byTitle('验收方案怎么写')
  checks['无手填时自动抽取非空'] = Boolean(auto) && auto.cues.length > 0

  checks['代词被挡掉'] = idx.entries.every((e) => e.cues.every((c) => !/[我你他她它咱俺]/.test(c)))

  const hit = findHints(cfg, '给我一个验收方案')
  checks['该命中的命中'] = Boolean(hit) && hit.title.includes('验收方案')
  checks['无关的话不命中'] = findHints(cfg, '今天天气不错') === null
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* 临时目录清不掉不算失败 */ }
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`线索索引 ${Object.keys(checks).length - bad.length}/${Object.keys(checks).length}${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
