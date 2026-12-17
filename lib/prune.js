'use strict'

const fs = require('fs')
const { execFileSync } = require('child_process')
const indexLib = require('./index')
const { isProtectedAsset } = require('./constants')
const { collectIntegrityTargets, verifyTargetsAgainstOrigins } = require('./integrity')
const defaultGh = require('./gh')
const defaultR2 = require('./r2')

const DEFAULT_RESOURCE_GH_KEEP = 2
const DEFAULT_RESOURCE_R2_KEEP = 1
const MIN_RESOURCE_BASELINE_COUNT = 8
const DEFAULT_MAX_DELETE_RATIO = 0.5
const DEFAULT_MAX_DELETE_COUNT = 50

class InvalidPruneArgError extends Error {
  constructor(message) {
    super(message)
    this.name = 'InvalidPruneArgError'
    this.exitCode = 2
  }
}

class CasConflictError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CasConflictError'
    this.code = 'GIT_PUSH_CONFLICT'
  }
}

/**
 * 强校验裁剪窗口参数（支持 r2Keep / ghKeep 在 [min..max] 范围内）
 * @param {unknown} keep
 * @param {{ min?: number, max?: number, name?: string }} [opts]
 */
function assertValidKeep(keep, { min = 1, max = 5, name = 'keep' } = {}) {
  if (!Number.isInteger(keep) || keep < min || keep > max) {
    throw new InvalidPruneArgError(
      `ERR_INVALID_KEEP: ${name} 必须为 ${min}..${max} 的整数，收到 ${JSON.stringify(keep)}`
    )
  }
}

/**
 * 解析并校验双层非对称留存参数（ghKeep >= r2Keep >= 1）
 */
function resolveKeepPair({ keep, ghKeep, r2Keep } = {}) {
  let effectiveGhKeep = ghKeep
  let effectiveR2Keep = r2Keep

  if (effectiveGhKeep === undefined && effectiveR2Keep === undefined) {
    if (keep !== undefined) {
      assertValidKeep(keep, { min: 1, max: 5, name: 'keep' })
      effectiveGhKeep = keep
      effectiveR2Keep = Math.min(keep, DEFAULT_RESOURCE_R2_KEEP)
    } else {
      effectiveGhKeep = DEFAULT_RESOURCE_GH_KEEP
      effectiveR2Keep = DEFAULT_RESOURCE_R2_KEEP
    }
  } else {
    if (effectiveGhKeep === undefined) {
      effectiveGhKeep = keep !== undefined ? keep : DEFAULT_RESOURCE_GH_KEEP
    }
    if (effectiveR2Keep === undefined) {
      effectiveR2Keep = DEFAULT_RESOURCE_R2_KEEP
    }
    assertValidKeep(effectiveGhKeep, { min: 1, max: 5, name: 'ghKeep' })
    assertValidKeep(effectiveR2Keep, { min: 1, max: 5, name: 'r2Keep' })
  }

  if (effectiveR2Keep > effectiveGhKeep) {
    throw new InvalidPruneArgError(
      `ERR_INVALID_KEEP: r2Keep (${effectiveR2Keep}) 不能大于 ghKeep (${effectiveGhKeep})`
    )
  }

  return { ghKeep: effectiveGhKeep, r2Keep: effectiveR2Keep }
}

/**
 * 校验三锚点完整性（index.latest 与 channels/release.json current/previous 必须存在于 index.json.versions）
 * @param {object} index
 * @param {object|null} releaseChan
 * @returns {string[]} anchorDrift 错误列表
 */
function checkAnchorIntegrity(index, releaseChan) {
  const drift = []
  const resources = (index && index.resources) || {}

  for (const [id, res] of Object.entries(resources)) {
    const versions = res.versions || {}
    if (res.latest && res.latest !== 'latest' && !versions[res.latest]) {
      drift.push(`index.latest:${id}@${res.latest}`)
    }
  }

  for (const slot of ['current', 'previous']) {
    const slotRes = releaseChan && releaseChan[slot] && releaseChan[slot].resources
    if (!slotRes) continue
    for (const [id, entry] of Object.entries(slotRes)) {
      const idxRes = resources[id]
      if (!idxRes || !idxRes.versions || !idxRes.versions[entry.version]) {
        drift.push(`channels/release.json:${slot}:${id}@${entry.version}`)
      }
    }
  }

  return drift
}

/**
 * 提取在途正式版客户端钉死的资产名集合（channels/client-pinned.json）
 * @param {object|null|undefined} clientPinned
 * @returns {Set<string>}
 */
