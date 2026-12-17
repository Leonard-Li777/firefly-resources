'use strict'

import { describe, it, expect, vi } from 'vitest'
const r2 = require('../../lib/r2')
const gh = require('../../lib/gh')
const { isProtectedAsset } = require('../../lib/constants')
const { collectIntegrityTargets, verifyTargetsAgainstOrigins } = require('../../lib/integrity')

describe('Ticket 01: R2 SigV4 query, pagination, chunked delete & double-prefix guard', () => {
  it('buildCanonicalQueryString sorts keys and RFC3986 encodes values', () => {
    const qs = r2.buildCanonicalQueryString({
      prefix: 'firefly-resources/',
      'list-type': '2',
      'continuation-token': 'a+b/c=d'
    })
    expect(qs).toBe('continuation-token=a%2Bb%2Fc%3Dd&list-type=2&prefix=firefly-resources%2F')
  })

  it('listObjects follows IsTruncated pagination and strips prefix cleanly', async () => {
    const calls = []
    const requestFn = vi.fn(async (method, key, opts) => {
      calls.push(opts.queryParams)
      if (!opts.queryParams['continuation-token']) {
        return {
          statusCode: 200,
          body: `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok-2</NextContinuationToken>
            <Contents><Key>firefly-resources/a.zip</Key><Size>100</Size><LastModified>2026-11-01T00:00:00Z</LastModified></Contents>
          </ListBucketResult>`
        }
      }
      return {
        statusCode: 200,
        body: `<ListBucketResult><IsTruncated>false</IsTruncated>
          <Contents><Key>firefly-resources/sub/b.zip</Key><Size>200</Size><LastModified>2026-11-02T00:00:00Z</LastModified></Contents>
        </ListBucketResult>`
      }
    })
    const objs = await r2.listObjects('firefly-resources/', { requestFn })
    expect(calls).toHaveLength(2)
    expect(objs).toEqual([
      {
        key: 'firefly-resources/a.zip',
        relativeName: 'a.zip',
        size: 100,
        lastModified: '2026-11-01T00:00:00Z'
      },
      {
        key: 'firefly-resources/sub/b.zip',
        relativeName: 'sub/b.zip',
        size: 200,
        lastModified: '2026-11-02T00:00:00Z'
      }
    ])
  })

  it('listObjects throws R2PaginationError when IsTruncated=true without NextContinuationToken', async () => {
    const requestFn = vi.fn(async () => ({
      statusCode: 200,
      body: `<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>`
    }))
    await expect(r2.listObjects('firefly-resources/', { requestFn })).rejects.toThrow(
      r2.R2PaginationError
    )
  })

  it('deleteAssets rejects leading slash or duplicate targetPrefix with TypeError', async () => {
    await expect(
      r2.deleteAssets(['firefly-resources/foo.zip'], 'firefly-resources')
    ).rejects.toThrow(TypeError)
    await expect(r2.deleteAssets(['/foo.zip'], 'firefly-resources')).rejects.toThrow(TypeError)
  })

  it('deleteAssets fast-returns on empty array and chunks 1001 keys into 2 requests', async () => {
    const emptyRes = await r2.deleteAssets([], 'firefly-resources')
    expect(emptyRes).toEqual({ deleted: [], errors: [] })

    const names = Array.from({ length: 1001 }, (_, i) => `item-${i}.zip`)
    let callIdx = 0
    const requestFn = vi.fn(async () => {
      callIdx++
      if (callIdx === 2) {
        const err = new Error('R2 500')
        err.statusCode = 500
        throw err
      }
      return { statusCode: 200, body: '<DeleteResult></DeleteResult>' }
    })

    let caught = null
    try {
      await r2.deleteAssets(names, 'firefly-resources', { requestFn })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeTruthy()
    expect(requestFn).toHaveBeenCalledTimes(2)
    expect(caught.deletedSoFar).toHaveLength(1000)
    expect(caught.failedChunk).toHaveLength(1)
  })
})

describe('Ticket 01: GH ReleaseNotFoundError, asset-level 404 idempotency & non-404 throw', () => {
  it('throws ReleaseNotFoundError when release tag itself is 404', async () => {
    const execGh = vi.fn(() => {
      const err = new Error('gh api failed: HTTP 404 Not Found')
      err.statusCode = 404
      throw err
    })
    await expect(gh.deleteAssets('o/r', 'resources', ['a.zip'], { execGh })).rejects.toThrow(
      gh.ReleaseNotFoundError
    )
  })

  it('treats asset-level 404 as idempotent skip and throws on 5xx', async () => {
    const execGh = vi.fn(args => {
      if (args[0] === 'api') return '12345'
      if (args[3] === 'missing.zip') {
        const e = new Error('HTTP 404 Not Found')
        e.statusCode = 404
        throw e
      }
      if (args[3] === 'boom.zip') {
        const e = new Error('HTTP 502 Bad Gateway')
        e.statusCode = 502
        throw e
      }
      return ''
    })
    const okRes = await gh.deleteAssets('o/r', 'resources', ['ok.zip', 'missing.zip'], {
      execGh,
      sleepFn: async () => {}
    })
    expect(okRes.deleted).toEqual(['ok.zip'])
    expect(okRes.skipped404).toEqual(['missing.zip'])
    expect(okRes.failed).toEqual([])
    await expect(
      gh.deleteAssets('o/r', 'resources', ['ok.zip', 'boom.zip'], {
        execGh,
        maxRetries: 0,
        sleepFn: async () => {}
      })
    ).rejects.toThrow(/ERR_GH_DELETE_FAILED/)
  })
})

describe('#280: GH REST API concurrent delete with rate-limit, retry/backoff & failure summary', () => {
  it('enforces bounded concurrency across parallel REST API DELETE calls', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `asset-${i}.zip`)
    const assets = names.map((name, i) => ({ id: 1000 + i, name }))
    let inFlight = 0
    let maxInFlight = 0

    const fetchFn = vi.fn(async (url, opts) => {
      if (opts.method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ id: 99, assets }) }
      }
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight--
      return { ok: true, status: 204, text: async () => '' }
    })

    const res = await gh.deleteAssets('o/r', 'resources', names, {
      fetchFn,
      token: 'test-token',
      concurrency: 4
    })
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(res.deleted.slice().sort()).toEqual(names.slice().sort())
    expect(res.skipped404).toEqual([])
    expect(res.failed).toEqual([])
    expect(res.totalRequested).toBe(12)
    expect(res.concurrency).toBe(4)
  })

  it('retries 429 (honoring Retry-After) and 502 with exponential backoff', async () => {
    const attemptsByAsset = { 201: 0, 202: 0 }
    const sleeps = []
    const fetchFn = vi.fn(async (url, opts) => {
      if (opts.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 99,
            assets: [
              { id: 201, name: 'rate-limited.zip' },
              { id: 202, name: 'transient-502.zip' }
            ]
          })
        }
      }
      const id = Number(url.split('/').pop())
      attemptsByAsset[id]++
      if (id === 201 && attemptsByAsset[id] === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Map([['retry-after', '2']]),
          text: async () => 'secondary rate limit'
        }
      }
      if (id === 202 && attemptsByAsset[id] <= 2) {
        return {
          ok: false,
          status: 502,
          headers: new Map(),
          text: async () => 'Bad Gateway'
        }
      }
      return { ok: true, status: 204, text: async () => '' }
    })

    const res = await gh.deleteAssets(
      'o/r',
      'resources',
      ['rate-limited.zip', 'transient-502.zip'],
      {
        fetchFn,
        token: 'test-token',
        concurrency: 2,
        maxRetries: 3,
        retryBaseMs: 100,
        sleepFn: async ms => {
          sleeps.push(ms)
        }
      }
    )
    expect(res.deleted.slice().sort()).toEqual(['rate-limited.zip', 'transient-502.zip'])
    expect(attemptsByAsset[201]).toBe(2)
    expect(attemptsByAsset[202]).toBe(3)
    expect(sleeps).toContain(2000)
    expect(sleeps).toContain(100)
    expect(sleeps).toContain(200)
  })

  it('aggregates partial failures with deleted/skipped404/failed summary and throws ERR_GH_DELETE_FAILED', async () => {
    const fetchFn = vi.fn(async (url, opts) => {
      if (opts.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 99,
            assets: [
              { id: 301, name: 'ok.zip' },
              { id: 302, name: 'race-404.zip' },
              { id: 303, name: 'forbidden.zip' }
            ]
          })
        }
      }
      const id = Number(url.split('/').pop())
      if (id === 301) return { ok: true, status: 204, text: async () => '' }
      if (id === 302) return { ok: false, status: 404, text: async () => 'Not Found' }
      return { ok: false, status: 403, text: async () => 'Forbidden' }
    })

    let caught = null
    try {
      await gh.deleteAssets(
        'o/r',
        'resources',
        ['ok.zip', 'already-gone.zip', 'race-404.zip', 'forbidden.zip'],
        {
          fetchFn,
          token: 'test-token',
          concurrency: 4,
          maxRetries: 1,
          sleepFn: async () => {}
        }
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBeTruthy()
    expect(caught.message).toMatch(/ERR_GH_DELETE_FAILED/)
    expect(caught.deleted).toEqual(['ok.zip'])
    expect(caught.skipped404.slice().sort()).toEqual(['already-gone.zip', 'race-404.zip'])
    expect(caught.failed).toEqual([
      { name: 'forbidden.zip', error: 'HTTP 403 Forbidden', attempts: 1 }
    ])
    expect(caught.totalRequested).toBe(4)
  })

  it('throws ReleaseNotFoundError on REST release 404 and paginates >100 assets', async () => {
    const fetch404 = vi.fn(async () => ({ ok: false, status: 404, text: async () => 'Not Found' }))
    await expect(
      gh.deleteAssets('o/r', 'missing-tag', ['a.zip'], { fetchFn: fetch404, token: 't' })
    ).rejects.toThrow(gh.ReleaseNotFoundError)

    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `p1-${i}.zip` }))
    const page2 = [{ id: 999, name: 'p2-target.zip' }]
    const fetchPaged = vi.fn(async (url, opts) => {
      if (opts.method === 'GET' && url.includes('/releases/tags/')) {
        return { ok: true, status: 200, json: async () => ({ id: 77, assets: page1 }) }
      }
      if (opts.method === 'GET' && url.includes('page=2')) {
        return { ok: true, status: 200, json: async () => page2 }
      }
      if (opts.method === 'DELETE' && url.endsWith('/assets/999')) {
        return { ok: true, status: 204, text: async () => '' }
      }
      return { ok: false, status: 500, text: async () => 'unexpected' }
    })

    const res = await gh.deleteAssets('o/r', 'resources', ['p2-target.zip'], {
      fetchFn: fetchPaged,
      token: 't',
      concurrency: 4
    })
    expect(res.deleted).toEqual(['p2-target.zip'])
  })

  it('retries GitHub secondary rate-limit 403 when Retry-After or x-ratelimit-remaining=0 is present', async () => {
    const attemptsByAsset = { 401: 0, 402: 0 }
    const sleeps = []
    const fetchFn = vi.fn(async (url, opts) => {
      if (opts.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 99,
            assets: [
              { id: 401, name: 'sec-403-retry-after.zip' },
              { id: 402, name: 'sec-403-remaining-0.zip' }
            ]
          })
        }
      }
      const id = Number(url.split('/').pop())
      attemptsByAsset[id]++
      if (id === 401 && attemptsByAsset[id] === 1) {
        return {
          ok: false,
          status: 403,
          headers: new Map([['retry-after', '1']]),
          text: async () => 'You have exceeded a secondary rate limit'
        }
      }
      if (id === 402 && attemptsByAsset[id] === 1) {
        return {
          ok: false,
          status: 403,
          headers: { 'X-RateLimit-Remaining': '0' },
          text: async () => 'API rate limit exceeded'
        }
      }
      return { ok: true, status: 204, text: async () => '' }
    })

    const res = await gh.deleteAssets(
      'o/r',
      'resources',
      ['sec-403-retry-after.zip', 'sec-403-remaining-0.zip'],
      {
        fetchFn,
        token: 't',
        concurrency: 2,
        maxRetries: 2,
        retryBaseMs: 150,
        sleepFn: async ms => {
          sleeps.push(ms)
        }
      }
    )
    expect(res.deleted.slice().sort()).toEqual([
      'sec-403-remaining-0.zip',
      'sec-403-retry-after.zip'
    ])
    expect(attemptsByAsset[401]).toBe(2)
    expect(attemptsByAsset[402]).toBe(2)
    expect(sleeps).toContain(1000)
    expect(sleeps).toContain(150)
  })
})

