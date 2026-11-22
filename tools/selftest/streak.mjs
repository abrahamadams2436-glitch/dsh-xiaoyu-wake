// C1 验证：连续上限。同一标题连续三次要贴，第四次不贴；中间换标题就重置。
import { nextStreak } from '../../index.js'

let ok = 0
let total = 0
function check(name, got, want) {
  total += 1
  const pass = got === want
  if (pass) ok += 1
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  got=${got} want=${want}`)
}

// 连续四次同一个标题
let s = null
const allows = []
for (let i = 0; i < 4; i += 1) {
  s = nextStreak(s, '把我们的说成灵枢的')
  allows.push(s.allow)
}
check('第1次贴', allows[0], true)
check('第2次贴', allows[1], true)
check('第3次贴', allows[2], true)
check('第4次不贴', allows[3], false)
check('第5次仍不贴', nextStreak(s, '把我们的说成灵枢的').allow, false)

// 中间换标题：计数重置
let a = nextStreak(null, '标题甲')
a = nextStreak(a, '标题甲')
a = nextStreak(a, '标题甲')
check('甲贴满三次', a.allow, true)
const b = nextStreak(a, '标题乙')
check('换乙后重置为第1次', b.n, 1)
check('乙可以贴', b.allow, true)
const c = nextStreak(b, '标题甲')
check('换回甲也重置', c.n, 1)

// cap 可调
let d = null
for (let i = 0; i < 5; i += 1) d = nextStreak(d, 'X', 5)
check('cap=5 时第5次仍可贴', d.allow, true)
check('cap=5 时第6次不贴', nextStreak(d, 'X', 5).allow, false)

console.log(`\n${ok}/${total} 通过`)
process.exit(ok === total ? 0 : 1)
