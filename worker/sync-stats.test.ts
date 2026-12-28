import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from './index'
import type { Env } from './proxy'
import { initSchema, readHistory, type SqlLike, UsageStats } from './stats'
import { CELLS, cellOf, estimate, initSyncSchema, outcomeOf, parseSyncRecord, periodOf, recordSync, rollSync, type SyncGame } from './sync-stats'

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
const setup = () => {
  const sql = memorySql()
  initSchema(sql)
  initSyncSchema(sql)
  return sql
}
const rows = (sql: SqlLike, table: string) => sql.exec(`SELECT * FROM ${table}`).toArray()
const hit = (sql: SqlLike, cell: number, day: string, game: SyncGame = 'arknights') => recordSync(sql, { step: 'verify', outcome: 'ok', game, cell }, day)
const at = (day: string) => Date.parse(`${day}T12:00:00+08:00`)
/** 2026-12-31 是一期的第一天，每期 14 天 */
const [P1, P2, P3, P4] = ['2026-12-31', '2027-01-14', '2027-01-28', '2027-02-11'] as const

describe('格子', () => {
  it('同一个 UID 总在同一格，两个游戏不一样；几万个 UID 落在同一格，没法反推', async () => {
    expect(await cellOf('arknights', '12345678')).toBe(await cellOf('arknights', '12345678'))
    const cells = await Promise.all(Array.from({ length: 20_000 }, (_, i) => cellOf('arknights', String(100_000_000 + i))))
    expect(new Set(cells).size).toBe(CELLS)
    expect(Math.max(...cells)).toBe(CELLS - 1)
    const count = new Map<number, number>()
    for (const c of cells) count.set(c, (count.get(c) ?? 0) + 1)
    // 平均每格 39 个，没有特别挤或特别空的格子
    expect(Math.min(...count.values())).toBeGreaterThan(15)
    expect(Math.max(...count.values())).toBeLessThan(75)
  })

  it('按空格比例换算账号数', async () => {
    for (const n of [0, 1, 50, 120, 300]) {
      const used = new Set(await Promise.all(Array.from({ length: n }, (_, i) => cellOf('endfield', String(200_000_000 + i * 7919)))))
      expect(Math.abs(estimate(used.size) - n), String(n)).toBeLessThanOrEqual(Math.max(1, n * 0.12))
    }
    expect(Number.isFinite(estimate(CELLS))).toBe(true)
  })

  it('每期 14 天', () => {
    expect([periodOf(P1), periodOf('2027-01-13'), periodOf(P2)]).toEqual([P1, P1, P2])
  })
})

describe('请求的结果：HTTP 状态码和正文里的错误码都要看', () => {
  it.each([
    [200, '{"status":0,"data":{"token":"x"}}', 'ok'],
    [200, '{"code":0,"data":{}}', 'ok'],
    [200, '{"msg":"登录已过期","status":100}', 'expired'],
    [200, '{"code":40100,"msg":"Token is invalid"}', 'expired'],
    [401, '{"status":3}', 'expired'],
    [401, '<html>', 'expired'],
    [200, '{"status":1}', 'error'],
    [502, 'null', 'error'],
    [200, 'not json', 'error'],
  ] as const)('%i %s → %s', (status, text, outcome) => expect(outcomeOf(status, text)).toBe(outcome))
})

describe('存储', () => {
  it('同一天多次同步只算一个账号，次数照记；第二天删掉当天的格子，只留数字', () => {
    const sql = setup()
    hit(sql, 7, P1)
    hit(sql, 7, P1)
    hit(sql, 8, P1, 'endfield')
    expect(readHistory(sql, at(P1))).toMatchObject({ [`sync-day:${P1}`]: { 'accounts:arknights': 1, 'accounts:endfield': 1, 'verify:ok': 3 } })
    hit(sql, 7, '2027-01-01')
    expect(rows(sql, 'sync_day')).toEqual([{ day: '2027-01-01', game: 'arknights', cell: 7 }])
    expect(readHistory(sql, at('2027-01-01'))).toMatchObject({
      [`sync-day:${P1}`]: { 'accounts:arknights': 1, 'accounts:endfield': 1 },
      [`sync-period:${P1}`]: { 'accounts:arknights': 1, 'times:arknights': 3, 'days2:arknights': 1 },
    })
  })

  it('失败的请求只加次数，不占格子', () => {
    const sql = setup()
    recordSync(sql, { step: 'verify', outcome: 'expired', game: 'arknights', cell: 3 }, P1)
    recordSync(sql, { step: 'login', outcome: 'error' }, P1)
    expect(rows(sql, 'sync_day')).toEqual([])
    expect(readHistory(sql, at(P1))[`sync-day:${P1}`]).toMatchObject({ 'verify:expired': 1, 'login:error': 1, 'accounts:arknights': 0 })
  })

  it('过一期算留存，连续两期没来算流失；格子最多留 3 期', () => {
    const sql = setup()
    const range = (from: number, to: number, day: string) => {
      for (let c = from; c < to; c++) hit(sql, c, day)
    }
    range(0, 100, P1)
    range(40, 140, P2)
    range(60, 160, P3)
    range(0, 1, P4)
    const history = readHistory(sql, at(P4))
    expect(history[`sync-period:${P1}`]).not.toHaveProperty('kept:arknights')
    // P1 和 P2 都来过的是 60 格，P2 和 P3 是 80 格；换算后略多
    expect(history[`sync-period:${P2}`]!['kept:arknights']).toBeGreaterThanOrEqual(58)
    expect(history[`sync-period:${P2}`]!['kept:arknights']).toBeLessThanOrEqual(74)
    // P1 来过、P2 和 P3 都没来的是 40 格
    expect(history[`sync-period:${P3}`]!['gone:arknights']).toBeGreaterThanOrEqual(40)
    expect(history[`sync-period:${P3}`]!['gone:arknights']).toBeLessThanOrEqual(62)
    expect([...new Set(rows(sql, 'sync_period').map((r) => r.period))]).toEqual([P2, P3, P4])
    // 再读一次不变，也不会重复计算
    expect(readHistory(sql, at(P4))).toEqual(history)
  })

  it('不到 50 个账号的那一期，结束后格子也删掉', () => {
    const sql = setup()
    for (let c = 0; c < 30; c++) hit(sql, c, P1)
    rollSync(sql, P2)
    expect(rows(sql, 'sync_period')).toEqual([])
    expect(readHistory(sql, at(P2))[`sync-period:${P1}`]!['accounts:arknights']).toBe(31)
  })

  it('读取接口不返回格子；内部接口只收规定的内容', () => {
    const sql = setup()
    hit(sql, 333, P1)
    expect(JSON.stringify(readHistory(sql, at(P1)))).not.toContain('333')
    for (const bad of [null, {}, { step: 'x', outcome: 'ok' }, { step: 'verify', outcome: 'ok', game: 'arknights' }, { step: 'verify', outcome: 'ok', game: 'arknights', cell: 512 }, { step: 'verify', outcome: 'ok', game: 'x', cell: 1 }]) {
      expect(parseSyncRecord(bad)).toBeNull()
    }
    // 多余的字段（比如 UID）不会带进去
    expect(parseSyncRecord({ step: 'verify', outcome: 'ok', game: 'arknights', cell: 1, uid: '1' })).toEqual({ step: 'verify', outcome: 'ok', game: 'arknights', cell: 1 })
    expect(readFileSync('worker/sync-stats.ts', 'utf8').match(/CREATE TABLE[^)]*\)/g)).toHaveLength(2)
  })
})

