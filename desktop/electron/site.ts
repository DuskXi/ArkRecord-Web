/**
 * 桌面版要用到的其他网站接口：由主进程转发到网站（和 cloud.ts 同一个地址，规则也一样）。只有这几个，其余 /api/ 地址不转发：
 * - GET  /api/gamedata/prts-gacha   新卡池的 UP 名单：网站缓存的 PRTS 卡池表（worker/gamedata.ts），和账号无关；
 * - POST /api/feedback              用户在反馈页主动提交的内容；
 * - GET  /api/feedback/<编号>       查看自己那条的回复，凭证在请求头 x-feedback-token 里。
 * 不记日志、不带 Cookie、不跟随跳转。
 */
import type { CloudFetcher } from './cloud.js'

interface SiteRoute {
  method: 'GET' | 'POST'
  path: RegExp
  /** 响应体上限 */
  max: number
}

const FEEDBACK_ID = /^\/api\/feedback\/FB-[0-9A-Z]{5}-[0-9A-Z]{5}$/
const ROUTES: readonly SiteRoute[] = [
  { method: 'GET', path: /^\/api\/gamedata\/prts-gacha$/, max: 16 * 1024 * 1024 },
  { method: 'POST', path: /^\/api\/feedback$/, max: 64 * 1024 },
  { method: 'GET', path: FEEDBACK_ID, max: 64 * 1024 },
]
/** 和 worker/proxy.ts 的 MAX_FEEDBACK_BYTES 一样 */
const MAX_REQUEST_BYTES = 8192
const TIMEOUT_MS = 30_000
const PASS_HEADERS = ['content-type', 'x-arkrecord-proxy', 'retry-after']

const reply = (status: number, code: string) =>
  new Response(JSON.stringify({ proxy: code }), { status, headers: { 'content-type': 'application/json', 'x-arkrecord-proxy': code, 'cache-control': 'no-store' } })

/** 是不是归这里管的地址（不在名单里的也在这里返回 404，不会落到页面文件上） */
export const isSitePath = (pathname: string) => pathname.startsWith('/api/gamedata/') || pathname === '/api/feedback' || pathname.startsWith('/api/feedback/')

export async function forwardSite(request: Request, site: string | undefined, fetcher: CloudFetcher): Promise<Response> {
  const url = new URL(request.url)
  const route = ROUTES.find((r) => r.method === request.method && r.path.test(url.pathname))
  if (!route || url.search) return reply(404, 'not_found')
  if (!site) return reply(503, 'site_unavailable')

  // Worker 的同源检查没有 Origin 时看 Referer，见 cloud.ts 开头
  const headers: Record<string, string> = { 'x-arkrecord-client': '1', referer: `${site}/` }
  const token = request.headers.get('x-feedback-token')
  if (token && FEEDBACK_ID.test(url.pathname)) headers['x-feedback-token'] = token
  let body: ArrayBuffer | undefined
  if (route.method === 'POST') {
    body = await request.arrayBuffer()
    if (body.byteLength > MAX_REQUEST_BYTES) return reply(413, 'body_too_large')
    headers['content-type'] = 'application/json'
  }
  try {
    const res = await fetcher(`${site}${url.pathname}`, { method: route.method, headers, body, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (Number(res.headers.get('content-length') ?? '0') > route.max) return reply(502, 'bad_response')
    const data = await res.arrayBuffer()
    if (data.byteLength > route.max) return reply(502, 'bad_response')
    const out = new Headers({ 'cache-control': 'no-store' })
    for (const name of PASS_HEADERS) {
      const value = res.headers.get(name)
      if (value) out.set(name, value)
    }
    return new Response(data, { status: res.status, headers: out })
  } catch {
    return reply(502, 'upstream_unreachable')
  }
}