function extractClientPinnedAssets(clientPinned) {
  const names = new Set()
  if (!clientPinned || typeof clientPinned !== 'object') return names
  if (Array.isArray(clientPinned.assetNames)) {
    for (const n of clientPinned.assetNames) {
      if (typeof n === 'string' && n.trim()) names.add(n.trim())
    }
  }
  if (Array.isArray(clientPinned.activeClientVersions)) {
    for (const entry of clientPinned.activeClientVersions) {
      if (!entry || !Array.isArray(entry.assetNames)) continue
      for (const n of entry.assetNames) {
        if (typeof n === 'string' && n.trim()) names.add(n.trim())
      }
    }
  }
  return names
}

/**
 * 串行快照计算双层留存集（ghKeep / r2Keep）、淘汰集、Quarantine Pinning、客户端在途版本钉死集与带冷却期的孤儿集
 */
function planRetentionAndOrphans({
  index,
  releaseChan,
  clientPinned = null,
  keep,
  ghKeep,
  r2Keep,
  onlyResource = null,
  quarantinedIds = new Set(),
  pruneOrphans = false,
  orphanMinAgeHours = 24,
  ghAssets = [],
  r2Objects = [],
  r2ObjectsKnown = false,
  nowMs = Date.now()
}) {
  const resolved = resolveKeepPair({ keep, ghKeep, r2Keep })
  const effectiveGhKeep = resolved.ghKeep
  const effectiveR2Keep = resolved.r2Keep

  const anchorDrift = checkAnchorIntegrity(index, releaseChan)
  const clientPinnedNames = extractClientPinnedAssets(clientPinned)
  const resources = (index && index.resources) || {}
  const allIds = Object.keys(resources)
  const targetIds = onlyResource ? [onlyResource] : allIds
  const quarantinedSet =
    quarantinedIds instanceof Set ? quarantinedIds : new Set(quarantinedIds || [])

  for (const id of targetIds) {
    if (!resources[id]) {
      throw new InvalidPruneArgError(`ERR_UNKNOWN_RESOURCE: 资源不存在 ${id}`)
    }
  }

  // 收集 channels/release.json 双槽位保护版本（current 保护双端，previous 仅保护 GH 冷归档）
  const channelProtectedByRes = new Map()
  const channelCurrentByRes = new Map()
  const channelAssetNamesByRes = new Map()
  for (const slot of ['current', 'previous']) {
    const slotRes = releaseChan && releaseChan[slot] && releaseChan[slot].resources
    if (!slotRes) continue
    for (const [id, entry] of Object.entries(slotRes)) {
      if (!channelProtectedByRes.has(id)) channelProtectedByRes.set(id, new Set())
      if (!channelAssetNamesByRes.has(id)) channelAssetNamesByRes.set(id, new Set())
      if (entry && entry.version) {
        channelProtectedByRes.get(id).add(entry.version)
        if (slot === 'current') {
          if (!channelCurrentByRes.has(id)) channelCurrentByRes.set(id, new Set())
          channelCurrentByRes.get(id).add(entry.version)
        }
      }
      const plats = (entry && (entry.assets || entry.platforms)) || {}
      for (const info of Object.values(plats)) {
        if (info && info.name) channelAssetNamesByRes.get(id).add(info.name)
      }
    }
  }

  const dropVersionsByRes = new Map()
  const ghRetainedItemsMap = new Map() // name -> { id, ver, plat, name, sha256, size }
  const r2RetainedItemsMap = new Map()
  const ghRetainedNames = new Set(clientPinnedNames)
  const r2RetainedNames = new Set(clientPinnedNames)
  const ghDropCandidateNames = new Set()
  const r2DropCandidateNames = new Set()
  const prunedVersions = []
  let plannedGhVersionBytes = 0
  let plannedR2VersionBytes = 0

  for (const id of allIds) {
    const res = resources[id]
    const allVers = Object.keys(res.versions || {})
    const sortedAsc = indexLib.sortVersions(allVers)
    const latestVer = indexLib.resolveLatestVersion(index, id)
    const isQuarantined = quarantinedSet.has(id)
    const shouldPruneThisRes = targetIds.includes(id) && !isQuarantined

    // Quarantine Pinning (I-3): 被隔离资源的全部历史版本与 channel 引用文件名强制钉死
    if (isQuarantined) {
      for (const v of allVers) {
        for (const [plat, info] of Object.entries(res.versions[v] || {})) {
          if (!info || !info.name) continue
          ghRetainedNames.add(info.name)
          r2RetainedNames.add(info.name)
        }
      }
      for (const chName of channelAssetNamesByRes.get(id) || []) {
        ghRetainedNames.add(chName)
        r2RetainedNames.add(chName)
      }
      continue
    }

    // 在途客户端钉死版本（client-pinned.json）同时保护 GH Release、R2 与 index.json
    const clientPinnedVers = new Set()
    if (clientPinnedNames.size > 0) {
      for (const v of allVers) {
        for (const info of Object.values(res.versions[v] || {})) {
          if (info && info.name && clientPinnedNames.has(info.name)) {
            clientPinnedVers.add(v)
            break
          }
        }
      }
    }

    // 1) GitHub Release 保留集 (ghKeep + index.latest + channels current/previous + clientPinned)
    const ghProtectedSet = new Set(channelProtectedByRes.get(id) || [])
    if (latestVer) ghProtectedSet.add(latestVer)
    for (const v of clientPinnedVers) ghProtectedSet.add(v)
    const ghKeepSet = new Set(ghProtectedSet)
    for (let i = sortedAsc.length - 1; i >= 0 && ghKeepSet.size < effectiveGhKeep; i--) {
      ghKeepSet.add(sortedAsc[i])
    }

    const ghDropVers = shouldPruneThisRes ? sortedAsc.filter(v => !ghKeepSet.has(v)) : []
    const ghKeepVers = allVers.filter(v => !ghDropVers.includes(v))

    for (const v of ghKeepVers) {
      for (const [plat, info] of Object.entries(res.versions[v] || {})) {
        if (!info || !info.name) continue
        ghRetainedNames.add(info.name)
        if (!ghRetainedItemsMap.has(info.name)) {
          ghRetainedItemsMap.set(info.name, {
            id,
            ver: v,
            plat,
            name: info.name,
            sha256: String(info.sha256 || '').toLowerCase(),
            size: Number(info.size || 0)
          })
        }
      }
    }

    if (ghDropVers.length > 0) {
      dropVersionsByRes.set(id, ghDropVers)
      prunedVersions.push({ resourceId: id, versions: ghDropVers })
      for (const v of ghDropVers) {
        for (const info of Object.values(res.versions[v] || {})) {
          if (info && info.name) {
            ghDropCandidateNames.add(info.name)
            plannedGhVersionBytes += Number(info.size || 0)
          }
        }
      }
    }

    // 2) Cloudflare R2 保留集 (r2Keep + index.latest + channels.current + clientPinned；不受 channels.previous 阻断)
    const r2KeepSet = new Set(channelCurrentByRes.get(id) || [])
    if (latestVer) r2KeepSet.add(latestVer)
    for (const v of clientPinnedVers) r2KeepSet.add(v)
    for (let i = sortedAsc.length - 1; i >= 0 && r2KeepSet.size < effectiveR2Keep; i--) {
      r2KeepSet.add(sortedAsc[i])
    }

    const r2DropVers = shouldPruneThisRes ? sortedAsc.filter(v => !r2KeepSet.has(v)) : []
    const r2KeepVers = allVers.filter(v => !r2DropVers.includes(v))

    for (const v of r2KeepVers) {
      for (const [plat, info] of Object.entries(res.versions[v] || {})) {
        if (!info || !info.name) continue
        r2RetainedNames.add(info.name)
        if (!r2RetainedItemsMap.has(info.name)) {
          r2RetainedItemsMap.set(info.name, {
            id,
            ver: v,
            plat,
            name: info.name,
            sha256: String(info.sha256 || '').toLowerCase(),
            size: Number(info.size || 0)
          })
        }
      }
    }

    if (r2DropVers.length > 0) {
      for (const v of r2DropVers) {
        for (const info of Object.values(res.versions[v] || {})) {
          if (info && info.name) {
            r2DropCandidateNames.add(info.name)
            plannedR2VersionBytes += Number(info.size || 0)
          }
        }
      }
    }
  }

  // 全局引用计数差集：剔除被任何留存版本复用的共享名及受保护白名单
  // 若已获取 R2 实时对象列表（r2ObjectsKnown=true），仅对真实存在于 R2 的对象计入待删集，
  // 防止 ghKeep=2 / r2Keep=1 架构下已清完的 N-1 在后续运行中被重复计入并误触熔断器 2
  const r2LiveNameMap = new Map()
  if (r2ObjectsKnown) {
    for (const o of r2Objects || []) {
      const n = o && (o.relativeName || o.name)
      if (n) r2LiveNameMap.set(n, Number(o.size || 0))
    }
  }

  const ghVersionDeleteNames = [...ghDropCandidateNames].filter(
    name => !ghRetainedNames.has(name) && !isProtectedAsset(name)
  )
  const r2VersionDeleteNames = [...r2DropCandidateNames].filter(
    name =>
      !r2RetainedNames.has(name) &&
      !isProtectedAsset(name) &&
      (!r2ObjectsKnown || r2LiveNameMap.has(name))
  )
  if (r2ObjectsKnown) {
    plannedR2VersionBytes = r2VersionDeleteNames.reduce(
      (sum, name) => sum + (r2LiveNameMap.get(name) || 0),
      0
    )
  }
  const ghVersionDeleteSet = new Set(ghVersionDeleteNames)
  const r2VersionDeleteSet = new Set(r2VersionDeleteNames)

  const ghOrphanNames = []
  const r2OrphanNames = []
  let skippedRecentOrphans = 0
  let plannedOrphanBytes = 0
  const cutoffMs = nowMs - orphanMinAgeHours * 3600 * 1000

  if (pruneOrphans) {
    for (const a of ghAssets) {
      if (!a || !a.name) continue
      if (ghRetainedNames.has(a.name) || ghVersionDeleteSet.has(a.name) || isProtectedAsset(a.name))
        continue
      const ts = a.updatedAt ? Date.parse(a.updatedAt) : NaN
      if (Number.isNaN(ts) || ts >= cutoffMs) {
        skippedRecentOrphans++
        continue
      }
      ghOrphanNames.push(a.name)
    }

    for (const o of r2Objects) {
      const name = o && (o.relativeName || o.name)
      if (!name) continue
      if (r2RetainedNames.has(name) || r2VersionDeleteSet.has(name) || isProtectedAsset(name))
        continue
      const ts = o.lastModified ? Date.parse(o.lastModified) : NaN
      if (Number.isNaN(ts) || ts >= cutoffMs) {
        skippedRecentOrphans++
        continue
      }
      r2OrphanNames.push(name)
      plannedOrphanBytes += Number(o.size || 0)
    }
  }

  return {
    ghKeep: effectiveGhKeep,
    r2Keep: effectiveR2Keep,
    anchorDrift,
    clientPinnedCount: clientPinnedNames.size,
    dropVersionsByRes,
    prunedVersions,
    retainedNames: ghRetainedNames,
    retainedItems: [...ghRetainedItemsMap.values()],
    ghRetainedNames,
    ghRetainedItems: [...ghRetainedItemsMap.values()],
    r2RetainedNames,
    r2RetainedItems: [...r2RetainedItemsMap.values()],
    versionDeleteNames: ghVersionDeleteNames,
    ghVersionDeleteNames,
    r2VersionDeleteNames,
    ghOrphanNames,
    r2OrphanNames,
    skippedRecentOrphans,
    plannedBytes: Math.max(plannedGhVersionBytes, plannedR2VersionBytes) + plannedOrphanBytes
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function defaultGitFetchAndBlobSha(repoDir, ref = 'origin/release') {
  execFileSync('git', ['-C', repoDir, 'fetch', 'origin', 'release'], { stdio: 'pipe' })
  return execFileSync('git', ['-C', repoDir, 'rev-parse', `${ref}:index.json`], {
    encoding: 'utf8'
  }).trim()
}

function defaultGitPushIndexCas({ repoDir, indexPath, expectedBlobSha, nextIndex, ghKeep = 2 }) {
  const currentBlobSha = defaultGitFetchAndBlobSha(repoDir, 'origin/release')
  if (currentBlobSha !== expectedBlobSha) {
    throw new CasConflictError(
      `GIT_PUSH_CONFLICT: origin/release:index.json blob SHA changed (${expectedBlobSha} -> ${currentBlobSha})`
    )
  }
  indexLib.writeIndexFile(indexPath, nextIndex)
  execFileSync('git', ['-C', repoDir, 'add', 'index.json'], { stdio: 'pipe' })
  const status = execFileSync('git', ['-C', repoDir, 'status', '--porcelain', '--', 'index.json'], {
    encoding: 'utf8'
  }).trim()
  if (!status) return { pushed: false }
  const email = execFileSync('git', ['-C', repoDir, 'config', 'user.email'], {
    encoding: 'utf8'
  }).trim()
  if (!email) {
    execFileSync('git', [
      '-C',
      repoDir,
      'config',
      'user.email',
      'github-actions[bot]@users.noreply.github.com'
    ])
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'github-actions[bot]'])
  }
  execFileSync(
    'git',
    [
      '-C',
      repoDir,
      'commit',
      '-m',
      `chore(retention): prune expired versions from index.json (ghKeep=${ghKeep})`
    ],
    {
      stdio: 'pipe'
    }
  )
  try {
    execFileSync('git', ['-C', repoDir, 'push', 'origin', 'HEAD:refs/heads/release'], {
      stdio: 'pipe'
    })
  } catch (err) {
    const detail = err.stderr ? err.stderr.toString() : err.message
    throw new CasConflictError(`GIT_PUSH_CONFLICT: ${detail}`)
  }
  return { pushed: true }
}

