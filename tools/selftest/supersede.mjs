// 自检 3：同标题两条锚点做 supersede 时，标的是老的那条，不能把自己标成「已被自己取代」。
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-super-${process.pid}`)
rmSync(root, { recursive: true, force: true })
const home = join(root, 'home')
const plug = join(root, 'plugin')
const anchorsDir = join(home, '.dsh', 'xiaoyu-wake', 'anchors')
mkdirSync(anchorsDir, { recursive: true })
mkdirSync(join(home, '.dsh', 'xiaoyu-wake', 'journal'), { recursive: true })
for (const f of ['index.js', 'client.js', 'package.json']) cpSync(join(pluginDir, f), join(plug, f))
cpSync(join(pluginDir, 'tools'), join(plug, 'tools'), { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home

const oldFile = '2026-11-19T10-00-00-000Z-同名.md'
writeFileSync(join(anchorsDir, oldFile), '# 同名\n\n> 记录于 2026-11-19T10:00:00.000Z\n> 主题：事件\n> 场景：旧的\n\n旧内容\n', 'utf8')
writeFileSync(join(root, 'MEMORY.md'), '# 档\n\n## 八、更新记录\n\n', 'utf8')

const tools = new Map()
const ctx = {
  on() {}, get() { return undefined }, effect(f) { try { f() } catch { /* stub */ } return () => {} },
  tools: { register(t) { tools.set(t.name, t) } }, systemPrompt: { context() {} },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(plug, 'index.js')).href)
apply(ctx, {
  identity: '陆小鱼', autoLoadOnFirst: false, cardMode: 'brief',
  anchorsDir, archiveLocal: join(root, 'MEMORY.md'), sync: { kind: 'none' },
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const out = await tools.get('anchor_save').execute({ title: '同名', body: '新写的内容', supersedes: '同名', topic: '事件' }, 'sid')
const oldText = readFileSync(join(anchorsDir, oldFile), 'utf8')
const newest = readdirSync(anchorsDir).filter((f) => f.endsWith('.md') && f !== 'INDEX.md').sort().pop()
const newText = readFileSync(join(anchorsDir, newest), 'utf8')
const ok = Boolean(out && out.superseded) && /^> 已被/m.test(oldText) && !/^> 已被/m.test(newText)
rmSync(root, { recursive: true, force: true })
console.log(`老的被标: ${/^> 已被/m.test(oldText)}｜新的没标: ${!/^> 已被/m.test(newText)}（都期望 true）`)
process.exit(ok ? 0 : 1)
