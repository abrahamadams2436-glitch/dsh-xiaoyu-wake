// 自检 5：init force 覆盖主档前必须备份；备份里要保住原文。
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-init-${process.pid}`)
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

const archive = join(root, 'MEMORY.md')
writeFileSync(archive, '# 真正的主档\n\n- 这一行不能丢。\n', 'utf8')

const tools = new Map()
const ctx = {
  on() {}, get() { return undefined }, effect(f) { try { f() } catch { /* stub */ } return () => {} },
  tools: { register(t) { tools.set(t.name, t) } }, systemPrompt: { context() {} },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(plug, 'index.js')).href)
apply(ctx, {
  identity: '陆小鱼', autoLoadOnFirst: false, cardMode: 'brief',
  anchorsDir, archiveLocal: archive, sync: { kind: 'none' },
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const r = await tools.get('anchor_cloud').execute({ action: 'init', force: true }, 'sid')
const baks = readdirSync(root).filter((f) => f.startsWith('MEMORY.md.bak-'))
const bakText = baks.length ? readFileSync(join(root, baks[0]), 'utf8') : ''
const ok = Boolean(r && r.note && r.note.includes('备份')) && baks.length === 1 && bakText.includes('这一行不能丢')
rmSync(root, { recursive: true, force: true })
console.log(`备份数: ${baks.length}（期望 1）｜备份保住原文: ${bakText.includes('这一行不能丢')}（期望 true）`)
process.exit(ok ? 0 : 1)
