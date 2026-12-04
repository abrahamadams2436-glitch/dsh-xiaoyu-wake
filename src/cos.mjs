// COS 单对象 PUT（V4 签名）。只做一件事：把一个 Buffer 写到指定 key。
// 凭证由宿主注入（ctx.get('credentials').resolve），本模块不持有任何密钥。
import { createHash, createHmac } from 'node:crypto'
import { request } from 'node:https'

export function headObject({ secretId, secretKey, bucket, region, key, timeoutMs = 30000 }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const signPath = `/${key}`
    const sendPath = `/${String(key).split('/').map(encodeURIComponent).join('/')}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const httpString = `head\n${signPath}\n\nhost=${encodeURIComponent(host)}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=host&q-url-param-list=&q-signature=${signature}`
    const req = request({ method: 'HEAD', host, path: sendPath, agent: false, timeout: timeoutMs, headers: { Authorization: authorization, Host: host, Connection: 'close' } }, (res) => {
      resolve({ ok: res.statusCode === 200, status: res.statusCode, etag: res.headers.etag || '', bytes: Number(res.headers['content-length']) || 0 })
      res.resume()
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e) }))
    req.end()
  })
}

export function putObject({ secretId, secretKey, bucket, region, key, body, contentType = '', ifMatch = '', forbidOverwrite = false, timeoutMs = 45000 }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const signPath = `/${key}`
    const sendPath = `/${String(key).split('/').map(encodeURIComponent).join('/')}`
    // .md 按 markdown 发，否则从云端取回来只能当二进制下载
    const type = contentType || (/\.md$/i.test(key) ? 'text/markdown; charset=utf-8' : 'application/octet-stream')
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    // If-Match 必须签进 q-header-list，否则服务端会当它没传（实测：错 etag 也写进去）
    const signedHeaders = ['host']
    if (ifMatch) signedHeaders.push('if-match')
    if (forbidOverwrite) signedHeaders.push('x-cos-forbid-overwrite')
    const valueOf = (k) => (k === 'host' ? host : k === 'if-match' ? ifMatch : 'true')
    const headerPairs = signedHeaders.map((k) => `${k}=${encodeURIComponent(valueOf(k))}`).join('&')
    const httpString = `put\n${signPath}\n\n${headerPairs}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=${signedHeaders.join(';')}&q-url-param-list=&q-signature=${signature}`

    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    const req = request({
      method: 'PUT',
      host,
      path: sendPath,
      agent: false,
      timeout: timeoutMs,
      headers: {
        Authorization: authorization,
        ...(ifMatch ? { 'If-Match': ifMatch } : {}),
        ...(forbidOverwrite ? { 'x-cos-forbid-overwrite': 'true' } : {}),
        'Content-Type': type,
        'Content-Length': body.length,
        Host: host,
        Connection: 'close',
      },
    }, (res) => {
      let text = ''
      res.on('data', (c) => { if (text.length < 65536) text += String(c) })
      res.on('end', () => {
        const etag = res.headers.etag || ''
        const ok = res.statusCode >= 200 && res.statusCode < 300
        done({ ok, status: res.statusCode, etag, body: text.slice(0, 400) })
      })
    })
    req.on('timeout', () => { req.destroy(new Error('超时')) })
    req.on('error', (e) => done({ ok: false, error: String(e && e.message || e) }))
    req.end(body)
  })
}

// GET 对象正文（读回云端主档用）
export function getObject({ secretId, secretKey, bucket, region, key, timeoutMs = 30000 }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const signPath = `/${key}`
    const sendPath = `/${String(key).split('/').map(encodeURIComponent).join('/')}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const httpString = `get\n${signPath}\n\nhost=${encodeURIComponent(host)}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=host&q-url-param-list=&q-signature=${signature}`
    const chunks = []
    const req = request({ method: 'GET', host, path: sendPath, agent: false, timeout: timeoutMs, headers: { Authorization: authorization, Host: host, Connection: 'close' } }, (res) => {
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, etag: res.headers.etag || '', body: Buffer.concat(chunks) }))
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e) }))
    req.end()
  })
}

// 列对象（V4 签名带 URL 参数）。同步拉取需要它来知道云端有哪些文件。
export function listObjects({ secretId, secretKey, bucket, region, prefix = '', max = 1000, timeoutMs = 30000 }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const params = { 'max-keys': String(max) }
    if (prefix) params.prefix = prefix
    const names = Object.keys(params).sort()
    const query = names.map((n) => `${n}=${encodeURIComponent(params[n])}`).join('&')
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const httpString = `get\n/\n${query}\nhost=${encodeURIComponent(host)}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=host&q-url-param-list=${names.join(';')}&q-signature=${signature}`
    const req = request({ method: 'GET', host, path: `/?${query}`, agent: false, timeout: timeoutMs, headers: { Authorization: authorization, Host: host, Connection: 'close' } }, (res) => {
      let text = ''
      res.on('data', (c) => { if (text.length < 2 * 1024 * 1024) text += String(c) })
      res.on('end', () => {
        const keys = []
        const re = /<Key>([^<]+)<\/Key>/g
        let m
        while ((m = re.exec(text)) !== null) keys.push(m[1])
        resolve({ ok: res.statusCode === 200, status: res.statusCode, keys })
      })
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e) }))
    req.end()
  })
}

/** 删除单个对象（V4 签名） */
export function deleteObject({ secretId, secretKey, bucket, region, key, timeoutMs = 30000 }) {
  return new Promise((resolve) => {
    const host = `${bucket}.cos.${region}.myqcloud.com`
    const signPath = `/${key}`
    const sendPath = `/${String(key).split('/').map(encodeURIComponent).join('/')}`
    const now = Math.floor(Date.now() / 1000)
    const signTime = `${now - 60};${now + 3600}`
    const httpString = `delete\n${signPath}\n\nhost=${encodeURIComponent(host)}\n`
    const sha1 = createHash('sha1').update(httpString).digest('hex')
    const stringToSign = `sha1\n${signTime}\n${sha1}\n`
    const signKey = createHmac('sha1', secretKey).update(signTime).digest('hex')
    const signature = createHmac('sha1', signKey).update(stringToSign).digest('hex')
    const authorization = `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${signTime}&q-key-time=${signTime}&q-header-list=host&q-url-param-list=&q-signature=${signature}`
    const req = request({ method: 'DELETE', host, path: sendPath, agent: false, timeout: timeoutMs, headers: { Authorization: authorization, Host: host, Connection: 'close' } }, (res) => {
      res.resume()
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }))
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e) }))
    req.end()
  })
}
