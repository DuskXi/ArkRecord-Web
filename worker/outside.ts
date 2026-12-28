/**
 * 外站借用记录：其他网站或脚本想用本站的 /api/*，被同源检查（security.ts）拒绝时，记下是谁、想用哪个接口、多少次。
 * 维护者 2026-12-28 决定：量少就不管，多到有影响时据此决定要不要进一步限制。论证见 SECURITY.md 的“外站借用记录”。
 *
 * 和本站用户的统计完全分开：
 *   - 只有被拒绝的请求才会到这里；它们没有转发给鹰角，也不会进入同步统计；
 *   - 从本站页面发出的、直接在地址栏打开的请求都不记；
 *   - 存在单独的 Durable Object 实例里（idFromName('outside')），不和本站的统计放在一起；
 *   - 不记 IP、请求内容、token、UID、完整的网址和 User-Agent。
 * 请求头可以伪造，假装成本站页面的脚本不会出现在这里，由限速兜底。
 *
 * 被拒绝的请求可能很多，每次都写存储会先把免费额度用完，影响云同步。所以在内存里攒 20 秒再一起写，
 * 每天最多 200 种、写 10000 行，超过的并进“其他”或不再记。偶尔丢几次没关系。
 */
import { API_PREFIX } from './proxy'
import { cnDay, type SqlLike } from './stats'
import { findRoute } from './upstreams'

/** Durable Object 实例的名称 */
export const OUTSIDE = 'outside'

export interface OutsideHit {
  /** 来源网站的域名；没有来源时为空（多半是脚本） */
  source: string
  /** 想用哪个接口 */
  api: string
  reason: OutsideReason
  /** browser，或者脚本工具的名称 */
  client: string
  /** 没有来源时，请求从哪个网络运营商发出（比如某家云服务商）；有来源时为空 */
  network: string
  hits: number
  first: number
  last: number
}

const REASONS = ['preflight', 'missing_client_header', 'cross_origin'] as const
export type OutsideReason = (typeof REASONS)[number]
const OTHER = '（其他）'
const BATCH_MS = 20_000
const MAX_PENDING = 20
const MAX_KINDS = 200
export const MAX_WRITES = 10_000
const KEEP_DAYS = 180
const MAX_ROWS = 500

const APIS = ['stats', 'feedback', 'cloud', 'img', 'gamedata']
const SCRIPTS = /python-requests|aiohttp|httpx|python|curl|wget|node|undici|axios|go-http-client|okhttp|java|php|bot|spider|crawl/i

/** 只认名单里的接口，不把请求的网址原样记下来 */
function apiOf(pathname: string): string | null {
  if (pathname.startsWith(API_PREFIX)) {
    const [, name = '', path = ''] = /^([^/]*)(.*)$/.exec(pathname.slice(API_PREFIX.length)) ?? []
    return findRoute(name, path) ? `hg/${name}${path}` : 'hg'
  }
  return APIS.find((name) => pathname === `/api/${name}` || pathname.startsWith(`/api/${name}/`)) ?? null
}

/** 只留域名（扩展程序、本地文件等保留协议），路径和参数不要 */
function hostOf(value: string | null): string {
  if (!value) return ''
  try {
    const { protocol, hostname } = new URL(value)
    const host = /^https?:$/.test(protocol) ? hostname : `${protocol}//${hostname}`
    return /^[\w.:/[\]-]{1,100}$/.test(host) ? host : '?'
  } catch {
    // 本地文件、沙盒页面的 Origin 是 null
    return value === 'null' ? 'null' : '?'
  }
}

/** 这个被拒绝的请求要不要记、记什么；不该记的返回 null */
export function describeOutside(request: Request, url: URL, code: string | null, now = Date.now()): OutsideHit | null {
  const reason = request.method === 'OPTIONS' ? 'preflight' : REASONS.find((r) => r === code)
  const api = apiOf(url.pathname)
  if (!reason || !api) return null
  // same-origin：本站页面（比如很久没刷新的旧版）；none：有人直接在地址栏打开。都不是外站借用
  const site = request.headers.get('sec-fetch-site')
  if (site === 'same-origin' || site === 'none') return null
  const source = hostOf(request.headers.get('origin')) || hostOf(request.headers.get('referer'))
  if (source === url.hostname) return null
  const agent = request.headers.get('user-agent') ?? ''
  const script = SCRIPTS.exec(agent)?.[0].toLowerCase()
  const client = script ?? (site || agent.startsWith('Mozilla/') ? 'browser' : 'other')
  const network = source ? '' : String((request as { cf?: { asOrganization?: unknown } }).cf?.asOrganization ?? '').slice(0, 60)
  return { source, api, reason, client, network, hits: 1, first: now, last: now }
}

