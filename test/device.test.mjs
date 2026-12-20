// 同码设备认领：克隆同一份 dataRoot 的两台设备，第二个必须换新码。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fsCloud } from '../src/cloud-fs.mjs'
import { ensureDevice, readDevice } from '../src/device.mjs'

const mk = (base, name) => {
  const root = join(base, name)
  mkdirSync(join(root, 'state'), { recursive: true })
  writeFileSync(join(root, 'state', 'device.json'), JSON.stringify({ code: 'a9f2', source: 'migrated' }), 'utf8')
  return root
}

test('克隆同码：第一台认领，第二台自动换码，重启不反复换', async () => {
  const base = mkdtempSync(join(tmpdir(), 'wake-device-'))
  const cloud = fsCloud(join(base, 'cloud'))
  const a = mk(base, 'a')
  const b = mk(base, 'b')
  try {
    const ra = await ensureDevice(a, cloud)
    assert.equal(ra.code, 'a9f2', '第一台保留原码')
    assert.equal(ra.rotatedFrom, undefined)
    assert.ok(readFileSync(join(base, 'cloud', 'device-claims', 'a9f2.json'), 'utf8').includes('a9f2'))

    const rb = await ensureDevice(b, cloud)
    assert.equal(rb.rotatedFrom, 'a9f2', '第二台发现同码被占，换码')
    assert.notEqual(rb.code, 'a9f2')
    assert.notEqual(rb.code, ra.code)

    const ra2 = await ensureDevice(a, cloud)
    assert.equal(ra2.code, 'a9f2', '同一台重启不再换')
    const rb2 = await ensureDevice(b, cloud)
    assert.equal(rb2.code, rb.code, '换过的码也不反复换')
    assert.equal(readDevice(b).code, rb.code)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('无云端时沿用已有码，不凭空换身份', async () => {
  const base = mkdtempSync(join(tmpdir(), 'wake-device-offline-'))
  const root = mk(base, 'offline')
  try {
    const r = await ensureDevice(root, null)
    assert.equal(r.code, 'a9f2')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
