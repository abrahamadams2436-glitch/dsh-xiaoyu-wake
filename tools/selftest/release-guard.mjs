// 发布闸门自检：打包前的清理不能靠人记，得有人把它串起来。
// 四条：白名单带没带技能/骨架、prepack 串没串上三道闸、闸门文件在不在。
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const files = Array.isArray(pkg.files) ? pkg.files : []
const prepack = String((pkg.scripts && pkg.scripts.prepack) || '')

let pass = 0
const check = (ok, label, extra = '') => {
  if (ok) pass += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`)
}

check(files.includes('skills'), 'files 白名单带 skills/')
check(files.includes('templates'), 'files 白名单带 templates/')
check(prepack.includes('strip-status.mjs'), 'prepack 串了 client.js 快照清理')
check(prepack.includes('sync-skeleton.mjs'), 'prepack 串了骨架同步与校验')
check(prepack.includes('prepack-check.mjs'), 'prepack 串了敏感词闸门')

// 构建脚本本身不进包（files 白名单里没有它们），所以「闸门文件存在」只在源码目录成立。
// 打包后的副本里没有 strip-status.mjs，这一条就该跳过，不是失败。
let TOTAL = 5
if (existsSync(join(root, 'tools', 'strip-status.mjs'))) {
  TOTAL += 1
  check(existsSync(join(root, 'tools', 'prepack-check.mjs')), '闸门文件存在')
}
console.log(`\n${pass}/${TOTAL} 通过`)
process.exit(pass === TOTAL ? 0 : 1)
