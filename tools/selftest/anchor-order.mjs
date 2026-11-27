// 锚点清单排序：新锚点必须排在旧名字前面。
// 起因：真机上 `anchor_list` 一直只显示 `XIAOYU.md`、`lingshu-*.md` 这种没有时间戳的旧文件，
// 因为按字典序排（'l' > 'X' > '2'）再 reverse，新锚点永远挤不进来。
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listAnchors } from '../../index.js'

const dir = mkdtempSync(join(tmpdir(), 'xiaoyu-order-'))
try {
  writeFileSync(join(dir, 'XIAOYU.md'), '# 小鱼\n', 'utf8')
  writeFileSync(join(dir, 'lingshu-knowledge-export.md'), '# 灵枢导出\n', 'utf8')
  writeFileSync(join(dir, '2026-11-20T10-00-00-000Z-早一点.md'), '# 早一点\n', 'utf8')
  writeFileSync(join(dir, '2026-11-26T15-21-12-770Z-最新那条.md'), '# 最新那条\n', 'utf8')

  let pass = 0
  let total = 0
  const check = (ok, label, extra = '') => {
    total += 1
    if (ok) pass += 1
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`)
  }

  const first = listAnchors({ anchorsDir: dir }, 3)
  check(first[0] && first[0].title === '最新那条', '第一条是最新锚点', first[0] ? first[0].title : '空')
  check(first[1] && first[1].title === '早一点', '第二条按时间倒序', first[1] ? first[1].title : '空')
  check(first.slice(0, 2).every((a) => /^\d{4}-\d{2}-\d{2}T/.test(a.file)), '前两位都是带时间戳的新锚点')

  console.log(`\n${pass}/${total} 通过`)
  process.exit(pass === total ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
