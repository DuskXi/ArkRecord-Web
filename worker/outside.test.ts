import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from './index'
import { describeOutside, initOutsideSchema, MAX_WRITES, OUTSIDE, type OutsideHit, parseOutside, pruneOutside, readOutside, recordOutside } from './outside'
import type { Env } from './proxy'
import { type SqlLike, UsageStats } from './stats'

function memorySql(): SqlLike {
  const db = new DatabaseSync(':memory:')
  return {
    exec(query, ...bindings) {
      const statement = db.prepare(query)
      if (/^\s*select/i.test(query)) return { toArray: () => statement.all(...bindings) }
      statement.run(...bindings)
      return { toArray: () => [] }
    },
  }
}

const SELF = 'https://ark.kaltsit.dev'
const GACHA = '/api/hg/ef/api/record/char/meta'
const EVIL = { origin: 'https://other.example', referer: 'https://other.example/page?uid=987654321', 'sec-fetch-site': 'cross-site', 'user-agent': 'Mozilla/5.0 X' }

/** 完整的 Worker，每个名称一个存储实例 */
function setup() {
  const sqls = new Map<string, SqlLike>()
  const calls: string[] = []
  const instances = new Map<string, UsageStats>()
  const env = {
    STATS: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        if (!instances.has(name)) {
          sqls.set(name, memorySql())
          const storage = { sql: sqls.get(name), getAlarm: async () => Date.now() + 1000, setAlarm: async () => {} }
          instances.set(name, new UsageStats({ storage, blockConcurrencyWhile: (run: () => unknown) => run() } as unknown as DurableObjectState))
        }
        return {
          fetch: (url: string, init?: RequestInit) => {
            calls.push(`${name} ${new URL(url).pathname}`)
            return instances.get(name)!.fetch(new Request(url, init))
          },
        }
      },
    },
  } as unknown as Env
  const waits: Promise<unknown>[] = []
  const send = async (path: string, init: RequestInit = {}) =>
    (await worker.fetch(new Request(SELF + path, init) as never, env, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never)) as Response
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(20_000)
    await Promise.all(waits)
  }
  const all = async () => (await (await instances.get(OUTSIDE)!.fetch(new Request('https://s/outside'))).json()) as Record<string, unknown>[]
  return { env, send, settle, all, sqls, calls }
}

