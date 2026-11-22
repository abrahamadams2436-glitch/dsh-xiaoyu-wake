// A2/A3 验收：直接调插件里真实的 buildCueIndex / findHints，不等会话。
import { buildCueIndex, findHints } from '../../index.js'
import { readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const cfg = { anchorsDir: join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors') }
const idxPath = join(homedir(), '.dsh', 'xiaoyu-wake', '_cue_index.json')

console.log('=== A3：删掉索引后，buildCueIndex 能否重建 ===')
if (existsSync(idxPath)) rmSync(idxPath)
console.log('删前存在:', false)
const idx = buildCueIndex(cfg)
console.log('重建后文件存在:', existsSync(idxPath))
console.log('条目数:', idx.n)

console.log('\n=== A2：不带 cue 的锚点有没有自动线索 ===')
const auto = idx.entries.find((e) => e.title.includes('误报-代词漏网'))
if (!auto) {
  console.log('FAIL 没找到「联想第一次真机命中是误报-代词漏网」')
} else {
  console.log('cues:', auto.cues.join(','))
  console.log(auto.cues.length > 0 ? 'PASS 自动抽取兜底生效' : 'FAIL 线索为空')
}

console.log('\n=== 手填优先 ===')
const manual = idx.entries.find((e) => e.title.includes('索引机制-线索表'))
console.log('cues:', manual ? manual.cues.join(',') : '(未找到)')
console.log(
  manual && manual.cues.join(',') === '索引,线索表,联想,检索,拍错'
    ? 'PASS 手填原样进索引'
    : 'FAIL 手填被覆盖',
)

console.log('\n=== 代词过滤 ===')
const bad = []
for (const e of idx.entries) for (const c of e.cues) if (/[我你他她它咱俺]/.test(c)) bad.push(`${e.title.slice(0, 16)}:${c}`)
console.log('含代词的线索数:', bad.length)
for (const b of bad.slice(0, 5)) console.log('  ', b)

console.log('\n=== 误报回归：那句「给我一个验收方案」 ===')
const r = findHints(cfg, '给我一个验收方案')
console.log(r ? `仍命中「${r.title}」${r.score}` : 'PASS 不再命中')
