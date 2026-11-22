// 自检 1：autoCompact 在「部分条目已封存且在尾部」时不能丢中间的条目。
// 复现用例：12 条日志，最后 2 条已进旧档，keep=6 —— 修前会丢第 5、6 条。
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-gap-${process.pid}`)
rmSync(root, { recursive: true, force: true })
const home = join(root, 'home')
const plug = join(root, 'plugin')
const anchorsDir = join(home, '.dsh', 'xiaoyu-wake', 'anchors')
mkdirSync(anchorsDir, { recursive: true })
mkdirSync(join(home, '.dsh', 'xiaoyu-wake', 'journal'), { recursive: true })
mkdirSync(join(home, '.dsh', 'xiaoyu-wake', 'collect'), { recursive: true })
for (const f of ['index.js', 'client.js', 'package.json']) cpSync(join(pluginDir, f), join(plug, f))
cpSync(join(pluginDir, 'tools'), join(plug, 'tools'), { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home

const entries = []
for (let i = 1; i <= 12; i++) {
  const d = `2026-11-${String(10 + i).padStart(2, '0')}`
  entries.push(`- ${d} 10:0${i % 10}：第 ${i} 条记录。${'正文内容。'.repeat(40)}#${i}`)
}
const archive = ['# 测试档案', '', '## 五、规则', '', '1. 规则一。', '', '## 八、更新记录', '', ...entries, '', '## 九、附录', '', '附录。', ''].join('\n')
const archivePath = join(root, 'MEMORY.md')
writeFileSync(archivePath, archive, 'utf8')
writeFileSync(join(anchorsDir, 'archive-20261120-001.md'), `# 旧档\n\n${entries[10]}\n\n${entries[11]}\n`, 'utf8')

const handlers = {}
const ctx = {
  on(k, f) { (handlers[k] || (handlers[k] = [])).push(f) },
  get() { return undefined }, effect(f) { try { f() } catch { /* stub */ } return () => {} },
  tools: { register() {} }, systemPrompt: { context() {} },
  logger: { info() {}, warn() {} },
}
const { apply } = await import(pathToFileURL(join(plug, 'index.js')).href)
apply(ctx, {
  identity: '陆小鱼', autoLoadOnFirst: false, cardMode: 'brief',
  anchorsDir, archiveLocal: archivePath, sync: { kind: 'none' },
  archiveMaxChars: 300, archiveKeepEntries: 6,
  automation: { saveKeywords: [], loadKeywords: [], saveEveryTurns: 0 },
})
const ev = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } }
for (const fn of handlers['session/event'] || []) await fn({ id: 'selftest' }, ev)
await new Promise((r) => setTimeout(r, 3000))

const after = readFileSync(archivePath, 'utf8')
const pool = [after]
for (const f of readdirSync(anchorsDir)) if (/^archive-/.test(f)) pool.push(readFileSync(join(anchorsDir, f), 'utf8'))
const all = pool.join('\n')
const missing = entries.filter((e) => !all.includes(e))
rmSync(root, { recursive: true, force: true })
console.log(`整理后丢条目: ${missing.length}（期望 0）`)
process.exit(missing.length ? 1 : 0)
