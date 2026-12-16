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
  it('throws ReleaseNotFoundError when release tag itself is 404', () => {
    const execGh = vi.fn(() => {
      const err = new Error('gh api failed: HTTP 404 Not Found')
      err.statusCode = 404
      throw err
    })
    expect(() => gh.deleteAssets('o/r', 'resources', ['a.zip'], { execGh })).toThrow(
      gh.ReleaseNotFoundError
    )
  })

  it('treats asset-level 404 as idempotent skip and throws on 5xx', () => {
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
    const okRes = gh.deleteAssets('o/r', 'resources', ['ok.zip', 'missing.zip'], { execGh })
    expect(okRes).toEqual({ deleted: ['ok.zip'], skipped404: ['missing.zip'] })
    expect(() => gh.deleteAssets('o/r', 'resources', ['ok.zip', 'boom.zip'], { execGh })).toThrow(
      /ERR_GH_DELETE_FAILED/
    )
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
