// 联想判定回归：真命中要中、该沉默要沉默、三次真机误报不许复活。
// 直接调插件里真实的 findHints。
import { findHints } from '../../index.js'
import { join } from 'node:path'
import { homedir } from 'node:os'

const cfg = { anchorsDir: join(homedir(), '.dsh', 'xiaoyu-wake', 'anchors') }

// [句子, 期望命中的标题片段 | null]
const cases = [
  ['分叉—汇聚是我们的思路吗', '把我们的说成灵枢的'],
  ['归档的时候要不要审全量', '读档的职责边界'],
  ['你怎么说话这么端着', '学别人怎么说话'],
  ['今天中午吃什么', null],
  ['这个包打好没', null],
  ['给我一个验收方案', null], // 误报1：共享「给我」
  ['说的是手机端的回话内容', null], // 误报2：共享「的是」
  ['我在那边让你存个档', null], // 误报3：共享「那边」
  ['手机端已经推上来了', null], // 误报4：共享「端已」
]

let ok = 0
for (const [q, expect] of cases) {
  const m = findHints(cfg, q)
  const hitTitle = m ? m.title : ''
  const pass = expect === null ? !m : Boolean(m && hitTitle.includes(expect))
  if (pass) ok += 1
  console.log(
    `${pass ? 'PASS' : 'FAIL'}  「${q}」→ ${m ? `「${hitTitle}」${m.score}` : '沉默'}` +
      (pass ? '' : `   期望 ${expect === null ? '沉默' : `命中「${expect}」`}`),
  )
}
console.log(`\n${ok}/${cases.length} 通过`)
process.exit(ok === cases.length ? 0 : 1)
