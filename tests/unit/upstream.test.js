import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  BTBN_TEMPLATES,
  getBtbNTemplate,
  getBtbNSnapshot,
  getBtbNMasterVersion,
  btbNSupports,
  fetchBtbNSingle,
  findExecutable,
  validateGplLicenseFile,
  repackZipSingle
} from '../../lib/upstream.js'

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe('upstream（BtbN 在线来源）', () => {
  it('平台模板覆盖 win/linux 双架构，不含 macOS', () => {
    expect(Object.keys(BTBN_TEMPLATES).sort()).toEqual(
      ['linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'].sort()
    )
    expect(BTBN_TEMPLATES['win32-x64'].kind).toBe('zip')
    expect(BTBN_TEMPLATES['linux-x64'].kind).toBe('tar.xz')
    expect(btbNSupports('win32-arm64')).toBe(true)
    expect(btbNSupports('darwin-arm64')).toBe(false)
  })

  it('从 latest release 的 published_at 派生 master-YYYYMMDD 版本', async () => {
    const fetchText = vi.fn(async () => JSON.stringify({ published_at: '2026-08-27T17:13:10Z' }))
    const version = await getBtbNMasterVersion({ fetchText })
    expect(version).toBe('master-20260827')
    expect(fetchText).toHaveBeenCalledWith(
      'https://api.github.com/repos/BtbN/FFmpeg-Builds/releases/latest'
    )
  })

  it('latest 查询失败时抛出', async () => {
    const fetchText = vi.fn(async () => null)
    await expect(getBtbNMasterVersion({ fetchText })).rejects.toThrow(/latest release/)
  })

  it('不支持平台返回 null（macOS 走本地兜底）', async () => {
    const out = await fetchBtbNSingle({
      resourceId: 'ffmpeg',
      version: 'master-20260827',
      platformKey: 'darwin-x64',
      cacheDir: makeTempDir('upext-')
    })
    expect(out).toBeNull()
  })

  it('findExecutable 在 bin/ 下定位目标二进制', () => {
    const dir = makeTempDir('upbin-')
    fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bin', 'ffprobe.exe'), 'x', 'utf8')
    expect(findExecutable(dir, 'ffprobe', '.exe')).toBe(path.join(dir, 'bin', 'ffprobe.exe'))
    expect(findExecutable(dir, 'ffmpeg', '.exe')).toBeNull()
  })

  it('repackZipSingle 将单文件打包为可列出的 zip', async () => {
    const dir = makeTempDir('upzip-')
    const exe = path.join(dir, 'ffmpeg.exe')
    fs.writeFileSync(exe, 'this-is-the-binary-body', 'utf8')
    const outZip = path.join(dir, 'ffmpeg-master-20260827-win32-x64.zip')
    repackZipSingle(exe, outZip, 'ffmpeg.exe')

    const { spawnSync } = await import('node:child_process')
    const listing = spawnSync('tar', ['-tf', outZip], { encoding: 'utf8' })
    expect(listing.status).toBe(0)
    expect(listing.stdout.trim()).toBe('ffmpeg.exe')
  })

  it('getBtbNTemplate 正确处理 master 与编号稳定分支（附带 -X.Y 后缀）并拒绝非法通道', () => {
    expect(getBtbNTemplate('win32-x64', 'master').name).toBe('ffmpeg-master-latest-win64-gpl.zip')
    expect(getBtbNTemplate('win32-x64', 'n8.1').name).toBe('ffmpeg-n8.1-latest-win64-gpl-8.1.zip')
    expect(getBtbNTemplate('linux-x64', 'n9.1').name).toBe(
      'ffmpeg-n9.1-latest-linux64-gpl-9.1.tar.xz'
    )
    expect(() => getBtbNTemplate('win32-x64', 'bad-channel')).toThrow(/非法 BtbN 通道/)
  })

  it('getBtbNSnapshot 从 assets[] 锁定同一快照的 updated_at/digest/size 并支持重试', async () => {
    let calls = 0
    const fetchText = vi.fn(async () => {
      calls++
      if (calls === 1) return null
      return JSON.stringify({
        assets: [
          {
            id: 9988,
            name: 'ffmpeg-n8.1-latest-win64-gpl-8.1.zip',
            updated_at: '2026-12-02T09:15:30Z',
            digest: 'sha256:abcdef0123456789',
            size: 123456,
            browser_download_url: 'https://example.com/ffmpeg-n8.1.zip'
          }
        ]
      })
    })
    const snap = await getBtbNSnapshot({
      platformKey: 'win32-x64',
      channel: 'n8.1',
      fetchText,
      retries: 3,
      retryDelayMs: 1
    })
    expect(calls).toBe(2)
    expect(snap.version).toBe('n8.1-20261202-0915')
    expect(snap.assetId).toBe(9988)
    expect(snap.digest).toBe('sha256:abcdef0123456789')
    expect(snap.size).toBe(123456)
  })

  it('validateGplLicenseFile 校验 GPLv3 最小体积与版本锚点', () => {
    const dir = makeTempDir('uplic-')
    const good = path.join(dir, 'LICENSE.txt')
    fs.writeFileSync(
      good,
      'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n' + 'a'.repeat(1100)
    )
    expect(() => validateGplLicenseFile(good)).not.toThrow()

    const bad = path.join(dir, 'BAD.txt')
    fs.writeFileSync(bad, 'MIT short')
    expect(() => validateGplLicenseFile(bad)).toThrow(/体积过小/)
  })

  it('getBtbNSnapshot 重试耗尽后直接抛错（不回退本地时间）', async () => {
    const fetchText = vi.fn(async () => null)
    await expect(
      getBtbNSnapshot({
        platformKey: 'win32-x64',
        channel: 'master',
        fetchText,
        retries: 2,
        retryDelayMs: 1
      })
    ).rejects.toThrow(/latest release/)
    expect(fetchText).toHaveBeenCalledTimes(2)
  })

  it('fetchBtbNSingle 校验快照 digest 不匹配时拒绝落位并清理 .part 临时文件', async () => {
    const dir = makeTempDir('updig-')
    const dep = {
      downloadFile: vi.fn(async (_url, dest) => {
        fs.writeFileSync(dest, 'corrupted-bytes', 'utf8')
      })
    }
    await expect(
      fetchBtbNSingle(
        {
          resourceId: 'ffmpeg',
          version: 'master-20261202-0915',
          platformKey: 'win32-x64',
          cacheDir: dir,
          snapshot: {
            digest: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
            downloadUrl: 'https://example.com/fake.zip'
          }
        },
        dep
      )
    ).rejects.toThrow(/SHA-256 不匹配/)
    const rawDir = path.join(dir, 'master-20261202-0915', 'win32-x64', 'raw')
    const leftovers = fs.readdirSync(rawDir).filter(f => f.includes('.part-'))
    expect(leftovers).toEqual([])
  })

  it('repackZipSingle 支持随单二进制一并打入 LICENSE.txt', async () => {
    const dir = makeTempDir('upziplic-')
    const exe = path.join(dir, 'ffmpeg.exe')
    const lic = path.join(dir, 'LICENSE.txt')
    fs.writeFileSync(exe, 'bin-body', 'utf8')
    fs.writeFileSync(lic, 'GNU GENERAL PUBLIC LICENSE\nVersion 3\n' + 'x'.repeat(1100), 'utf8')
    const outZip = path.join(dir, 'ffmpeg-n8.1-20261202-0915-win32-x64.zip')
    repackZipSingle(exe, outZip, 'ffmpeg.exe', [{ src: lic, name: 'LICENSE.txt' }])

    const { spawnSync } = await import('node:child_process')
    const listing = spawnSync('tar', ['-tf', outZip], { encoding: 'utf8' })
    expect(listing.status).toBe(0)
    const names = listing.stdout.trim().split(/\r?\n/).sort()
    expect(names).toEqual(['LICENSE.txt', 'ffmpeg.exe'])
  })

  it('fetchBtbNSingle 输出 zip 已存在时幂等复用（不重复重打包）', async () => {
    const dir = makeTempDir('uppid-')
    const extract = path.join(dir, 'extract-win32-x64', 'bin')
    fs.mkdirSync(extract, { recursive: true })
    fs.writeFileSync(path.join(extract, 'ffprobe.exe'), 'exe-body', 'utf8')
    const outZip = path.join(dir, 'ffprobe-master-20260827-win32-x64.zip')
    fs.writeFileSync(outZip, 'pre-existing-zip', 'utf8')
    const dep = { downloadFile: vi.fn() }
    const first = await fetchBtbNSingle(
      {
        resourceId: 'ffprobe',
        version: 'master-20260827',
        platformKey: 'win32-x64',
        cacheDir: dir
      },
      dep
    )
    expect(first).toBe(outZip)
    const retried = await fetchBtbNSingle(
      {
        resourceId: 'ffprobe',
        version: 'master-20260827',
        platformKey: 'win32-x64',
        cacheDir: dir
      },
      dep
    )
    expect(retried).toBe(outZip)
    expect(fs.readFileSync(outZip, 'utf8')).toBe('pre-existing-zip')
  })
})
