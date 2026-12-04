// 云端抽象：只认 put / get / list。真实实现是 COS，测试实现是本地目录（见 cloud-fs.mjs）。
// 这样同步逻辑可以在没有网络的情况下被两端真实地跑一遍。
import { join } from 'node:path'

export const keyOf = {
  events: (device, day) => `events/${device}/${day}.jsonl`,
  main: () => 'MEMORY.md',
  anchor: (name) => `anchors/${name}`,
  tomb: (device) => `state/${device}/tombstones.jsonl`,
  hits: (device) => `state/${device}/hits.jsonl`,
}

export const mk = (cloud) => ({ ...cloud, keyOf, join })