// ───────────── 在 Worker 的内存里攒一批 ─────────────

let pending = new Map<string, OutsideHit>()
let flushAt = 0

export function noteOutside(hit: OutsideHit, stats: DurableObjectNamespace, waitUntil: (promise: Promise<unknown>) => void): void {
  const keyOf = (h: OutsideHit) => JSON.stringify([h.source, h.api, h.reason, h.client, h.network])
  let next = hit
  if (!pending.has(keyOf(next)) && pending.size >= MAX_PENDING) next = { ...hit, source: OTHER, api: '', client: '', network: '' }
  const old = pending.get(keyOf(next))
  if (old) Object.assign(old, { hits: old.hits + 1, last: next.last })
  else pending.set(keyOf(next), next)

  // 已经有一批在等了。那次请求可能被平台中断，过点很久还没写就再安排一次
  if (hit.last < flushAt + 10_000) return
  flushAt = hit.last + BATCH_MS
  waitUntil(
    new Promise((resolve) => setTimeout(resolve, BATCH_MS)).then(async () => {
      const hits = [...pending.values()]
      pending = new Map()
      flushAt = 0
      await stats.get(stats.idFromName(OUTSIDE)).fetch('https://stats/outside', { method: 'POST', body: JSON.stringify(hits) }).catch(() => {})
    }),
  )
}

// ───────────── 存储（stats.ts 的 UsageStats，单独的实例） ─────────────

export function initOutsideSchema(sql: SqlLike): void {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS outside (day TEXT NOT NULL, source TEXT NOT NULL, api TEXT NOT NULL, reason TEXT NOT NULL, client TEXT NOT NULL, network TEXT NOT NULL, hits INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (day, source, api, reason, client, network))',
  )
}

export function parseOutside(body: unknown): OutsideHit[] | null {
  if (!Array.isArray(body) || body.length > MAX_PENDING + REASONS.length) return null
  const text = (v: unknown) => typeof v === 'string' && v.length <= 120
  const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0
  const ok = body.every((h: Record<string, unknown> | null) => h && text(h.source) && text(h.api) && REASONS.includes(h.reason as OutsideReason) && text(h.client) && text(h.network) && count(h.hits) && count(h.first) && count(h.last))
  return ok ? (body as OutsideHit[]) : null
}

export function recordOutside(sql: SqlLike, hits: readonly OutsideHit[], now = Date.now()): void {
  const day = cnDay(now)
  let kinds = Number(sql.exec('SELECT COUNT(*) AS n FROM outside WHERE day = ?', day).toArray()[0]?.n ?? 0)
  for (const h of hits) {
    const key = [day, h.source, h.api, h.reason, h.client, h.network]
    const known = sql.exec('SELECT 1 FROM outside WHERE day = ? AND source = ? AND api = ? AND reason = ? AND client = ? AND network = ?', ...key).toArray().length > 0
    if (!known && kinds >= MAX_KINDS) key.splice(1, 5, OTHER, '', h.reason, '', '')
    else if (!known) kinds++
    sql.exec(
      'INSERT INTO outside (day, source, api, reason, client, network, hits, first, last) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (day, source, api, reason, client, network) DO UPDATE SET hits = hits + excluded.hits, last = MAX(last, excluded.last)',
      ...key,
      h.hits,
      h.first,
      h.last,
    )
  }
}

/** 最近的记录，新的在前 */
export const readOutside = (sql: SqlLike) => sql.exec(`SELECT day, source, api, reason, client, network, hits, first, last FROM outside ORDER BY day DESC, hits DESC LIMIT ${MAX_ROWS}`).toArray()

/** 只由每天的闹钟执行 */
export const pruneOutside = (sql: SqlLike, now = Date.now()) => sql.exec('DELETE FROM outside WHERE day < ?', cnDay(now - KEEP_DAYS * 86_400_000))
