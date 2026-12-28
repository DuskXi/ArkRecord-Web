import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from './index'
import type { Env } from './proxy'
import { initSchema, readHistory, type SqlLike, UsageStats } from './stats'
import { CELLS, cellOf, churn, estimate, initSyncSchema, outcomeOf, parseChurn, parseSyncRecord, recordSync, rollSync, type SyncGame, unpack, weekStart } from './sync-stats'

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
/** 当天的闹钟跑过之后读到的数字 */
const read = (sql: SqlLike, day: string, since?: string) => {
  rollSync(sql, day)
  return readHistory(sql, at(day), since)
}
const P1 = '2026-12-31'
/** P1 之后第 n 天 */
const day = (n: number) => new Date(Date.parse(`${P1}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
/** 换算成账号数后比格子数略多 */
const near = (value: number | undefined, cells: number) => {
  expect(value).toBeGreaterThanOrEqual(cells - 1)
  expect(value).toBeLessThanOrEqual(cells * 1.25 + 1)
}

describe('格子', () => {
  it('同一个 UID 总在同一格，两个游戏不一样；几万个 UID 落在同一格，没法反推', async () => {
    expect(await cellOf('arknights', '12345678')).toBe(await cellOf('arknights', '12345678'))
    const cells = await Promise.all(Array.from({ length: 40_000 }, (_, i) => cellOf('arknights', String(100_000_000 + i))))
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
  it('同一天多次同步只算一个账号，次数照记', () => {
    const sql = setup()
    hit(sql, 7, P1)
    hit(sql, 7, P1)
    hit(sql, 8, P1, 'endfield')
    hit(sql, 7, day(1))
    expect(rows(sql, 'sync_days')).toContainEqual({ day: P1, game: 'arknights', cells: `0000000${'2'}${'0'.repeat(CELLS - 8)}` })
    expect(read(sql, day(1))).toMatchObject({
      [`sync-day:${P1}`]: { 'accounts:arknights': 1, 'accounts:endfield': 1, 'verify:ok': 3 },
      [`sync-day:${day(1)}`]: { 'accounts:arknights': 1, 'accounts:endfield': 0 },
      'sync-month:2026-12': { 'accounts:arknights': 1 },
      'sync-month:2027-01': { 'accounts:arknights': 1, 'accounts:endfield': 0 },
    })
  })

  it('人再多，一天也只有一行；次数记到 63 为止', () => {
    const sql = setup()
    for (let i = 0; i < 2000; i++) hit(sql, i % CELLS, P1)
    for (let i = 0; i < 100; i++) hit(sql, 0, P1)
    const [grid, ...rest] = rows(sql, 'sync_days')
    expect(rest).toEqual([])
    expect(String(grid!.cells)).toHaveLength(CELLS)
    expect(String(grid!.cells)[0]).toBe('_')
  })

  it('自动刷新只取最近的每日数字，总数和每月的照常返回', () => {
    const sql = setup()
    for (let n = 0; n < 40; n++) hit(sql, n, day(n))
    sql.exec("INSERT INTO counters (scope, key, value) VALUES ('all', 'users', 9), ('day:2026-01-01', 'new', 1), ('month:2026-01', 'active', 2)")
    const full = read(sql, day(39))
    const recent = read(sql, day(39), day(38))
    expect(Object.keys(recent).toSorted()).toEqual(['all', 'month:2026-01', 'sync-month:2026-12', 'sync-month:2027-01', 'sync-month:2027-02', `sync-day:${day(38)}`, `sync-day:${day(39)}`].toSorted())
    for (const [scope, value] of Object.entries(recent)) expect(value).toEqual(full[scope])
  })

  it('失败的请求只加次数，不占格子', () => {
    const sql = setup()
    recordSync(sql, { step: 'verify', outcome: 'expired', game: 'arknights', cell: 3 }, P1)
    recordSync(sql, { step: 'login', outcome: 'error' }, P1)
    expect(rows(sql, 'sync_days')).toEqual([])
    expect(read(sql, P1)[`sync-day:${P1}`]).toMatchObject({ 'verify:expired': 1, 'login:error': 1, 'accounts:arknights': 0 })
  })

  it('格子保留 91 天，之后每天、每月的账号数还在', () => {
    const sql = setup()
    for (let n = 0; n < 100; n++) hit(sql, n, day(n))
    const today = day(100)
    rollSync(sql, today)
    const kept = rows(sql, 'sync_days').map((r) => String(r.day))
    expect([kept.length, kept.toSorted()[0]]).toEqual([91, day(9)])
    const history = read(sql, today)
    expect(history[`sync-day:${P1}`]).toMatchObject({ 'accounts:arknights': 1 })
    near(history['sync-month:2027-01']!['accounts:arknights'], 31)
    expect(read(sql, today)).toEqual(history)
  })

  it('周桶从星期一开始，跨月、跨年也是完整的一周', () => {
    // 2027-01-04 是星期一
    expect(['2027-01-01', '2027-01-03', '2027-01-04', '2027-01-10', '2027-03-31', '2027-04-01'].map(weekStart)).toEqual([
      '2026-12-28', '2026-12-28', '2027-01-04', '2027-01-04', '2027-03-29', '2027-03-29',
    ])
  })

  it('每天的格子到期时同时计入周、月、年，三种桶各自和每天的数据严格相等；周留半年，月留一年半，年永久', () => {
    const sql = setup()
    const LAST = 1100
    /** 每天每格的次数，用来核对 */
    const log: Map<number, number>[] = []
    for (let n = 0; n <= LAST; n++) {
      // 每天零点先整理，再记当天的
      rollSync(sql, day(n))
      const today = new Map<number, number>()
      for (const [cell, times] of [[n % 7, 1], [100 + (n % 5), 3], [n % CELLS, 1]] as const) {
        for (let i = 0; i < times; i++) hit(sql, cell, day(n))
        today.set(cell, (today.get(cell) ?? 0) + times)
      }
      log.push(today)
    }
    const today = day(LAST)
    expect(rows(sql, 'sync_days')).toHaveLength(92)
    const buckets = rows(sql, 'sync_buckets') as { tier: string; start: string; days: string; times: string }[]
    const keyOf = { week: weekStart, month: (d: string) => `${d.slice(0, 7)}-01`, year: (d: string) => `${d.slice(0, 4)}-01-01` }
    const expired = log.map((cells, n) => ({ date: day(n), cells })).filter(({ date }) => date < day(LAST - 91))
    for (const b of buckets) {
      const mine = expired.filter(({ date }) => keyOf[b.tier as keyof typeof keyOf](date) === b.start)
      const cells = Array.from({ length: CELLS }, (_, i) => mine.map((d) => d.cells.get(i) ?? 0))
      expect(unpack(b.days), `${b.tier} ${b.start}`).toEqual(cells.map((c) => c.filter(Boolean).length))
      expect(unpack(b.times), `${b.tier} ${b.start}`).toEqual(cells.map((c) => c.reduce((x, y) => x + y, 0)))
    }
    const starts = (tier: string) => buckets.filter((b) => b.tier === tier).map((b) => b.start).toSorted()
    const age = (start: string) => (Date.parse(today) - Date.parse(start)) / 86_400_000
    // 今天是 2030-01-04：2029 年的桶当年就有，不用等月桶到期
    expect(starts('year')).toEqual(['2026-01-01', '2027-01-01', '2028-01-01', '2029-01-01'])
    // 半年、一年半以内的一个不少，更早的删掉
    expect(age(starts('week')[0]!)).toBeGreaterThanOrEqual(182)
    expect(age(starts('week')[0]!)).toBeLessThan(189)
    expect(starts('month')[0]).toBe('2028-07-01')
    expect(buckets.length).toBeLessThan(45)
    // 再整理一次不会重复计入
    rollSync(sql, today)
    expect(rows(sql, 'sync_buckets')).toEqual(buckets)
  })

  it('闹钟停了很久，恢复后一次补齐，结果和每天都整理一样', () => {
    const [daily, late] = [setup(), setup()]
    for (let n = 0; n < 700; n += 3) {
      hit(daily, n % CELLS, day(n))
      hit(late, n % CELLS, day(n))
      rollSync(daily, day(n + 1))
    }
    for (const sql of [daily, late]) rollSync(sql, day(700))
    const all = (sql: SqlLike) => ['sync_days', 'sync_buckets'].map((t) => rows(sql, t).map((r) => JSON.stringify(r)).toSorted())
    expect(all(late)).toEqual(all(daily))
  })

  it('同一份数据，换个口径就能重新算流失', () => {
    const sql = setup()
    const range = (from: number, to: number, n: number) => {
      for (let c = from; c < to; c++) hit(sql, c, day(n))
    }
    // 0–19 只在第 0 天来过；20–39 第 0、16 天；40–59 第 0、30 天；60–79 第 20 天才来
    range(0, 60, 0)
    range(20, 40, 16)
    range(60, 80, 20)
    range(40, 60, 30)
    const today = day(42)
    const first = (length: number, missed: number, end = today) => churn(sql, today, { length, missed, end }).arknights!.at(-1)!
    // 一期 14 天、一期没来：60 个里只有 20–39 来过下一期
    expect([first(14, 1).from, first(14, 1).to]).toEqual([P1, day(14)])
    near(first(14, 1).accounts, 60)
    near(first(14, 1).gone, 40)
    // 连续两期没来：40–59 后来回来了，不算
    near(first(14, 2).gone, 20)
    // 第二期 40 个里有 20 个是新来的
    const periods = churn(sql, today, { length: 14, missed: 1, end: today }).arknights!
    near(periods[1]!.fresh, 20)
    // 最后一期之后还没有完整的一期，不下结论；第一期之前没有数据，不知道谁是新来的
    expect(periods[0]).not.toHaveProperty('gone')
    expect(periods[2]).not.toHaveProperty('fresh')
    // 换一个切法：从第 17 天切，20–39 第 16 天的那次就落进了第一期
    const other = churn(sql, today, { length: 17, missed: 1, end: day(17) }).arknights![0]!
    expect([other.from, other.to]).toEqual([P1, day(17)])
    near(other.days2, 20)
    near(other.gone, 40)
    expect(churn(sql, today, { length: 14, missed: 1, end: today }).endfield).toEqual([])
  })

  it('查询口径：放不进 91 天的、日期不对的不接受', () => {
    const today = day(42)
    const ok = parseChurn(new URLSearchParams('length=14&missed=2'), today)
    expect(ok).toEqual({ length: 14, missed: 2, end: today })
    expect(parseChurn(new URLSearchParams(`length=1&missed=1&end=${P1}`), today)).toMatchObject({ end: P1 })
    for (const bad of ['', 'length=14', 'length=0&missed=1', 'length=30&missed=3', 'length=1.5&missed=1', 'length=-1&missed=-20', `length=1&missed=1&end=${day(43)}`, 'length=1&missed=1&end=2027-02-30', 'length=1&missed=1&end=x']) {
      expect(parseChurn(new URLSearchParams(bad), today), bad).toBeNull()
    }
  })

  it('读取接口不返回格子；内部接口只收规定的内容', () => {
    const sql = setup()
    hit(sql, 333, P1)
    expect(JSON.stringify([read(sql, P1), churn(sql, day(3), { length: 1, missed: 1, end: day(3) })])).not.toContain('333')
    for (const bad of [null, {}, { step: 'x', outcome: 'ok' }, { step: 'verify', outcome: 'ok', game: 'arknights' }, { step: 'verify', outcome: 'ok', game: 'arknights', cell: 1024 }, { step: 'verify', outcome: 'ok', game: 'x', cell: 1 }]) {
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
  const send = async (envelope: object, reply: Response, storage: object = {}, broken = false) => {
    const alarms: number[] = []
    let alarm: number | null = null
    const sql = memorySql()
    const instance = new UsageStats({
      storage: { sql, getAlarm: async () => alarm, setAlarm: async (t: number) => void alarms.push((alarm = t)), ...storage },
      blockConcurrencyWhile: (run: () => Promise<unknown>) => run(),
    } as unknown as DurableObjectState)
    const bodies: string[] = []
    const env = {
      STATS: {
        idFromName: () => 'id',
        get: () => ({
          fetch: (url: string, init?: RequestInit) => {
            bodies.push(String(init?.body))
            if (broken) return Promise.reject(new Error('x'))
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
    return { res, text, bodies, sql, alarms, upstream, instance }
  }
  const body = { token: 'SECRET-TOKEN', uid: UID }

  it('成功时响应原样返回；存储只收到格子号，没有 UID 和 token', async () => {
    const reply = '{"status":0,"data":{"token":"SECRET-U8"}}'
    const { res, text, bodies, sql, upstream } = await send({ body, game: 'endfield' }, new Response(reply, { headers: { 'content-type': 'application/json' } }))
    expect([res.status, text]).toEqual([200, reply])
    expect(bodies.map((b) => JSON.parse(b) as unknown)).toEqual([{ step: 'verify', outcome: 'ok', game: 'endfield', cell: await cellOf('endfield', UID) }])
    for (const secret of [UID, 'SECRET']) {
      expect(bodies.join()).not.toContain(secret)
      expect(JSON.stringify([...rows(sql, 'counters'), ...rows(sql, 'sync_days'), ...rows(sql, 'sync_buckets')])).not.toContain(secret)
    }
    // 游戏名不发给鹰角
    expect(upstream.mock.calls[0]![1].body).toBe(JSON.stringify(body))
  })

  it('整理只由闹钟执行：启动时定一次，处理请求时不动，跑完续到第二天', async () => {
    const { sql, alarms, instance } = await send({ body, game: 'endfield' }, Response.json({ status: 0 }))
    expect(alarms).toHaveLength(1)
    const wait = alarms[0]! - Date.now()
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(86_460_000)
    expect(new Date(alarms[0]! + 8 * 3_600_000).toISOString().slice(11, 16)).toBe('00:01')

    const old = '2026-01-01'
    hit(sql, 5, old)
    await instance.fetch(new Request('https://stats/sync', { method: 'POST', body: JSON.stringify({ step: 'verify', outcome: 'ok', game: 'endfield', cell: 1 }) }))
    await instance.fetch(new Request('https://stats/history'))
    expect(rows(sql, 'sync_days').some((r) => r.day === old)).toBe(true)
    await instance.alarm()
    expect(rows(sql, 'sync_days').some((r) => r.day === old)).toBe(false)
    expect(rows(sql, 'counters')).toContainEqual({ scope: `sync-day:${old}`, key: 'accounts:arknights', value: 1 })
    expect(alarms).toHaveLength(2)
    const meta = rows(sql, 'counters').find((r) => r.scope === 'sync-meta')
    expect(Math.abs(Number(meta!.value) - Date.now())).toBeLessThan(5000)
  })

  it('闹钟断了会自己接上：每次唤醒都核对，没有、早该响没响、定得太远都重新定；正常的不动', async () => {
    const wake = async (current: number | null) => {
      const set: number[] = []
      let ready: Promise<unknown> = Promise.resolve()
      const state = {
        storage: { sql: memorySql(), getAlarm: async () => current, setAlarm: async (t: number) => void set.push(t) },
        blockConcurrencyWhile: (run: () => Promise<unknown>) => (ready = run()),
      }
      expect(new UsageStats(state as unknown as DurableObjectState)).toBeDefined()
      await ready
      return set.length
    }
    const hour = 3_600_000
    const now = Date.now()
    expect([await wake(null), await wake(now - 2 * hour), await wake(now + 48 * hour)]).toEqual([1, 1, 1])
    // 刚到点、平台正在触发的，和今晚的
    expect([await wake(now - 60_000), await wake(now + 5 * hour), await wake(now + 24 * hour)]).toEqual([0, 0, 0])
  })

  it('鹰角没有确认 UID 时不算格子；旧版页面没有带游戏名，只记次数', async () => {
    const expired = await send({ body, game: 'arknights' }, Response.json({ status: 100 }))
    expect(JSON.parse(expired.bodies[0]!)).toEqual({ step: 'verify', outcome: 'expired' })
    const old = await send({ body }, Response.json({ status: 0 }))
    expect(JSON.parse(old.bodies[0]!)).toEqual({ step: 'verify', outcome: 'ok' })
  })

  it('不认识的游戏名拒绝；统计出错不影响同步', async () => {
    expect((await send({ body, game: 'x' }, Response.json({}))).res.status).toBe(400)
    const broken = await send({ body, game: 'arknights' }, Response.json({ status: 0 }), undefined, true)
    expect(broken.res.status).toBe(200)
  })
})
