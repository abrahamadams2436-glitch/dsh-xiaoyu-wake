// 技能注册自检：往 skills/ 里放一个就该被注册，不靠改代码。
// 两处都扫：包内 skills/（插件自带）与数据目录 <数据根>/skills/（用户自己的）。
import { readdirSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { registerSkills } from '../../index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

let pass = 0
let total = 0
const check = (ok, label, extra = '') => {
  total += 1
  if (ok) pass += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${extra}`}`)
}

const countSkills = (dir) => {
  try {
    return readdirSync(dir).filter((d) => {
      try {
        return statSync(join(dir, d)).isDirectory() && statSync(join(dir, d, 'SKILL.md')).isFile()
      } catch {
        return false
      }
    }).length
  } catch {
    return 0
  }
}

// 用临时数据根造一个自己的技能，验证「用户放一个就能用」
const dataRoot = mkdtempSync(join(tmpdir(), 'xiaoyu-skill-'))
try {
  process.env.DSH_HOME = dataRoot
  mkdirSync(join(dataRoot, 'xiaoyu-wake', 'skills', 'my-method'), { recursive: true })
  writeFileSync(
    join(dataRoot, 'xiaoyu-wake', 'skills', 'my-method', 'SKILL.md'),
    '---\nname: my-method\ndescription: 临时测试用\nwhen: 测试时\n---\n正文\n',
    'utf8',
  )

  const registered = []
  const ctx = {
    get: (name) => (name === 'skills' ? { register: (meta) => registered.push(meta) } : undefined),
    logger: { warn: () => {} },
  }
  registerSkills(ctx)

  const shipped = countSkills(join(root, 'skills'))
  const mine = countSkills(join(dataRoot, 'xiaoyu-wake', 'skills'))
  check(registered.length === shipped + mine, `两处共 ${shipped + mine} 个技能都注册了`, `实际 ${registered.length}`)
  check(registered.some((m) => m.name === 'my-method'), '数据目录里的技能能注册')

  for (const meta of registered) {
    check(/^[a-z0-9][a-z0-9-]*$/.test(meta.name || ''), `技能名是 ASCII：${meta.name}`)
    check(Boolean(meta.description), `有 description：${meta.name}`)
    check(Boolean(meta.source), `有 source：${meta.name}`)
    check(Boolean(meta.invocation), `有 invocation：${meta.name}`)
    check(Boolean(meta.whenToUse), `有 whenToUse：${meta.name}`)
  }

  // 宿主没给 skills 服务时不能抛
  let threw = false
  try {
    registerSkills({ get: () => undefined, logger: { warn: () => {} } })
  } catch {
    threw = true
  }
  check(!threw, '没有 skills 服务时不抛错')

  console.log(`\n${pass}/${total} 通过`)
  process.exit(pass === total ? 0 : 1)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}
