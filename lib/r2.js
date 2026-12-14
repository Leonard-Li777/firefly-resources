'use strict'

const fs = require('fs')
const https = require('https')
const crypto = require('crypto')
const hashLib = require('./hash')

const REGION = 'auto'
const MAX_RETRIES = 3
const INITIAL_RETRY_DELAY_MS = 1000
const DEFAULT_TIMEOUT_MS = 10000
const S3_DELETE_CHUNK_SIZE = 1000

class R2PaginationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'R2PaginationError'
  }
}

function hmac(key, string) {
  return crypto.createHmac('sha256', key).update(string).digest()
}

function hash(input) {
  return crypto
    .createHash('sha256')
    .update(input, typeof input === 'string' ? 'utf8' : undefined)
    .digest('hex')
}

function getSignatureKey(key, dateStamp, regionName, serviceName) {
  const kDate = hmac('AWS4' + key, dateStamp)
  const kRegion = hmac(kDate, regionName)
  const kService = hmac(kRegion, serviceName)
  return hmac(kService, 'aws4_request')
}

function rfc3986Encode(str) {
  return encodeURIComponent(String(str)).replace(
    /[!'()*]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  )
}

/**
 * 按 AWS SigV4 规范生成排序后的规范化查询串
 * @param {Record<string, string>} [queryParams]
 * @returns {string}
 */
function buildCanonicalQueryString(queryParams) {
  if (!queryParams || typeof queryParams !== 'object') return ''
  const entries = Object.entries(queryParams)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [rfc3986Encode(k), rfc3986Encode(v)])
  entries.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1
  )
  return entries.map(([k, v]) => `${k}=${v}`).join('&')
}

function getR2Credentials() {
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  const bucketName = process.env.R2_BUCKET_NAME
  const accountId = process.env.R2_ACCOUNT_ID
  if (!accessKeyId || !secretAccessKey || !bucketName || !accountId) {
    return null
  }
  return { accessKeyId, secretAccessKey, bucketName, accountId }
}

function isConfigured() {
  return Boolean(getR2Credentials())
}

