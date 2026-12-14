import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { publishFromManifest } from '../../lib/publish.js'

function makeGhStub({ existing = [] } = {}) {
  return {
    listAssetNames: vi.fn(async () => [...existing]),
    ensureTag: vi.fn(),
    uploadAsset: vi.fn(),
    deleteAssets: vi.fn()
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFakeAsset(dir, name, content = 'fake-binary-content') {
  const p = path.join(dir, name)
  fs.writeFileSync(p, content, 'utf8')
  return p
}

describe('publishFromManifest（发布管线）', () => {
  it('上传新资产、跳过已存在资产、记录本地缺失，并更新索引', async () => {
    const dir = makeTempDir('publish-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'fastfetch.json'),
      JSON.stringify({ resourceId: 'fastfetch', type: 'tool' }),
      'utf8'
    )

    const winLocal = writeFakeAsset(dir, 'ffmpeg-win.zip', 'win-bin')
    const macLocal = writeFakeAsset(dir, 'ffmpeg-mac.zip', 'mac-bin')
    const gh = makeGhStub({ existing: ['ffmpeg-7.1-win32-x64.zip'] })

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: {
            version: '7.1',
            ext: 'zip',
            assets: {
              'win32-x64': winLocal, // 已存在 → 跳过
              'darwin-arm64': macLocal, // → 上传
              'linux-x64': path.join(dir, 'missing-linux.zip') // → 缺失
            }
          },
          fastfetch: {
            version: '2.31.0',
            ext: 'zip',
            assets: { 'win32-x64': writeFakeAsset(dir, 'fastfetch.zip', 'ff-bin') }
          }
        }
      },
      sourcesRoot,
      indexPath,
      repo: 'Leonard-Li777/firefly-resources',
      tag: 'resources',
      dryRun: false,
      keep: 0,
      ghClient: gh,
      enforceHygieneGuard: false
    })

    expect(summary.uploaded).toHaveLength(2) // ffmpeg-darwin + fastfetch-win32
    expect(summary.uploaded.map(u => u.name)).toContain('ffmpeg-7.1-darwin-arm64.zip')
    expect(summary.skipped.map(s => s.name)).toContain('ffmpeg-7.1-win32-x64.zip')
    expect(summary.missing).toHaveLength(1)
    expect(gh.ensureTag).toHaveBeenCalled()
    expect(gh.uploadAsset).toHaveBeenCalledTimes(2)

    // 索引落盘校验
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    const ffmpegMac = index.resources.ffmpeg.versions['7.1']['darwin-arm64']
    expect(ffmpegMac.name).toBe('ffmpeg-7.1-darwin-arm64.zip')
    expect(ffmpegMac.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(index.resources.fastfetch.versions['2.31.0']['win32-x64'].name).toBe(
      'fastfetch-2.31.0-win32-x64.zip'
    )
    expect(index.resources.ffmpeg.latest).toBe('7.1')
  })

  it('dry-run 不上传，但索引与摘要正常产出', async () => {
    const dir = makeTempDir('publish-dry-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const local = writeFakeAsset(dir, 'geo.zip', 'geo-data')
    const gh = makeGhStub()

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          geo: { version: '2026.4', ext: 'tar.gz', assets: { default: local } }
        }
      },
      indexPath,
      dryRun: true,
      keep: 0,
      ghClient: gh,
      enforceHygieneGuard: false
    })

    expect(summary.uploaded).toHaveLength(1)
    expect(gh.ensureTag).not.toHaveBeenCalled()
    expect(gh.uploadAsset).not.toHaveBeenCalled()
    expect(summary.uploaded[0].name).toBe('geo-2026.4.tar.gz')
  })

  it('keep 裁剪历史版本并删除远端资产', async () => {
    const dir = makeTempDir('publish-prune-')
    const indexPath = path.join(dir, 'index.json')
    const existing = {
      schema: 1,
      containerTag: 'resources',
      updatedAt: '',
      resources: {
        poppler: {
          type: 'tool',
          latest: '2.1',
          versions: {
            '1.0': { default: { name: 'poppler-1.0.zip', sha256: 'a'.repeat(64), size: 1 } },
            '2.0': { default: { name: 'poppler-2.0.zip', sha256: 'b'.repeat(64), size: 1 } },
            2.1: { default: { name: 'poppler-2.1.zip', sha256: 'c'.repeat(64), size: 1 } }
          }
        }
      }
    }
    fs.writeFileSync(indexPath, JSON.stringify(existing), 'utf8')
    const gh = makeGhStub({ existing: ['poppler-1.0.zip', 'poppler-2.0.zip', 'poppler-2.1.zip'] })

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          poppler: {
            version: '2.1',
            ext: 'zip',
            assets: { default: writeFakeAsset(dir, 'poppler-2.1.zip', 'poppler-bin') }
          }
        }
      },
      indexPath,
      dryRun: false,
      keep: 2,
      ghClient: gh,
      enforceHygieneGuard: false
    })

    expect(summary.pruned).toHaveLength(1)
    expect(summary.pruned[0].assetNames).toEqual(['poppler-1.0.zip'])
    expect(gh.deleteAssets).toHaveBeenCalledWith('Leonard-Li777/firefly-resources', 'resources', [
      'poppler-1.0.zip'
    ])
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    expect(Object.keys(index.resources.poppler.versions)).toEqual(['2.0', '2.1'])
  })

  it('本资源出现硬错误时禁止裁剪，保留回滚窗口', async () => {
    const dir = makeTempDir('publish-prune-guard-')
    const indexPath = path.join(dir, 'index.json')
    const existing = {
      schema: 1,
      containerTag: 'resources',
      updatedAt: '',
      resources: {
        ffmpeg: {
          type: 'tool',
          latest: '7.0',
          versions: {
            '6.0': {
              'win32-x64': { name: 'ffmpeg-6.0-win32-x64.zip', sha256: 'a'.repeat(64), size: 1 }
            },
            '7.0': {
              'win32-x64': { name: 'ffmpeg-7.0-win32-x64.zip', sha256: 'b'.repeat(64), size: 1 }
            }
          }
        }
      }
    }
    fs.writeFileSync(indexPath, JSON.stringify(existing), 'utf8')
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'ffmpeg.json'),
      JSON.stringify({ resourceId: 'ffmpeg', type: 'tool', upstream: { kind: 'online' } }),
      'utf8'
    )
    const gh = makeGhStub()
    const fetchLocalPath = vi.fn(async ({ platformKey }) => {
      if (platformKey === 'win32-x64') throw new Error('下载失败')
      return writeFakeAsset(dir, 'ffmpeg-linux.zip', 'linux-bin')
    })

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: { version: '7.1', ext: 'zip', assets: { 'win32-x64': null, 'linux-x64': null } }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 1,
      ghClient: gh,
      enforceHygieneGuard: false,
      fetchLocalPath
    })

    expect(summary.errors).toHaveLength(1)
    expect(summary.pruned).toHaveLength(0)
    expect(summary.pruneSkipped?.[0]?.resourceId).toBe('ffmpeg')
    expect(gh.deleteAssets).not.toHaveBeenCalled()
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    expect(Object.keys(index.resources.ffmpeg.versions)).toEqual(['6.0', '7.0', '7.1'])
  })

  it('manifest 结构非法抛出', async () => {
    await expect(
      publishFromManifest({
        manifest: { resources: { bad: { ext: 'zip', assets: { default: 'x' } } } },
        ghClient: makeGhStub()
      })
    ).rejects.toThrow(/version/)
  })

  it('本地缺失且 sources 声明在线来源时，经 fetchLocalPath 自动获取后上传', async () => {
    const dir = makeTempDir('publish-online-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'ffmpeg.json'),
      JSON.stringify({
        resourceId: 'ffmpeg',
        type: 'tool',
        upstream: { kind: 'online', provider: 'BtbN/FFmpeg-Builds' }
      }),
      'utf8'
    )
    // fetchLocalPath 返回临时下载产物（模拟 online 下载 + 重打包）
    const fetched = writeFakeAsset(dir, 'fetched-ffmpeg.zip', 'online-bin')
    const fetchLocalPath = vi.fn(async () => fetched)
    const gh = makeGhStub()

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: { version: 'master-20260827', ext: 'zip', assets: { 'win32-x64': null } }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 0,
      ghClient: gh,
      enforceHygieneGuard: false,
      fetchLocalPath
    })

    expect(fetchLocalPath).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'ffmpeg', platformKey: 'win32-x64' })
    )
    expect(summary.uploaded.map(u => u.name)).toContain('ffmpeg-master-20260827-win32-x64.zip')
    expect(summary.missing).toHaveLength(0)
  })

  it('在线获取抛错时计入 errors 而非崩溃', async () => {
    const dir = makeTempDir('publish-online-err-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'ffmpeg.json'),
      JSON.stringify({
        resourceId: 'ffmpeg',
        type: 'tool',
        upstream: { kind: 'online', provider: 'BtbN/FFmpeg-Builds' }
      }),
      'utf8'
    )
    const fetchLocalPath = vi.fn(async () => {
      throw new Error('网络抖动')
    })
    const gh = makeGhStub()

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: { version: 'master-20260827', ext: 'zip', assets: { 'win32-x64': null } }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 0,
      ghClient: gh,
      enforceHygieneGuard: false,
      fetchLocalPath
    })

    expect(summary.errors).toHaveLength(1)
    expect(summary.errors[0].message).toMatch(/网络抖动/)
    expect(gh.uploadAsset).not.toHaveBeenCalled()
  })

  it('配置 R2 时同步上传资产到 Cloudflare R2 并执行版本裁剪', async () => {
    const dir = makeTempDir('publish-r2-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'llama-cpp.json'),
      JSON.stringify({ resourceId: 'llama-cpp', type: 'tool' }),
      'utf8'
    )

    const localAsset = writeFakeAsset(dir, 'llama-win.zip', 'llama-bin')
    const gh = makeGhStub()
    const r2 = {
      isConfigured: vi.fn(() => true),
      uploadAsset: vi.fn(async ({ name }) => ({
        uploaded: true,
        targetKey: `firefly-resources/${name}`,
        size: 1024
      })),
      deleteAssets: vi.fn(async () => {})
    }

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          'llama-cpp': {
            version: 'b1000',
            ext: 'zip',
            assets: { 'win32-x64': localAsset }
          }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 1,
      ghClient: gh,
      enforceHygieneGuard: false,
      r2Client: r2
    })

    expect(gh.uploadAsset).toHaveBeenCalledTimes(1)
    expect(r2.uploadAsset).toHaveBeenCalledTimes(1)
    expect(r2.uploadAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'llama-cpp-b1000-win32-x64.zip',
        localPath: localAsset,
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
      })
    )
    expect(summary.r2Uploaded).toHaveLength(1)
  })

  it('R2 上传校验 x-amz-meta-sha256：同体积但远端缺失或哈希不匹配时严禁跳过', async () => {
    const r2 = require('../../lib/r2')
    const dir = makeTempDir('r2-sha-')
    const localAsset = writeFakeAsset(dir, 'same-size.zip', 'payload-v2-same-len')
    const expectedSha = 'a'.repeat(64)

    // 1. 远端同体积但缺失 x-amz-meta-sha256 -> 必须重传并写入 metadata
    const putHeaders1 = []
    const reqMissingMeta = vi.fn(async (method, _key, opts) => {
      if (method === 'HEAD') {
        return {
          statusCode: 200,
          headers: { 'content-length': String(fs.statSync(localAsset).size) }
        }
      }
      if (method === 'PUT') {
        opts.bodyStream.destroy()
        putHeaders1.push(opts.headers)
        return { statusCode: 200, headers: {}, body: '' }
      }
      throw new Error(`unexpected ${method}`)
    })
    const res1 = await r2.uploadAsset(
      { localPath: localAsset, name: 'same-size.zip', force: false, sha256: expectedSha },
      { requestFn: reqMissingMeta }
    )
    expect(res1.uploaded).toBe(true)
    expect(putHeaders1).toHaveLength(1)
    expect(putHeaders1[0]['x-amz-meta-sha256']).toBe(expectedSha)

    // 2. 远端同体积但哈希不一致 -> 必须重传
    const putHeaders2 = []
    const reqWrongSha = vi.fn(async (method, _key, opts) => {
      if (method === 'HEAD') {
        return {
          statusCode: 200,
          headers: {
            'content-length': String(fs.statSync(localAsset).size),
            'x-amz-meta-sha256': 'b'.repeat(64)
          }
        }
      }
      if (method === 'PUT') {
        opts.bodyStream.destroy()
        putHeaders2.push(opts.headers)
        return { statusCode: 200, headers: {}, body: '' }
      }
      throw new Error(`unexpected ${method}`)
    })
    const res2 = await r2.uploadAsset(
      { localPath: localAsset, name: 'same-size.zip', force: false, sha256: expectedSha },
      { requestFn: reqWrongSha }
    )
    expect(res2.uploaded).toBe(true)
    expect(putHeaders2).toHaveLength(1)

    // 3. 远端同体积且哈希一致 -> 幂等跳过
    const reqMatching = vi.fn(async method => {
      if (method === 'HEAD') {
        return {
          statusCode: 200,
          headers: {
            'content-length': String(fs.statSync(localAsset).size),
            'x-amz-meta-sha256': expectedSha
          }
        }
      }
      throw new Error(`should not ${method}`)
    })
    const res3 = await r2.uploadAsset(
      { localPath: localAsset, name: 'same-size.zip', force: false, sha256: expectedSha },
      { requestFn: reqMatching }
    )
    expect(res3.skipped).toBe(true)
  })

  it('主发布成功但 R2 上传失败（r2Errors 非空）时必须阻断版本裁剪', async () => {
    const dir = makeTempDir('pub-r2-err-')
    const sourcesRoot = path.join(dir, 'sources')
    const indexPath = path.join(dir, 'index.json')
    fs.mkdirSync(sourcesRoot)
    fs.writeFileSync(
      path.join(sourcesRoot, 'llama-cpp.json'),
      JSON.stringify({ resourceId: 'llama-cpp', type: 'tool' }),
      'utf8'
    )
    // 预置旧版本，正常情况下 keep=1 会将其裁剪
    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        schemaVersion: 1,
        tag: 'resources',
        updatedAt: '2026-01-01T00:00:00Z',
        resources: {
          'llama-cpp': {
            type: 'tool',
            latest: 'b999',
            versions: {
              b999: {
                'win32-x64': {
                  name: 'llama-cpp-b999-win32-x64.zip',
                  sha256: '0'.repeat(64),
                  size: 100
                }
              }
            }
          }
        }
      }),
      'utf8'
    )

    const localAsset = writeFakeAsset(dir, 'llama-win.zip', 'llama-bin-v2')
    const gh = makeGhStub()
    const r2 = {
      isConfigured: vi.fn(() => true),
      uploadAsset: vi.fn(async () => {
        throw new Error('R2 503 Service Unavailable')
      }),
      deleteAssets: vi.fn(async () => {})
    }

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          'llama-cpp': {
            version: 'b1000',
            ext: 'zip',
            assets: { 'win32-x64': localAsset }
          }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 1,
      ghClient: gh,
      enforceHygieneGuard: false,
      r2Client: r2
    })

    expect(summary.errors).toHaveLength(0)
    expect(summary.r2Errors).toHaveLength(1)
    expect(summary.pruneSkipped).toHaveLength(1)
    expect(gh.deleteAssets).not.toHaveBeenCalled()
    expect(r2.deleteAssets).not.toHaveBeenCalled()
  })

  it('R2 实际上传后自动触发双层 CDN 缓存刷新（透传完整 sha256），skipped 时不触发', async () => {
    const dir = makeTempDir('publish-cdn-purge-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)

    const uploadedFile = writeFakeAsset(dir, 'a.zip', 'new-binary-content')
    const skippedFile = writeFakeAsset(dir, 'b.zip', 'same-binary-content')
    const gh = makeGhStub()
    const r2 = {
      isConfigured: vi.fn(() => true),
      uploadAsset: vi.fn(async ({ name }) => {
        if (name.includes('darwin')) return { skipped: true, size: 19 }
        return { skipped: false, uploaded: true, size: 18 }
      }),
      deleteAssets: vi.fn(async () => {})
    }
    const cdnPurge = {
      isConfigured: vi.fn(() => true),
      purgeUploadedAssets: vi.fn(async assets => ({
        skipped: false,
        cloudflare: { configured: true, purged: assets.length * 2, errors: [] },
        edgeone: { configured: true, purged: assets.length * 2, errors: [] },
        errors: []
      }))
    }

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: {
            version: '7.1',
            ext: 'zip',
            assets: {
              'win32-x64': uploadedFile,
              'darwin-arm64': skippedFile
            }
          }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 0,
      ghClient: gh,
      r2Client: r2,
      cdnPurgeClient: cdnPurge,
      enforceHygieneGuard: false
    })

    expect(cdnPurge.purgeUploadedAssets).toHaveBeenCalledTimes(1)
    const purgedArgs = cdnPurge.purgeUploadedAssets.mock.calls[0][0]
    expect(purgedArgs).toHaveLength(1)
    expect(purgedArgs[0].name).toBe('ffmpeg-7.1-win32-x64.zip')
    expect(purgedArgs[0].sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(summary.cdnPurge.cloudflare.purged).toBe(2)
    expect(summary.cdnPurge.edgeone.purged).toBe(2)
  })

  it('CDN 刷新抛出异常时不阻断 index.json 落盘，并记录到 summary.cdnPurge.errors', async () => {
    const dir = makeTempDir('publish-cdn-err-')
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} }),
      'utf8'
    )
    const sourcesRoot = path.join(dir, 'sources')
    fs.mkdirSync(sourcesRoot)

    const localAsset = writeFakeAsset(dir, 'c.zip', 'content-c')
    const gh = makeGhStub()
    const r2 = {
      isConfigured: vi.fn(() => true),
      uploadAsset: vi.fn(async () => ({ skipped: false, uploaded: true, size: 9 })),
      deleteAssets: vi.fn(async () => {})
    }
    const cdnPurge = {
      isConfigured: vi.fn(() => true),
      purgeUploadedAssets: vi.fn(async () => {
        throw new Error('CDN network timeout')
      })
    }

    const summary = await publishFromManifest({
      manifest: {
        resources: {
          ffmpeg: {
            version: '7.2',
            ext: 'zip',
            assets: { 'win32-x64': localAsset }
          }
        }
      },
      sourcesRoot,
      indexPath,
      dryRun: false,
      keep: 0,
      ghClient: gh,
      r2Client: r2,
      cdnPurgeClient: cdnPurge,
      enforceHygieneGuard: false
    })

    expect(summary.errors).toHaveLength(0)
    expect(summary.cdnPurge.errors).toEqual(['CDN network timeout'])
    const saved = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    expect(saved.resources.ffmpeg.latest).toBe('7.2')
  })
})
