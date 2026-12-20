// autorecall 的测试：纯函数，不碰真实库。
// 覆盖：空查询、强命中、同主题合并、连续在场压缩、预算上限、弱命中不塞。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildIndex } from '../src/index.mjs'
import { pickRecalls, renderBlock, bigrams, jaccard, conclusionOf } from '../src/autorecall.mjs'

const mk = (id, title, gist, extra = {}) => ({
  id,
  title,
  gist,
  topics: extra.topics || ['行程'],
  entities: extra.entities || [],
  scene: extra.scene || '在高铁上排行程',
  question: extra.question || '九江到吉首怎么走',
  from: extra.from || '2026-12-09T09:10:00.000Z',
  to: extra.to || '2026-12-09T09:20:00.000Z',
  tier: 'episode',
  salience: extra.salience || 'mid',
})

const ITEMS = [
  mk('ep-jiujiang', '12-09 九江到吉首的行程', '庐山 08:50 G2035，到吉首东再转'),
  mk('ep-jiujiang-2', '九江到吉首的行程改签', '庐山改到 09:20，G2035 换 G2037'),
  mk('ep-music', '道姑朋友出片', '降一个调，导出 4:42', { topics: ['翻唱'], entities: ['道姑朋友'], question: '这首歌怎么调', scene: '晚上做翻唱' }),
  mk('ep-voice', '眉间雪咬字问题', '咬字卡在第二段，先让他听', { topics: ['翻唱'], entities: ['眉间雪'], question: '咬字怎么办', scene: '晚上做翻唱' }),
  mk('ep-qq', 'QQ 宿主反复自退', '累计 51 次，疑与私聊超时有关', { topics: ['QQ'], entities: ['NapCat'], question: '为什么老掉线', scene: '修 QQ' }),
]

const index = buildIndex(ITEMS)

test('空查询不给东西', () => {
  const r = pickRecalls({ index, q: '   ' })
  assert.equal(r.lines.length, 0)
  assert.equal(r.stats.reason, 'no-query')
})

test('问行程能想起行程，且不超过 3 条', () => {
  const r = pickRecalls({ index, q: '九江那趟车是几点的行程' })
  assert.ok(r.lines.length >= 1, '至少想起一条')
  assert.ok(r.lines.length <= 3, '不会超过 3 条')
  assert.ok(r.lines.join('').includes('九江'), '想起的跟九江有关')
  assert.ok(r.ids.every((id) => typeof id === 'string'))
})

test('同主题的两条并成一条，不会并排躺着', () => {
  const r = pickRecalls({ index, q: '九江到吉首的行程' , opts: { mergeAt: 0.5 } })
  const titleLines = r.lines.filter((x) => x.includes('九江到吉首'))
  assert.equal(titleLines.length, 1, '同主题只留一行')
  assert.ok(r.stats.merged >= 1, '合并计数 > 0')
})

test('上一轮塞过的只留标题，不再重复讲一遍', () => {
  const q = '九江到吉首的行程'
  const first = pickRecalls({ index, q })
  assert.ok(first.ids.length)
  assert.ok(first.lines[0].includes('｜'), `首轮应当带要点：${first.lines[0]}`)
  const seen = new Set(first.ids)
  const second = pickRecalls({ index, q, seen })
  assert.ok(second.stats.compressed >= 1, '有压缩')
  for (const line of second.lines) {
    assert.ok(!line.includes('｜'), `压缩后不带要点：${line}`)
  }
})

test('弱命中不硬凑', () => {
  const r = pickRecalls({ index, q: '量子纠缠的退相干时间' })
  assert.equal(r.lines.length, 0, '完全无关就不塞')
})

test('整段不超过预算', () => {
  const r = pickRecalls({ index, q: '九江 行程 庐山 吉首 车', opts: { maxTotal: 60 } })
  const chars = r.lines.join('\n').length
  assert.ok(chars <= 60, `实际 ${chars}`)
})

test('renderBlock 空时不输出标题', () => {
  assert.equal(renderBlock({ lines: [] }), '')
  assert.ok(renderBlock({ lines: ['- a'] }).startsWith('【可能相关】'))
})

test('要点：标题与首句同源时，仍能从正文后段带出判据', () => {
  const it = {
    title: '素材优化一下，尽量不要选那种没什么意义的纯场景',
    gist: '素材优化一下，尽量不要选那种没什么意义的纯场景，要能讲故事。',
    text: '素材优化一下，尽量不要选那种没什么意义的纯场景，要能讲故事。用蒙太奇剪，素材取暗黑神话那类，别用宗教画面。',
  }
  const p = conclusionOf(it, 90)
  assert.ok(!p.startsWith('素材优化一下'), `不该原样退回标题开头：${p}`)
  assert.ok(p.includes('蒙太奇') || p.includes('宗教'), `应带出正文后段信息：${p}`)
})

test('要点：没有判据句时，退回首句去掉标题前缀，而不是整段丢掉', () => {
  const it = {
    title: '九江到吉首的行程',
    gist: '九江到吉首的行程：庐山 08:50 G2035，到吉首东再转。',
    text: '九江到吉首的行程：庐山 08:50 G2035，到吉首东再转。',
  }
  const p = conclusionOf(it, 90)
  assert.ok(p.includes('G2035'), `应保留首句里的具体信息：${p}`)
  assert.ok(!p.startsWith('九江到吉首的行程'), `不该重复标题：${p}`)
})

test('要点：关掉开关时回到只取首句', () => {
  const items = [{
    ...mk('ep-long', '修破音那两个字', '修破音那两个字，先分段听。'),
    text: '修破音那两个字，先分段听。所以低唱再抬回是有效的，别再调参数。',
  }]
  const idx = buildIndex(items)
  const off = pickRecalls({ index: idx, q: '修破音那两个字', opts: { useConclusion: false } })
  const on = pickRecalls({ index: idx, q: '修破音那两个字' })
  assert.ok(off.lines.length && on.lines.length)
  assert.ok(on.lines[0].includes('低唱再抬回') || on.lines[0].includes('调参数'), `开时应带判据：${on.lines[0]}`)
})

test('bigram 相似度：同标题 1，不相干接近 0', () => {
  assert.equal(jaccard(bigrams('九江到吉首'), bigrams('九江到吉首')), 1)
  assert.ok(jaccard(bigrams('九江到吉首'), bigrams('道姑朋友出片')) < 0.1)
})
