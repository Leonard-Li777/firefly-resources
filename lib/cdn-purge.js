'use strict'

const crypto = require('crypto')

const DEFAULT_ORIGIN_BASE_URL = 'https://yonuc-ai-folder-r2.iocn.cn'
const DEFAULT_EDGE_BASE_URL = 'https://download.iocn.cn'
const DEFAULT_PREFIX = 'firefly-resources'
const CF_BATCH_SIZE = 30
const EO_BATCH_SIZE = 50
const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_SETTLE_DELAY_MS = 3000

function trimTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '')
}

function normalizePrefix(prefix) {
  return String(prefix || '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str).digest('hex')
}

function hmacSha256(key, msg, encoding) {
  return crypto.createHmac('sha256', key).update(msg).digest(encoding)
}

/**
 * 读取 Cloudflare 缓存刷新配置
 * @param {Record<string, string | undefined>} [env]
 */
function getCloudflareConfig(env = process.env) {
  const zoneId = env.CF_ZONE_ID || env.CLOUDFLARE_ZONE_ID
  const apiToken = env.CF_API_TOKEN || env.CLOUDFLARE_API_TOKEN
  if (!zoneId || !apiToken) return null
  return {
    zoneId,
    apiToken,
    originBaseUrl: trimTrailingSlash(env.R2_CDN_ORIGIN_URL || DEFAULT_ORIGIN_BASE_URL)
  }
}

/**
 * 读取腾讯云 EdgeOne (TEO) 缓存刷新配置
 * @param {Record<string, string | undefined>} [env]
 */
function getEdgeOneConfig(env = process.env) {
  const zoneId = env.EDGEONE_ZONE_ID
  const secretId = env.TENCENTCLOUD_SECRET_ID
  const secretKey = env.TENCENTCLOUD_SECRET_KEY
  if (!zoneId || !secretId || !secretKey) return null
  return {
    zoneId,
    secretId,
    secretKey,
    edgeBaseUrl: trimTrailingSlash(env.CDN_EDGE_BASE_URL || DEFAULT_EDGE_BASE_URL)
  }
}

/**
 * 任一层 CDN 凭证已配置即视为启用自动刷新
 * @param {Record<string, string | undefined>} [env]
 */
function isConfigured(env = process.env) {
  return Boolean(getCloudflareConfig(env) || getEdgeOneConfig(env))
}

/**
 * 基于上传资产列表生成需要刷新的 URL 列表（裸路径 + 带 ?v=<8位sha256> 路径）
 * @param {Array<{ name: string, sha256?: string }>} assets
 * @param {{ baseUrl: string, prefix?: string }} opts
 * @returns {string[]}
 */
function buildPurgeUrls(assets, { baseUrl, prefix = DEFAULT_PREFIX }) {
  if (!Array.isArray(assets) || assets.length === 0 || !baseUrl) return []
  const cleanBase = trimTrailingSlash(baseUrl)
  const cleanPrefix = normalizePrefix(prefix)
  const seen = new Set()
  const urls = []

  const add = u => {
    if (!seen.has(u)) {
      seen.add(u)
      urls.push(u)
    }
  }

  for (const item of assets) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue
    const cleanName = item.name.replace(/^\/+/, '')
    const pathPart = cleanPrefix ? `${cleanPrefix}/${cleanName}` : cleanName
    const baseTarget = `${cleanBase}/${pathPart}`
    add(baseTarget)

    if (typeof item.sha256 === 'string' && /^[0-9a-f]{8,}$/i.test(item.sha256.trim())) {
      const shortHash = item.sha256.trim().toLowerCase().slice(0, 8)
      add(`${baseTarget}?v=${shortHash}`)
    }
  }

  return urls
}

/**
 * 构造腾讯云 API v3 (TC3-HMAC-SHA256) 请求头
 */
function buildTencentTc3Headers({
  host,
  service,
  action,
  version,
  payload,
  secretId,
  secretKey,
  nowMs
}) {
  const timestamp = Math.floor((nowMs || Date.now()) / 1000)
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`
  const signedHeaders = 'content-type;host;x-tc-action'
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(payload)
  ].join('\n')
  const credentialScope = `${date}/${service}/tc3_request`
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest)
  ].join('\n')

  const secretDate = hmacSha256('TC3' + secretKey, date)
  const secretService = hmacSha256(secretDate, service)
  const secretSigning = hmacSha256(secretService, 'tc3_request')
  const signature = hmacSha256(secretSigning, stringToSign, 'hex')

  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'Content-Type': 'application/json; charset=utf-8',
    Host: host,
    'X-TC-Action': action,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': version
  }
}

/**
 * 刷新 Cloudflare Zone 指定 URL（单批最多 30 条）
 */
async function purgeCloudflareUrls(
  urls,
  config,
  { fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}
) {
  if (!config) return { configured: false, purged: 0, errors: [] }
  if (!Array.isArray(urls) || urls.length === 0) return { configured: true, purged: 0, errors: [] }

  let purged = 0
  const errors = []

  for (let i = 0; i < urls.length; i += CF_BATCH_SIZE) {
    const batch = urls.slice(i, i + CF_BATCH_SIZE)
    try {
      const res = await fetchFn(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(config.zoneId)}/purge_cache`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ files: batch }),
          signal:
            typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(timeoutMs)
              : undefined
        }
      )
      const data = await res.json().catch(() => ({}))
      if (res.ok && data && data.success) {
        purged += batch.length
      } else {
        const msg =
          Array.isArray(data && data.errors) && data.errors.length > 0
            ? data.errors.map(e => e.message || JSON.stringify(e)).join('; ')
            : `HTTP ${res.status}`
        errors.push(`Cloudflare 刷新失败 (batch ${Math.floor(i / CF_BATCH_SIZE) + 1}): ${msg}`)
      }
    } catch (err) {
      errors.push(
        `Cloudflare 刷新异常 (batch ${Math.floor(i / CF_BATCH_SIZE) + 1}): ${err.message}`
      )
    }
  }

  return { configured: true, purged, errors }
}

