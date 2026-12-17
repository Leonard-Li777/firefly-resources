'use strict'

const { execSync } = require('child_process')
const path = require('path')
const { resolveGithubToken } = require('./auth')

/**
 * 基于 gh CLI / GitHub REST API 的发布操作封装（发布脚本运行环境必须已安装并认证 gh 或注入 GH_TOKEN/GITHUB_TOKEN）
 * 统一通过系统 gh 命令与 Node 内置 fetch 完成，避免引入 axios 等运行时依赖。
 */

const GITHUB_API = 'https://api.github.com'
const DEFAULT_GH_DELETE_CONCURRENCY = 5
const MAX_GH_DELETE_CONCURRENCY = 8
const DEFAULT_GH_DELETE_RETRIES = 3
const DEFAULT_GH_DELETE_RETRY_BASE_MS = 300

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

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function clampConcurrency(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1) return DEFAULT_GH_DELETE_CONCURRENCY
  return Math.min(MAX_GH_DELETE_CONCURRENCY, Math.floor(n))
}

function getHeader(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const target = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key]
  }
  return null
}

function isRetryableStatus(statusCode) {
  return statusCode === 429 || statusCode === 408 || (statusCode >= 500 && statusCode <= 599)
}

function isRetryableRateLimit403(statusCode, headers) {
  if (statusCode !== 403 || !headers) return false
  const retryAfter = getHeader(headers, 'retry-after')
  if (retryAfter != null && String(retryAfter).trim() !== '') return true
  const remaining = getHeader(headers, 'x-ratelimit-remaining')
  if (remaining != null && String(remaining).trim() === '0') return true
  return false
}

function parseRetryAfterMs(headers) {
  const raw = getHeader(headers, 'retry-after')
  if (!raw) return null
  const secs = Number(raw)
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000
  const ts = Date.parse(raw)
  if (Number.isFinite(ts)) return Math.max(0, ts - Date.now())
  return null
}

function buildRestHeaders(token) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'firefly-resources-prune',
    'x-github-api-version': '2022-11-28'
  }
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

/**
 * 通过 GitHub REST API 列出 Release 下全部资产（自动分页，避免单页 100 条截断）
 * Release 级 404 抛 ReleaseNotFoundError。
 */
async function fetchReleaseAssetIdMap(repo, tag, { fetchFn, token }) {
  const headers = buildRestHeaders(token)
  const relRes = await fetchFn(`${GITHUB_API}/repos/${repo}/releases/tags/${tag}`, {
    method: 'GET',
    headers
  })
  if (relRes.status === 404) {
    throw new ReleaseNotFoundError(repo, tag)
  }
  if (!relRes.ok) {
    const body = typeof relRes.text === 'function' ? await relRes.text() : ''
    const err = new Error(
      `GET repos/${repo}/releases/tags/${tag} 失败：HTTP ${relRes.status} ${body}`.trim()
    )
    err.statusCode = relRes.status
    throw err
  }
  const relJson = await relRes.json()
  const assetIdByName = new Map()
  const initialAssets = Array.isArray(relJson.assets) ? relJson.assets : []
  for (const a of initialAssets) {
    if (a && a.name && a.id != null) assetIdByName.set(a.name, a.id)
  }

  // 若首页满 100 条且 release.id 存在，则继续分页拉取全量资产映射
  if (initialAssets.length >= 100 && relJson.id != null) {
    for (let page = 2; page <= 50; page++) {
      const pageRes = await fetchFn(
        `${GITHUB_API}/repos/${repo}/releases/${relJson.id}/assets?per_page=100&page=${page}`,
        { method: 'GET', headers }
      )
      if (!pageRes.ok) {
        const body = typeof pageRes.text === 'function' ? await pageRes.text() : ''
        const err = new Error(
          `GET repos/${repo}/releases/${relJson.id}/assets?page=${page} 失败：HTTP ${pageRes.status} ${body}`.trim()
        )
        err.statusCode = pageRes.status
        throw err
      }
      const pageAssets = await pageRes.json()
      if (!Array.isArray(pageAssets) || pageAssets.length === 0) break
      for (const a of pageAssets) {
        if (a && a.name && a.id != null) assetIdByName.set(a.name, a.id)
      }
      if (pageAssets.length < 100) break
    }
  }

  return assetIdByName
}

/**
 * 带并发上限的工作池
 */
