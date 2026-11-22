// 自检：落笔欠账的判据（2026-11-22 那处循环依赖的修）。
// 判据只认「消息命中信号」和「上次落笔早于上次收消息」，不认我记不记得调工具。
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const { owesSave } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)

const KW = ['记住', '记下', '存档']
const cases = [
  ['命中决定信号且没落笔', owesSave('以后就按这个来', KW, false), true],
  ['命中信号但已落笔', owesSave('以后就按这个来', KW, true), false],
  ['只有存档关键词', owesSave('记住，这个别忘', KW, false), true],
  ['普通闲聊', owesSave('这游戏真好玩', KW, false), false],
  ['句中的「存档时」不算', owesSave('我存档时它闪退了', KW, false), false],
  ['敷衍的「嗯」不算', owesSave('嗯', KW, false), false],
  ['空字符串', owesSave('', KW, false), false],
]

const bad = cases.filter(([, got, want]) => Boolean(got) !== want).map(([name]) => name)
const kwWhy = owesSave('记住，这个别忘', KW, false)
console.log(`${cases.length - bad.length}/${cases.length} 通过${bad.length ? `｜不过：${bad.join('、')}` : ''}｜关键词欠账的 why=${(kwWhy && kwWhy.why) || '无'}`)
process.exit(bad.length ? 1 : 0)
