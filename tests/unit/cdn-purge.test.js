import { describe, it, expect, vi } from 'vitest'

import {
  buildPurgeUrls,
  buildTencentTc3Headers,
  purgeCloudflareUrls,
  purgeEdgeOneUrls,
  purgeUploadedAssets,
  isConfigured
} from '../../lib/cdn-purge.js'

describe('cdn-purge（双层 CDN 自动缓存刷新）', () => {
  it('buildPurgeUrls 为每个资产生成裸路径与 ?v=<8位sha256> 路径并去重', () => {
    const sha = 'a1eccab2edda5fdf8701013bce592fcf52a151eb853751c02676208feaf4947c'
    const urls = buildPurgeUrls(
      [
        { name: 'tts-std-e43ab9e3-1.0.1.zip', sha256: sha },
        { name: '/tts-std-e43ab9e3-1.0.1.zip', sha256: sha.toUpperCase() },
        { name: 'plain-asset.zip' },
        { name: '' }
      ],
      { baseUrl: 'https://download.iocn.cn/', prefix: '/firefly-resources/' }
    )

    expect(urls).toEqual([
      'https://download.iocn.cn/firefly-resources/tts-std-e43ab9e3-1.0.1.zip',
      'https://download.iocn.cn/firefly-resources/tts-std-e43ab9e3-1.0.1.zip?v=a1eccab2',
      'https://download.iocn.cn/firefly-resources/plain-asset.zip'
    ])
  })

  it('purgeUploadedAssets 严格按 先 Cloudflare 源站层 -> 等待 -> 后 EdgeOne 边缘层 顺序执行', async () => {
    const callOrder = []
    const fetchFn = vi.fn(async (url, init) => {
      if (String(url).includes('api.cloudflare.com')) {
        callOrder.push('cloudflare')
        const body = JSON.parse(init.body)
        expect(body.files).toEqual([
          'https://yonuc-ai-folder-r2.iocn.cn/firefly-resources/nsfw-img-1.0.1.zip',
          'https://yonuc-ai-folder-r2.iocn.cn/firefly-resources/nsfw-img-1.0.1.zip?v=6462440e'
        ])
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, errors: [] })
        }
      }
      if (String(url).includes('teo.tencentcloudapi.com')) {
        callOrder.push('edgeone')
        const body = JSON.parse(init.body)
        expect(body.ZoneId).toBe('zone-eo-1')
        expect(body.Type).toBe('purge_url')
        expect(body.Method).toBe('delete')
        expect(body.Targets).toEqual([
          'https://download.iocn.cn/firefly-resources/nsfw-img-1.0.1.zip',
          'https://download.iocn.cn/firefly-resources/nsfw-img-1.0.1.zip?v=6462440e'
        ])
        expect(init.headers.Authorization).toMatch(/^TC3-HMAC-SHA256 Credential=sid-1\//)
        expect(init.headers['X-TC-Action']).toBe('CreatePurgeTask')
        return {
          ok: true,
          status: 200,
          json: async () => ({ Response: { RequestId: 'req-1', FailedList: [], JobId: 'job-1' } })
        }
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const sleepFn = vi.fn(async ms => {
      callOrder.push(`sleep:${ms}`)
    })

    const env = {
      CF_ZONE_ID: 'zone-cf-1',
      CF_API_TOKEN: 'cf-tok-1',
      EDGEONE_ZONE_ID: 'zone-eo-1',
      TENCENTCLOUD_SECRET_ID: 'sid-1',
      TENCENTCLOUD_SECRET_KEY: 'skey-1'
    }

    expect(isConfigured(env)).toBe(true)

    const res = await purgeUploadedAssets(
      [
        {
          name: 'nsfw-img-1.0.1.zip',
          sha256: '6462440e4f326428b07abea5425ebe06c252ec49a0fa317749e7484f17084714'
        }
      ],
      { env, fetchFn, sleepFn, settleDelayMs: 2500, nowMs: 1700000000000 }
    )

    expect(callOrder).toEqual(['cloudflare', 'sleep:2500', 'edgeone'])
    expect(res.skipped).toBe(false)
    expect(res.cloudflare).toEqual({ configured: true, purged: 2, errors: [] })
    expect(res.edgeone).toEqual({ configured: true, purged: 2, errors: [] })
    expect(res.errors).toEqual([])
  })

  it('Cloudflare 超过 30 条 URL 时自动分批刷新', async () => {
    const batches = []
    const fetchFn = vi.fn(async (_url, init) => {
      batches.push(JSON.parse(init.body).files.length)
      return { ok: true, status: 200, json: async () => ({ success: true, errors: [] }) }
    })

    const urls = Array.from(
      { length: 65 },
      (_, i) => `https://yonuc-ai-folder-r2.iocn.cn/a-${i}.zip`
    )
    const res = await purgeCloudflareUrls(
      urls,
      { zoneId: 'z1', apiToken: 't1', originBaseUrl: 'https://yonuc-ai-folder-r2.iocn.cn' },
      { fetchFn }
    )

    expect(batches).toEqual([30, 30, 5])
    expect(res.purged).toBe(65)
    expect(res.errors).toEqual([])
  })

  it('未配置任何 CDN 凭证时安全跳过且不发网络请求', async () => {
    const fetchFn = vi.fn()
    const env = {}
    expect(isConfigured(env)).toBe(false)

    const res = await purgeUploadedAssets([{ name: 'a.zip', sha256: '0'.repeat(64) }], {
      env,
      fetchFn
    })

    expect(res.skipped).toBe(true)
    expect(res.reason).toBe('unconfigured')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('EdgeOne 返回 Error 或 FailedList 时正确记录错误且不抛出未捕获异常', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          Response: { RequestId: 'r1', FailedList: ['https://download.iocn.cn/a.zip'] }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          Response: { Error: { Code: 'AuthFailure', Message: 'bad key' } }
        })
      })

    const cfg = {
      zoneId: 'z-eo',
      secretId: 'sid',
      secretKey: 'skey',
      edgeBaseUrl: 'https://download.iocn.cn'
    }

    const r1 = await purgeEdgeOneUrls(
      ['https://download.iocn.cn/a.zip', 'https://download.iocn.cn/b.zip'],
      cfg,
      { fetchFn, nowMs: 1700000000000 }
    )
    expect(r1.purged).toBe(1)
    expect(r1.errors).toHaveLength(1)
    expect(r1.errors[0]).toContain('部分 URL 刷新失败')

    const r2 = await purgeEdgeOneUrls(['https://download.iocn.cn/c.zip'], cfg, {
      fetchFn,
      nowMs: 1700000000000
    })
    expect(r2.purged).toBe(0)
    expect(r2.errors[0]).toContain('AuthFailure')
  })

  it('buildTencentTc3Headers 生成确定性 TC3-HMAC-SHA256 签名头', () => {
    const headers = buildTencentTc3Headers({
      host: 'teo.tencentcloudapi.com',
      service: 'teo',
      action: 'CreatePurgeTask',
      version: '2022-09-01',
      payload: '{"ZoneId":"zone-1"}',
      secretId: 'AKIDtest',
      secretKey: 'SECRETtest',
      nowMs: 1700000000000
    })

    expect(headers['X-TC-Timestamp']).toBe('1700000000')
    expect(headers['X-TC-Version']).toBe('2022-09-01')
    expect(headers.Authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=AKIDtest\/2023-11-14\/teo\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/
    )
  })
})