/**
 * 按 resourceId 分组执行源站直检，隔离单资源漂移故障（Per-Resource Isolation）
 */
async function verifyItemsPerResource(items, verifyOpts) {
  const byRes = new Map()
  for (const item of items) {
    if (!byRes.has(item.id)) byRes.set(item.id, [])
    byRes.get(item.id).push(item)
  }

  const failuresByRes = new Map()
  let r2Sha256MetaMissing = 0
  let probeBudgetExceeded = false

  for (const [id, resItems] of byRes.entries()) {
    const res = await verifyTargetsAgainstOrigins(resItems, verifyOpts)
    r2Sha256MetaMissing += res.r2Sha256MetaMissing
    if (res.probeBudgetExceeded) {
      probeBudgetExceeded = true
      failuresByRes.set(id, [...(failuresByRes.get(id) || []), ...res.failures])
      break
    }
    if (res.failures.length > 0) {
      failuresByRes.set(id, [...(failuresByRes.get(id) || []), ...res.failures])
    }
  }

  return { failuresByRes, r2Sha256MetaMissing, probeBudgetExceeded }
}

/**
 * 执行完整两阶段双层非对称自动留存 Saga（支持单资源隔离与三道删除熔断器）
 */
async function executePruneSaga({
  repoDir,
  indexPath,
  channelPath,
  clientPinnedPath = null,
  repo = 'Leonard-Li777/firefly-resources',
  tag = 'resources',
  keep,
  ghKeep,
  r2Keep,
  onlyResource = null,
  apply = false,
  enforceEnabled = true,
  pruneOrphans = false,
  orphanMinAgeHours = 24,
  minResourceBaseline = MIN_RESOURCE_BASELINE_COUNT,
  maxDeleteRatio = DEFAULT_MAX_DELETE_RATIO,
  maxDeleteCount = DEFAULT_MAX_DELETE_COUNT,
  allowMassDelete = false,
  expectedDeleteCount = null,
  expectedGhDeleteCount = null,
  isScheduledRun = false,
  maxCasRetries = 3,
  ghDeleteConcurrency = defaultGh.DEFAULT_GH_DELETE_CONCURRENCY,
  budgetMs = 5 * 60 * 1000,
  isReleaseBranch = true,
  deps = {}
}) {
  const startedAtMs = (deps.nowFn || Date.now)()
  const ghClient = deps.ghClient || defaultGh
  const r2Client = deps.r2Client || defaultR2
  const sleepFn = deps.sleepFn || defaultSleep
  const nowFn = deps.nowFn || Date.now
  const readIndexFn = deps.readIndexFn || (() => JSON.parse(fs.readFileSync(indexPath, 'utf8')))
  const readChannelFn =
    deps.readChannelFn ||
    (() => (fs.existsSync(channelPath) ? JSON.parse(fs.readFileSync(channelPath, 'utf8')) : null))
  const readClientPinnedFn =
    deps.readClientPinnedFn ||
    (() =>
      clientPinnedPath && fs.existsSync(clientPinnedPath)
        ? JSON.parse(fs.readFileSync(clientPinnedPath, 'utf8'))
        : null)
  const fetchBlobShaFn =
    deps.fetchBlobShaFn ||
    (() => (repoDir && apply && enforceEnabled ? defaultGitFetchAndBlobSha(repoDir) : ''))
  const pushIndexCasFn =
    deps.pushIndexCasFn ||
    (({ expectedBlobSha, nextIndex }) =>
      defaultGitPushIndexCas({
        repoDir,
        indexPath,
        expectedBlobSha,
        nextIndex,
        ghKeep: resolvedKeep.ghKeep
      }))

  const resolvedKeep = resolveKeepPair({ keep, ghKeep, r2Keep })

  // 熔断器 3 (I-4): 严禁定时/自动 CI 传入 orphanMinAgeHours = 0
  if (isScheduledRun && orphanMinAgeHours === 0) {
    throw new InvalidPruneArgError(
      'ERR_FORBIDDEN_ZERO_ORPHAN_AGE_IN_SCHEDULE: 定时任务严禁设置 --orphan-min-age-hours=0'
    )
  }

  const effectiveApply = Boolean(apply && enforceEnabled)
  const summary = {
    keep: resolvedKeep.ghKeep,
    ghKeep: resolvedKeep.ghKeep,
    r2Keep: resolvedKeep.r2Keep,
    dryRun: !effectiveApply,
    enforceEnabled: Boolean(enforceEnabled),
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: '',
    durationMs: 0,
    orphanMinAgeHours,
    prunedVersions: [],
    quarantinedResources: [],
    retainedCount: 0,
    ghRetainedCount: 0,
    r2RetainedCount: 0,
    clientPinnedCount: 0,
    deletedGhAssets: 0,
    deletedR2Objects: 0,
    deletedOrphans: 0,
    skippedRecentOrphans: 0,
    anchorDrift: [],
    probeBudgetExceeded: false,
    circuitBreakerTripped: null,
    orphanedAfterIndex: { gh: [], r2: [] },
    r2Sha256MetaMissing: 0,
    r2Skipped: null,
    postCheckFailed: false,
    reclaimedBytes: 0,
    reclaimedBytesActual: 0,
    errors: []
  }

  let exitCode = 0
  let finalPlan = null
  let phaseASucceeded = false
  let quarantinedIds = new Set()

  const attempts = effectiveApply ? Math.max(1, maxCasRetries) : 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const expectedBlobSha = fetchBlobShaFn()
    const index = readIndexFn()
    const releaseChan = readChannelFn()
    const clientPinned = readClientPinnedFn()

    // 熔断器 1 (I-4): 最小资源基线门禁（防 index.json 损坏/截断导致全桶清空）
    const resourceCount = Object.keys((index && index.resources) || {}).length
    if (minResourceBaseline > 0 && resourceCount < minResourceBaseline) {
      const msg = `[CIRCUIT_BREAKER_MIN_BASELINE] index.json 资源数 (${resourceCount}) 低于最小安全基线 (${minResourceBaseline})，Fail-Closed 零删除中止`
      summary.circuitBreakerTripped = 'MIN_RESOURCE_BASELINE'
      summary.errors.push(msg)
      exitCode = 1
      break
    }

    // 熔断器 1.5 (I-4): release 分支 apply 模式下严禁缺失或为空的 channels/client-pinned.json（Fail-Closed，防在途客户端资产被误删）
    if (isReleaseBranch && effectiveApply) {
      const pinnedCount = extractClientPinnedAssets(clientPinned).size
      if (!clientPinned || pinnedCount === 0) {
        const msg =
          '[CIRCUIT_BREAKER_CLIENT_PINNED_MISSING] release 分支 --apply 模式缺少有效的 channels/client-pinned.json（或资产列表为空），Fail-Closed 零删除中止'
        summary.circuitBreakerTripped = 'CLIENT_PINNED_MISSING'
        summary.errors.push(msg)
        exitCode = 1
        break
      }
    }

    const { failures: collectFailures } = collectIntegrityTargets(index, releaseChan, {
      isReleaseBranch
    })
    const ghAssets = ghClient.listAssets(repo, tag)
    const ghMap = new Map(ghAssets.map(a => [a.name, a]))

    const r2Ready = Boolean(r2Client && r2Client.isConfigured && r2Client.isConfigured())
    let r2Objects = []
    let r2ObjectsKnown = false
    if (r2Ready && typeof r2Client.listObjects === 'function') {
      r2Objects = await r2Client.listObjects('firefly-resources/')
      r2ObjectsKnown = true
    }

    let plan = planRetentionAndOrphans({
      index,
      releaseChan,
      clientPinned,
      ghKeep: resolvedKeep.ghKeep,
      r2Keep: resolvedKeep.r2Keep,
      onlyResource,
      pruneOrphans,
      orphanMinAgeHours,
      ghAssets,
      r2Objects,
      r2ObjectsKnown,
      nowMs: nowFn()
    })

    summary.anchorDrift = plan.anchorDrift
    if (plan.anchorDrift.length > 0) {
      summary.errors.push(...plan.anchorDrift.map(d => `[ANCHOR_DRIFT] ${d}`))
      exitCode = 1
      break
    }
    if (collectFailures.length > 0) {
      summary.errors.push(...collectFailures)
      exitCode = 1
      break
    }

    // Step 1: 双端拆分按资源隔离直检 (I-1 + I-3)
    const ghVerify = await verifyItemsPerResource(plan.ghRetainedItems, {
      ghMap,
      r2HeadMetaFn: undefined,
      budgetMs,
      nowFn
    })
    const r2Verify = await verifyItemsPerResource(plan.r2RetainedItems, {
      ghMap,
      r2HeadMetaFn: r2Ready
        ? name => r2Client.headObjectMeta(name, 'firefly-resources')
        : undefined,
      budgetMs,
      nowFn
    })

    summary.r2Sha256MetaMissing = r2Verify.r2Sha256MetaMissing
    summary.probeBudgetExceeded = ghVerify.probeBudgetExceeded || r2Verify.probeBudgetExceeded
    if (summary.probeBudgetExceeded) {
      for (const errs of ghVerify.failuresByRes.values()) summary.errors.push(...errs)
      for (const errs of r2Verify.failuresByRes.values()) summary.errors.push(...errs)
      exitCode = 1
      break
    }

    // 汇总单资源异常并隔离
    const mergedResErrors = new Map()
    for (const [id, errs] of ghVerify.failuresByRes.entries()) {
      mergedResErrors.set(id, [...(mergedResErrors.get(id) || []), ...errs])
    }
    for (const [id, errs] of r2Verify.failuresByRes.entries()) {
      mergedResErrors.set(id, [...(mergedResErrors.get(id) || []), ...errs])
    }

    quarantinedIds = new Set(mergedResErrors.keys())
    summary.quarantinedResources = [...mergedResErrors.entries()].map(([resourceId, errors]) => ({
      resourceId,
      errors: [...new Set(errors)]
    }))

    if (quarantinedIds.size > 0) {
      // 重新规划：通过 Quarantine Pinning (I-3) 强制钉死被隔离资源的全部文件名，防止孤儿 GC 误杀
      plan = planRetentionAndOrphans({
        index,
        releaseChan,
        clientPinned,
        ghKeep: resolvedKeep.ghKeep,
        r2Keep: resolvedKeep.r2Keep,
        onlyResource,
        quarantinedIds,
        pruneOrphans,
        orphanMinAgeHours,
        ghAssets,
        r2Objects,
        r2ObjectsKnown,
        nowMs: nowFn()
      })
    }

    finalPlan = plan
    summary.prunedVersions = plan.prunedVersions
    summary.retainedCount = plan.ghRetainedItems.length
    summary.ghRetainedCount = plan.ghRetainedItems.length
    summary.r2RetainedCount = plan.r2RetainedItems.length
    summary.clientPinnedCount = plan.clientPinnedCount
    summary.skippedRecentOrphans = plan.skippedRecentOrphans

    const ghToDeletePreview = [...new Set([...plan.ghVersionDeleteNames, ...plan.ghOrphanNames])]
    const r2ToDeletePreview = [...new Set([...plan.r2VersionDeleteNames, ...plan.r2OrphanNames])]

    // 若全部资源都被隔离且无任何可安全清理的孤儿，视为失败退出 1
    const allIdsCount = Object.keys(index.resources || {}).length
    if (
      quarantinedIds.size > 0 &&
      quarantinedIds.size >= allIdsCount &&
      ghToDeletePreview.length === 0 &&
      r2ToDeletePreview.length === 0
    ) {
      for (const q of summary.quarantinedResources) summary.errors.push(...q.errors)
      exitCode = 1
      break
    }

    // 熔断器 2 (I-4): R2 与 GH 双平面独立删除数量 / 比例上限熔断校验（禁止跨平面掩盖）
    const r2DeleteCount = r2ToDeletePreview.length
    const r2TotalCount = r2Objects.length
    const r2DeleteRatio = r2TotalCount > 0 ? r2DeleteCount / r2TotalCount : 0
    const r2CountExceeded = maxDeleteCount > 0 && r2DeleteCount > maxDeleteCount
    const r2RatioExceeded =
      r2TotalCount > 0 && maxDeleteRatio > 0 && r2DeleteRatio > maxDeleteRatio && r2DeleteCount > 5

    const ghDeleteCount = ghToDeletePreview.length
    const ghTotalCount = ghAssets.length
    const ghDeleteRatio = ghTotalCount > 0 ? ghDeleteCount / ghTotalCount : 0
    const ghCountExceeded = maxDeleteCount > 0 && ghDeleteCount > maxDeleteCount
    const ghRatioExceeded =
      ghTotalCount > 0 && maxDeleteRatio > 0 && ghDeleteRatio > maxDeleteRatio && ghDeleteCount > 5

    const r2NeedsAuth = r2CountExceeded || r2RatioExceeded
    const ghNeedsAuth = ghCountExceeded || ghRatioExceeded
    const r2Authorized =
      !r2NeedsAuth ||
      (Boolean(allowMassDelete) &&
        Number.isInteger(expectedDeleteCount) &&
        Math.abs(r2DeleteCount - expectedDeleteCount) <= 5)
    const ghAuthorized =
      !ghNeedsAuth ||
      (Boolean(allowMassDelete) &&
        Number.isInteger(expectedGhDeleteCount) &&
        Math.abs(ghDeleteCount - expectedGhDeleteCount) <= 5)

    if (!r2Authorized || !ghAuthorized) {
      summary.circuitBreakerTripped = 'MASS_DELETE_LIMIT'
      summary.errors.push(
        `[CIRCUIT_BREAKER_MASS_DELETE] 待删对象超出熔断上限: R2=${r2DeleteCount}/${r2TotalCount} (${(r2DeleteRatio * 100).toFixed(1)}%), GH=${ghDeleteCount}/${ghTotalCount} (${(ghDeleteRatio * 100).toFixed(1)}%) (maxCount=${maxDeleteCount}, maxRatio=${maxDeleteRatio})，需人工显式传 --allow-mass-delete --expected-delete-count=${r2DeleteCount}${ghNeedsAuth ? ` --expected-gh-delete-count=${ghDeleteCount}` : ''}`
      )
      exitCode = 1
      break
    }

    if (!effectiveApply) {
      summary.reclaimedBytes = plan.plannedBytes
      summary.reclaimedBytesActual = 0
      exitCode = quarantinedIds.size > 0 ? 3 : 0
      break
    }

    // Phase A: 仅当有 GH 版本淘汰时执行 index.json CAS 推送
    if (plan.dropVersionsByRes.size > 0) {
      const nextIndex = JSON.parse(JSON.stringify(index))
      for (const [id, vers] of plan.dropVersionsByRes.entries()) {
        indexLib.removeVersions(nextIndex, id, vers)
      }
      try {
        await pushIndexCasFn({ expectedBlobSha, nextIndex })
        phaseASucceeded = true
        break
      } catch (err) {
        if (err instanceof CasConflictError || err.code === 'GIT_PUSH_CONFLICT') {
          if (attempt < attempts) {
            await sleepFn(Math.pow(2, attempt - 1) * 1000)
            continue
          }
          summary.errors.push(`GIT_PUSH_CONFLICT: ${err.message}`)
          exitCode = 1
          break
        }
        summary.errors.push(err.message)
        exitCode = 1
        break
      }
    } else {
      phaseASucceeded = true
      break
    }
  }

  // Phase B: 仅当生效且 Phase A 成功时执行物理删除
  if (effectiveApply && exitCode === 0 && phaseASucceeded && finalPlan) {
    const ghToDelete = [...new Set([...finalPlan.ghVersionDeleteNames, ...finalPlan.ghOrphanNames])]
    const r2ToDelete = [...new Set([...finalPlan.r2VersionDeleteNames, ...finalPlan.r2OrphanNames])]

    if (ghToDelete.length > 0) {
      try {
        const ghDel = await ghClient.deleteAssets(repo, tag, ghToDelete, {
          concurrency: ghDeleteConcurrency
        })
        summary.deletedGhAssets = ghDel && ghDel.deleted ? ghDel.deleted.length : ghToDelete.length
      } catch (err) {
        summary.errors.push(err.message)
        const deletedSet = new Set(err.deleted || [])
        const skippedSet = new Set(err.skipped404 || [])
        summary.deletedGhAssets = deletedSet.size
        summary.orphanedAfterIndex.gh = ghToDelete.filter(
          n => !deletedSet.has(n) && !skippedSet.has(n)
        )
        exitCode = 1
      }
    }

    const r2Ready = Boolean(r2Client && r2Client.isConfigured && r2Client.isConfigured())
    if (r2ToDelete.length > 0) {
      if (!r2Ready) {
        summary.r2Skipped = 'no-credentials'
      } else {
        try {
          const r2Del = await r2Client.deleteAssets(r2ToDelete, 'firefly-resources')
          summary.deletedR2Objects =
            r2Del && r2Del.deleted ? r2Del.deleted.length : r2ToDelete.length
        } catch (err) {
          summary.errors.push(err.message)
          const deletedSet = new Set(err.deletedSoFar || [])
          summary.deletedR2Objects = deletedSet.size
          summary.orphanedAfterIndex.r2 = r2ToDelete.filter(n => !deletedSet.has(n))
          exitCode = 1
        }
      }
    }

    summary.deletedOrphans = new Set([...finalPlan.ghOrphanNames, ...finalPlan.r2OrphanNames]).size

    // Step 3: 同 Job 裁剪后双端独立复检（仅复检健康留存集，消除 r2Keep=1 误报）
    if (exitCode === 0) {
      const ghAfter = ghClient.listAssets(repo, tag)
      const ghAfterMap = new Map(ghAfter.map(a => [a.name, a]))
      const healthyGhItems = finalPlan.ghRetainedItems.filter(it => !quarantinedIds.has(it.id))
      const healthyR2Items = finalPlan.r2RetainedItems.filter(it => !quarantinedIds.has(it.id))

      const postCheckGh = await verifyTargetsAgainstOrigins(healthyGhItems, {
        ghMap: ghAfterMap,
        r2HeadMetaFn: undefined,
        budgetMs,
        nowFn
      })
      const postCheckR2 = await verifyTargetsAgainstOrigins(healthyR2Items, {
        ghMap: ghAfterMap,
        r2HeadMetaFn: r2Ready
          ? name => r2Client.headObjectMeta(name, 'firefly-resources')
          : undefined,
        budgetMs,
        nowFn
      })

      const postFailures = [...postCheckGh.failures, ...postCheckR2.failures]
      if (postFailures.length > 0) {
        summary.postCheckFailed = true
        summary.errors.push(...postFailures)
        exitCode = 1
      } else {
        summary.reclaimedBytes = finalPlan.plannedBytes
        summary.reclaimedBytesActual = finalPlan.plannedBytes
        exitCode = quarantinedIds.size > 0 ? 3 : 0
      }
    }
  }

  const finishedAtMs = nowFn()
  summary.finishedAt = new Date(finishedAtMs).toISOString()
  summary.durationMs = Math.max(0, finishedAtMs - startedAtMs)
  return { exitCode, summary }
}

module.exports = {
  DEFAULT_RESOURCE_GH_KEEP,
  DEFAULT_RESOURCE_R2_KEEP,
  MIN_RESOURCE_BASELINE_COUNT,
  DEFAULT_MAX_DELETE_RATIO,
  DEFAULT_MAX_DELETE_COUNT,
  InvalidPruneArgError,
  CasConflictError,
  assertValidKeep,
  resolveKeepPair,
  checkAnchorIntegrity,
  extractClientPinnedAssets,
  planRetentionAndOrphans,
  executePruneSaga
}