function r2Request(method, targetKey, options = {}, retryCount = 0) {
  const creds = getR2Credentials()
  if (!creds) throw new Error('Cloudflare R2 环境变量未配置')

  const timeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : options.bodyStream
        ? 0
        : DEFAULT_TIMEOUT_MS
  const retryBaseMs =
    options.retryBaseMs !== undefined ? options.retryBaseMs : INITIAL_RETRY_DELAY_MS

  return new Promise((resolve, reject) => {
    const amzDate = new Date().toISOString().replace(/[:\-]|\.\d{3}/g, '')
    const dateStamp = amzDate.substr(0, 8)
    const host = `${creds.bucketName}.${creds.accountId}.r2.cloudflarestorage.com`
    const cleanKey = String(targetKey || '').replace(/^\/+/, '')
    const endpoint = cleanKey ? `/${cleanKey}` : '/'
    const service = 's3'

    const contentHash =
      options.contentHash ||
      (options.bodyBuffer
        ? hash(options.bodyBuffer)
        : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')

    const canonicalUri = cleanKey
      ? '/' +
        cleanKey
          .split('/')
          .map(seg => rfc3986Encode(seg))
          .join('/')
      : '/'
    const canonicalQuery = buildCanonicalQueryString(options.queryParams)
    const requestPath = canonicalQuery ? `${canonicalUri}?${canonicalQuery}` : canonicalUri

    const extraHeaders = options.headers || {}
    const signHeaderMap = {
      host,
      'x-amz-content-sha256': contentHash,
      'x-amz-date': amzDate
    }
    for (const [k, v] of Object.entries(extraHeaders)) {
      const lower = k.toLowerCase()
      if (lower.startsWith('x-amz-') || lower === 'content-md5') {
        signHeaderMap[lower] = String(v).trim()
      }
    }
    const sortedHeaderKeys = Object.keys(signHeaderMap).sort()
    const canonicalHeaders = sortedHeaderKeys.map(k => `${k}:${signHeaderMap[k]}\n`).join('')
    const signedHeaders = sortedHeaderKeys.join(';')
    const canonicalRequest = `${method}\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${contentHash}`

    const credentialScope = `${dateStamp}/${REGION}/${service}/aws4_request`
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${hash(canonicalRequest)}`

    const signingKey = getSignatureKey(creds.secretAccessKey, dateStamp, REGION, service)
    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex')

    const authorizationHeader = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

    const headers = {
      Host: host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': contentHash,
      Authorization: authorizationHeader,
      ...extraHeaders
    }

    const reqOptions = {
      hostname: host,
      port: 443,
      path: requestPath,
      method,
      headers
    }

    const req = https.request(reqOptions, res => {
      let data = ''
      res.on('data', chunk => {
        data += chunk
      })
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: data })
        } else if (method === 'HEAD' && res.statusCode === 404) {
          resolve({ statusCode: 404, headers: res.headers, body: '' })
        } else {
          const err = new Error(`R2 API 请求失败 (${res.statusCode}): ${data}`)
          err.statusCode = res.statusCode
          if (
            retryCount < MAX_RETRIES &&
            (res.statusCode >= 500 || res.statusCode === 429) &&
            !options.bodyStream
          ) {
            const delayMs = retryBaseMs * Math.pow(2, retryCount)
            setTimeout(() => {
              r2Request(method, targetKey, options, retryCount + 1)
                .then(resolve)
                .catch(reject)
            }, delayMs)
          } else {
            reject(err)
          }
        }
      })
    })

    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        const timeoutErr = new Error(`R2 API 请求超时 (${timeoutMs}ms): ${method} ${requestPath}`)
        timeoutErr.code = 'SOURCE_CHECK_TIMEOUT'
        req.destroy(timeoutErr)
      })
    }

    req.on('error', err => {
      if (retryCount < MAX_RETRIES && !options.bodyStream) {
        const delayMs = retryBaseMs * Math.pow(2, retryCount)
        setTimeout(() => {
          r2Request(method, targetKey, options, retryCount + 1)
            .then(resolve)
            .catch(reject)
        }, delayMs)
      } else {
        reject(err)
      }
    })

    if (options.bodyStream) {
      options.bodyStream.pipe(req)
    } else if (options.bodyBuffer) {
      req.write(options.bodyBuffer)
      req.end()
    } else {
      req.end()
    }
  })
}

function decodeXmlEntities(str) {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * 解析 S3 ListObjectsV2 XML 响应
 * @param {string} xml
 * @returns {{ contents: Array<{key: string, size: number, lastModified: string}>, isTruncated: boolean, nextContinuationToken: string|null }}
 */
function parseListObjectsXml(xml) {
  const contents = []
  const itemRe = /<Contents>([\s\S]*?)<\/Contents>/g
  let m
  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1]
    const keyM = /<Key>([\s\S]*?)<\/Key>/.exec(block)
    const sizeM = /<Size>(\d+)<\/Size>/.exec(block)
    const modM = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block)
    if (keyM) {
      contents.push({
        key: decodeXmlEntities(keyM[1]),
        size: sizeM ? Number(sizeM[1]) : 0,
        lastModified: modM ? modM[1].trim() : ''
      })
    }
  }
  const truncM = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml)
  const isTruncated = truncM ? truncM[1].toLowerCase() === 'true' : false
  const tokM = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)
  const nextContinuationToken = tokM ? decodeXmlEntities(tokM[1].trim()) : null
  return { contents, isTruncated, nextContinuationToken }
}

/**
 * 分页列举 R2 前缀对象（不变量：relativeName === key.slice(prefix.length) 且不以 '/' 开头）
 * @param {string} [prefix='firefly-resources/']
 * @param {{ requestFn?: Function }} [deps]
 * @returns {Promise<Array<{ key: string, relativeName: string, size: number, lastModified: string }>>}
 */
async function listObjects(prefix = 'firefly-resources/', deps = {}) {
  const reqFn = deps.requestFn || r2Request
  const normalizedPrefix = prefix ? (prefix.endsWith('/') ? prefix : `${prefix}/`) : ''
  const out = []
  let continuationToken = null

  do {
    const queryParams = { 'list-type': '2', prefix: normalizedPrefix }
    if (continuationToken) {
      queryParams['continuation-token'] = continuationToken
    }
    const res = await reqFn('GET', '', { queryParams, timeoutMs: DEFAULT_TIMEOUT_MS })
    const parsed = parseListObjectsXml(res.body || '')
    for (const item of parsed.contents) {
      const relativeName =
        normalizedPrefix && item.key.startsWith(normalizedPrefix)
          ? item.key.slice(normalizedPrefix.length)
          : item.key.replace(/^\/+/, '')
      if (!relativeName) continue
      out.push({
        key: item.key,
        relativeName,
        size: item.size,
        lastModified: item.lastModified
      })
    }
    if (parsed.isTruncated) {
      if (!parsed.nextContinuationToken) {
        throw new R2PaginationError(
          `R2 ListObjectsV2 返回 IsTruncated=true 但缺失 NextContinuationToken (prefix=${normalizedPrefix})`
        )
      }
      continuationToken = parsed.nextContinuationToken
    } else {
      continuationToken = null
    }
  } while (continuationToken)

  return out
}

async function getRemoteFileInfo(targetKey, deps = {}) {
  const reqFn = deps.requestFn || r2Request
  try {
    const res = await reqFn('HEAD', targetKey)
    if (res.statusCode === 200) {
      const h = res.headers || {}
      const size = parseInt(h['content-length'] || '0', 10)
      const sha256 = (h['x-amz-meta-sha256'] || '').trim().toLowerCase() || undefined
      return { exists: true, size, sha256 }
    }
    return { exists: false, size: 0, sha256: undefined }
  } catch (e) {
    if (e.statusCode === 404) {
      return { exists: false, size: 0, sha256: undefined }
    }
    throw e
  }
}

/**
 * 源站 HeadObject 元数据探测（sha256 仅取自 x-amz-meta-sha256，绝不用 ETag 冒充）
 * @param {string} relativeName
 * @param {string} [targetPrefix='firefly-resources']
 * @param {{ requestFn?: Function, timeoutMs?: number }} [deps]
 */
async function headObjectMeta(relativeName, targetPrefix = 'firefly-resources', deps = {}) {
  assertRelativeAssetName(relativeName, targetPrefix)
  const targetKey = targetPrefix ? `${targetPrefix}/${relativeName}` : relativeName
  const reqFn = deps.requestFn || r2Request
  const res = await reqFn('HEAD', targetKey, { timeoutMs: deps.timeoutMs || DEFAULT_TIMEOUT_MS })
  if (res.statusCode === 404) {
    return {
      exists: false,
      key: targetKey,
      relativeName,
      size: 0,
      etag: '',
      lastModified: '',
      sha256: undefined
    }
  }
  const h = res.headers || {}
  const metaSha = (h['x-amz-meta-sha256'] || '').trim().toLowerCase() || undefined
  return {
    exists: true,
    key: targetKey,
    relativeName,
    size: parseInt(h['content-length'] || '0', 10),
    etag: String(h.etag || '').replace(/^"|"$/g, ''),
    lastModified: h['last-modified'] || '',
    sha256: metaSha
  }
}

async function uploadAsset(
  { localPath, name, targetPrefix = 'firefly-resources', force = false, sha256 },
  deps = {}
) {
  assertRelativeAssetName(name, targetPrefix)
  const reqFn = deps.requestFn || r2Request
  const targetKey = targetPrefix ? `${targetPrefix}/${name}` : name
  const stat = fs.statSync(localPath)
  const fileSize = stat.size
  let expectedSha256
  if (sha256 !== undefined && sha256 !== null && String(sha256).trim() !== '') {
    expectedSha256 = String(sha256).trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      throw new TypeError(
        `ERR_R2_INVALID_SHA256: expected 64-char hex sha256, got ${JSON.stringify(sha256)}`
      )
    }
  } else {
    // 兜底现场计算本地文件 SHA-256，确保任何调用方漏传 sha256 时依然强校验并写入 x-amz-meta-sha256
    expectedSha256 = await hashLib.sha256File(localPath)
  }

  if (!force) {
    const remoteInfo = await getRemoteFileInfo(targetKey, deps)
    // 严格校验体积与 x-amz-meta-sha256：远端缺失或哈希不一致时严禁仅凭体积一致跳过
    const shaMatches = remoteInfo.sha256 === expectedSha256
    if (remoteInfo.exists && remoteInfo.size === fileSize && shaMatches) {
      return { skipped: true, targetKey, size: fileSize }
    }
  }

  const contentHash = 'UNSIGNED-PAYLOAD'
  const headers = {
    'Content-Length': fileSize,
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable'
  }
  if (expectedSha256) {
    headers['x-amz-meta-sha256'] = expectedSha256
  }

  const fileStream = fs.createReadStream(localPath)
  await reqFn('PUT', targetKey, {
    contentHash,
    headers,
    bodyStream: fileStream
  })

  return { uploaded: true, targetKey, size: fileSize }
}

async function putObject(
  targetKey,
  body,
  {
    cacheControl = 'public, max-age=31536000, immutable',
    contentType = 'application/octet-stream',
    sha256
  } = {}
) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  const headers = {
    'Content-Length': buf.length,
    'Content-Type': contentType,
    'Cache-Control': cacheControl
  }
  if (sha256) {
    headers['x-amz-meta-sha256'] = String(sha256).toLowerCase()
  }
  return r2Request('PUT', targetKey, {
    contentHash: 'UNSIGNED-PAYLOAD',
    headers,
    bodyBuffer: buf
  })
}

async function headObject(targetKey) {
  return r2Request('HEAD', targetKey)
}

async function getObject(targetKey) {
  return r2Request('GET', targetKey)
}

/**
 * 强校验相对资产名（禁止以 '/' 或重复 targetPrefix 开头）
 * @param {string} name
 * @param {string} targetPrefix
 */
function assertRelativeAssetName(name, targetPrefix) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new TypeError(
      `ERR_R2_INVALID_ASSET_NAME: expected non-empty string, got ${JSON.stringify(name)}`
    )
  }
  if (name.startsWith('/')) {
    throw new TypeError(`ERR_R2_LEADING_SLASH: relativeName must not start with '/': ${name}`)
  }
  if (targetPrefix && (name === targetPrefix || name.startsWith(`${targetPrefix}/`))) {
    throw new TypeError(
      `ERR_R2_DOUBLE_PREFIX: relativeName must not include targetPrefix '${targetPrefix}/': ${name}`
    )
  }
}

/**
 * 批量删除 R2 相对资产（空数组快速返回；防双前缀；按 1000 键分片调用 S3 DeleteObjects）
 * @param {string[]} relativeNames
 * @param {string} [targetPrefix='firefly-resources']
 * @param {{ requestFn?: Function }} [deps]
 * @returns {Promise<{ deleted: string[], errors: Array<{ name: string, code: string }> }>}
 */
async function deleteAssets(relativeNames, targetPrefix = 'firefly-resources', deps = {}) {
  if (!Array.isArray(relativeNames)) {
    throw new TypeError('ERR_R2_DELETE_INVALID_ARG: relativeNames must be an array')
  }
  if (relativeNames.length === 0) {
    return { deleted: [], errors: [] }
  }
  for (const name of relativeNames) {
    assertRelativeAssetName(name, targetPrefix)
  }

  const reqFn = deps.requestFn || r2Request
  const deletedSoFar = []
  const errors = []

  for (let i = 0; i < relativeNames.length; i += S3_DELETE_CHUNK_SIZE) {
    const chunk = relativeNames.slice(i, i + S3_DELETE_CHUNK_SIZE)
    const keys = chunk.map(name => (targetPrefix ? `${targetPrefix}/${name}` : name))
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>' +
      keys.map(k => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('') +
      '</Delete>'
    const bodyBuffer = Buffer.from(xml, 'utf8')
    const contentMd5 = crypto.createHash('md5').update(bodyBuffer).digest('base64')

    try {
      const res = await reqFn('POST', '', {
        queryParams: { delete: '' },
        headers: {
          'Content-Type': 'application/xml',
          'Content-Length': bodyBuffer.length,
          'Content-MD5': contentMd5
        },
        bodyBuffer,
        timeoutMs: DEFAULT_TIMEOUT_MS * 3
      })
      const body = res.body || ''
      const errRe = /<Error>([\s\S]*?)<\/Error>/g
      let em
      const chunkErrKeys = new Set()
      while ((em = errRe.exec(body)) !== null) {
        const keyM = /<Key>([\s\S]*?)<\/Key>/.exec(em[1])
        const codeM = /<Code>([\s\S]*?)<\/Code>/.exec(em[1])
        const fullKey = keyM ? decodeXmlEntities(keyM[1]) : 'unknown'
        const rel =
          targetPrefix && fullKey.startsWith(`${targetPrefix}/`)
            ? fullKey.slice(targetPrefix.length + 1)
            : fullKey
        const code = codeM ? codeM[1] : 'DeleteError'
        chunkErrKeys.add(rel)
        errors.push({ name: rel, code })
      }
      for (const name of chunk) {
        if (!chunkErrKeys.has(name)) deletedSoFar.push(name)
      }
      if (chunkErrKeys.size > 0) {
        const err = new Error(
          `ERR_R2_DELETE_FAILED: ${chunkErrKeys.size} object(s) failed in chunk ${Math.floor(i / S3_DELETE_CHUNK_SIZE) + 1}`
        )
        err.failedChunk = chunk
        err.deletedSoFar = [...deletedSoFar]
        err.errors = [...errors]
        throw err
      }
    } catch (err) {
      if (!err.failedChunk) {
        err.failedChunk = chunk
        err.deletedSoFar = [...deletedSoFar]
      }
      throw err
    }
  }

  return { deleted: deletedSoFar, errors }
}

module.exports = {
  R2PaginationError,
  S3_DELETE_CHUNK_SIZE,
  buildCanonicalQueryString,
  parseListObjectsXml,
  assertRelativeAssetName,
  isConfigured,
  getR2Credentials,
  getRemoteFileInfo,
  listObjects,
  headObjectMeta,
  uploadAsset,
  putObject,
  headObject,
  getObject,
  deleteAssets
}
