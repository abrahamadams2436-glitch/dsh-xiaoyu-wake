// 防撞车自检：两台设备同时写，不能静默互相盖。
// 静态断言四条：锚点上传带条件写、412 落冲突报告、pull 兜底要说明、主档上传带条件写。
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const src = readFileSync(join(root, 'index.js'), 'utf8')

let pass = 0
let total = 0
const check = (ok, label, extra = '') => {
  total += 1
  if (ok) pass += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`)
}

check(src.includes('ifMatch: head.ok ? head.etag : \'\''), '锚点上传带 If-Match')
check(/if \(!result\.ok && \(result\.status === 412 \|\| result\.status === 409\)\)/.test(src), '锚点 412 有单独分支')
check(src.includes("'锚点同步冲突'"), '锚点撞车落冲突报告')
check(/if \(pulled\.ok && pulled\.source === 'manifest'\)/.test(src), 'pull 走清单兜底时明确说明')
check(src.includes('ifMatch: !force && head.ok ? head.etag'), '主档上传带条件写')
check(src.includes('conflictsDir(cfg)'), '冲突报告目录存在')

console.log(`\n${pass}/${total} 通过`)
process.exit(pass === total ? 0 : 1)
