'use strict'

import { describe, it, expect, vi } from 'vitest'
const {
  executePruneSaga,
  planRetentionAndOrphans,
  InvalidPruneArgError,
  CasConflictError
} = require('../../lib/prune')

function make4VerIndex() {
  return {
    schema: 1,
    containerTag: 'resources',
    resources: {
      'firefly-omni': {
        type: 'engine',
        latest: 'v0.1.9',
        versions: {
          'v0.1.6': {
            'win32-x64': { name: 'omni-0.1.6-win.zip', sha256: 'a1', size: 10 },
            'linux-x64': { name: 'omni-0.1.6-lin.tar.gz', sha256: 'a2', size: 10 }
          },
          'v0.1.7': {
            'win32-x64': { name: 'omni-0.1.7-win.zip', sha256: 'b1', size: 10 },
            'linux-x64': { name: 'omni-0.1.7-lin.tar.gz', sha256: 'b2', size: 10 }
          },
          'v0.1.8': {
            'win32-x64': { name: 'omni-0.1.8-win.zip', sha256: 'c1', size: 10 },
            'linux-x64': { name: 'omni-0.1.8-lin.tar.gz', sha256: 'c2', size: 10 }
          },
          'v0.1.9': {
            'win32-x64': { name: 'omni-0.1.9-win.zip', sha256: 'd1', size: 10 },
            'linux-x64': { name: 'omni-0.1.9-lin.tar.gz', sha256: 'd2', size: 10 }
          }
        }
      },
      clip: {
        type: 'data',
        latest: 'INT8-v3',
        versions: {
          INT8: { default: { name: 'shared-or-old.zip', sha256: 's1', size: 5 } },
          'INT8-v2': { default: { name: 'clip-v2.zip', sha256: 's2', size: 5 } },
          'INT8-v3': { default: { name: 'shared-or-old.zip', sha256: 's1', size: 5 } }
        }
      }
    }
  }
}

describe('Ticket 02: AC-01~AC-04 A/B retention saga, CAS & orphan cooldown', () => {
  it('AC-01: keeps A & B across multi-platform and non-semver versions, protects shared asset names', () => {
    const index = make4VerIndex()
    const plan = planRetentionAndOrphans({ index, releaseChan: null, keep: 2 })
    expect(plan.dropVersionsByRes.get('firefly-omni')).toEqual(['v0.1.6', 'v0.1.7'])
    expect(plan.dropVersionsByRes.get('clip')).toEqual(['INT8'])
    // shared-or-old.zip is referenced by retained INT8-v3 so must NOT be in versionDeleteNames
    expect(plan.versionDeleteNames).not.toContain('shared-or-old.zip')
    expect(plan.versionDeleteNames).toContain('omni-0.1.6-win.zip')
    expect(plan.versionDeleteNames).toContain('omni-0.1.7-lin.tar.gz')
  })

  it('AC-02: protects version pointed by channels/release.json previous and flags anchorDrift', () => {
    const index = make4VerIndex()
    const chanWithPrev = {
      current: { resources: { 'firefly-omni': { version: 'v0.1.9', assets: {} } } },
      previous: { resources: { 'firefly-omni': { version: 'v0.1.6', assets: {} } } }
    }
    const plan = planRetentionAndOrphans({ index, releaseChan: chanWithPrev, keep: 2 })
    expect(plan.anchorDrift).toEqual([])
    expect(plan.dropVersionsByRes.get('firefly-omni')).not.toContain('v0.1.6')

    const driftedChan = {
      current: { resources: { 'firefly-omni': { version: 'v9.9.9', assets: {} } } },
      previous: null
    }
    const planDrift = planRetentionAndOrphans({ index, releaseChan: driftedChan, keep: 2 })
    expect(planDrift.anchorDrift).toContain('channels/release.json:current:firefly-omni@v9.9.9')
  })

  it('AC-03: CAS conflict retries 3 times then exits 1 with 0 physical deletes; Phase B 5xx records orphanedAfterIndex', async () => {
    const index = make4VerIndex()
    const allAssets = Object.values(index.resources)
      .flatMap(r => Object.values(r.versions))
      .flatMap(p => Object.values(p))
      .map(a => ({
        name: a.name,
        size: a.size,
        sha256: a.sha256,
        updatedAt: '2026-10-01T00:00:00Z'
      }))

    const deleteGh = vi.fn()
    const deleteR2 = vi.fn()
    const pushIndexCasFn = vi.fn(async () => {
      throw new CasConflictError('conflict')
    })

    const resCas = await executePruneSaga({
      keep: 2,
      apply: true,
      enforceEnabled: true,
      maxCasRetries: 3,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn,
        sleepFn: async () => {},
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: {
          isConfigured: () => true,
          headObjectMeta: async name => {
            const a = allAssets.find(x => x.name === name)
            return { exists: true, size: a.size, sha256: a.sha256 }
          },
          deleteAssets: deleteR2
        }
      }
    })
    expect(resCas.exitCode).toBe(1)
    expect(pushIndexCasFn).toHaveBeenCalledTimes(3)
    expect(deleteGh).not.toHaveBeenCalled()
    expect(deleteR2).not.toHaveBeenCalled()

    // Phase B partial failure does not roll back index and populates orphanedAfterIndex
    const resPartial = await executePruneSaga({
      keep: 2,
      apply: true,
      enforceEnabled: true,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn: async () => ({ pushed: true }),
        ghClient: {
          listAssets: () => allAssets,
          deleteAssets: () => {
            const err = new Error('GH 502')
            err.deleted = ['omni-0.1.6-win.zip']
            err.skipped404 = []
            throw err
          }
        },
        r2Client: {
          isConfigured: () => false
        }
      }
    })
    expect(resPartial.exitCode).toBe(1)
    expect(resPartial.summary.orphanedAfterIndex.gh.length).toBeGreaterThan(0)
    expect(resPartial.summary.r2Skipped).toBe('no-credentials')
  })

  it('AC-04: rejects keep < 2 with InvalidPruneArgError(exitCode=2) and respects 24h orphan cooldown + whitelist', () => {
    const index = make4VerIndex()
    expect(() => planRetentionAndOrphans({ index, releaseChan: null, keep: 1 })).toThrow(
      InvalidPruneArgError
    )

    const nowMs = Date.parse('2026-12-02T00:00:00Z')
    const plan = planRetentionAndOrphans({
      index,
      releaseChan: null,
      keep: 2,
      pruneOrphans: true,
      orphanMinAgeHours: 24,
      nowMs,
      r2Objects: [
        {
          relativeName: 'hot-engines/firefly-omni.json',
          size: 100,
          lastModified: '2026-01-01T00:00:00Z'
        },
        {
          relativeName: 'llama-b12918-bin-win-avx2-x64.zip',
          size: 100,
          lastModified: '2026-01-01T00:00:00Z'
        },
        { relativeName: 'in-flight-upload.zip', size: 100, lastModified: '2026-12-01T18:00:00Z' },
        { relativeName: 'ancient-orphan.zip', size: 100, lastModified: '2026-11-01T00:00:00Z' }
      ]
    })
    expect(plan.r2OrphanNames).toEqual(['ancient-orphan.zip'])
    expect(plan.skippedRecentOrphans).toBe(1)
  })
})
