// 自检：主档案位置必须认旧版布局。
// 判据：显式配置优先；旧版 anchors/MEMORY.md 存在就跟它走；新位置已存在才用新布局。
// 这一条挡的是 0.0.9 把默认从 anchors/ 挪到上一级、没配 archiveLocal 的机器升级后读不到档。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
// 隔离 homedir：resolveArchiveLocal 还会看 ~/.dsh/xiaoyu-wake/anchors（搬过家的机器），
// 不隔离的话测试会读到这台机器真实的旧档。
const fakeHome = mkdtempSync(join(tmpdir(), 'wake-compat-home-'))
process.env.USERPROFILE = fakeHome
const { resolveArchiveLocal } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)

const root = mkdtempSync(join(tmpdir(), 'wake-compat-path-'))
const anchors = join(root, 'anchors')
const legacy = join(anchors, 'MEMORY.md')
const next = join(root, 'MEMORY.md')

const checks = {}
try {
  mkdirSync(anchors, { recursive: true })

  // 1) 显式配置：一个字都不许改
  checks['显式配置优先'] = resolveArchiveLocal({ archiveLocal: 'X:/custom/MEMORY.md' }, anchors) === 'X:/custom/MEMORY.md'

  // 2) 什么都没有：走新默认（数据根下）
  checks['空目录走新默认'] = resolveArchiveLocal({}, anchors) === next

  // 3) 只有旧位置：跟旧位置走，不搬到新位置
  writeFileSync(legacy, '# old\n', 'utf8')
  checks['旧位置存在就跟旧位置'] = resolveArchiveLocal({}, anchors) === legacy

  // 4) 新位置也已经存在：认为这台机器用过新布局，走新默认，不来回漂
  writeFileSync(next, '# new\n', 'utf8')
  checks['新位置已在就用新位置'] = resolveArchiveLocal({}, anchors) === next
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* 临时目录清不掉不算失败 */ }
}

const bad = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k)
console.log(`主档位置 ${Object.keys(checks).length - bad.length}/${Object.keys(checks).length}${bad.length ? `｜不过：${bad.join('、')}` : ''}`)
process.exit(bad.length ? 1 : 0)
