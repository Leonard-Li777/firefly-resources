'use strict'

const fs = require('fs')
const { execFileSync } = require('child_process')
const indexLib = require('./index')
const { isProtectedAsset } = require('./constants')
const { collectIntegrityTargets, verifyTargetsAgainstOrigins } = require('./integrity')
const defaultGh = require('./gh')
const defaultR2 = require('./r2')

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
 * 强校验裁剪窗口参数（CLI 与自动化路径强约束 2 <= keep <= 5）
 * @param {unknown} keep
 */
function assertValidKeep(keep) {
  if (!Number.isInteger(keep) || keep < 2 || keep > 5) {
    throw new InvalidPruneArgError(
      `ERR_INVALID_KEEP: keep 必须为 2..5 的整数，收到 ${JSON.stringify(keep)}`
    )
  }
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
 * 串行快照计算留存集、A/B 淘汰集与带冷却期的孤儿集
 */
function planRetentionAndOrphans({
  index,
  releaseChan,
  keep = 2,
  onlyResource = null,
  pruneOrphans = false,
  orphanMinAgeHours = 24,
  ghAssets = [],
  r2Objects = [],
  nowMs = Date.now()
}) {
  assertValidKeep(keep)
  const anchorDrift = checkAnchorIntegrity(index, releaseChan)
  const resources = (index && index.resources) || {}
  const allIds = Object.keys(resources)
  const targetIds = onlyResource ? [onlyResource] : allIds

  for (const id of targetIds) {
    if (!resources[id]) {
      throw new InvalidPruneArgError(`ERR_UNKNOWN_RESOURCE: 资源不存在 ${id}`)
    }
  }

  // 收集 channels/release.json 双槽位保护版本
  const channelProtectedByRes = new Map()
  for (const slot of ['current', 'previous']) {
    const slotRes = releaseChan && releaseChan[slot] && releaseChan[slot].resources
    if (!slotRes) continue
    for (const [id, entry] of Object.entries(slotRes)) {
      if (!channelProtectedByRes.has(id)) channelProtectedByRes.set(id, new Set())
      if (entry && entry.version) channelProtectedByRes.get(id).add(entry.version)
    }
  }

  const dropVersionsByRes = new Map()
  const retainedItems = new Map() // name -> { id, ver, plat, name, sha256, size }
  const retainedNames = new Set()
  const dropCandidateNames = new Set()
  const prunedVersions = []
  let plannedVersionBytes = 0

  for (const id of allIds) {
    const res = resources[id]
    const allVers = Object.keys(res.versions || {})
    const sortedAsc = indexLib.sortVersions(allVers)
    const latestVer = indexLib.resolveLatestVersion(index, id)
    const protectedSet = new Set(channelProtectedByRes.get(id) || [])
    if (latestVer) protectedSet.add(latestVer)

    const shouldPruneThisRes = targetIds.includes(id)
    const keepSet = new Set(protectedSet)
    for (let i = sortedAsc.length - 1; i >= 0 && keepSet.size < keep; i--) {
      keepSet.add(sortedAsc[i])
    }

    const dropVers = shouldPruneThisRes ? sortedAsc.filter(v => !keepSet.has(v)) : []
    const keepVers = allVers.filter(v => !dropVers.includes(v))

    for (const v of keepVers) {
      for (const [plat, info] of Object.entries(res.versions[v] || {})) {
        if (!info || !info.name) continue
        retainedNames.add(info.name)
        if (!retainedItems.has(info.name)) {
          retainedItems.set(info.name, {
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

    if (dropVers.length > 0) {
      dropVersionsByRes.set(id, dropVers)
      prunedVersions.push({ resourceId: id, versions: dropVers })
      for (const v of dropVers) {
        for (const info of Object.values(res.versions[v] || {})) {
          if (info && info.name) {
            dropCandidateNames.add(info.name)
            plannedVersionBytes += Number(info.size || 0)
          }
        }
      }
    }
  }

  // 全局引用计数差集：剔除被任何留存版本复用的共享名及受保护白名单
  const versionDeleteNames = [...dropCandidateNames].filter(
    name => !retainedNames.has(name) && !isProtectedAsset(name)
  )
  const versionDeleteSet = new Set(versionDeleteNames)

  const ghOrphanNames = []
  const r2OrphanNames = []
  let skippedRecentOrphans = 0
  let plannedOrphanBytes = 0
  const cutoffMs = nowMs - orphanMinAgeHours * 3600 * 1000

  if (pruneOrphans) {
    for (const a of ghAssets) {
      if (!a || !a.name) continue
      if (retainedNames.has(a.name) || versionDeleteSet.has(a.name) || isProtectedAsset(a.name))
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
      if (retainedNames.has(name) || versionDeleteSet.has(name) || isProtectedAsset(name)) continue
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
    anchorDrift,
    dropVersionsByRes,
    prunedVersions,
    retainedNames,
    retainedItems: [...retainedItems.values()],
    versionDeleteNames,
    ghOrphanNames,
    r2OrphanNames,
    skippedRecentOrphans,
    plannedBytes: plannedVersionBytes + plannedOrphanBytes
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

function defaultGitPushIndexCas({ repoDir, indexPath, expectedBlobSha, nextIndex }) {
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
    ['-C', repoDir, 'commit', '-m', 'chore(retention): prune C+ versions from index.json (keep=2)'],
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
 * 执行完整两阶段 A/B 自动留存 Saga
 */
async function executePruneSaga({
  repoDir,
  indexPath,
  channelPath,
  repo = 'Leonard-Li777/firefly-resources',
  tag = 'resources',
  keep = 2,
  onlyResource = null,
  apply = false,
  enforceEnabled = true,
  pruneOrphans = false,
  orphanMinAgeHours = 24,
  maxCasRetries = 3,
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
  const fetchBlobShaFn =
    deps.fetchBlobShaFn ||
    (() => (repoDir && apply && enforceEnabled ? defaultGitFetchAndBlobSha(repoDir) : ''))
  const pushIndexCasFn =
    deps.pushIndexCasFn ||
    (({ expectedBlobSha, nextIndex }) =>
      defaultGitPushIndexCas({ repoDir, indexPath, expectedBlobSha, nextIndex }))

  assertValidKeep(keep)

  const effectiveApply = Boolean(apply && enforceEnabled)
  const summary = {
    keep,
    dryRun: !effectiveApply,
    enforceEnabled: Boolean(enforceEnabled),
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: '',
    durationMs: 0,
    orphanMinAgeHours,
    prunedVersions: [],
    retainedCount: 0,
    deletedGhAssets: 0,
    deletedR2Objects: 0,
    deletedOrphans: 0,
    skippedRecentOrphans: 0,
    anchorDrift: [],
    probeBudgetExceeded: false,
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

  const attempts = effectiveApply ? Math.max(1, maxCasRetries) : 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const expectedBlobSha = fetchBlobShaFn()
    const index = readIndexFn()
    const releaseChan = readChannelFn()

    const { failures: collectFailures } = collectIntegrityTargets(index, releaseChan, {
      isReleaseBranch
    })
    const ghAssets = ghClient.listAssets(repo, tag)
    const ghMap = new Map(ghAssets.map(a => [a.name, a]))

    const r2Ready = Boolean(r2Client && r2Client.isConfigured && r2Client.isConfigured())
    let r2Objects = []
    if (pruneOrphans && r2Ready) {
      r2Objects = await r2Client.listObjects('firefly-resources/')
    }

    const plan = planRetentionAndOrphans({
      index,
      releaseChan,
      keep,
      onlyResource,
      pruneOrphans,
      orphanMinAgeHours,
      ghAssets,
      r2Objects,
      nowMs: nowFn()
    })
    finalPlan = plan
    summary.prunedVersions = plan.prunedVersions
    summary.retainedCount = plan.retainedItems.length
    summary.skippedRecentOrphans = plan.skippedRecentOrphans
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

    // Step 1: 源站直检全部留存资产 (A + B 全平台)
    const verifyRes = await verifyTargetsAgainstOrigins(plan.retainedItems, {
      ghMap,
      r2HeadMetaFn: r2Ready
        ? name => r2Client.headObjectMeta(name, 'firefly-resources')
        : undefined,
      budgetMs,
      nowFn
    })
    summary.r2Sha256MetaMissing = verifyRes.r2Sha256MetaMissing
    summary.probeBudgetExceeded = verifyRes.probeBudgetExceeded
    if (verifyRes.failures.length > 0) {
      summary.errors.push(...verifyRes.failures)
      exitCode = 1
      break
    }

    if (!effectiveApply) {
      summary.reclaimedBytes = plan.plannedBytes
      summary.reclaimedBytesActual = 0
      exitCode = 0
      break
    }

    // Phase A: 仅当有版本淘汰时执行 index.json CAS 推送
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
    const ghToDelete = [...new Set([...finalPlan.versionDeleteNames, ...finalPlan.ghOrphanNames])]
    const r2ToDelete = [...new Set([...finalPlan.versionDeleteNames, ...finalPlan.r2OrphanNames])]

    if (ghToDelete.length > 0) {
      try {
        const ghDel = ghClient.deleteAssets(repo, tag, ghToDelete)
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

    // Step 3: 同 Job 裁剪后复检
    if (exitCode === 0) {
      const ghAfter = ghClient.listAssets(repo, tag)
      const ghAfterMap = new Map(ghAfter.map(a => [a.name, a]))
      const postCheck = await verifyTargetsAgainstOrigins(finalPlan.retainedItems, {
        ghMap: ghAfterMap,
        r2HeadMetaFn: r2Ready
          ? name => r2Client.headObjectMeta(name, 'firefly-resources')
          : undefined,
        budgetMs,
        nowFn
      })
      if (postCheck.failures.length > 0) {
        summary.postCheckFailed = true
        summary.errors.push(...postCheck.failures)
        exitCode = 1
      } else {
        summary.reclaimedBytes = finalPlan.plannedBytes
        summary.reclaimedBytesActual = finalPlan.plannedBytes
      }
    }
  }

  const finishedAtMs = nowFn()
  summary.finishedAt = new Date(finishedAtMs).toISOString()
  summary.durationMs = Math.max(0, finishedAtMs - startedAtMs)
  return { exitCode, summary }
}

module.exports = {
  InvalidPruneArgError,
  CasConflictError,
  assertValidKeep,
  checkAnchorIntegrity,
  planRetentionAndOrphans,
  executePruneSaga
}
