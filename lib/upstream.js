'use strict'

/**
 * ffmpeg / ffprobe 在线更新来源（BtbN/FFmpeg-Builds）
 * lib/upstream.js
 *
 * BtbN/FFmpeg-Builds 覆盖 win32-x64/arm64、linux-x64/arm64（不提供 macOS）。
 * 支持滚动 master 分支及编号稳定分支（如 n8.1 / n9.1，产物名附带 -<X.Y> 后缀）。
 *
 * 流程：
 *   1. 查询 latest release 并锁定同一快照的 asset.id / updated_at / digest / size；
 *   2. 下载至独占临时文件 .part-<pid>-<random>，校验 digest/size 后原子 rename；
 *   3. tar -tvf 拒绝符号/硬链接与路径穿越后解压至版本+平台隔离目录；
 *   4. 提取单二进制与 GPLv3 LICENSE.txt，重打包为规范命名 zip 供私有仓 publish 管线消费。
 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { downloadFile, fetchText } = require('./fetch')

const BTBN_RELEASES_API = 'https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest'
const BTBN_DOWNLOAD_BASE = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'

const BTBN_PLATFORM_TARGETS = {
  'win32-x64': { target: 'win64', kind: 'zip', ext: 'zip' },
  'win32-arm64': { target: 'winarm64', kind: 'zip', ext: 'zip' },
  'linux-x64': { target: 'linux64', kind: 'tar.xz', ext: 'tar.xz' },
  'linux-arm64': { target: 'linuxarm64', kind: 'tar.xz', ext: 'tar.xz' }
}

/**
 * 根据平台键与通道派生 BtbN 静态归档模板
 * - master: ffmpeg-master-latest-<target>-gpl.<ext>
 * - nX.Y (如 n8.1 / n9.1): ffmpeg-nX.Y-latest-<target>-gpl-X.Y.<ext>
 */
function getBtbNTemplate(platformKey, channel = process.env.BTBN_CHANNEL || 'master') {
  const base = BTBN_PLATFORM_TARGETS[platformKey]
  if (!base) return null
  const ch = String(channel || 'master').trim()
  if (ch === 'master') {
    return {
      name: `ffmpeg-master-latest-${base.target}-gpl.${base.ext}`,
      kind: base.kind,
      channel: 'master'
    }
  }
  const m = ch.match(/^n(\d+\.\d+)$/)
  if (!m) {
    throw new Error(`[upstream] 非法 BtbN 通道 "${ch}"（仅支持 master 或 nX.Y，如 n8.1 / n9.1）`)
  }
  return {
    name: `ffmpeg-${ch}-latest-${base.target}-gpl-${m[1]}.${base.ext}`,
    kind: base.kind,
    channel: ch
  }
}

