'use strict'

const { resolveLatestVersion } = require('./index')

/**
 * 采集 index.json (latest) 与 channels/release.json (current + previous) 合并目标，
 * 并按 (resourceId, platform, name) 三元组断言跨源 sha256 / size 严格一致。
 *
 * @param {object} index index.json 对象
 * @param {object|null} releaseChan channels/release.json 对象（不存在时为 null）
 * @param {{ isReleaseBranch?: boolean, includeAllIndexVersions?: boolean }} [opts]
 * @returns {{ targets: Map<string, object>, failures: string[], warnings: string[] }}
 */
function collectIntegrityTargets(index, releaseChan, opts = {}) {
  const isReleaseBranch = Boolean(opts.isReleaseBranch)
  const failures = []
  const warnings = []
  const targets = new Map() // key = assetName -> { id, ver, plat, name, size, sha256, sources }
  const r2Targets = new Map() // 仅 index.json latest 活跃资产（r2Keep=1 靶点，避免与 prune-ab-retention 删灌拉锯）
  const tripleMap = new Map() // key = `${id}\0${plat}\0${name}` -> { sha256, size, source }

  function recordEntry({ id, ver, plat, info, source, includeInR2 = false }) {
    if (!info || !info.name) return
    const sha256 = String(info.sha256 || '').toLowerCase()
    const size = typeof info.size === 'number' ? info.size : Number(info.size)
    const tripleKey = `${id}\0${plat}\0${info.name}`
    const prev = tripleMap.get(tripleKey)
    if (prev) {
      if ((prev.sha256 && sha256 && prev.sha256 !== sha256) || prev.size !== size) {
        failures.push(
          `[CROSS_SOURCE_DRIFT] (${id}, ${plat}, ${info.name}): ${prev.source} (size=${prev.size}, sha256=${prev.sha256}) != ${source} (size=${size}, sha256=${sha256})`
        )
      }
    } else {
      tripleMap.set(tripleKey, { sha256, size, source })
    }

    if (!targets.has(info.name)) {
      targets.set(info.name, {
        id,
        ver,
        plat,
        name: info.name,
        size,
        sha256,
        sources: [source]
      })
    } else {
      const existing = targets.get(info.name)
      existing.sources.push(source)
    }

    if (includeInR2 && !r2Targets.has(info.name)) {
      r2Targets.set(info.name, {
        id,
        ver,
        plat,
        name: info.name,
        size,
        sha256,
        sources: [source]
      })
    }
  }

  for (const [id, res] of Object.entries((index && index.resources) || {})) {
    const latestVer = resolveLatestVersion(index, id)
    if (!latestVer) continue
    const plats = (res.versions && res.versions[latestVer]) || {}
    for (const [plat, info] of Object.entries(plats)) {
      recordEntry({ id, ver: latestVer, plat, info, source: 'index.json', includeInR2: true })
    }
  }

  if (!releaseChan) {
    if (isReleaseBranch) {
      failures.push('[CHANNEL_MISSING] channels/release.json is required on release branch')
    } else {
      warnings.push(
        '[CHANNEL_MISSING] channels/release.json not found on non-release branch; skipping channel check'
      )
    }
  } else {
    if (
      !releaseChan.current ||
      typeof releaseChan.current !== 'object' ||
      !releaseChan.current.resources
    ) {
      failures.push('[CHANNEL_INVALID] channels/release.json exists but missing current.resources')
    } else {
      for (const [id, res] of Object.entries(releaseChan.current.resources)) {
        const plats = res.assets || res.platforms || {}
        for (const [plat, info] of Object.entries(plats)) {
          recordEntry({
            id,
            ver: res.version,
            plat,
            info,
            source: 'channels/release.json:current',
            includeInR2: true
          })
        }
      }
    }
    if (releaseChan.previous && releaseChan.previous.resources) {
      for (const [id, res] of Object.entries(releaseChan.previous.resources)) {
        const plats = res.assets || res.platforms || {}
        for (const [plat, info] of Object.entries(plats)) {
          recordEntry({
            id,
            ver: res.version,
            plat,
            info,
            source: 'channels/release.json:previous'
          })
        }
      }
    }
  }

  return { targets, ghTargets: targets, r2Targets, failures, warnings }
}

/**
 * 源站直检（GH Release size+digest & R2 headObjectMeta / CDN size + 可选流式 sha256 + 自动自愈），带 5min 总预算控制
 * @param {Iterable<object>} items
 * @param {{
 *   ghMap: Map<string, {size:number, sha256:string}>,
 *   r2HeadMetaFn?: Function,
 *   cdnHeadFn?: Function,
 *   cdnSha256Fn?: Function,
 *   healFn?: Function,
 *   maxSha256VerifyBytes?: number,
 *   budgetMs?: number,
 *   nowFn?: Function
 * }} deps
 */