describe('外站借用：拒绝，并单独记录', () => {
  beforeEach(() => vi.useFakeTimers({ now: Date.parse('2027-01-05T12:00:00+08:00') }))
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('其他网站的请求不转发、不进本站的统计；攒一批只写一次，只记域名', async () => {
    const upstream = vi.fn()
    vi.stubGlobal('fetch', upstream)
    const { send, settle, all, calls, sqls } = setup()
    const body = JSON.stringify({ body: { token: 'SECRET', uid: '987654321' }, game: 'endfield' })
    const statuses = []
    for (let i = 0; i < 30; i++) {
      statuses.push((await send(GACHA, { method: 'OPTIONS', headers: EVIL })).status)
      statuses.push((await send(GACHA, { method: 'POST', headers: { ...EVIL, 'x-arkrecord-client': '1' }, body })).status)
    }
    statuses.push((await send('/api/cloud/v1/pull', { method: 'POST', headers: { ...EVIL, 'x-arkrecord-client': '1' } })).status)
    expect(new Set(statuses)).toEqual(new Set([405, 403]))
    expect(calls).toEqual([])
    await settle()
    expect(upstream).not.toHaveBeenCalled()
    expect(calls).toEqual(['outside /outside'])
    expect([...sqls.keys()]).toEqual([OUTSIDE])
    const rows = (await all()).toSorted((a, b) => (String(a.reason) + String(a.api) < String(b.reason) + String(b.api) ? 1 : -1))
    expect(rows.map((r) => [r.day, r.source, r.api, r.reason, r.client, r.network, r.hits])).toEqual([
      ['2027-01-05', 'other.example', `hg${GACHA.slice(7)}`, 'preflight', 'browser', '', 30],
      ['2027-01-05', 'other.example', `hg${GACHA.slice(7)}`, 'cross_origin', 'browser', '', 30],
      ['2027-01-05', 'other.example', 'cloud', 'cross_origin', 'browser', '', 1],
    ])
    for (const secret of ['SECRET', '987654321', 'Mozilla']) expect(JSON.stringify(rows)).not.toContain(secret)
    // 下一批接着累加
    await send(GACHA, { method: 'OPTIONS', headers: EVIL })
    await settle()
    expect((await all()).find((r) => r.reason === 'preflight')).toMatchObject({ hits: 31 })
  })

  it('本站页面、地址栏直接打开的不记', async () => {
    const { send, settle, calls } = setup()
    await send(GACHA, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } })
    await send(GACHA, { headers: { 'sec-fetch-site': 'none' } })
    await send(GACHA, { headers: { referer: `${SELF}/data` } })
    await send('/overview', { method: 'OPTIONS', headers: EVIL })
    await settle()
    expect(calls).toEqual([])
  })

  it('没有来源的脚本：记工具名称和网络运营商，不记 User-Agent 和 IP', () => {
    const url = new URL(`${SELF}/api/hg/unknown/987654321`)
    const request = Object.assign(new Request(url, { headers: { 'user-agent': 'python-requests/2.32 (me@example.com)', 'cf-connecting-ip': '198.51.100.7' } }), { cf: { asOrganization: 'Example Cloud', city: 'X' } })
    const hit = describeOutside(request, url, 'missing_client_header', 5)
    expect(hit).toEqual({ source: '', api: 'hg', reason: 'missing_client_header', client: 'python-requests', network: 'Example Cloud', hits: 1, first: 5, last: 5 })
  })

  it.each([
    ['chrome-extension://abcdef', 'chrome-extension://abcdef'],
    ['null', 'null'],
    ['http://localhost:5173', 'localhost'],
    ['乱写的', '?'],
  ])('来源 %s 记成 %s', (origin, source) => {
    const url = new URL(SELF + GACHA)
    const request = { method: 'POST', url: url.href, headers: { get: (name: string) => (name === 'origin' ? origin : null) } } as unknown as Request
    expect(describeOutside(request, url, 'cross_origin')?.source).toBe(source)
  })

  it('伪造很多来源时，每批、每天的种类都有上限，总次数不丢', async () => {
    const { send, settle, all } = setup()
    for (let i = 0; i < 50; i++) await send(GACHA, { method: 'OPTIONS', headers: { ...EVIL, origin: `https://s${i}.example` } })
    await settle()
    const rows = await all()
    expect(rows).toHaveLength(21)
    expect(rows.reduce((n, r) => n + Number(r.hits), 0)).toBe(50)

    const sql = memorySql()
    initOutsideSchema(sql)
    const hit: OutsideHit = { source: '', api: 'hg', reason: 'preflight', client: 'browser', network: '', hits: 2, first: 1, last: 2 }
    recordOutside(sql, Array.from({ length: 300 }, (_, i) => ({ ...hit, source: `s${i}` })))
    expect(readOutside(sql)).toHaveLength(201)
    expect(readOutside(sql)[0]).toMatchObject({ source: '（其他）', hits: 200 })
  })

  it('每天写的行数有上限；180 天前的由闹钟删掉', async () => {
    const { env, all, sqls } = setup()
    const stub = env.STATS!.get(env.STATS!.idFromName(OUTSIDE))
    const hit = { source: 'a', api: 'hg', reason: 'preflight', client: 'browser', network: '', hits: 1, first: 1, last: 1 }
    const post = () => stub.fetch('https://s/outside', { method: 'POST', body: JSON.stringify(Array.from({ length: 20 }, () => hit)) })
    for (let i = 0; i < MAX_WRITES / 20 + 5; i++) await post()
    expect((await all())[0]).toMatchObject({ hits: MAX_WRITES })
    const sql = sqls.get(OUTSIDE)!
    pruneOutside(sql, Date.now() + 180 * 86_400_000)
    expect(readOutside(sql)).toHaveLength(1)
    pruneOutside(sql, Date.now() + 181 * 86_400_000)
    expect(readOutside(sql)).toEqual([])
  })

  it('内部接口只收规定的内容', () => {
    const hit = { source: 'a', api: 'hg', reason: 'preflight', client: 'browser', network: '', hits: 1, first: 1, last: 1 }
    expect(parseOutside([hit])).toHaveLength(1)
    for (const bad of [null, {}, [null], [{ ...hit, reason: 'x' }], [{ ...hit, hits: -1 }], [{ ...hit, source: 'x'.repeat(121) }], Array.from({ length: 30 }, () => hit)]) expect(parseOutside(bad)).toBeNull()
  })
})
