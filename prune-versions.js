'use strict'

/**
 * 统一资源 A/B 自动留存与孤儿回收 CLI（遵循 resource-publish-retention-and-ab-rotation-spec v2.3）
 *
 * 用法：
 *   node prune-versions.js [--keep N] [--apply] [--prune-orphans] [--orphan-min-age-hours 24]
 *                          [--max-cas-retries 3] [--resource id] [--json]
 */

const path = require('path')
const { executePruneSaga, InvalidPruneArgError } = require('./lib/prune')

function parseOption(argv, name) {
  const eq = argv.find(a => a.startsWith(`--${name}=`))
  if (eq) return eq.slice(`--${name}=`.length)
  const idx = argv.indexOf(`--${name}`)
  if (idx !== -1 && idx + 1 < argv.length) return argv[idx + 1]
  return null
}

async function main() {
  const argv = process.argv.slice(2)
  const apply = argv.includes('--apply')
  const pruneOrphans = argv.includes('--prune-orphans')
  const asJson = argv.includes('--json')
  const keepRaw = parseOption(argv, 'keep')
  const keep = keepRaw === null ? 2 : Number(keepRaw)
  const onlyResource = parseOption(argv, 'resource')
  const orphanHoursRaw = parseOption(argv, 'orphan-min-age-hours')
  const orphanMinAgeHours = orphanHoursRaw === null ? 24 : Number(orphanHoursRaw)
  const casRetriesRaw = parseOption(argv, 'max-cas-retries')
  const maxCasRetries = casRetriesRaw === null ? 3 : Number(casRetriesRaw)

  // 环境变量总闸：在 CI 中默认由 workflow 传入 AB_RETENTION_ENFORCE；本地运维 CLI 未设置时默认 true
  const enforceEnv = process.env.AB_RETENTION_ENFORCE
  const enforceEnabled = enforceEnv === undefined ? true : enforceEnv === 'true'
  const isReleaseBranch = process.env.GITHUB_REF_NAME
    ? process.env.GITHUB_REF_NAME === 'release'
    : true

  const { exitCode, summary } = await executePruneSaga({
    repoDir: __dirname,
    indexPath: path.resolve(__dirname, 'index.json'),
    channelPath: path.resolve(__dirname, 'channels', 'release.json'),
    repo: 'Leonard-Li777/firefly-resources',
    tag: 'resources',
    keep,
    onlyResource,
    apply,
    enforceEnabled,
    pruneOrphans,
    orphanMinAgeHours,
    maxCasRetries,
    isReleaseBranch
  })

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log(
      `[prune] dryRun=${summary.dryRun} keep=${summary.keep} retained=${summary.retainedCount} ` +
        `prunedVersions=${summary.prunedVersions.length} deletedGh=${summary.deletedGhAssets} ` +
        `deletedR2=${summary.deletedR2Objects} deletedOrphans=${summary.deletedOrphans} ` +
        `skippedRecentOrphans=${summary.skippedRecentOrphans} errors=${summary.errors.length}`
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
