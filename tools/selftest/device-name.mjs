// 自检 6：设备标识不能靠 hostname（两台机器都叫 localhost 会互相覆盖）。
// 同一路径每次一致、两台机器不撞名、XIAOYU_DEVICE 能覆盖。
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const { deviceIdOf } = await import(pathToFileURL(join(pluginDir, 'index.js')).href)

const a1 = deviceIdOf('', 'C:/Users/one/.dsh')
const a2 = deviceIdOf('', 'C:/Users/one/.dsh')
const b = deviceIdOf('', 'C:/Users/two/.dsh')
const env = deviceIdOf('phone-a25161', 'C:/Users/one/.dsh')
const shape = /^(desktop|phone)-[0-9a-f]{6}$/

const ok = a1 === a2 && a1 !== b && env === 'phone-a25161' && shape.test(a1) && shape.test(b)
console.log(`同路径一致: ${a1 === a2}｜两台不同: ${a1 !== b}｜env 覆盖: ${env === 'phone-a25161'}｜格式: ${a1} / ${b}`)
process.exit(ok ? 0 : 1)
