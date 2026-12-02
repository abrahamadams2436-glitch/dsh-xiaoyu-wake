// 自检总入口：逐个跑，任何一个非零退出就算不过。
// 用法：node tools/selftest/run-all.mjs
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cases = readdirSync(here)
  .filter((f) => f.endsWith('.mjs') && !f.startsWith('_') && f !== 'run-all.mjs')
  .sort()

let failed = 0
for (const file of cases) {
  const r = spawnSync(process.execPath, [join(here, file)], { encoding: 'utf8', timeout: 120000 })
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim()
  const ok = r.status === 0
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${file}${out ? `  —— ${out.split('\n').slice(-2).join(' / ')}` : ''}`)
}
console.log(`\n${cases.length - failed}/${cases.length} 通过`)
process.exit(failed ? 1 : 0)
