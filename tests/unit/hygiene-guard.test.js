import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'

import { publishFromManifest } from '../../lib/publish.js'
import {
  assertPublicAssetAllowed,
  inspectBlindedZipArchive,
  ERR_CODE
} from '../../lib/hygiene-guard.js'

function makeZipWithPython(zipPath, entries) {
  const pyCode = `
import sys, json, zipfile, base64
zip_path = sys.argv[1]
entries = json.loads(sys.argv[2])
with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED) as zf:
    for item in entries:
        zf.writestr(item['name'], base64.b64decode(item['b64']))
`
  const payload = JSON.stringify(
    entries.map(e => ({
      name: e.name,
      b64: Buffer.isBuffer(e.data)
        ? e.data.toString('base64')
        : Buffer.from(e.data).toString('base64')
    }))
  )
  execFileSync('python', ['-c', pyCode, zipPath, payload], { stdio: 'pipe' })
}

describe('AC-01: public-repo-hygiene-guard（全 7 包白名单 + 防炸弹 + 零上传）', () => {
  it('放行含合法 FFPC 魔数的 nsfw-txt-71e9aaa6、chinese-clip 与 llama-cpp', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-ok-'))
    const nsfwZip = path.join(dir, 'nsfw-txt-71e9aaa6-1.3.0.zip')
    makeZipWithPython(nsfwZip, [
      { name: 'model.ffpc', data: Buffer.concat([Buffer.from('FFPC'), Buffer.from([1, 2, 3, 4])]) },
      { name: 'manifest.json', data: JSON.stringify({ version: '1.3.0' }) },
      { name: 'README.md', data: '# blinded package' }
    ])
    const clipZip = path.join(dir, 'chinese-clip-int8-v6.zip')
    fs.writeFileSync(clipZip, 'clip-data')
    const llamaZip = path.join(dir, 'llama-cpp-b1000-win32-x64.zip')
    fs.writeFileSync(llamaZip, 'llama-data')

    const ghSpy = {
      listAssetNames: vi.fn(async () => []),
      ensureTag: vi.fn(),
      uploadAsset: vi.fn(),
      deleteAssets: vi.fn()
    }
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} })
    )

    const res = await publishFromManifest({
      manifest: {
        resources: {
          '71e9aaa6': { version: '1.3.0', ext: 'zip', assets: { default: nsfwZip } },
          'chinese-clip': { version: 'INT8-v6', ext: 'zip', assets: { default: clipZip } },
          'llama-cpp': { version: 'b1000', ext: 'zip', assets: { 'win32-x64': llamaZip } }
        }
      },
      indexPath,
      keep: 0,
      ghClient: ghSpy
    })

    expect(res.uploaded).toHaveLength(3)
    expect(ghSpy.uploadAsset).toHaveBeenCalledTimes(3)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('拦截 emb-pro-391b9a03 含明文 .onnx / 改名载荷 / 嵌套 zip，ghUploadSpy === 0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-evil-'))
    const ghSpy = {
      listAssetNames: vi.fn(async () => []),
      ensureTag: vi.fn(),
      uploadAsset: vi.fn(),
      deleteAssets: vi.fn()
    }
    const indexPath = path.join(dir, 'index.json')
    fs.writeFileSync(
      indexPath,
      JSON.stringify({ schema: 1, containerTag: 'resources', updatedAt: '', resources: {} })
    )

    // 1. 含明文 .onnx
    const evilOnnx = path.join(dir, 'emb-pro-391b9a03-evil.zip')
    makeZipWithPython(evilOnnx, [
      { name: 'model.ffpc', data: Buffer.from('FFPC1234') },
      { name: 'leak.onnx', data: Buffer.from('fake-onnx') }
    ])
    await expect(
      publishFromManifest({
        manifest: {
          resources: {
            'emb-pro-391b9a03': { version: '1.0.0', ext: 'zip', assets: { default: evilOnnx } }
          }
        },
        indexPath,
        ghClient: ghSpy
      })
    ).rejects.toMatchObject({ code: ERR_CODE })
    expect(ghSpy.uploadAsset).toHaveBeenCalledTimes(0)

    // 2. 改名二进制载荷（.txt 藏二进制 NUL 字节）
    const evilRenamed = path.join(dir, 'nsfw-img-d1a5b4e4-evil.zip')
    makeZipWithPython(evilRenamed, [
      { name: 'model.ffpc', data: Buffer.from('FFPC1234') },
      { name: 'disguised.txt', data: Buffer.from([0x08, 0x00, 0x12, 0x00, 0x50, 0x4b]) }
    ])
    expect(() => inspectBlindedZipArchive(evilRenamed, 'nsfw-img-d1a5b4e4')).toThrowError(
      /伪装扩展名二进制载荷/
    )

    // 3. 嵌套 zip
    const evilNested = path.join(dir, 'nsfw-img-d1a5b4e4-nested.zip')
    makeZipWithPython(evilNested, [
      { name: 'model.ffpc', data: Buffer.from('FFPC1234') },
      { name: 'inner.zip', data: Buffer.from('PK\x03\x04inner') }
    ])
    expect(() => inspectBlindedZipArchive(evilNested, 'nsfw-img-d1a5b4e4')).toThrowError(
      /禁止嵌套压缩包/
    )

    // 4. 私有 ID / -raw 后缀被默认拒绝；WeMM 双 Server 在公开白名单中放行
    expect(() =>
      assertPublicAssetAllowed({
        resourceId: 'wemm-embed-server',
        assetName: 'wemm-embed-server-v1.0.0-win32-x64.zip'
      })
    ).not.toThrow()
    expect(() =>
      assertPublicAssetAllowed({
        resourceId: 'wemm-video-server',
        assetName: 'wemm-video-server-v1.0.0-win32-x64.zip'
      })
    ).not.toThrow()
    expect(() =>
      assertPublicAssetAllowed({ resourceId: 'ced-mini', assetName: 'ced-mini-1.0.0.zip' })
    ).toThrowError(/不在公开仓白名单注册表中/)
    expect(() =>
      assertPublicAssetAllowed({ resourceId: 'nsfw-l3-raw', assetName: 'nsfw-l3-raw-1.0.0.zip' })
    ).toThrowError(/禁止将 -raw 明文母本发布至公开仓/)

    expect(ghSpy.uploadAsset).toHaveBeenCalledTimes(0)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})
