import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { checkSameOrigin } from '../../worker/security.js'
import { forwardSite, isSitePath } from './site.js'

const SITE = 'https://ark.kaltsit.dev'
const FEEDBACK_PREFIX = '/api/feedback'
const PRTS_GACHA_PATH = '/api/gamedata/prts-gacha'
const TOKEN = 'a'.repeat(43)
const call = (path: string, init?: RequestInit) => new Request(`app://arkrecord${path}`, init)
const ok = () => vi.fn(async (_url: string, _init: RequestInit) => Response.json({ a: 1 }, { headers: { 'set-cookie': 'a=b' } }))

describe('forwardSite', () => {
  it('地址和 Worker 的一致', () => {
    expect(readFileSync('worker/feedback.ts', 'utf8')).toContain(`FEEDBACK_PREFIX = '${FEEDBACK_PREFIX}'`)
    expect(readFileSync('worker/gamedata.ts', 'utf8')).toContain(`PRTS_GACHA_PATH = '${PRTS_GACHA_PATH}'`)
  })

  it('卡池表、提交反馈、查看回复转发到网站，能通过 Worker 的同源检查，不带 Cookie、不跟随跳转', async () => {
    const id = `${FEEDBACK_PREFIX}/FB-AAAAA-11111`
    for (const request of [call(PRTS_GACHA_PATH), call(FEEDBACK_PREFIX, { method: 'POST', body: '{"a":1}' }), call(id, { headers: { 'x-feedback-token': TOKEN } })]) {
      const fetcher = ok()
      const { pathname } = new URL(request.url)
      expect(isSitePath(pathname)).toBe(true)
      const res = await forwardSite(request, SITE, fetcher)
      expect(await res.json()).toEqual({ a: 1 })
      expect(res.headers.get('set-cookie')).toBeNull()
      const [url, init] = fetcher.mock.calls[0]!
      expect(url).toBe(`${SITE}${pathname}`)
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
      const sent = new Request(url, init)
      expect(checkSameOrigin(sent)).toBeNull()
      // 凭证只在查看回复时带
      expect(sent.headers.get('x-feedback-token')).toBe(pathname === id ? TOKEN : null)
    }
  })

  it('其他地址、带查询参数、方法不对、内容太大：不发请求', async () => {
    const fetcher = ok()
    const status = async (request: Request) => (await forwardSite(request, SITE, fetcher)).status
    expect(await status(call('/api/gamedata/other'))).toBe(404)
    expect(await status(call(`${PRTS_GACHA_PATH}?x=1`))).toBe(404)
    expect(await status(call('/api/feedback/../admin/stats'))).toBe(404)
    expect(await status(call('/api/feedback/x'))).toBe(404)
    expect(await status(call('/api/feedback'))).toBe(404)
    expect(await status(call('/api/feedback', { method: 'POST', body: 'x'.repeat(8193) }))).toBe(413)
    expect((await forwardSite(call(PRTS_GACHA_PATH), undefined, fetcher)).status).toBe(503)
    expect(fetcher).not.toHaveBeenCalled()
    expect(isSitePath('/api/admin/stats')).toBe(false)
  })

  it('网站的错误码原样交给页面；网络出错返回 502', async () => {
    const limited = vi.fn(async () => new Response('{}', { status: 429, headers: { 'x-arkrecord-proxy': 'rate_limited' } }))
    const res = await forwardSite(call('/api/feedback', { method: 'POST', body: '{}' }), SITE, limited)
    expect([res.status, res.headers.get('x-arkrecord-proxy')]).toEqual([429, 'rate_limited'])
    const down = vi.fn(async () => {
      throw new TypeError('x')
    })
    expect((await forwardSite(call(PRTS_GACHA_PATH), SITE, down)).status).toBe(502)
  })
})
