'use strict'

/**
 * 公开仓默认拒绝型防泄密守卫 (public-repo-hygiene-guard)
 *
 * 1. 动态白名单默认拒绝：仅允许受控公开注册表中的资源 ID，未登记与任何私有/带 -raw 后缀 ID 均抛 ERR_PRIVATE_RESOURCE_FORBIDDEN_IN_PUBLIC_REPO；
 * 2. 声明式 encryptionMode: 'ffpc-blinded' 全 7 包强制展开扫描：
 *    - 防炸弹：总解压字节 <= 2GB、条目数 <= 5000、解压比 <= 100x、禁路径穿越 `..`、禁嵌套压缩包；
 *    - 扩展名白名单（大小写折叠）：仅放行 {.ffpc, .json, .txt, .md, .sig}；
 *    - 魔数头与伪装二进制拦截：.ffpc 必须以 "FFPC" 开头；.json/.txt/.md 严禁包含 NUL 字节或 ZIP/ELF/ONNX 等二进制载荷。
 */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const ERR_CODE = 'ERR_PRIVATE_RESOURCE_FORBIDDEN_IN_PUBLIC_REPO'

const MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024 // 2GB
const MAX_ENTRIES = 5000
const MAX_COMPRESSION_RATIO = 100

const ALLOWED_BLINDED_EXTS = new Set(['.ffpc', '.json', '.txt', '.md', '.sig'])
const FORBIDDEN_NESTED_EXTS = new Set(['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz'])
const FORBIDDEN_MODEL_EXTS = new Set([
  '.onnx',
  '.ort',
  '.bin',
  '.safetensors',
  '.pt',
  '.pth',
  '.ckpt'
])

const PUBLIC_RESOURCE_REGISTRY = Object.freeze({
  // 7 个盲化 .ffpc 容器插件（声明式 encryptionMode: 'ffpc-blinded'）
  '391b9a03': { encryptionMode: 'ffpc-blinded', alias: 'emb-pro-391b9a03' },
  'emb-pro-391b9a03': { encryptionMode: 'ffpc-blinded', canonicalId: '391b9a03' },
  a70ec85a: { encryptionMode: 'ffpc-blinded', alias: 'emb-lite-a70ec85a' },
  'emb-lite-a70ec85a': { encryptionMode: 'ffpc-blinded', canonicalId: 'a70ec85a' },
  '485c04b7': { encryptionMode: 'ffpc-blinded', alias: 'llm-cpu-485c04b7' },
  'llm-cpu-485c04b7': { encryptionMode: 'ffpc-blinded', canonicalId: '485c04b7' },
  '8a04293a': { encryptionMode: 'ffpc-blinded', alias: 'tts-hd-8a04293a' },
  'tts-hd-8a04293a': { encryptionMode: 'ffpc-blinded', canonicalId: '8a04293a' },
  e43ab9e3: { encryptionMode: 'ffpc-blinded', alias: 'tts-std-e43ab9e3' },
  'tts-std-e43ab9e3': { encryptionMode: 'ffpc-blinded', canonicalId: 'e43ab9e3' },
  d1a5b4e4: { encryptionMode: 'ffpc-blinded', alias: 'nsfw-img-d1a5b4e4' },
  'nsfw-img-d1a5b4e4': { encryptionMode: 'ffpc-blinded', canonicalId: 'd1a5b4e4' },
  '71e9aaa6': { encryptionMode: 'ffpc-blinded', alias: 'nsfw-txt-71e9aaa6' },
  'nsfw-txt-71e9aaa6': { encryptionMode: 'ffpc-blinded', canonicalId: '71e9aaa6' },

  // 3 个开源基座插件
  a42b0c8f: { encryptionMode: 'plaintext-open', alias: 'chinese-clip' },
  'chinese-clip': { encryptionMode: 'plaintext-open', canonicalId: 'a42b0c8f' },
  a892a600: { encryptionMode: 'plaintext-open', alias: 'mobile-clip' },
  'mobile-clip': { encryptionMode: 'plaintext-open', canonicalId: 'a892a600' },
  f3b8224c: { encryptionMode: 'plaintext-open', alias: 'asr-std-f3b8224c' },
  'asr-std-f3b8224c': { encryptionMode: 'plaintext-open', canonicalId: 'f3b8224c' },
  'sensevoice-onnx': { encryptionMode: 'plaintext-open', canonicalId: 'f3b8224c' },

  // 离线总包、推理镜像、双引擎与 WeMM 双自包含 Server 运行时
  'offline-bundle': { encryptionMode: 'plaintext-open' },
  'llama-cpp': { encryptionMode: 'plaintext-open' },
  'Qwen3.5-0.8B': { encryptionMode: 'plaintext-open' },
  'firefly-omni': { encryptionMode: 'plaintext-open' },
  'firefly-ai-engine': { encryptionMode: 'plaintext-open' },
  'wemm-embed-server': { encryptionMode: 'plaintext-open' },
  'wemm-video-server': { encryptionMode: 'plaintext-open' },

  // 本地通用决策模型插件（10 语种裁剪 MiniLM-L12-v2 INT8 ONNX + 独立校准热更包）
  'decision-model-cpu-onnx-avx2': { encryptionMode: 'plaintext-open' },
  'decision-model-cpu-onnx-vnni': { encryptionMode: 'plaintext-open' },
  'decision-model-cpu-onnx-arm64': { encryptionMode: 'plaintext-open' },
  'decision-calibration-cpu-onnx': { encryptionMode: 'plaintext-open' }
})

