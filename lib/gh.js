'use strict'

const { execSync } = require('child_process')
const path = require('path')

/**
 * 基于 gh CLI 的发布操作封装（发布脚本运行环境必须已安装并认证 gh）
 * 统一通过系统 gh 命令完成，避免引入 axios 等运行时依赖。
 */

const GITHUB_API = 'https://api.github.com'

class ReleaseNotFoundError extends Error {
  constructor(repo, tag) {
    super(`Release not found: ${repo}@${tag}`)
    this.name = 'ReleaseNotFoundError'
    this.repo = repo
    this.tag = tag
    this.statusCode = 404
  }
}

function gh(args, repo) {
  const full = [...args]
  if (repo && args[0] !== 'api') full.push('--repo', repo)
  try {
    return execSync(`gh ${full.map(capArg).join(' ')}`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim()
  } catch (e) {
    const detail = e.stderr ? e.stderr.toString().trim() : e.message
    const err = new Error(`gh ${full.join(' ')} 失败：${detail}`)
    err.stderr = detail
    if (/\b404\b|not found/i.test(detail)) err.statusCode = 404
    throw err
  }
}

function capArg(arg) {
  const s = String(arg)
  return /[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}

function ensureTag(repo, tag) {
  try {
    gh(['release', 'view', tag, '--json', 'tagName', '--jq', '.tagName'], repo)
    return
  } catch (e) {
    const notes = 'firefly-resources 容器发布位（恒定 tag，不承载版本语义）'
    gh(['release', 'create', tag, '--title', tag, '--notes', notes, '--latest=false'], repo)
  }
}

/**
 * 列出容器 tag 下全部资产元数据（name/size/sha256/updatedAt）
 * @param {string} repo
 * @param {string} tag
 * @param {{ execGh?: Function }} [deps]
 * @returns {Array<{ name: string, size: number, sha256: string, updatedAt: string }>}
 */
function listAssets(repo, tag, deps = {}) {
  const runGh = deps.execGh || gh
  const out = runGh(['release', 'view', tag, '--json', 'assets'], repo)
  const parsed = JSON.parse(out || '{"assets":[]}')
  return (parsed.assets || []).map(a => ({
    name: a.name,
    size: a.size,
    sha256: (a.digest || '').replace(/^sha256:/i, '').toLowerCase(),
    updatedAt: a.updatedAt || a.createdAt || ''
  }))
}

function listAssetNames(repo, tag) {
  try {
    const out = gh(['release', 'view', tag, '--json', 'assets', '--jq', '[.assets[].name]'], repo)
    if (!out) return []
    return JSON.parse(out)
  } catch (e) {
    return []
  }
}

let releaseIdCache = null

function getReleaseId(repo, tag) {
  if (releaseIdCache) return releaseIdCache
  const out = gh(['api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.id'], repo)
  releaseIdCache = out.trim()
  return releaseIdCache
}

function getAssetId(repo, tag, name) {
  const escaped = name.replace(/"/g, '\\"')
  const out = gh(
    [
      'api',
      `repos/${repo}/releases/tags/${tag}`,
      '--jq',
      `.assets[] | select(.name==\"${escaped}\") | .id`
    ],
    repo
  )
  const id = out.trim()
  if (!id) throw new Error(`[gh] 找不到资产 ${name}（tag ${tag}）`)
  return id
}

function uploadAsset({ repo, tag, localPath, name }) {
  gh(['release', 'upload', tag, localPath], repo)
  const baseName = path.basename(localPath)
  const assetId = getAssetId(repo, tag, baseName)
  const fields = [`label=${name}`]
  if (baseName !== name) fields.unshift(`name=${name}`)
  const args = fields.reduce((acc, f) => [...acc, '-f', f], [])
  gh(['api', '--method', 'PATCH', ...args, `repos/${repo}/releases/assets/${assetId}`], repo)
}

/**
 * 从容器 tag 删除资产：
 * - 删除前先校验 Release 存在（Release 级 404 抛 ReleaseNotFoundError，exit 1）
 * - 仅资产级 404 视为幂等成功
 * - 其余非 404 错误收集并在末尾抛错（禁止静默吞错）
 * @param {string} repo 完整仓库名
 * @param {string} tag 容器 tag
 * @param {string[]} names 资产名列表
 * @param {{ execGh?: Function }} [deps]
 * @returns {{ deleted: string[], skipped404: string[] }}
 */
function deleteAssets(repo, tag, names, deps = {}) {
  if (!Array.isArray(names) || names.length === 0) {
    return { deleted: [], skipped404: [] }
  }
  const runGh = deps.execGh || gh

  // 先确认 Release 本身存在（区分 Release 404 与资产级 404）
  try {
    runGh(['api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.id'], repo)
  } catch (err) {
    const detail = String(err.stderr || err.message || '')
    if (err.statusCode === 404 || /\b404\b|not found/i.test(detail)) {
      throw new ReleaseNotFoundError(repo, tag)
    }
    throw err
  }

  const deleted = []
  const skipped404 = []
  const failures = []

  for (const name of names) {
    try {
      runGh(['release', 'delete-asset', tag, name, '--yes'], repo)
      deleted.push(name)
    } catch (e) {
      const detail = String(e.stderr || e.message || '')
      if (e.statusCode === 404 || /\b404\b|not found|no asset/i.test(detail)) {
        skipped404.push(name)
      } else {
        failures.push(`${name}: ${detail}`)
      }
    }
  }

  if (failures.length > 0) {
    const err = new Error(`ERR_GH_DELETE_FAILED: ${failures.join('; ')}`)
    err.deleted = deleted
    err.skipped404 = skipped404
    err.failures = failures
    throw err
  }

  return { deleted, skipped404 }
}

function assetDownloadBase(repo, tag) {
  return `${GITHUB_API}/repos/${repo}/releases/download/${tag}`
}

module.exports = {
  GITHUB_API,
  ReleaseNotFoundError,
  ensureTag,
  listAssets,
  listAssetNames,
  uploadAsset,
  deleteAssets,
  assetDownloadBase
}
