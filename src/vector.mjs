// 向量索引：为每条记忆算一个向量并缓存；文本变了才重算。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { embed } from './embed.mjs'

const hashOf = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)

export const vectorTextOf = (it) => [it.title, it.gist, (it.topics || []).join(' '), it.scene, it.question].filter(Boolean).join('｜')

export async function buildVectors(items, { cacheFile, batch = 16 } = {}) {
  const cache = existsSync(cacheFile) ? (() => { try { return JSON.parse(readFileSync(cacheFile, 'utf8')) } catch { return {} } })() : {}
  const out = {}
  const todo = []
  for (const it of items) {
    const text = vectorTextOf(it)
    const h = hashOf(text)
    if (cache[it.id] && cache[it.id].h === h) out[it.id] = cache[it.id].v
    else todo.push({ id: it.id, h, text })
  }
  let computed = 0
  for (let i = 0; i < todo.length; i += batch) {
    const chunk = todo.slice(i, i + batch)
    const vecs = await embed(chunk.map((x) => x.text))
    if (!vecs) return null // 模型不可用 → 上层退回纯 BM25
    chunk.forEach((x, j) => { out[x.id] = vecs[j]; computed += 1 })
  }
  if (cacheFile) {
    mkdirSync(join(cacheFile, '..'), { recursive: true })
    const slim = {}
    for (const [id, v] of Object.entries(out)) slim[id] = { h: hashOf(vectorTextOf(items.find((x) => x.id === id) || {})), v: v.map((n) => Math.round(n * 1e4) / 1e4) }
    writeFileSync(cacheFile, JSON.stringify(slim), 'utf8')
  }
  return { vectors: out, computed, reused: items.length - computed }
}

/** 向量名次：按余弦从高到低，返回 [id...] */
export async function vectorRanks(q, vectors, { limit = 50 } = {}) {
  const qv = await embed([q], { query: true })
  if (!qv) return null
  const { cosine } = await import('./embed.mjs')
  const scored = Object.entries(vectors).map(([id, v]) => ({ id, s: cosine(qv[0], v) }))
  scored.sort((a, b) => b.s - a.s)
  // 返回分数而不只是名次：凸组合需要量级（Bruch 等，TOIS 2023）
  return scored.slice(0, limit)
}