async function runWithConcurrency(items, concurrency, worker) {
  let nextIdx = 0
  const workerCount = Math.min(concurrency, items.length)
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

/**
 * 从容器 tag 并发限流删除资产（默认走 GitHub REST API DELETE + 指数退避重试）：
 * - 删除前先校验 Release 存在（Release 级 404 抛 ReleaseNotFoundError，exit 1）
 * - 仅资产级 404（含 Release 资产列表中不存在）视为幂等成功
 * - 429/5xx/网络异常按指数退避重试（尊重 Retry-After），其余非 404 错误收集并在末尾抛错（禁止静默吞错）
 * @param {string} repo 完整仓库名
 * @param {string} tag 容器 tag
 * @param {string[]} names 资产名列表
 * @param {{ execGh?: Function, fetchFn?: Function, token?: string, concurrency?: number, maxRetries?: number, retryBaseMs?: number, sleepFn?: Function }} [deps]
 * @returns {Promise<{ deleted: string[], skipped404: string[], failed: Array<{ name: string, error: string, attempts: number }>, totalRequested: number, concurrency: number }>}
 */
async function deleteAssets(repo, tag, names, deps = {}) {
  const concurrency = clampConcurrency(deps.concurrency)
  if (!Array.isArray(names) || names.length === 0) {
    return { deleted: [], skipped404: [], failed: [], totalRequested: 0, concurrency }
  }

  const maxRetries =
    Number.isInteger(deps.maxRetries) && deps.maxRetries >= 0
      ? deps.maxRetries
      : DEFAULT_GH_DELETE_RETRIES
  const retryBaseMs =
    Number.isFinite(deps.retryBaseMs) && deps.retryBaseMs >= 0
      ? deps.retryBaseMs
      : DEFAULT_GH_DELETE_RETRY_BASE_MS
  const sleepFn = deps.sleepFn || defaultSleep
  const uniqueNames = [...new Set(names)]

  const deleted = []
  const skipped404 = []
  const failures = []
  const failed = []

  const token = deps.token !== undefined ? deps.token : deps.execGh ? null : resolveGithubToken()
  const useRestApi = Boolean(deps.fetchFn || (!deps.execGh && token && typeof fetch === 'function'))

  if (useRestApi) {
    const fetchFn = deps.fetchFn || fetch
    const assetIdByName = await fetchReleaseAssetIdMap(repo, tag, { fetchFn, token })
    const headers = buildRestHeaders(token)
    const queue = []

    for (const name of uniqueNames) {
      const assetId = assetIdByName.get(name)
      if (assetId == null) {
        skipped404.push(name)
      } else {
        queue.push({ name, assetId })
      }
    }

    await runWithConcurrency(queue, concurrency, async ({ name, assetId }) => {
      const url = `${GITHUB_API}/repos/${repo}/releases/assets/${assetId}`
      let lastDetail = ''
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          const res = await fetchFn(url, { method: 'DELETE', headers })
          if (res.status === 204 || res.status === 200 || res.ok) {
            deleted.push(name)
            return
          }
          if (res.status === 404) {
            skipped404.push(name)
            return
          }
          const body = typeof res.text === 'function' ? await res.text() : ''
          lastDetail = `HTTP ${res.status}${body ? ` ${body.trim()}` : ''}`
          if (
            (isRetryableStatus(res.status) || isRetryableRateLimit403(res.status, res.headers)) &&
            attempt <= maxRetries
          ) {
            const retryAfter = parseRetryAfterMs(res.headers)
            const delayMs = retryAfter != null ? retryAfter : retryBaseMs * Math.pow(2, attempt - 1)
            await sleepFn(delayMs)
            continue
          }
          failures.push(`${name}: ${lastDetail}`)
          failed.push({ name, error: lastDetail, attempts: attempt })
          return
        } catch (err) {
          lastDetail = String(err && err.message ? err.message : err)
          if (attempt <= maxRetries) {
            await sleepFn(retryBaseMs * Math.pow(2, attempt - 1))
            continue
          }
          failures.push(`${name}: ${lastDetail}`)
          failed.push({ name, error: lastDetail, attempts: attempt })
          return
        }
      }
    })
  } else {
    // 兜底路径：显式注入 execGh 或环境无 REST Token 时走 gh CLI 并发池 + 重试
    const runGh = deps.execGh || gh
    try {
      await runGh(['api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.id'], repo)
    } catch (err) {
      const detail = String(err.stderr || err.message || '')
      if (err.statusCode === 404 || /\b404\b|not found/i.test(detail)) {
        throw new ReleaseNotFoundError(repo, tag)
      }
      throw err
    }

    await runWithConcurrency(uniqueNames, concurrency, async name => {
      let lastDetail = ''
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          await runGh(['release', 'delete-asset', tag, name, '--yes'], repo)
          deleted.push(name)
          return
        } catch (e) {
          const detail = String(e.stderr || e.message || '')
          if (e.statusCode === 404 || /\b404\b|not found|no asset/i.test(detail)) {
            skipped404.push(name)
            return
          }
          lastDetail = detail
          const retryable =
            isRetryableStatus(e.statusCode) ||
            /\b(429|500|502|503|504)\b|timeout|ECONNRESET/i.test(detail)
          if (retryable && attempt <= maxRetries) {
            await sleepFn(retryBaseMs * Math.pow(2, attempt - 1))
            continue
          }
          failures.push(`${name}: ${lastDetail}`)
          failed.push({ name, error: lastDetail, attempts: attempt })
          return
        }
      }
    })
  }

  if (failures.length > 0) {
    const err = new Error(`ERR_GH_DELETE_FAILED: ${failures.join('; ')}`)
    err.deleted = deleted
    err.skipped404 = skipped404
    err.failures = failures
    err.failed = failed
    err.totalRequested = uniqueNames.length
    err.concurrency = concurrency
    throw err
  }

  return { deleted, skipped404, failed: [], totalRequested: uniqueNames.length, concurrency }
}

function assetDownloadBase(repo, tag) {
  return `${GITHUB_API}/repos/${repo}/releases/download/${tag}`
}

module.exports = {
  GITHUB_API,
  DEFAULT_GH_DELETE_CONCURRENCY,
  MAX_GH_DELETE_CONCURRENCY,
  DEFAULT_GH_DELETE_RETRIES,
  DEFAULT_GH_DELETE_RETRY_BASE_MS,
  ReleaseNotFoundError,
  ensureTag,
  listAssets,
  listAssetNames,
  uploadAsset,
  deleteAssets,
  assetDownloadBase
}