/**
 * 刷新腾讯云 EdgeOne 指定 URL（Method: 'delete'，单批最多 50 条）
 */
async function purgeEdgeOneUrls(
  urls,
  config,
  { fetchFn = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, nowMs } = {}
) {
  if (!config) return { configured: false, purged: 0, errors: [] }
  if (!Array.isArray(urls) || urls.length === 0) return { configured: true, purged: 0, errors: [] }

  const host = 'teo.tencentcloudapi.com'
  const service = 'teo'
  const action = 'CreatePurgeTask'
  const version = '2022-09-01'

  let purged = 0
  const errors = []

  for (let i = 0; i < urls.length; i += EO_BATCH_SIZE) {
    const batch = urls.slice(i, i + EO_BATCH_SIZE)
    const payload = JSON.stringify({
      ZoneId: config.zoneId,
      Type: 'purge_url',
      Method: 'delete',
      Targets: batch
    })
    const headers = buildTencentTc3Headers({
      host,
      service,
      action,
      version,
      payload,
      secretId: config.secretId,
      secretKey: config.secretKey,
      nowMs
    })

    try {
      const res = await fetchFn(`https://${host}`, {
        method: 'POST',
        headers,
        body: payload,
        signal:
          typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(timeoutMs)
            : undefined
      })
      const data = await res.json().catch(() => ({}))
      const resp = data && data.Response
      if (!res.ok || !resp || resp.Error) {
        const msg =
          resp && resp.Error
            ? `${resp.Error.Code || 'Error'}: ${resp.Error.Message || ''}`
            : `HTTP ${res.status}`
        errors.push(`EdgeOne 刷新失败 (batch ${Math.floor(i / EO_BATCH_SIZE) + 1}): ${msg}`)
        continue
      }
      const failedList = Array.isArray(resp.FailedList) ? resp.FailedList : []
      purged += Math.max(0, batch.length - failedList.length)
      if (failedList.length > 0) {
        errors.push(
          `EdgeOne 部分 URL 刷新失败 (batch ${Math.floor(i / EO_BATCH_SIZE) + 1}): ${JSON.stringify(failedList)}`
        )
      }
    } catch (err) {
      errors.push(`EdgeOne 刷新异常 (batch ${Math.floor(i / EO_BATCH_SIZE) + 1}): ${err.message}`)
    }
  }

  return { configured: true, purged, errors }
}

/**
 * 双层 CDN 串行缓存刷新：
 * 1) 先清源站层 Cloudflare (yonuc-ai-folder-r2.iocn.cn)
 * 2) 等待短暂传播窗口后，再清边缘层 EdgeOne (download.iocn.cn)
 * 避免边缘层过早回源重新命中源站层旧缓存。
 *
 * @param {Array<{ name: string, sha256?: string }>} assets
 * @param {object} [opts]
 */
async function purgeUploadedAssets(
  assets,
  {
    prefix = DEFAULT_PREFIX,
    env = process.env,
    fetchFn = fetch,
    sleepFn = ms => new Promise(resolve => setTimeout(resolve, ms)),
    settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    nowMs
  } = {}
) {
  if (!Array.isArray(assets) || assets.length === 0) {
    return {
      skipped: true,
      reason: 'empty',
      cloudflare: { configured: false, purged: 0, errors: [] },
      edgeone: { configured: false, purged: 0, errors: [] },
      errors: []
    }
  }

  const cfConfig = getCloudflareConfig(env)
  const eoConfig = getEdgeOneConfig(env)

  if (!cfConfig && !eoConfig) {
    return {
      skipped: true,
      reason: 'unconfigured',
      cloudflare: { configured: false, purged: 0, errors: [] },
      edgeone: { configured: false, purged: 0, errors: [] },
      errors: []
    }
  }

  const cfUrls = cfConfig ? buildPurgeUrls(assets, { baseUrl: cfConfig.originBaseUrl, prefix }) : []
  const eoUrls = eoConfig ? buildPurgeUrls(assets, { baseUrl: eoConfig.edgeBaseUrl, prefix }) : []

  const cloudflare = await purgeCloudflareUrls(cfUrls, cfConfig, { fetchFn, timeoutMs })

  if (
    cloudflare.configured &&
    cloudflare.purged > 0 &&
    eoConfig &&
    eoUrls.length > 0 &&
    settleDelayMs > 0
  ) {
    await sleepFn(settleDelayMs)
  }

  const edgeone = await purgeEdgeOneUrls(eoUrls, eoConfig, { fetchFn, timeoutMs, nowMs })
  const errors = [...cloudflare.errors, ...edgeone.errors]

  return {
    skipped: false,
    cloudflare,
    edgeone,
    errors
  }
}

module.exports = {
  DEFAULT_ORIGIN_BASE_URL,
  DEFAULT_EDGE_BASE_URL,
  DEFAULT_PREFIX,
  CF_BATCH_SIZE,
  EO_BATCH_SIZE,
  getCloudflareConfig,
  getEdgeOneConfig,
  isConfigured,
  buildPurgeUrls,
  buildTencentTc3Headers,
  purgeCloudflareUrls,
  purgeEdgeOneUrls,
  purgeUploadedAssets
}
