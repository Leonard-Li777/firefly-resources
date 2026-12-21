'use strict'

/**
 * 公开仓独立签名 Job 与单写者热更信封核心模块 (hot-engines.js)
 *
 * 权威清单 4/5: 内置 ROOT_ED25519_PK 与 publish-offline-bundle.js / offline-bundle-exporter.ts /
 * offline-package-service.ts / manifest-signature.ts 逐字一致，供签后自检闭环使用。
 */

const crypto = require('node:crypto')
const indexLib = require('./index')

const HOT_ENGINE_DOMAIN = 'firefly-hot-engines-v1'
const ALLOWED_ENGINE_IDS = Object.freeze(['firefly-omni', 'firefly-ai-engine'])

// 官方根公钥 (5 处全仓同源权威清单 #4)
const ROOT_ED25519_PK = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAQ+anExlPLilrSWg/STA/1xXijaBj5DuoPS63yYc5st4=
-----END PUBLIC KEY-----`

function canonicalizeValue(val) {
  if (val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) return val.map(canonicalizeValue)
  const sorted = {}
  for (const k of Object.keys(val).sort()) {
    if (val[k] !== undefined) {
      sorted[k] = canonicalizeValue(val[k])
    }
  }
  return sorted
}

function canonicalJsonUtf8(obj) {
  return Buffer.from(JSON.stringify(canonicalizeValue(obj)), 'utf8')
}

function envelopeSignableObject(envelope) {
  return {
    schemaVersion: envelope.schemaVersion,
    domain: envelope.domain,
    engineId: envelope.engineId,
    seq: envelope.seq,
    issuedAt: envelope.issuedAt,
    payload: envelope.payload
  }
}

function signHotEngineEnvelope({
  engineId,
  seq,
  issuedAt = new Date().toISOString(),
  payload,
  privateKeyPem,
  publicKeyPem = ROOT_ED25519_PK
}) {
  if (!ALLOWED_ENGINE_IDS.includes(engineId)) {
    const err = new Error(`[hot-engines] 非法 engineId: ${engineId}`)
    err.code = 'ERR_HOT_ENGINE_INVALID_ID'
    throw err
  }
  if (
    !privateKeyPem ||
    typeof privateKeyPem !== 'string' ||
    !privateKeyPem.includes('PRIVATE KEY')
  ) {
    const err = new Error('[hot-engines] 缺失 OFFLINE_BUNDLE_PRIVATE_KEY，Fail-Closed 阻断签名')
    err.code = 'ERR_HOT_SIGN_KEY_MISSING'
    throw err
  }
  if (!Number.isInteger(seq) || seq < 1) {
    const err = new Error(`[hot-engines] seq 必须为正整数，实得: ${seq}`)
    err.code = 'ERR_HOT_SIGN_INVALID_SEQ'
    throw err
  }

  const body = {
    schemaVersion: 1,
    domain: HOT_ENGINE_DOMAIN,
    engineId,
    seq,
    issuedAt,
    payload
  }
  const msgBytes = canonicalJsonUtf8(body)
  const sigBuf = crypto.sign(null, msgBytes, privateKeyPem)
  const signature = sigBuf.toString('base64url')
  const envelope = { ...body, signature }

  if (!verifyHotEngineEnvelope(envelope, publicKeyPem)) {
    const err = new Error('[hot-engines] 签后 Ed25519 自检失败，已中止发布')
    err.code = 'ERR_HOT_SIGN_SELF_VERIFY_FAILED'
    throw err
  }
  return envelope
}

function verifyHotEngineEnvelope(envelope, publicKeyPem = ROOT_ED25519_PK) {
  if (!envelope || typeof envelope !== 'object') return false
  if (envelope.schemaVersion !== 1 || envelope.domain !== HOT_ENGINE_DOMAIN) return false
  if (!ALLOWED_ENGINE_IDS.includes(envelope.engineId)) return false
  if (typeof envelope.signature !== 'string' || !envelope.signature) return false
  try {
    const msgBytes = canonicalJsonUtf8(envelopeSignableObject(envelope))
    const sigBuf = Buffer.from(envelope.signature, 'base64url')
    return crypto.verify(null, msgBytes, publicKeyPem, sigBuf)
  } catch {
    return false
  }
}

/**
 * 独占热路径单写者发布流：
 * 1. 强制仅允许 release 分支与有效私钥（Fail-Closed）
 * 2. 先上传发行包至 R2 并 HEAD 200 校验
 * 3. 构建单调递增 seq 签名信封并签后自检，原子 PUT 至 hot-engines/<engineId>.json (Cache-Control: no-cache)
 * 4. 仅成功后发送 repository_dispatch 至根仓
 */
async function publishHotEngineSingleWriter({
  branch,
  engineId,
  payload,
  archiveUploads = [],
  prevEnvelope = null,
  privateKeyPem,
  publicKeyPem = ROOT_ED25519_PK,
  r2Client,
  dispatchFn,
  publishEnvelope = true
}) {
  if (branch !== 'release') {
    const err = new Error(`[hot-engines] 签名 Job 仅允许在 release 分支运行，当前分支: ${branch}`)
    err.code = 'ERR_HOT_SIGN_BRANCH_FORBIDDEN'
    throw err
  }
  if (publishEnvelope && (!privateKeyPem || !privateKeyPem.includes('PRIVATE KEY'))) {
    const err = new Error('[hot-engines] 缺失签名私钥，Fail-Closed 中止')
    err.code = 'ERR_HOT_SIGN_KEY_MISSING'
    throw err
  }

  // Step 1: 先传引擎发行包至公开 R2 并 HEAD 200 校验
  for (const item of archiveUploads) {
    const key = `firefly-resources/${item.assetName}`
    await r2Client.putObject(key, item.body, {
      cacheControl: 'public, max-age=31536000, immutable'
    })
    const head = await r2Client.headObject(key)
    if (!head || head.statusCode !== 200) {
      const err = new Error(`[hot-engines] 引擎包上传后 HEAD 200 校验失败: ${key}`)
      err.code = 'ERR_HOT_ARCHIVE_HEAD_FAILED'
      throw err
    }
  }

  if (!publishEnvelope) {
    return { envelopeKey: null, envelope: null, skippedEnvelope: true }
  }

  // Step 2: 构造单调递增 seq 信封 + 签后自检 + 原子 PUT (no-cache)
  const nextSeq = prevEnvelope && Number.isInteger(prevEnvelope.seq) ? prevEnvelope.seq + 1 : 1
  const envelope = signHotEngineEnvelope({
    engineId,
    seq: nextSeq,
    payload,
    privateKeyPem,
    publicKeyPem
  })
  const envelopeKey = `firefly-resources/hot-engines/${engineId}.json`
  const envelopeBytes = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8')
  await r2Client.putObject(envelopeKey, envelopeBytes, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache'
  })

  // Step 3: 仅信封成功落盘后发送 repository_dispatch 至根仓
  if (typeof dispatchFn === 'function') {
    await dispatchFn({
      eventType: 'hot-engine-published',
      clientPayload: {
        engineId,
        version: payload.version,
        seq: envelope.seq
      }
    })
  }

  return { envelopeKey, envelope }
}

/**
 * 公开仓 index.json 双上游并发合并（per-engine union merge）：
 * 同 engineId 保留 SemVer 更高者，同版异哈希抛 ERR_ENGINE_VERSION_HASH_CONFLICT
 */
function mergeEngineIndexConcurrently({ remoteIndex, engineId, version, platforms }) {
  const merged = JSON.parse(JSON.stringify(remoteIndex))
  merged.resources = merged.resources || {}
  const entry = (merged.resources[engineId] = merged.resources[engineId] || {
    type: 'engine',
    latest: version,
    versions: {}
  })
  entry.versions = entry.versions || {}
  const existingVer = entry.versions[version]
  if (existingVer) {
    for (const [plat, info] of Object.entries(platforms)) {
      if (existingVer[plat] && existingVer[plat].sha256 !== info.sha256) {
        const err = new Error(
          `[hot-engines] 同版异哈希冲突: ${engineId}@${version}/${plat} (${existingVer[plat].sha256} !== ${info.sha256})`
        )
        err.code = 'ERR_ENGINE_VERSION_HASH_CONFLICT'
        throw err
      }
    }
  }
  entry.versions[version] = { ...(existingVer || {}), ...platforms }
  if (!entry.latest || indexLib.compareVersions(version, entry.latest) > 0) {
    entry.latest = version
  }
  merged.updatedAt = new Date().toISOString()
  return merged
}

module.exports = {
  HOT_ENGINE_DOMAIN,
  ALLOWED_ENGINE_IDS,
  ROOT_ED25519_PK,
  canonicalJsonUtf8,
  signHotEngineEnvelope,
  verifyHotEngineEnvelope,
  publishHotEngineSingleWriter,
  mergeEngineIndexConcurrently
}
