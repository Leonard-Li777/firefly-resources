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
      minResourceBaseline: 1,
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
      minResourceBaseline: 1,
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

  it('AC-04: rejects r2Keep > ghKeep or invalid keep with InvalidPruneArgError(exitCode=2) and respects 24h orphan cooldown + whitelist', () => {
    const index = make4VerIndex()
    expect(() => planRetentionAndOrphans({ index, releaseChan: null, keep: 0 })).toThrow(
      InvalidPruneArgError
    )
    expect(() =>
      planRetentionAndOrphans({ index, releaseChan: null, ghKeep: 1, r2Keep: 2 })
    ).toThrow(InvalidPruneArgError)

    const nowMs = Date.parse('2026-12-02T00:00:00Z')
    const plan = planRetentionAndOrphans({
      index,
      releaseChan: null,
      ghKeep: 2,
      r2Keep: 1,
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
    // legacy llama-b* is now swept as orphan, while hot-engines/ stays protected
    expect(plan.r2OrphanNames.sort()).toEqual([
      'ancient-orphan.zip',
      'llama-b12918-bin-win-avx2-x64.zip'
    ])
    expect(plan.skippedRecentOrphans).toBe(1)
  })

  it('AC-05 (I-1): ghKeep=2 & r2Keep=1 deletes N-1 from R2 only, keeps N-1 on GH, and passes Step 3 postCheck', async () => {
    const index = make4VerIndex()
    const ghState = new Map(
      Object.values(index.resources)
        .flatMap(r => Object.values(r.versions))
        .flatMap(p => Object.values(p))
        .map(a => [a.name, { name: a.name, size: a.size, sha256: a.sha256 }])
    )
    const r2State = new Map(ghState)

    const res = await executePruneSaga({
      ghKeep: 2,
      r2Keep: 1,
      apply: true,
      enforceEnabled: true,
      minResourceBaseline: 1,
      maxDeleteRatio: 1,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn: async () => ({ pushed: true }),
        ghClient: {
          listAssets: () => [...ghState.values()],
          deleteAssets: (_r, _t, names) => {
            for (const n of names) ghState.delete(n)
            return { deleted: names, skipped404: [] }
          }
        },
        r2Client: {
          isConfigured: () => true,
          listObjects: async () =>
            [...r2State.values()].map(a => ({
              relativeName: a.name,
              size: a.size,
              lastModified: '2026-01-01T00:00:00Z'
            })),
          headObjectMeta: async name => {
            const a = r2State.get(name)
            return a ? { exists: true, size: a.size, sha256: a.sha256 } : { exists: false }
          },
          deleteAssets: async names => {
            for (const n of names) r2State.delete(n)
            return { deleted: names, errors: [] }
          }
        }
      }
    })

    expect(res.exitCode).toBe(0)
    expect(res.summary.postCheckFailed).toBe(false)
    // N-1 (v0.1.8) stays on GH, deleted on R2
    expect(ghState.has('omni-0.1.8-win.zip')).toBe(true)
    expect(r2State.has('omni-0.1.8-win.zip')).toBe(false)
    // Latest (v0.1.9) stays on both
    expect(r2State.has('omni-0.1.9-win.zip')).toBe(true)
  })

  it('AC-06 (I-3): quarantined resource is pinned against orphan GC while healthy resource prunes with exitCode=3', async () => {
    const index = make4VerIndex()
    const ghAssets = Object.values(index.resources)
      .flatMap(r => Object.values(r.versions))
      .flatMap(p => Object.values(p))
      .map(a => ({
        name: a.name,
        // Inject 6-byte size drift on firefly-omni v0.1.9
        size: a.name === 'omni-0.1.9-win.zip' ? a.size + 6 : a.size,
        sha256: a.sha256
      }))
    const deletedR2 = []
    const res = await executePruneSaga({
      ghKeep: 2,
      r2Keep: 1,
      apply: true,
      enforceEnabled: true,
      pruneOrphans: true,
      minResourceBaseline: 1,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn: async () => ({ pushed: true }),
        ghClient: {
          listAssets: () => ghAssets,
          deleteAssets: (_r, _t, names) => ({ deleted: names, skipped404: [] })
        },
        r2Client: {
          isConfigured: () => true,
          listObjects: async () => [
            ...ghAssets.map(a => ({
              relativeName: a.name,
              size: a.size,
              lastModified: '2026-01-01T00:00:00Z'
            })),
            { relativeName: 'old-orphan.zip', size: 10, lastModified: '2026-01-01T00:00:00Z' }
          ],
          headObjectMeta: async name => {
            const a = ghAssets.find(x => x.name === name)
            return a ? { exists: true, size: a.size, sha256: a.sha256 } : { exists: false }
          },
          deleteAssets: async names => {
            deletedR2.push(...names)
            return { deleted: names, errors: [] }
          }
        }
      }
    })

    expect(res.exitCode).toBe(3)
    expect(res.summary.quarantinedResources.map(q => q.resourceId)).toEqual(['firefly-omni'])
    // Quarantined resource assets MUST NOT be deleted even as orphans
    expect(deletedR2.some(n => n.startsWith('omni-'))).toBe(false)
    // Healthy clip N-1 (clip-v2.zip) and orphan ARE deleted
    expect(deletedR2).toContain('clip-v2.zip')
    expect(deletedR2).toContain('old-orphan.zip')
  })

  it('AC-07 (I-4): enforces minResourceBaseline, mass-delete circuit breaker, and scheduled zero-age guard', async () => {
    const index = make4VerIndex() // only 2 resources (< 8 default baseline)
    const deleteR2 = vi.fn()
    const resBaseline = await executePruneSaga({
      ghKeep: 2,
      r2Keep: 1,
      apply: true,
      enforceEnabled: true,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        ghClient: { listAssets: () => [], deleteAssets: vi.fn() },
        r2Client: { isConfigured: () => true, listObjects: async () => [], deleteAssets: deleteR2 }
      }
    })
    expect(resBaseline.exitCode).toBe(1)
    expect(resBaseline.summary.circuitBreakerTripped).toBe('MIN_RESOURCE_BASELINE')
    expect(deleteR2).not.toHaveBeenCalled()

    // Scheduled run with orphanMinAgeHours=0 rejected
    await expect(
      executePruneSaga({
        ghKeep: 2,
        r2Keep: 1,
        orphanMinAgeHours: 0,
        isScheduledRun: true,
        deps: { readIndexFn: () => index, readChannelFn: () => null }
      })
    ).rejects.toThrow(InvalidPruneArgError)

    // Mass-delete circuit breaker trips when > maxDeleteCount without explicit authorization
    const allAssets = Object.values(index.resources)
      .flatMap(r => Object.values(r.versions))
      .flatMap(p => Object.values(p))
      .map(a => ({ name: a.name, size: a.size, sha256: a.sha256 }))
    const manyOrphans = Array.from({ length: 60 }, (_, i) => ({
      relativeName: `llama-b${13000 + i}-bin-win-x64.zip`,
      size: 100,
      lastModified: '2026-01-01T00:00:00Z'
    }))
    const resMassBlocked = await executePruneSaga({
      ghKeep: 2,
      r2Keep: 1,
      apply: true,
      enforceEnabled: true,
      pruneOrphans: true,
      minResourceBaseline: 1,
      maxDeleteCount: 50,
      isReleaseBranch: false,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn: async () => ({ pushed: true }),
        ghClient: { listAssets: () => allAssets, deleteAssets: vi.fn() },
        r2Client: {
          isConfigured: () => true,
          listObjects: async () => [
            ...allAssets.map(a => ({
              relativeName: a.name,
              size: a.size,
              lastModified: '2026-01-01T00:00:00Z'
            })),
            ...manyOrphans
          ],
          headObjectMeta: async name => {
            const a = allAssets.find(x => x.name === name)
            return a ? { exists: true, size: a.size, sha256: a.sha256 } : { exists: false }
          },
          deleteAssets: deleteR2
        }
      }
    })
    expect(resMassBlocked.exitCode).toBe(1)
    expect(resMassBlocked.summary.circuitBreakerTripped).toBe('MASS_DELETE_LIMIT')
    expect(deleteR2).not.toHaveBeenCalled()
  })

  it('AC-08: client-pinned.json 在途客户端锚点同时保护 GH、R2、index.json 与孤儿 GC', () => {
    const index = make4VerIndex()
    const clientPinned = {
      schemaVersion: 1,
      maxRetainedClientVersions: 2,
      activeClientVersions: [
        {
          clientVersion: '4.1.4',
          assetNames: ['omni-0.1.6-win.zip', 'legacy-client-only-v62.zip']
        }
      ]
    }
    const oldTs = '2026-01-01T00:00:00Z'
    const ghAssets = [
      { name: 'omni-0.1.6-win.zip', size: 10, updatedAt: oldTs },
      { name: 'omni-0.1.7-win.zip', size: 10, updatedAt: oldTs },
      { name: 'omni-0.1.8-win.zip', size: 10, updatedAt: oldTs },
      { name: 'omni-0.1.9-win.zip', size: 10, updatedAt: oldTs },
      { name: 'legacy-client-only-v62.zip', size: 100, updatedAt: oldTs },
      { name: 'unpinned-orphan.zip', size: 100, updatedAt: oldTs }
    ]
    const r2Objects = ghAssets.map(a => ({
      relativeName: a.name,
      size: a.size,
      lastModified: oldTs
    }))

    const plan = planRetentionAndOrphans({
      index,
      releaseChan: null,
      clientPinned,
      ghKeep: 2,
      r2Keep: 1,
      pruneOrphans: true,
      orphanMinAgeHours: 24,
      ghAssets,
      r2Objects,
      r2ObjectsKnown: true,
      nowMs: Date.parse('2026-12-16T00:00:00Z')
    })

    expect(plan.clientPinnedCount).toBe(2)
    // v0.1.6 因被 client-pinned.json 钉死，与 latest(v0.1.9) 共同保留，不得从 index.json / GH / R2 淘汰
    expect(plan.dropVersionsByRes.get('firefly-omni')).toEqual(['v0.1.7', 'v0.1.8'])
    expect(plan.dropVersionsByRes.get('firefly-omni')).not.toContain('v0.1.6')
    expect(plan.ghRetainedNames.has('omni-0.1.6-win.zip')).toBe(true)
    expect(plan.r2RetainedNames.has('omni-0.1.6-win.zip')).toBe(true)
    expect(plan.ghVersionDeleteNames).not.toContain('omni-0.1.6-win.zip')
    expect(plan.r2VersionDeleteNames).not.toContain('omni-0.1.6-win.zip')
    // 即使不在 index.json 中，被 client-pinned.json 钉死的旧包也不得被孤儿 GC 删除
    expect(plan.ghOrphanNames).not.toContain('legacy-client-only-v62.zip')
    expect(plan.r2OrphanNames).not.toContain('legacy-client-only-v62.zip')
    // 未被钉死的孤儿仍正常回收
    expect(plan.ghOrphanNames).toContain('unpinned-orphan.zip')
    expect(plan.r2OrphanNames).toContain('unpinned-orphan.zip')
  })

  it('#280: preserves dry-run (0 delete calls) and forwards ghDeleteConcurrency to ghClient.deleteAssets', async () => {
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

    const deleteGh = vi.fn(async (_repo, _tag, names, opts) => ({
      deleted: names,
      skipped404: [],
      failed: [],
      totalRequested: names.length,
      concurrency: opts?.concurrency
    }))
    const deleteR2 = vi.fn(async names => ({ deleted: names, errors: [] }))

    // dry-run: apply=false 不得触发任何物理删除
    const dryRes = await executePruneSaga({
      keep: 2,
      apply: false,
      enforceEnabled: true,
      minResourceBaseline: 1,
      isReleaseBranch: false,
      ghDeleteConcurrency: 6,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: { isConfigured: () => false, deleteAssets: deleteR2 }
      }
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.summary.dryRun).toBe(true)
    expect(deleteGh).not.toHaveBeenCalled()
    expect(deleteR2).not.toHaveBeenCalled()

    // apply=true: 透传 ghDeleteConcurrency 至 ghClient.deleteAssets
    const applyRes = await executePruneSaga({
      keep: 2,
      apply: true,
      enforceEnabled: true,
      minResourceBaseline: 1,
      isReleaseBranch: false,
      ghDeleteConcurrency: 6,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn: async () => ({ pushed: true }),
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: { isConfigured: () => false, deleteAssets: deleteR2 }
      }
    })
    expect(applyRes.exitCode).toBe(0)
    expect(deleteGh).toHaveBeenCalledTimes(1)
    expect(deleteGh.mock.calls[0][3]).toEqual({ concurrency: 6 })
  })

  it('AC-09: release 分支 apply 模式下缺失或空的 client-pinned.json 必须 Fail-Closed 熔断零删除，dry-run 放行预览', async () => {
    const index = make4VerIndex()
    const chan = {
      current: { resources: { 'firefly-omni': { version: 'v0.1.9', assets: {} } } },
      previous: null
    }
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
    const pushIndexCasFn = vi.fn()

    // 1) clientPinned = null -> 熔断
    const missingRes = await executePruneSaga({
      keep: 2,
      apply: true,
      enforceEnabled: true,
      minResourceBaseline: 1,
      isReleaseBranch: true,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => chan,
        readClientPinnedFn: () => null,
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn,
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: { isConfigured: () => false, deleteAssets: deleteR2 }
      }
    })
    expect(missingRes.exitCode).toBe(1)
    expect(missingRes.summary.circuitBreakerTripped).toBe('CLIENT_PINNED_MISSING')
    expect(deleteGh).not.toHaveBeenCalled()
    expect(deleteR2).not.toHaveBeenCalled()
    expect(pushIndexCasFn).not.toHaveBeenCalled()

    // 2) clientPinned 为空列表 -> 同样熔断
    const emptyRes = await executePruneSaga({
      keep: 2,
      apply: true,
      enforceEnabled: true,
      minResourceBaseline: 1,
      isReleaseBranch: true,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => chan,
        readClientPinnedFn: () => ({
          activeClientVersions: [{ clientVersion: '4.2.0', assetNames: [] }]
        }),
        fetchBlobShaFn: () => 'sha-1',
        pushIndexCasFn,
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: { isConfigured: () => false, deleteAssets: deleteR2 }
      }
    })
    expect(emptyRes.exitCode).toBe(1)
    expect(emptyRes.summary.circuitBreakerTripped).toBe('CLIENT_PINNED_MISSING')
    expect(deleteGh).not.toHaveBeenCalled()
    expect(deleteR2).not.toHaveBeenCalled()
    expect(pushIndexCasFn).not.toHaveBeenCalled()

    // 3) dry-run 模式放行只读预览
    const dryRes = await executePruneSaga({
      keep: 2,
      apply: false,
      enforceEnabled: true,
      minResourceBaseline: 1,
      isReleaseBranch: true,
      deps: {
        readIndexFn: () => index,
        readChannelFn: () => chan,
        readClientPinnedFn: () => null,
        ghClient: { listAssets: () => allAssets, deleteAssets: deleteGh },
        r2Client: { isConfigured: () => false, deleteAssets: deleteR2 }
      }
    })
    expect(dryRes.exitCode).toBe(0)
    expect(dryRes.summary.circuitBreakerTripped).toBeNull()
    expect(deleteGh).not.toHaveBeenCalled()
  })
})
