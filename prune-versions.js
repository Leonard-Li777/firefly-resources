'use strict'

/**
 * 统一资源双层非对称自动留存与孤儿回收 CLI
 * （遵循 r2-free-tier-10gb-slim-retention-spec v2.0）
 *
 * 用法：
 *   node prune-versions.js [--gh-keep 2] [--r2-keep 1] [--keep N] [--apply | --dry-run]
 *                          [--gh-delete-concurrency 5]
 *                          [--prune-orphans] [--orphan-min-age-hours 24]
 *                          [--max-delete-ratio 0.5] [--max-delete-count 50]
 *                          [--allow-mass-delete --expected-delete-count N]
 *                          [--min-resource-baseline 8] [--max-cas-retries 3]
 *                          [--resource id] [--json]
 */

const path = require('path')
const {
  executePruneSaga,
  InvalidPruneArgError,
  MIN_RESOURCE_BASELINE_COUNT,
  DEFAULT_MAX_DELETE_RATIO,
  DEFAULT_MAX_DELETE_COUNT
} = require('./lib/prune')
const { DEFAULT_GH_DELETE_CONCURRENCY, MAX_GH_DELETE_CONCURRENCY } = require('./lib/gh')

function parseOption(argv, name) {
  const eq = argv.find(a => a.startsWith(`--${name}=`))
  if (eq) return eq.slice(`--${name}=`.length)
  const idx = argv.indexOf(`--${name}`)
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1]
  return null
}

async function main() {
  const argv = process.argv.slice(2)
  const dryRunFlag = argv.includes('--dry-run')
  const apply = argv.includes('--apply') && !dryRunFlag
  const pruneOrphans = argv.includes('--prune-orphans')
  const allowMassDelete = argv.includes('--allow-mass-delete')
  const asJson = argv.includes('--json')

  const ghDeleteConcurrencyRaw = parseOption(argv, 'gh-delete-concurrency')
  const ghDeleteConcurrency =
    ghDeleteConcurrencyRaw === null ? DEFAULT_GH_DELETE_CONCURRENCY : Number(ghDeleteConcurrencyRaw)
  if (
    !Number.isInteger(ghDeleteConcurrency) ||
    ghDeleteConcurrency < 1 ||
    ghDeleteConcurrency > MAX_GH_DELETE_CONCURRENCY
  ) {
    throw new InvalidPruneArgError(
      `ERR_INVALID_GH_DELETE_CONCURRENCY: --gh-delete-concurrency 须为 1~${MAX_GH_DELETE_CONCURRENCY} 的整数，实际=${ghDeleteConcurrencyRaw}`
    )
  }

  const keepRaw = parseOption(argv, 'keep')
  const ghKeepRaw = parseOption(argv, 'gh-keep')
  const r2KeepRaw = parseOption(argv, 'r2-keep')
  const keep = keepRaw === null ? undefined : Number(keepRaw)
  const ghKeep = ghKeepRaw === null ? undefined : Number(ghKeepRaw)
  const r2Keep = r2KeepRaw === null ? undefined : Number(r2KeepRaw)

  const onlyResource = parseOption(argv, 'resource')
  const orphanHoursRaw = parseOption(argv, 'orphan-min-age-hours')
  const orphanMinAgeHours = orphanHoursRaw === null ? 24 : Number(orphanHoursRaw)
  const casRetriesRaw = parseOption(argv, 'max-cas-retries')
  const maxCasRetries = casRetriesRaw === null ? 3 : Number(casRetriesRaw)
  const maxDeleteRatioRaw = parseOption(argv, 'max-delete-ratio')
  const maxDeleteRatio =
    maxDeleteRatioRaw === null ? DEFAULT_MAX_DELETE_RATIO : Number(maxDeleteRatioRaw)
  const maxDeleteCountRaw = parseOption(argv, 'max-delete-count')
  const maxDeleteCount =
    maxDeleteCountRaw === null ? DEFAULT_MAX_DELETE_COUNT : Number(maxDeleteCountRaw)
  const expectedDeleteCountRaw = parseOption(argv, 'expected-delete-count')
  const expectedDeleteCount =
    expectedDeleteCountRaw === null ? null : Number(expectedDeleteCountRaw)
  const expectedGhDeleteCountRaw = parseOption(argv, 'expected-gh-delete-count')
  const expectedGhDeleteCount =
    expectedGhDeleteCountRaw === null ? null : Number(expectedGhDeleteCountRaw)
  const minBaselineRaw = parseOption(argv, 'min-resource-baseline')
  const minResourceBaseline =
    minBaselineRaw === null ? MIN_RESOURCE_BASELINE_COUNT : Number(minBaselineRaw)

  // 环境变量总闸：在 CI 中默认由 workflow 传入 AB_RETENTION_ENFORCE；本地运维 CLI 未设置时默认 true
  const enforceEnv = process.env.AB_RETENTION_ENFORCE
  const enforceEnabled = enforceEnv === undefined ? true : enforceEnv === 'true'
  const isReleaseBranch = process.env.GITHUB_REF_NAME
    ? process.env.GITHUB_REF_NAME === 'release'
    : true
  const isScheduledRun = process.env.GITHUB_EVENT_NAME === 'schedule'

  const { exitCode, summary } = await executePruneSaga({
    repoDir: __dirname,
    indexPath: path.resolve(__dirname, 'index.json'),
    channelPath: path.resolve(__dirname, 'channels', 'release.json'),
    clientPinnedPath: path.resolve(__dirname, 'channels', 'client-pinned.json'),
    repo: 'Leonard-Li777/firefly-resources',
    tag: 'resources',
    keep,
    ghKeep,
    r2Keep,
    onlyResource,
    apply,
    enforceEnabled,
    pruneOrphans,
    orphanMinAgeHours,
    minResourceBaseline,
    maxDeleteRatio,
    maxDeleteCount,
    allowMassDelete,
    expectedDeleteCount,
    expectedGhDeleteCount,
    isScheduledRun,
    maxCasRetries,
    ghDeleteConcurrency,
    isReleaseBranch
  })

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log(
      `[prune] dryRun=${summary.dryRun} ghKeep=${summary.ghKeep} r2Keep=${summary.r2Keep} ` +
        `ghRetained=${summary.ghRetainedCount} r2Retained=${summary.r2RetainedCount} ` +
        `clientPinned=${summary.clientPinnedCount} ` +
        `prunedVersions=${summary.prunedVersions.length} quarantined=${summary.quarantinedResources.length} ` +
        `deletedGh=${summary.deletedGhAssets} deletedR2=${summary.deletedR2Objects} ` +
        `deletedOrphans=${summary.deletedOrphans} skippedRecentOrphans=${summary.skippedRecentOrphans} ` +
        `errors=${summary.errors.length}`
    )
    if (summary.errors.length > 0) {
      for (const e of summary.errors) console.error('  -', e)
    }
  }

  process.exit(exitCode)
}

if (require.main === module) {
  main().catch(err => {
    const code = err instanceof InvalidPruneArgError ? err.exitCode : 1
    console.error(`[prune] 失败：${err.message}`)
    process.exit(code)
  })
}

module.exports = { main }
