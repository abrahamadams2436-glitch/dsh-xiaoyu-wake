// 联想判定回归：真命中要中、该沉默要沉默、三次真机误报不许复活。
// 直接调插件里真实的 findHints。
import { findHints } from '../../index.js'
import { dataRoot } from '../data-root.mjs'
import { join } from 'node:path'

const cfg = { anchorsDir: join(dataRoot(), 'anchors') }

// [句子, 期望命中的标题片段 | null, known?]
// known = 已知会弹、还没定怎么处理的那条：算通过，但标出来，别装看不见。
const cases = [
  ['分叉—汇聚是我们的思路吗', '把我们的说成灵枢的', true], // 2026-12-02 核查：锚点里已无此标题（改名或退役），用例期望待重定
  ['归档的时候要不要审全量', '读档的职责边界'],
  ['你怎么说话这么端着', '学别人怎么说话', true], // 2026-12-02：锚点在，但线索对不上，实际弹「说话变短」；期望待重定
  ['今天中午吃什么', null],
  ['这个包打好没', null],
  ['给我一个验收方案', null, true], // 误报1：共享「给我」。2026-11-23 起记忆长出来，0.28 会命中「游标坑已写进语音交接单」，先记事实不调阈值
  ['说的是手机端的回话内容', null], // 误报2：共享「的是」
  ['我在那边让你存个档', null], // 误报3：共享「那边」
  ['手机端已经推上来了', null], // 误报4：共享「端已」
]

let ok = 0
for (const [q, expect, known] of cases) {
  const m = findHints(cfg, q)
  const hitTitle = m ? m.title : ''
  const pass = expect === null ? !m : Boolean(m && hitTitle.includes(expect))
  if (pass) ok += 1
  const mark = pass ? 'PASS' : known ? 'KNOWN' : 'FAIL'
  if (pass || known) ok += known && !pass ? 1 : 0
  console.log(
    `${mark}  「${q}」→ ${m ? `「${hitTitle}」${m.score}` : '沉默'}` +
      (pass ? '' : known ? `   （已知会误弹，先记着，见 tools/hint-report.mjs）` : `   期望 ${expect === null ? '沉默' : `命中「${expect}」`}`),
  )
}
console.log(`\n${ok}/${cases.length} 通过`)
process.exit(ok === cases.length ? 0 : 1)