/** 向后兼容：默认 master 平台模板映射 */
const BTBN_TEMPLATES = Object.fromEntries(
  Object.keys(BTBN_PLATFORM_TARGETS).map(k => [k, getBtbNTemplate(k, 'master')])
)

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function formatUtcMinuteStamp(isoStr) {
  const d = new Date(isoStr)
  if (Number.isNaN(d.getTime())) {
    throw new Error(`[upstream] 无法解析时间戳: ${isoStr}`)
  }
  const pad = n => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`
  )
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

async function fetchReleaseJsonWithRetry(fetchFn, retries = 3, retryDelayMs = 200) {
  let lastErr = null
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const body = await fetchFn(BTBN_RELEASES_API)
      if (!body) throw new Error('[upstream] 无法查询 BtbN latest release')
      return JSON.parse(body)
    } catch (err) {
      lastErr = err
      if (attempt < retries && retryDelayMs > 0) {
        await sleepMs(retryDelayMs * attempt)
      }
    }
  }
  throw lastErr || new Error('[upstream] 无法查询 BtbN latest release')
}

/**
 * 查询并锁定 BtbN 某平台+通道的同一快照（防 TOCTOU 与同日重建冲突）
 * @param {object} [opts]
 * @returns {Promise<{version: string, assetId: number|null, digest: string|null, size: number|null, downloadUrl: string, assetName: string}>}
 */
async function getBtbNSnapshot(opts = {}) {
  const platformKey = opts.platformKey || 'win32-x64'
  const channel = opts.channel || process.env.BTBN_CHANNEL || 'master'
  const tpl = getBtbNTemplate(platformKey, channel)
  if (!tpl) {
    throw new Error(`[upstream] 不支持的 BtbN 平台键: ${platformKey}`)
  }
  const f = opts.fetchText || fetchText
  const retries = opts.retries ?? 3
  const retryDelayMs = opts.retryDelayMs ?? 200
  const rel = await fetchReleaseJsonWithRetry(f, retries, retryDelayMs)
  const assets = Array.isArray(rel.assets) ? rel.assets : []
  const asset = assets.find(a => a && a.name === tpl.name)
  if (!asset) {
    throw new Error(`[upstream] BtbN latest release 缺少资产 ${tpl.name}`)
  }
  if (!asset.updated_at) {
    throw new Error(`[upstream] BtbN 资产 ${tpl.name} 缺少 updated_at 时间戳`)
  }
  return {
    version: `${tpl.channel}-${formatUtcMinuteStamp(asset.updated_at)}`,
    assetId: asset.id ?? null,
    digest: asset.digest ?? null,
    size: typeof asset.size === 'number' ? asset.size : null,
    downloadUrl: asset.browser_download_url || `${BTBN_DOWNLOAD_BASE}/${tpl.name}`,
    assetName: tpl.name
  }
}

/**
 * 取 BtbN 最新滚动构建的版本快照号（保持返回 Promise<string> 向后兼容）
 * - 当 releases 响应含 assets[] 时优先基于对应平台 asset.updated_at 派生 <channel>-YYYYMMDD-HHMM
 * - 当单测仅注入 { published_at } 时回退派生 <channel>-YYYYMMDD；严禁回退本地 new Date()
 * @param {{fetchText?: (url: string) => Promise<string|null>, platformKey?: string, channel?: string, retries?: number, retryDelayMs?: number}} [opts]
 * @returns {Promise<string>}
 */
async function getBtbNMasterVersion(opts = {}) {
  const channel = opts.channel || process.env.BTBN_CHANNEL || 'master'
  const platformKey = opts.platformKey || 'win32-x64'
  const tpl = getBtbNTemplate(platformKey, channel)
  const f = opts.fetchText || fetchText
  const retries = opts.retries ?? 3
  const retryDelayMs = opts.retryDelayMs ?? 50
  const rel = await fetchReleaseJsonWithRetry(f, retries, retryDelayMs)

  if (Array.isArray(rel.assets) && tpl) {
    const asset = rel.assets.find(a => a && a.name === tpl.name)
    if (asset && asset.updated_at) {
      return `${tpl.channel}-${formatUtcMinuteStamp(asset.updated_at)}`
    }
  }
  if (!rel.published_at) {
    throw new Error('[upstream] BtbN latest release 缺少 asset.updated_at 与 published_at')
  }
  const day = String(rel.published_at).slice(0, 10).replace(/-/g, '')
  return `${tpl ? tpl.channel : channel}-${day}`
}

/**
 * BtbN 是否支持该平台键
 * @param {string} platformKey
 * @returns {boolean}
 */
function btbNSupports(platformKey) {
  return Object.prototype.hasOwnProperty.call(BTBN_PLATFORM_TARGETS, platformKey)
}

/**
 * 使用 tar -tf（逐行精确路径，免疫空格文件名）+ tar -tvf（检测软硬链接）双重校验归档安全性
 * Windows 下通过 cwd + 相对文件名调用 bsdtar，避免盘符冒号被误判为远程主机
 */
function verifyArchiveEntriesSafe(archivePath, kind) {
  const dir = path.dirname(archivePath)
  const relName = path.basename(archivePath)
  const listFlags = kind === 'zip' ? ['-tf', relName] : ['-tJf', relName]
  const listRes = spawnSync('tar', listFlags, { cwd: dir, encoding: 'utf8' })
  if (listRes.status !== 0) {
    throw new Error(`[upstream] 校验归档路径失败 (${relName}): ${listRes.stderr || listRes.status}`)
  }
  const entryPaths = String(listRes.stdout || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  for (const entryPath of entryPaths) {
    const norm = entryPath.replace(/\\/g, '/')
    if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.split('/').includes('..')) {
      throw new Error(`[upstream] 归档包含非法路径穿越条目: ${entryPath}`)
    }
  }

  const verboseFlags = kind === 'zip' ? ['-tvf', relName] : ['-tJvf', relName]
  const verboseRes = spawnSync('tar', verboseFlags, { cwd: dir, encoding: 'utf8' })
  if (verboseRes.status !== 0) {
    throw new Error(
      `[upstream] 校验归档目录属性失败 (${relName}): ${verboseRes.stderr || verboseRes.status}`
    )
  }
  const lines = String(verboseRes.stdout || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  for (const line of lines) {
    if (
      line.startsWith('l') ||
      line.startsWith('h') ||
      line.includes(' -> ') ||
      line.includes(' link to ')
    ) {
      throw new Error(`[upstream] 归档包含禁止的符号/硬链接条目: ${line}`)
    }
  }
}

function validateGplLicenseFile(licensePath) {
  const stat = fs.statSync(licensePath)
  if (stat.size < 1024) {
    throw new Error(`[upstream] LICENSE.txt 体积过小 (${stat.size} < 1024): ${licensePath}`)
  }
  const text = fs.readFileSync(licensePath, 'utf8')
  if (!/GNU GENERAL PUBLIC LICENSE/i.test(text) || !/Version 3/i.test(text)) {
    throw new Error(`[upstream] LICENSE.txt 缺少 GPLv3 标识锚点: ${licensePath}`)
  }
}

function findLicenseFile(root) {
  const candidates = [path.join(root, 'LICENSE.txt'), path.join(root, 'LICENSE')]
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
  }
  for (const item of fs.readdirSync(root)) {
    const full = path.join(root, item)
    if (!fs.statSync(full).isDirectory()) continue
    for (const name of ['LICENSE.txt', 'LICENSE']) {
      const cand = path.join(full, name)
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand
    }
  }
  return null
}

/**
 * 下载归档 → 安全扫描与解压 → 提取单二进制（及 LICENSE.txt）→ 重打包 zip。
 */
async function fetchBtbNSingle(
  { resourceId, version, platformKey, cacheDir, channel, snapshot },
  dep = {}
) {
  const tpl = getBtbNTemplate(platformKey, channel)
  if (!tpl) return null
  if (resourceId !== 'ffmpeg' && resourceId !== 'ffprobe') return null

  const dl = dep.downloadFile || downloadFile
  const exeName = resourceId === 'ffmpeg' ? 'ffmpeg' : 'ffprobe'
  const winExeExt = platformKey.startsWith('win32') ? '.exe' : ''
  const fullExe = exeName + winExeExt

  const outName = `${resourceId}-${version}-${platformKey}.zip`
  const outPath = path.join(cacheDir, outName)
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath

  // 版本+平台隔离缓存，避免同机多版本并发串包
  const scopedBase = path.join(cacheDir, version, platformKey)
  const rawDir = path.join(scopedBase, 'raw')
  const extractDir = path.join(scopedBase, 'extract')
  fs.mkdirSync(rawDir, { recursive: true })
  const archivePath = path.join(rawDir, tpl.name)

  if (!fs.existsSync(archivePath)) {
    const partPath = path.join(
      rawDir,
      `${tpl.name}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    )
    const downloadUrl = (snapshot && snapshot.downloadUrl) || `${BTBN_DOWNLOAD_BASE}/${tpl.name}`
    try {
      await dl(downloadUrl, partPath)
      if (snapshot && snapshot.digest) {
        const expectedHex = String(snapshot.digest)
          .replace(/^sha256:/i, '')
          .toLowerCase()
        const actualHex = sha256File(partPath).toLowerCase()
        if (actualHex !== expectedHex) {
          throw new Error(
            `[upstream] 下载快照 SHA-256 不匹配 (${tpl.name}): 期望 ${expectedHex}，实际 ${actualHex}`
          )
        }
      } else if (snapshot && typeof snapshot.size === 'number' && snapshot.size > 0) {
        const actualSize = fs.statSync(partPath).size
        if (actualSize !== snapshot.size) {
          throw new Error(
            `[upstream] 下载快照字节数不匹配 (${tpl.name}): 期望 ${snapshot.size}，实际 ${actualSize}`
          )
        }
        console.warn(`[upstream] ⚠️ 快照缺少 digest，已降级校验 size=${actualSize}: ${tpl.name}`)
      }
      fs.renameSync(partPath, archivePath)
    } catch (err) {
      fs.rmSync(partPath, { force: true })
      throw err
    }
  }

  // 安全扫描 + 临时目录原子解压
  if (!fs.existsSync(extractDir) || !findExecutable(extractDir, exeName, winExeExt)) {
    verifyArchiveEntriesSafe(archivePath, tpl.kind)
    const tmpExtract = path.join(
      scopedBase,
      `.extract-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    )
    fs.rmSync(tmpExtract, { recursive: true, force: true })
    fs.mkdirSync(tmpExtract, { recursive: true })
    try {
      const relArchive = path.relative(tmpExtract, archivePath)
      const flags = tpl.kind === 'zip' ? ['-xf', relArchive] : ['-xJf', relArchive]
      const res = spawnSync('tar', flags, { cwd: tmpExtract, encoding: 'utf8' })
      if (res.status !== 0) {
        throw new Error(`[upstream] 解压 ${tpl.name} 失败：${res.stderr || res.status}`)
      }
      if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true })
      fs.renameSync(tmpExtract, extractDir)
    } catch (err) {
      fs.rmSync(tmpExtract, { recursive: true, force: true })
      throw err
    }
  }

  const exePath = findExecutable(extractDir, exeName, winExeExt)
  if (!exePath) throw new Error(`[upstream] 归档中未找到 ${fullExe}`)

  const licensePath = findLicenseFile(extractDir)
  if (!licensePath) {
    throw new Error(`[upstream] 归档缺少 GPLv3 合规许可证文件 LICENSE.txt (${tpl.name})`)
  }
  validateGplLicenseFile(licensePath)
  const extraFiles = [{ src: licensePath, name: 'LICENSE.txt' }]

  repackZipSingle(exePath, outPath, fullExe, extraFiles)
  return outPath
}

/**
 * 在解压树中查找目标二进制（BtbN 位于 bin/）
 */
function findExecutable(root, exeName, ext) {
  const direct = path.join(root, 'bin', exeName + ext)
  if (fs.existsSync(direct)) return direct
  const scan = dir => {
    if (!fs.existsSync(dir)) return null
    for (const item of fs.readdirSync(dir)) {
      const full = path.join(dir, item)
      if (!fs.statSync(full).isDirectory()) continue
      const cand = path.join(full, 'bin', exeName + ext)
      if (fs.existsSync(cand)) return cand
      const nested = scan(full)
      if (nested) return nested
    }
    return null
  }
  return scan(root)
}

/**
 * 将单个可执行文件（及可选伴随文件如 LICENSE.txt）重打包为 zip（bsdtar）
 */
function repackZipSingle(exePath, outZip, exeName, extraFiles = []) {
  const tmp = path.dirname(outZip)
  const staging = path.join(
    tmp,
    'staging',
    `${path.basename(outZip)}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
  )
  try {
    fs.rmSync(staging, { recursive: true, force: true })
    fs.mkdirSync(staging, { recursive: true })
    fs.copyFileSync(exePath, path.join(staging, exeName))
    const names = [exeName]
    for (const extra of extraFiles) {
      fs.copyFileSync(extra.src, path.join(staging, extra.name))
      names.push(extra.name)
    }
    const partOutZip = path.join(
      tmp,
      `${path.basename(outZip)}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    )
    const relOut = path.relative(staging, partOutZip)
    const res = spawnSync('tar', ['-a', '-cf', relOut, ...names], {
      cwd: staging,
      encoding: 'utf8'
    })
    if (res.status !== 0) {
      fs.rmSync(partOutZip, { force: true })
      throw new Error(`[upstream] 打包 ${outZip} 失败：${res.stderr || res.status}`)
    }
    fs.renameSync(partOutZip, outZip)
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

module.exports = {
  BTBN_TEMPLATES,
  getBtbNTemplate,
  getBtbNSnapshot,
  getBtbNMasterVersion,
  btbNSupports,
  fetchBtbNSingle,
  findExecutable,
  findLicenseFile,
  validateGplLicenseFile,
  verifyArchiveEntriesSafe,
  repackZipSingle
}
