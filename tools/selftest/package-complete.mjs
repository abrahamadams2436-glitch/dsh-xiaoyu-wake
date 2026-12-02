// 自检：插件「必须完整」——index.js / client.js 里每个相对 import 的文件都得在，
// 而且这些文件要出现在 package.json 的 files 白名单里（否则打出来的包缺文件）。
//
// 起因：2026-12-02 加了 attachment-cache.mjs，忘了它只进 files、没被所有人记住；
// 三个自检手挑文件复制，一起挂。判据不能靠人记，要靠这条红灯。
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const files = Array.isArray(pkg.files) ? pkg.files : []

let pass = 0
let fail = 0
const check = (ok, label, extra = '') => {
  if (ok) { pass += 1; console.log(`  ok   ${label}`) } else { fail += 1; console.log(`  FAIL ${label}${extra ? `  ${extra}` : ''}`) }
}

function relImports(file) {
  const text = readFileSync(join(root, file), 'utf8')
  const set = new Set()
  const re = /from\s*['"](\.{1,2}\/[^'"]+)['"]/g
  let m
  while ((m = re.exec(text))) set.add(m[1])
  return [...set]
}

function covered(rel) {
  const norm = rel.replace(/\\/g, '/')
  return files.some((f) => {
    if (f === norm) return true
    if (f.endsWith('/') && norm.startsWith(f)) return true
    const m = /^([^*]+)\*([^*]*)$/.exec(f)
    if (m) return norm.startsWith(m[1]) && (!m[2] || norm.endsWith(m[2]))
    return false
  })
}

console.log('1. 相对 import 的文件都在')
const entries = ['index.js', 'client.js'].filter((f) => existsSync(join(root, f)))
let missing = 0
for (const entry of entries) {
  for (const imp of relImports(entry)) {
    const target = join(root, imp)
    const ok = existsSync(target)
    if (!ok) missing += 1
    check(ok, `${entry} → ${imp}`, ok ? '' : '文件不存在')
  }
}

console.log('2. import 的文件都在 files 白名单里')
let uncovered = 0
for (const entry of entries) {
  for (const imp of relImports(entry)) {
    const rel = imp.replace(/^\.\//, '')
    const ok = covered(rel)
    if (!ok) uncovered += 1
    check(ok, `${rel} 在 files`, ok ? '' : `files 里没有，打包会丢`)
  }
}

console.log('3. 包入口与新增模块在 files 里')
for (const f of ['index.js', 'client.js', 'attachment-cache.mjs', 'cordis.patch.yml']) {
  if (!existsSync(join(root, f))) continue
  check(covered(f), `${f} 在 files`)
}

console.log(`\n${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 && missing === 0 && uncovered === 0 ? 0 : 1)
