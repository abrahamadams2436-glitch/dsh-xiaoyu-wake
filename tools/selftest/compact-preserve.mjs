// 自检 2：整理不许吞内容，也不许重复搬（连跑两次只生成一份旧档）。
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-preserve-${process.pid}`)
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

const entries = []
for (let i = 1; i <= 20; i++) {
  const d = `2026-11-${String(1 + (i % 19)).padStart(2, '0')}`
  entries.push(`- ${d} 09:${String(i).padStart(2, '0')}：第 ${i} 条。${'内容。'.repeat(30)}#${i}`)
}
const archivePath = join(root, 'MEMORY.md')
writeFileSync(archivePath, ['# 档', '', '## 五、规则', '', '1. 一。', '', '## 八、更新记录', '', ...entries, '', '## 九、附', '', '尾。', ''].join('\n'), 'utf8')

const handlers = []
const ctx = {
  on(k, f) { if (k === 'session/event') handlers.push(f) },
  get() { return undefined }, effect(f) { try { f() } catch { /* stub */ } return () => {} },
  tools: { register() {} }, systemPrompt: { context() {} },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(plug, 'index.js')).href)
apply(ctx, {
  identity: '陆小鱼', autoLoadOnFirst: false, cardMode: 'brief',
  anchorsDir, archiveLocal: archivePath, sync: { kind: 'none' },
  archiveMaxChars: 500, archiveKeepEntries: 6,
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const ev = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } }
for (const fn of handlers) await fn({ id: 'selftest' }, ev)
await new Promise((r) => setTimeout(r, 2500))

const after = readFileSync(archivePath, 'utf8')
const pool = [after]
for (const f of readdirSync(anchorsDir)) if (/^archive-/.test(f)) pool.push(readFileSync(join(anchorsDir, f), 'utf8'))
const all = pool.join('\n')
const missing = entries.filter((e) => !all.includes(e))
const archives = readdirSync(anchorsDir).filter((f) => /^archive-/.test(f)).length
rmSync(root, { recursive: true, force: true })
console.log(`丢条目: ${missing.length}（期望 0）｜旧档份数: ${archives}（期望 1）`)
process.exit(missing.length || archives !== 1 ? 1 : 0)