function hygieneError(msg) {
  const err = new Error(`[public-repo-hygiene-guard] ${msg}`)
  err.code = ERR_CODE
  return err
}

function getPublicRegistryEntry(resourceId) {
  if (!resourceId || typeof resourceId !== 'string') return null
  if (resourceId.endsWith('-raw')) return null
  return PUBLIC_RESOURCE_REGISTRY[resourceId] || null
}

/**
 * 解析 ZIP 中央目录并按需读取前 N 字节内容（零第三方依赖）
 */
function parseZipCentralDirectory(buf) {
  // 查找 End of Central Directory (0x06054b50)
  const minEocd = 22
  const maxComment = 65535
  const startSearch = Math.max(0, buf.length - minEocd - maxComment)
  let eocdOffset = -1
  for (let i = buf.length - minEocd; i >= startSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw hygieneError('无效 ZIP 归档（未找到 EOCD 签名）')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdSize = buf.readUInt32LE(eocdOffset + 12)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)

  if (totalEntries > MAX_ENTRIES) {
    throw hygieneError(`ZIP 条目数超限：${totalEntries} > ${MAX_ENTRIES}`)
  }

  const entries = []
  let offset = cdOffset
  const cdEnd = cdOffset + cdSize

  for (let i = 0; i < totalEntries && offset < cdEnd; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw hygieneError('ZIP 中央目录损坏')
    }
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const name = buf.slice(offset + 46, offset + 46 + nameLen).toString('utf8')

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    })
    offset += 46 + nameLen + extraLen + commentLen
  }

  return entries
}

function readZipEntryData(buf, entry, maxBytes = 64 * 1024) {
  const lh = entry.localHeaderOffset
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw hygieneError(`ZIP 本地文件头损坏: ${entry.name}`)
  }
  const nameLen = buf.readUInt16LE(lh + 26)
  const extraLen = buf.readUInt16LE(lh + 28)
  const dataStart = lh + 30 + nameLen + extraLen
  const compSlice = buf.slice(dataStart, dataStart + entry.compressedSize)

  if (entry.method === 0) {
    return compSlice.slice(0, maxBytes)
  }
  if (entry.method === 8) {
    const out = zlib.inflateRawSync(compSlice, {
      maxOutputLength: Math.max(maxBytes, entry.uncompressedSize)
    })
    return out.slice(0, maxBytes)
  }
  throw hygieneError(`不支持的 ZIP 压缩方式 (${entry.method}): ${entry.name}`)
}