async function verifyTargetsAgainstOrigins(items, deps) {
  const {
    ghMap,
    r2HeadMetaFn,
    cdnHeadFn,
    cdnSha256Fn,
    healFn,
    backfillMetaFn,
    maxSha256VerifyBytes = 250 * 1024 * 1024,
    budgetMs = 5 * 60 * 1000,
    nowFn = Date.now
  } = deps
  const startedAt = nowFn()
  const failures = []
  const healed = []
  const healCandidates = []
  let r2Sha256MetaMissing = 0
  let probeBudgetExceeded = false

  for (const item of items) {
    if (nowFn() - startedAt > budgetMs) {
      probeBudgetExceeded = true
      failures.push(
        `[PROBE_BUDGET_EXCEEDED] Verification exceeded ${budgetMs}ms budget before ${item.name}`
      )
      break
    }

    const gh = ghMap.get(item.name)
    let ghAuthoritative = false
    if (!gh) {
      failures.push(
        `[GH_404] ${item.id}@${item.ver}/${item.plat} -> ${item.name} missing in GitHub Release`
      )
    } else {
      let ghOk = true
      if (typeof item.size === 'number' && gh.size !== item.size) {
        ghOk = false
        failures.push(`[GH_SIZE_MISMATCH] ${item.name}: index=${item.size} != gh=${gh.size}`)
      }
      if (item.sha256 && gh.sha256 && gh.sha256 !== item.sha256) {
        ghOk = false
        failures.push(`[GH_SHA_MISMATCH] ${item.name}: index=${item.sha256} != gh=${gh.sha256}`)
      }
      ghAuthoritative = ghOk
    }

    let r2DriftReason = null
    if (r2HeadMetaFn) {
      try {
        const meta = await r2HeadMetaFn(item.name)
        if (!meta || !meta.exists) {
          r2DriftReason = `[R2_404] ${item.id}@${item.ver}/${item.plat} -> ${item.name} missing in R2 origin`
        } else if (typeof item.size === 'number' && meta.size !== item.size) {
          r2DriftReason = `[R2_SIZE_MISMATCH] ${item.name}: index=${item.size} != r2=${meta.size}`
        } else if (meta.sha256) {
          if (item.sha256 && meta.sha256 !== item.sha256) {
            r2DriftReason = `[R2_SHA_MISMATCH] ${item.name}: index=${item.sha256} != r2=${meta.sha256}`
          }
        } else {
          r2Sha256MetaMissing++
          const effectiveSize =
            typeof item.size === 'number'
              ? item.size
              : typeof meta.size === 'number'
                ? meta.size
                : null
          if (item.sha256 && effectiveSize !== null && effectiveSize > maxSha256VerifyBytes) {
            r2DriftReason = `[R2_META_SHA_MISSING] ${item.name}: size=${effectiveSize} exceeds ${maxSha256VerifyBytes}B stream verify limit and lacks x-amz-meta-sha256`
          } else if (
            cdnSha256Fn &&
            item.sha256 &&
            (effectiveSize === null || effectiveSize <= maxSha256VerifyBytes)
          ) {
            const actualSha = await cdnSha256Fn(item.name)
            if (actualSha && actualSha !== item.sha256) {
              r2DriftReason = `[R2_SHA_MISMATCH] ${item.name}: index=${item.sha256} != r2_stream=${actualSha}`
            } else if (
              actualSha &&
              actualSha === item.sha256 &&
              typeof backfillMetaFn === 'function'
            ) {
              try {
                await backfillMetaFn(item, actualSha)
              } catch (_) {
                // 元数据回填为加速优化，失败不阻断校验
              }
            }
          }
        }
      } catch (err) {
        failures.push(`[R2_HEAD_ERR] ${item.name}: ${err.message}`)
      }
    } else if (cdnHeadFn) {
      try {
        const cdn = await cdnHeadFn(item.name)
        if (cdn.status !== 200) {
          r2DriftReason = `[R2_CDN_${cdn.status}] ${item.id}@${item.ver}/${item.plat} -> ${cdn.url}`
        } else if (typeof item.size === 'number' && cdn.size !== null && cdn.size !== item.size) {
          r2DriftReason = `[R2_SIZE_MISMATCH] ${item.name}: index=${item.size} != cdn=${cdn.size}`
        } else if (
          cdnSha256Fn &&
          item.sha256 &&
          (typeof item.size !== 'number' || item.size <= maxSha256VerifyBytes)
        ) {
          const actualSha = await cdnSha256Fn(item.name)
          if (actualSha && actualSha !== item.sha256) {
            r2DriftReason = `[R2_SHA_MISMATCH] ${item.name}: index=${item.sha256} != cdn_stream=${actualSha}`
          }
        }
      } catch (err) {
        failures.push(`[R2_CDN_ERR] ${item.name}: ${err.message}`)
      }
    }

    if (r2DriftReason) {
      if (ghAuthoritative) {
        healCandidates.push({ item, reason: r2DriftReason })
        if (typeof healFn === 'function') {
          try {
            await healFn(item, r2DriftReason)
            healed.push({ name: item.name, reason: r2DriftReason })
          } catch (healErr) {
            failures.push(`${r2DriftReason} (auto-heal failed: ${healErr.message})`)
          }
        } else {
          failures.push(r2DriftReason)
        }
      } else {
        failures.push(r2DriftReason)
      }
    }
  }

  return { failures, healed, healCandidates, r2Sha256MetaMissing, probeBudgetExceeded }
}

module.exports = {
  collectIntegrityTargets,
  verifyTargetsAgainstOrigins
}
