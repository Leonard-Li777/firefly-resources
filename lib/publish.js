'use strict'

const fs = require('fs')
const path = require('path')

const indexLib = require('./index')
const naming = require('./naming')
const hashLib = require('./hash')
const defaultGh = require('./gh')
const defaultR2 = require('./r2')
const defaultCdnPurge = require('./cdn-purge')
const { assertPublicAssetAllowed, getPublicRegistryEntry } = require('./hygiene-guard')

/**
 * 发布管线核心逻辑（迁移/手工上传 → 更新 index）
 * 与 CLI 分离以便单元测试；网络/gh 由调用方 mock。
 */

/**
 * 读取某资源的上游规则（sources/<id>.json）
 * @param {string} sourcesRoot sources 目录
 * @param {string} resourceId 资源 ID
 * @returns {{type: string}|null}
 */
function readSourceInfo(sourcesRoot, resourceId) {
  const p = path.join(sourcesRoot, `${resourceId}.json`)
  if (!fs.existsSync(p)) return null
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

/**
 * 校验 manifest 结构
 * @param {object} manifest
 */
function assertManifestShape(manifest) {
  if (!manifest || typeof manifest !== 'object' || !manifest.resources) {
    throw new Error('[manifest] 缺少 resources 字段')
  }
  for (const rid of Object.keys(manifest.resources)) {
    const def = manifest.resources[rid]
    if (!def.version) throw new Error(`[manifest] ${rid} 缺少 version`)
    if (!def.ext) throw new Error(`[manifest] ${rid} 缺少 ext（压缩格式）`)
    if (!def.assets || typeof def.assets !== 'object') {
      throw new Error(`[manifest] ${rid} 缺少 assets（platformKey → 本地路径）`)
    }
    for (const key of Object.keys(def.assets)) {
      if (!naming.isValidPlatformKey(key)) {
        throw new Error(`[manifest] ${rid} 平台键非法：${key}`)
      }
    }
  }
}

/**
 * 发布入口
 * @param {object} opts
 * @param {object} opts.manifest 发布清单（resources: id → {version, ext, assets{platformKey: localPath}}）
 * @param {string} [opts.sourcesRoot='./sources'] sources 目录
 * @param {string} opts.repo 完整仓库名（owner/repo）
 * @param {string} [opts.tag='resources'] 容器 tag
 * @param {boolean} [opts.dryRun=false] 只算不传
 * @param {number} [opts.keep=2] 保留版本数（默认 2 = 当前最新版 + 上一版；传 0 显式关闭裁剪）
 * @param {object} [opts.ghClient] gh 客户端依赖注入（测试用；缺省默认 gh CLI 封装）
 * @param {Function} [opts.fetchLocalPath] 当 assets 中某平台本地路径缺失且 sources 声明
 *   upstream.kind==='online' 时调用：({resourceId, source, platformKey, version, ext}) => Promise<string|null>，
 *   返回可用的本地归档路径（如从线上源下载后重打包），null/抛错则计入 missing/errors。
 * @returns {Promise<object>} 摘要
 */
async function publishFromManifest({
  manifest,
  sourcesRoot = path.resolve(__dirname, '../sources'),
  repo = 'Leonard-Li777/firefly-resources',
  tag = 'resources',
  dryRun = false,
  force = false,
  keep = 2,
  indexPath = path.resolve(__dirname, '../index.json'),
  ghClient,
  r2Client,
  cdnPurgeClient,
  fetchLocalPath,
  enforceHygieneGuard = true
}) {
  const gh = ghClient || defaultGh
  const r2 = r2Client || defaultR2
  const cdnPurge = cdnPurgeClient || defaultCdnPurge
  const r2Enabled = !dryRun && r2.isConfigured()
  assertManifestShape(manifest)

  // 默认拒绝型公开仓防泄密守卫：在任何上传发生前先校验全部资源 ID 是否在公开白名单内
  if (enforceHygieneGuard && String(repo).toLowerCase() === 'leonard-li777/firefly-resources') {
    for (const rid of Object.keys(manifest.resources)) {
      const def = manifest.resources[rid]
      if (!getPublicRegistryEntry(rid) || rid.endsWith('-raw')) {
        assertPublicAssetAllowed({ resourceId: rid, assetName: rid, localPath: null })
      }
      for (const platformKey of Object.keys(def.assets)) {
        const raw = def.assets[platformKey]
        const ext = raw && typeof raw === 'object' ? raw.ext || def.ext : def.ext
        const localPath = raw && typeof raw === 'object' ? raw.path : raw
        const name = naming.assetNameFor({
          resourceId: rid,
          version: def.version,
          platformKey,
          ext
        })
        if (localPath && fs.existsSync(localPath)) {
          assertPublicAssetAllowed({ resourceId: rid, assetName: name, localPath })
        }
      }
    }
  }

  // deprecated 守卫：sources 中标注 deprecated 的资源不允许写回发布清单（Issue #738）
  const deprecatedInManifest = Object.keys(manifest.resources).filter(rid => {
    const source = readSourceInfo(sourcesRoot, rid)
    return source && source.deprecated
  })
  if (deprecatedInManifest.length > 0) {
    throw new Error(
      `[manifest] 以下资源已在 sources 中标注 deprecated，禁止发布（如需恢复请移除 deprecated 标注）：${deprecatedInManifest.join(', ')}`
    )
  }

  const index = fs.existsSync(indexPath)
    ? indexLib.readIndexFile(indexPath)
    : indexLib.emptyIndex(tag)
  // 远端现有资产名快照（dryRun 或 tag 不存在时为空）
  const existing = dryRun ? [] : await gh.listAssetNames(repo, tag)
  if (!dryRun) gh.ensureTag(repo, tag)

  const summary = {
    uploaded: [],
    skipped: [],
    missing: [],
    errors: [],
    r2Uploaded: [],
    r2Skipped: [],
    r2Errors: [],
    cdnPurge: null
  }
  const r2UploadedForPurge = []
  const prunedAll = []

  for (const resourceId of Object.keys(manifest.resources)) {
    const def = manifest.resources[resourceId]
    const source = readSourceInfo(sourcesRoot, resourceId)
    // 类型以 sources 定义为准，缺省 tool
    if (index.resources[resourceId]) {
      if (source && source.type) index.resources[resourceId].type = source.type
    } else {
      index.resources[resourceId] = {
        type: source && source.type ? source.type : 'tool',
        latest: def.version,
        versions: {}
      }
    }

    for (const platformKey of Object.keys(def.assets)) {
      const raw = def.assets[platformKey]
      // assets 值两种形态：字符串路径 或 { path, ext }（per-platform 扩展名，如 llama-model-download 混合 zip/tar.gz）
      const ext = raw && typeof raw === 'object' ? raw.ext || def.ext : def.ext
      const localPath = raw && typeof raw === 'object' ? raw.path : raw
      const name = naming.assetNameFor({
        resourceId,
        version: def.version,
        platformKey,
        ext
      })
      if (existing.includes(name) && !force) {
        // 同名资产已在远端：非 force 模式下幂等跳过。
        // ⚠️ 注意：不能用本地文件的 sha256/size 更新 index！
        // 原因：本地文件可能是新的重新构建产物（sha256 与远端实际文件不同），
        // 若用本地文件信息覆盖 index，会导致 consume 下载的是远端旧文件但校验的是本地新 sha256，必然失败。
        // 正确做法：幂等跳过时完全不更新 index，保留 index 中现有的远端文件信息。
        // 如需强制重新发布（文件已变化），请使用 --force 参数。
        summary.skipped.push({ resourceId, name })
        continue
      }
      // 本地缺失且声明了在线来源 → 自动下载/重打包后再发布（--offline 场景由 CLI 不注入回调规避）
      let local = localPath
      if (
        (!local || !fs.existsSync(local)) &&
        fetchLocalPath &&
        source &&
        source.upstream &&
        source.upstream.kind === 'online'
      ) {
        try {
          const fetched = await fetchLocalPath({
            resourceId,
            source,
            platformKey,
            version: def.version,
            ext
          })
          if (fetched) local = fetched
        } catch (e) {
          summary.errors.push({ resourceId, name, message: `在线获取失败：${e.message}` })
          continue
        }
      }
      if (!fs.existsSync(local)) {
        summary.missing.push({ resourceId, name, localPath: local })
        continue
      }
      const sha256 = await hashLib.sha256File(local)
      const size = fs.statSync(local).size
      const prevEntry =
        index.resources[resourceId] &&
        index.resources[resourceId].versions &&
        index.resources[resourceId].versions[def.version] &&
        index.resources[resourceId].versions[def.version][platformKey]
      const prevSha256 = prevEntry && prevEntry.sha256 ? prevEntry.sha256 : null
      try {
        indexLib.upsertAsset(
          index,
          { resourceId, version: def.version, platformKey, name, sha256, size },
          force
        )
      } catch (e) {
        summary.errors.push({ resourceId, name, message: e.message })
        continue
      }
      if (!dryRun) {
        if (existing.includes(name) && force) {
          try {
            await gh.deleteAssets(repo, tag, [name])
          } catch (delErr) {
            // 忽略删除失败直接尝试上传覆盖
          }
        }
        gh.uploadAsset({ repo, tag, localPath: local, name })

        // 热路径引擎发行包 (firefly-omni / firefly-ai-engine) 的 R2 上传独占归属 hot-engines-signing Job
        const isHotEngineId = resourceId === 'firefly-omni' || resourceId === 'firefly-ai-engine'
        if (r2Enabled && !isHotEngineId) {
          try {
            const r2Res = await r2.uploadAsset({ localPath: local, name, force, sha256 })
            if (r2Res.skipped) {
              summary.r2Skipped.push({ resourceId, name })
            } else {
              summary.r2Uploaded.push({ resourceId, name, size: r2Res.size })
              r2UploadedForPurge.push({ name, sha256 })
              if (prevSha256 && prevSha256 !== sha256) {
                r2UploadedForPurge.push({ name, sha256: prevSha256 })
              }
            }
          } catch (r2Err) {
            summary.r2Errors.push({ resourceId, name, message: r2Err.message })
          }
        }
      }
      summary.uploaded.push({ resourceId, name, sha256: sha256.slice(0, 12), size })
    }

    if (def.latest) {
      indexLib.setLatest(index, resourceId, def.latest === 'latest' ? 'latest' : def.version)
    } else {
      indexLib.setLatest(index, resourceId, def.version)
    }

    // 裁剪前置闸：本资源本次发布出现硬错误（上传/校验/在线获取失败）时禁止裁剪，
    // 否则会把「上一版」删掉而新版并不完整，现场只剩一份半成品，回滚窗口直接丢失
    const hasHardError =
      summary.errors.some(e => e.resourceId === resourceId) ||
      summary.r2Errors.some(e => e.resourceId === resourceId)
    if (keep > 0 && hasHardError) {
      summary.pruneSkipped = summary.pruneSkipped || []
      summary.pruneSkipped.push({ resourceId, reason: '本资源发布存在硬错误，保留全部历史版本' })
    } else if (keep > 0) {
      const channelPath = path.resolve(path.dirname(indexPath), 'channels', 'release.json')
      const prunable = indexLib.collectPrunableVersions(index, resourceId, keep, { channelPath })
      if (prunable.versions.length > 0) {
        prunedAll.push({ resourceId, versions: prunable.versions, assetNames: prunable.assetNames })
        indexLib.removeVersions(index, resourceId, prunable.versions)
        if (!dryRun) {
          await gh.deleteAssets(repo, tag, prunable.assetNames)
          if (r2Enabled) {
            await r2.deleteAssets(prunable.assetNames)
          }
        }
      }
    }
  }

  if (!dryRun) {
    indexLib.writeIndexFile(indexPath, index)
    if (
      r2UploadedForPurge.length > 0 &&
      cdnPurge &&
      typeof cdnPurge.isConfigured === 'function' &&
      cdnPurge.isConfigured()
    ) {
      try {
        summary.cdnPurge = await cdnPurge.purgeUploadedAssets(r2UploadedForPurge)
      } catch (purgeErr) {
        summary.cdnPurge = {
          skipped: false,
          cloudflare: { configured: false, purged: 0, errors: [] },
          edgeone: { configured: false, purged: 0, errors: [] },
          errors: [purgeErr.message || String(purgeErr)]
        }
      }
    }
  }
  return { ...summary, pruned: prunedAll, indexUpdatedAt: index.updatedAt }
}

module.exports = { publishFromManifest, readSourceInfo, assertManifestShape }