describe('Ticket 01: Protected whitelist & dual-slot triple integrity gate', () => {
  it('protects exact manifests and hot-engines, no longer exempts legacy llama-b* / cudart-llama-*', () => {
    expect(isProtectedAsset('hot-engines/firefly-omni.json')).toBe(true)
    expect(isProtectedAsset('index.json')).toBe(true)
    expect(isProtectedAsset('channels/release.json')).toBe(true)
    expect(isProtectedAsset('index.html')).toBe(true)
    expect(isProtectedAsset('llama-b12918-bin-win-avx2-x64.zip')).toBe(false)
    expect(isProtectedAsset('cudart-llama-bin-win-cu12.4-x64.zip')).toBe(false)
    expect(isProtectedAsset('llama-index-pack-win.zip')).toBe(false)
  })

  it('collectIntegrityTargets separates ghTargets (current+previous) from r2Targets (index.latest only)', () => {
    const index = {
      resources: {
        omni: {
          latest: 'v2',
          versions: {
            v1: { default: { name: 'omni-v1.zip', sha256: 'aaa', size: 10 } },
            v2: { default: { name: 'omni-v2.zip', sha256: 'bbb', size: 20 } }
          }
        }
      }
    }
    const chan = {
      current: {
        resources: {
          omni: {
            version: 'v2',
            assets: { default: { name: 'omni-v2.zip', sha256: 'bbb', size: 20 } }
          }
        }
      },
      previous: {
        resources: {
          omni: {
            version: 'v1',
            assets: { default: { name: 'omni-v1.zip', sha256: 'aaa', size: 10 } }
          }
        }
      }
    }
    const res = collectIntegrityTargets(index, chan, { isReleaseBranch: true })
    expect(res.failures).toEqual([])
    expect([...res.ghTargets.keys()].sort()).toEqual(['omni-v1.zip', 'omni-v2.zip'])
    expect([...res.r2Targets.keys()]).toEqual(['omni-v2.zip'])
  })

  it('collectIntegrityTargets checks current+previous slots, flags triple drift, allows different plat same name', () => {
    const index = {
      resources: {
        omni: {
          latest: 'v1',
          versions: {
            v1: {
              'linux-x64': { name: 'omni.tar.gz', sha256: 'aaa', size: 10 },
              'darwin-arm64': { name: 'omni.tar.gz', sha256: 'bbb', size: 20 }
            }
          }
        }
      }
    }
    const cleanChan = {
      current: {
        resources: {
          omni: {
            version: 'v1',
            assets: {
              'linux-x64': { name: 'omni.tar.gz', sha256: 'aaa', size: 10 },
              'darwin-arm64': { name: 'omni.tar.gz', sha256: 'bbb', size: 20 }
            }
          }
        }
      },
      previous: null
    }
    const resClean = collectIntegrityTargets(index, cleanChan, { isReleaseBranch: true })
    expect(resClean.failures).toEqual([])

    const driftedChan = {
      current: {
        resources: {
          omni: {
            version: 'v1',
            assets: {
              'linux-x64': { name: 'omni.tar.gz', sha256: 'zzz', size: 10 }
            }
          }
        }
      },
      previous: null
    }
    const resDrift = collectIntegrityTargets(index, driftedChan, { isReleaseBranch: true })
    expect(resDrift.failures.some(f => f.includes('CROSS_SOURCE_DRIFT'))).toBe(true)
  })

  it('verifyTargetsAgainstOrigins falls back to size when R2 x-amz-meta-sha256 is absent', async () => {
    const res = await verifyTargetsAgainstOrigins(
      [{ id: 'a', ver: '1', plat: 'default', name: 'a.zip', size: 50, sha256: 'abc' }],
      {
        ghMap: new Map([['a.zip', { size: 50, sha256: 'abc' }]]),
        r2HeadMetaFn: async () => ({ exists: true, size: 50, sha256: undefined })
      }
    )
    expect(res.failures).toEqual([])
    expect(res.r2Sha256MetaMissing).toBe(1)
  })
})
