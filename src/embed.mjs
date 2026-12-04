// 语义向量：模型内嵌在 vendor/ 与 models/，不联网、不装原生产物。
// 主路径：onnxruntime-web（WASM）+ 纯 JS 分词，手机与电脑共用同一份运行时；
// 旧运行环境里若没有 onnxruntime-web，则回退 transformers.js 原生推理。
// 用法：await embed(texts, { query: true })；模型缺失时返回 null，调用方退回纯 BM25。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runtimeDir } from './runtime.mjs'
import { loadTokenizer } from './tokenizer.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const ROOT = join(HERE, '..')
const MODEL_ID = 'bge-small-zh-v1.5'
const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：'
const MAX_TOKENS = 512

// 优先用解压出来的运行环境；开发态可直接用工程里的 vendor/models
function pick(rel) {
  const inRuntime = join(runtimeDir(), rel)
  if (existsSync(inRuntime)) return inRuntime
  return join(ROOT, rel)
}

let engine = null
let loading = null
let failed = false

const l2 = (v) => {
  let s = 0
  for (const x of v) s += x * x
  const n = Math.sqrt(s) || 1
  return v.map((x) => x / n)
}

/** WASM 引擎：onnxruntime-web + 自写分词 */
async function loadWasm() {
  const vendor = pick('vendor')
  const ortDir = join(vendor, 'node_modules', 'onnxruntime-web', 'dist')
  const ortEntry = join(ortDir, 'ort.node.min.mjs')
  if (!existsSync(ortEntry)) throw new Error('没有 onnxruntime-web')
  const models = pick('models')
  const modelPath = join(models, MODEL_ID, 'onnx', 'model_quantized.onnx')
  const tokPath = join(models, MODEL_ID, 'tokenizer.json')
  if (!existsSync(modelPath) || !existsSync(tokPath)) throw new Error('没有模型文件')
  const ort = await import(pathToFileURL(ortEntry).href)
  // 不设 wasmPaths：Node 下 ort 用 import.meta.url 从自己目录找 wasm，免去平台路径拼接
  ort.env.wasm.numThreads = 1
  const tok = loadTokenizer(tokPath)
  const session = await ort.InferenceSession.create(modelPath, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' })
  return { kind: 'wasm', ort, session, tok, dim: 512 }
}

/** 旧路径：transformers.js + 原生 onnxruntime-node（仅旧运行环境兜底） */
async function loadNative() {
  const vendor = pick('vendor')
  const tf = await import(join(vendor, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'))
  const { pipeline, env } = tf
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = pick('models')
  env.useBrowserCache = false
  const pipe = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' })
  return { kind: 'native', pipe }
}

async function getEngine() {
  if (engine) return engine
  if (failed) return null
  if (loading) return loading
  loading = (async () => {
    try {
      engine = await loadWasm()
      return engine
    } catch {
      try {
        engine = await loadNative()
        return engine
      } catch {
        failed = true
        return null
      }
    }
  })()
  return loading
}

export const isAvailable = async () => (await getEngine()) !== null

export async function embed(texts, { query = false } = {}) {
  const e = await getEngine()
  if (!e) return null
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => (query ? QUERY_PREFIX + String(t) : String(t)))
  if (e.kind === 'native') {
    const out = await e.pipe(list, { pooling: 'cls', normalize: true })
    return out.tolist()
  }
  const ids = list.map((t) => e.tok.encode(t).slice(0, MAX_TOKENS))
  const n = ids.length
  const maxLen = Math.max(...ids.map((x) => x.length), 1)
  const inputIds = new BigInt64Array(n * maxLen)
  const mask = new BigInt64Array(n * maxLen)
  const types = new BigInt64Array(n * maxLen)
  ids.forEach((row, i) => {
    row.forEach((id, j) => {
      inputIds[i * maxLen + j] = BigInt(id)
      mask[i * maxLen + j] = 1n
    })
  })
  const out = await e.session.run({
    input_ids: new e.ort.Tensor('int64', inputIds, [n, maxLen]),
    attention_mask: new e.ort.Tensor('int64', mask, [n, maxLen]),
    token_type_ids: new e.ort.Tensor('int64', types, [n, maxLen]),
  })
  const t = out[e.session.outputNames[0]]
  const [b, seq, dim] = t.dims
  const rows = []
  for (let i = 0; i < b; i += 1) {
    const off = i * seq * dim
    rows.push(l2(Array.from(t.data.subarray(off, off + dim))))
  }
  return rows
}

export function cosine(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i]
  return s
}