describe('接在转发后面', () => {
  afterEach(() => vi.unstubAllGlobals())
  const PATH = '/api/hg/binding/account/binding/v1/u8_token_by_uid'
  const UID = '987654321'
  const send = async (envelope: object, reply: Response, storage: object = {}) => {
    const alarms: number[] = []
    let alarm: number | null = null
    const sql = memorySql()
    const instance = new UsageStats({
      storage: { sql, getAlarm: async () => alarm, setAlarm: async (t: number) => void alarms.push((alarm = t)), ...storage },
    } as unknown as DurableObjectState)
    const bodies: string[] = []
    const env = {
      STATS: {
        idFromName: () => 'id',
        get: () => ({
          fetch: (url: string, init?: RequestInit) => {
            bodies.push(String(init?.body))
            return instance.fetch(new Request(url, init))
          },
        }),
      },
    } as unknown as Env
    const upstream = vi.fn(async (_url: string, _init: RequestInit) => reply)
    vi.stubGlobal('fetch', upstream)
    const waits: Promise<unknown>[] = []
    const request = new Request(`https://ark.kaltsit.dev${PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-arkrecord-client': '1', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify(envelope),
    })
    const res = (await worker.fetch(request as never, env, { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as never)) as Response
    const text = await res.text()
    await Promise.all(waits)
    return { res, text, bodies, sql, alarms, upstream }
  }
  const body = { token: 'SECRET-TOKEN', uid: UID }

  it('成功时响应原样返回；存储只收到格子号，没有 UID 和 token；预定第二天零点清理', async () => {
    const reply = '{"status":0,"data":{"token":"SECRET-U8"}}'
    const { res, text, bodies, sql, alarms, upstream } = await send({ body, game: 'endfield' }, new Response(reply, { headers: { 'content-type': 'application/json' } }))
    expect([res.status, text]).toEqual([200, reply])
    expect(bodies.map((b) => JSON.parse(b) as unknown)).toEqual([{ step: 'verify', outcome: 'ok', game: 'endfield', cell: await cellOf('endfield', UID) }])
    for (const secret of [UID, 'SECRET']) {
      expect(bodies.join()).not.toContain(secret)
      expect(JSON.stringify([...rows(sql, 'counters'), ...rows(sql, 'sync_day'), ...rows(sql, 'sync_period')])).not.toContain(secret)
    }
    // 游戏名不发给鹰角
    expect(upstream.mock.calls[0]![1].body).toBe(JSON.stringify(body))
    expect(alarms).toHaveLength(1)
    expect(alarms[0]! - Date.now()).toBeLessThanOrEqual(86_460_000)
  })

  it('鹰角没有确认 UID 时不算格子；旧版页面没有带游戏名，只记次数', async () => {
    const expired = await send({ body, game: 'arknights' }, Response.json({ status: 100 }))
    expect(JSON.parse(expired.bodies[0]!)).toEqual({ step: 'verify', outcome: 'expired' })
    const old = await send({ body }, Response.json({ status: 0 }))
    expect(JSON.parse(old.bodies[0]!)).toEqual({ step: 'verify', outcome: 'ok' })
    expect(old.alarms).toEqual([])
  })

  it('不认识的游戏名拒绝；统计出错不影响同步', async () => {
    expect((await send({ body, game: 'x' }, Response.json({}))).res.status).toBe(400)
    const broken = await send({ body, game: 'arknights' }, Response.json({ status: 0 }), { getAlarm: async () => Promise.reject(new Error('x')) })
    expect(broken.res.status).toBe(200)
  })
})