function inspectBlindedZipArchive(zipPath, resourceId) {
  const stat = fs.statSync(zipPath)
  const buf = fs.readFileSync(zipPath)
  const entries = parseZipCentralDirectory(buf)

  let totalUncompressed = 0
  let ffpcCount = 0

  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, '/')
    if (
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      normalized.split('/').includes('..')
    ) {
      throw hygieneError(`检测到路径穿越条目 (${resourceId}): ${entry.name}`)
    }
    // 跳过目录条目
    if (normalized.endsWith('/')) continue

    totalUncompressed += entry.uncompressedSize
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw hygieneError(
        `总解压字节超限 (${resourceId}): ${totalUncompressed} > ${MAX_UNCOMPRESSED_BYTES}`
      )
    }
    if (
      entry.compressedSize > 0 &&
      entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO
    ) {
      throw hygieneError(
        `检测到高压缩比炸弹 (${resourceId}): ${entry.name} (${(entry.uncompressedSize / entry.compressedSize).toFixed(1)}x > ${MAX_COMPRESSION_RATIO}x)`
      )
    }

    const ext = path.extname(normalized).toLowerCase()
    if (FORBIDDEN_NESTED_EXTS.has(ext)) {
      throw hygieneError(`盲化包禁止嵌套压缩包 (${resourceId}): ${entry.name}`)
    }
    if (FORBIDDEN_MODEL_EXTS.has(ext)) {
      throw hygieneError(`盲化包禁止明文模型载荷 (${resourceId}): ${entry.name}`)
    }
    if (!ALLOWED_BLINDED_EXTS.has(ext)) {
      throw hygieneError(
        `盲化包扩展名不在白名单 {.ffpc,.json,.txt,.md,.sig} (${resourceId}): ${entry.name}`
      )
    }

    const head = readZipEntryData(
      buf,
      entry,
      ext === '.json' ? Math.min(entry.uncompressedSize, 512 * 1024) : 4096
    )
    if (ext === '.ffpc') {
      ffpcCount++
      if (head.length < 4 || head.slice(0, 4).toString('ascii') !== 'FFPC') {
        throw hygieneError(`.ffpc 魔数头校验失败 (${resourceId}): ${entry.name}（期望 "FFPC"）`)
      }
    } else if (ext === '.json' || ext === '.txt' || ext === '.md') {
      // 拦截改名二进制载荷（含 ZIP PK 头、ELF、PE/MZ、或任意 NUL 字节）
      const isZipMagic =
        head.length >= 4 &&
        head[0] === 0x50 &&
        head[1] === 0x4b &&
        (head[2] === 0x03 || head[2] === 0x05)
      const isElfMagic =
        head.length >= 4 &&
        head[0] === 0x7f &&
        head[1] === 0x45 &&
        head[2] === 0x4c &&
        head[3] === 0x46
      const hasNul = head.includes(0x00)
      if (isZipMagic || isElfMagic || hasNul) {
        throw hygieneError(`检测到伪装扩展名二进制载荷 (${resourceId}): ${entry.name}`)
      }
      if (ext === '.json' && entry.uncompressedSize <= 512 * 1024) {
        try {
          JSON.parse(head.toString('utf8'))
        } catch {
          throw hygieneError(`.json 文件解析失败，疑似伪装载荷 (${resourceId}): ${entry.name}`)
        }
      }
    }
  }

  if (ffpcCount === 0) {
    throw hygieneError(`盲化包缺少合法 .ffpc 密文容器 (${resourceId}): ${path.basename(zipPath)}`)
  }
  return { ok: true, entriesCount: entries.length, ffpcCount, archiveSize: stat.size }
}

/**
 * 校验单条公开仓发布请求（在任何上传发生前调用）
 */
function assertPublicAssetAllowed({ resourceId, assetName, localPath }) {
  if (String(assetName || '').includes('-raw') || String(resourceId || '').endsWith('-raw')) {
    throw hygieneError(`禁止将 -raw 明文母本发布至公开仓: ${resourceId} (${assetName})`)
  }
  const reg = getPublicRegistryEntry(resourceId)
  if (!reg) {
    throw hygieneError(`资源 "${resourceId}" 不在公开仓白名单注册表中，默认拒绝发布`)
  }
  if (reg.encryptionMode === 'ffpc-blinded') {
    if (!localPath || !fs.existsSync(localPath)) {
      throw hygieneError(`盲化包本地归档缺失，无法执行防泄密扫描: ${resourceId} (${localPath})`)
    }
    return inspectBlindedZipArchive(localPath, resourceId)
  }
  return { ok: true, encryptionMode: reg.encryptionMode }
}

module.exports = {
  ERR_CODE,
  PUBLIC_RESOURCE_REGISTRY,
  ALLOWED_BLINDED_EXTS,
  getPublicRegistryEntry,
  inspectBlindedZipArchive,
  assertPublicAssetAllowed
}
