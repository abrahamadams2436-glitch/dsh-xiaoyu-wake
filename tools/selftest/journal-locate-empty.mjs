// 自检：journal 定位的三种状态——有文件 / 空目录 / 目录不存在（2026-11-29）。
// 直接测纯函数，不经过会话事件：避免插件自己的 journal 写入把「空」变成「有一个文件」。
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const root = join(tmpdir(), `xiaoyu-selftest-journalstates-${process.pid}`)
rmSync(root, { recursive: true, force: true })
process.env.USERPROFILE = root
process.env.HOME = root
process.env.DSH_HOME = join(root, '.dsh')

const { journalInventory, journalLine } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)
const day = new Date().toISOString().slice(0, 10)
const dirOf = (name) => join(root, name, 'xiaoyu-wake', 'journal')
const cfgOf = (name) => ({ anchorsDir: join(root, name, 'xiaoyu-wake', 'anchors') })

// 1) 有文件：给路径、文件名、大小，并提示直接 read
mkdirSync(dirOf('has'), { recursive: true })
writeFileSync(join(dirOf('has'), `${day}.md`), `# ${day} 近事\n\n- 09:00 一句近事。\n`, 'utf8')
const invHas = journalInventory(cfgOf('has'))
const lineHas = journalLine(invHas)
const okHas = invHas.exists && invHas.total === 1 && lineHas.includes(dirOf('has'))
  && lineHas.includes(`${day}.md`) && lineHas.includes('要读就用 read')

// 2) 空目录：说「还没有日文件」，不假装有
mkdirSync(dirOf('empty'), { recursive: true })
const invEmpty = journalInventory(cfgOf('empty'))
const lineEmpty = journalLine(invEmpty)
const okEmpty = invEmpty.exists && invEmpty.total === 0 && lineEmpty.includes('还没有日文件')

// 3) 目录不存在：说「还没建」，不报错、不替人建
const invMissing = journalInventory(cfgOf('missing'))
const lineMissing = journalLine(invMissing)
const okMissing = !invMissing.exists && lineMissing.includes('目录还没建')

rmSync(root, { recursive: true, force: true })
const ok = okHas && okEmpty && okMissing
console.log(`有文件:${okHas} 空目录:${okEmpty} 缺目录:${okMissing}｜${lineMissing}`)
process.exit(ok ? 0 : 1)
