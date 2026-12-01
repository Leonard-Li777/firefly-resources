import { describe, it, expect, vi } from 'vitest'
import crypto from 'node:crypto'
import {
  signHotEngineEnvelope,
  verifyHotEngineEnvelope,
  publishHotEngineSingleWriter,
  mergeEngineIndexConcurrently,
  HOT_ENGINE_DOMAIN
} from '../../lib/hot-engines.js'

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

describe('AC-07: 单写者热更信封发布、权限隔离与双上游并发索引合并', () => {
  it('非 release 分支或缺失私钥立即 Fail-Closed', async () => {
    const r2 = { putObject: vi.fn(), headObject: vi.fn() }
    const dispatch = vi.fn()
    await expect(
      publishHotEngineSingleWriter({
        branch: 'master',
        engineId: 'firefly-omni',
        payload: {
          engineId: 'firefly-omni',
          version: '0.2.0',
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {}
        },
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        r2Client: r2,
        dispatchFn: dispatch
      })
    ).rejects.toMatchObject({ code: 'ERR_HOT_SIGN_BRANCH_FORBIDDEN' })

    await expect(
      publishHotEngineSingleWriter({
        branch: 'release',
        engineId: 'firefly-omni',
        payload: {
          engineId: 'firefly-omni',
          version: '0.2.0',
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {}
        },
        privateKeyPem: '',
        publicKeyPem: pubPem,
        r2Client: r2,
        dispatchFn: dispatch
      })
    ).rejects.toMatchObject({ code: 'ERR_HOT_SIGN_KEY_MISSING' })

    expect(r2.putObject).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('双引擎并发发布互不覆盖、先包 HEAD 200 后信封、no-cache、seq 单调且签后自检通过', async () => {
    const ops = []
    const store = new Map()
    const r2 = {
      putObject: vi.fn(async (key, body, opts) => {
        ops.push({ op: 'PUT', key, cacheControl: opts?.cacheControl })
        store.set(key, body)
      }),
      headObject: vi.fn(async key => {
        ops.push({ op: 'HEAD', key })
        return { statusCode: store.has(key) ? 200 : 404 }
      })
    }
    const dispatches = []

    const [omniRes, engRes] = await Promise.all([
      publishHotEngineSingleWriter({
        branch: 'release',
        engineId: 'firefly-omni',
        payload: {
          engineId: 'firefly-omni',
          version: '0.2.0',
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {
            'win32-x64': {
              name: 'firefly-omni-v0.2.0-win32-x64.zip',
              sha256: 'a'.repeat(64),
              size: 10,
              uncompressedSize: 20
            }
          }
        },
        archiveUploads: [
          { assetName: 'firefly-omni-v0.2.0-win32-x64.zip', body: Buffer.from('omni') }
        ],
        prevEnvelope: { seq: 4 },
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        r2Client: r2,
        dispatchFn: async d => dispatches.push(d)
      }),
      publishHotEngineSingleWriter({
        branch: 'release',
        engineId: 'firefly-ai-engine',
        payload: {
          engineId: 'firefly-ai-engine',
          version: '1.1.0',
          minDesktopVersion: '4.0.0',
          revokedVersions: [],
          platforms: {
            'win32-x64': {
              name: 'firefly-ai-engine-v1.1.0-win32-x64.zip',
              sha256: 'b'.repeat(64),
              size: 10,
              uncompressedSize: 20
            }
          }
        },
        archiveUploads: [
          { assetName: 'firefly-ai-engine-v1.1.0-win32-x64.zip', body: Buffer.from('eng') }
        ],
        prevEnvelope: { seq: 2 },
        privateKeyPem: privPem,
        publicKeyPem: pubPem,
        r2Client: r2,
        dispatchFn: async d => dispatches.push(d)
      })
    ])

    expect(omniRes.envelopeKey).toBe('firefly-resources/hot-engines/firefly-omni.json')
    expect(engRes.envelopeKey).toBe('firefly-resources/hot-engines/firefly-ai-engine.json')
    expect(omniRes.envelope.seq).toBe(5)
    expect(engRes.envelope.seq).toBe(3)
    expect(omniRes.envelope.domain).toBe(HOT_ENGINE_DOMAIN)
    expect(verifyHotEngineEnvelope(omniRes.envelope, pubPem)).toBe(true)
    expect(verifyHotEngineEnvelope(engRes.envelope, pubPem)).toBe(true)
    expect(dispatches).toHaveLength(2)

    const omniHeadIdx = ops.findIndex(o => o.op === 'HEAD' && o.key.includes('firefly-omni-v0.2.0'))
    const omniEnvIdx = ops.findIndex(
      o => o.op === 'PUT' && o.key.endsWith('hot-engines/firefly-omni.json')
    )
    expect(omniHeadIdx).toBeGreaterThanOrEqual(0)
    expect(omniEnvIdx).toBeGreaterThan(omniHeadIdx)
    expect(ops[omniEnvIdx].cacheControl).toBe('no-cache')
  })

  it('公开仓 index.json 双上游并发合并保留 SemVer 更高者，同版异哈希拒绝', () => {
    const base = {
      schema: 1,
      resources: {
        'firefly-omni': {
          type: 'engine',
          latest: 'v0.2.0',
          versions: {
            'v0.2.0': { 'win32-x64': { name: 'o.zip', sha256: 'a'.repeat(64), size: 1 } }
          }
        }
      }
    }
    const mergedOlder = mergeEngineIndexConcurrently({
      remoteIndex: base,
      engineId: 'firefly-omni',
      version: 'v0.1.9',
      platforms: { 'win32-x64': { name: 'o19.zip', sha256: 'c'.repeat(64), size: 1 } }
    })
    expect(mergedOlder.resources['firefly-omni'].latest).toBe('v0.2.0')

    expect(() =>
      mergeEngineIndexConcurrently({
        remoteIndex: base,
        engineId: 'firefly-omni',
        version: 'v0.2.0',
        platforms: { 'win32-x64': { name: 'o.zip', sha256: 'f'.repeat(64), size: 1 } }
      })
    ).toThrowError(/同版异哈希冲突/)
  })
})
