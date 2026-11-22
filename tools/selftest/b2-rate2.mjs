// B2 复测：新门槛下，真实语料的注入频率。
import { findHints } from '../../index.js'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const cfg = { anchorsDir: join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors') }
const jdir = join(homedir(), '.dsh', 'xiaoyu-wake', 'journal')

const lines = []
for (const f of readdirSync(jdir).filter((x) => x.endsWith('.md'))) {
  for (const l of readFileSync(join(jdir, f), 'utf8').split('\n')) {
    const m = l.match(/ 他：(.+)$/)
    if (m && m[1].trim().length >= 6) lines.push(m[1].trim())
  }
}
const uniq = [...new Set(lines)]
let hit = 0
const hits = []
for (const q of uniq) {
  const m = findHints(cfg, q)
  if (m) {
    hit += 1
    hits.push([m.score, m.title, q])
  }
}
console.log(`语料 ${uniq.length} 句｜新门槛下命中 ${hit} = ${((hit / uniq.length) * 100).toFixed(1)}%`)
hits.sort((a, b) => b[0] - a[0])
console.log('\n保留的命中：')
for (const [s, t, q] of hits) console.log(`${s.toFixed(3)}  「${t.slice(0, 24)}」  ←  ${q.slice(0, 38)}`)
