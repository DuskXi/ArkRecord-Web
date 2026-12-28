/**
 * 匿名使用人数统计（Durable Object + SQLite）。
 *
 * 为什么不用 KV：旧版用 KV 为每个浏览器存一个 ID，统计人数要列出全部键，用户越多越慢。
 * 这里只维护计数器：每次上报是几条 UPSERT，读取是几条按主键的查询，耗时与用户数无关；
 * 汇总结果还会在 Cloudflare 边缘缓存 5 分钟（见 proxy.ts 的 handleStats）。
 *
 * 不收集任何标识符：去重在浏览器本地完成（见 src/lib/usage.ts），上报的只有
 *   - first：这个浏览器是否第一次上报；
 *   - newMonth：本月是否第一次上报；
 *   - games / newGames：这个浏览器里有哪些游戏的账号（演示账号不算），以及其中第一次出现的。
 * 不保存 IP（IP 只由 Cloudflare 的限速绑定使用），不涉及账号、UID 或寻访记录。
 * 用户可以在网站的“关于”页关闭统计。
 */

import { initOutsideSchema, MAX_WRITES, parseOutside, pruneOutside, readOutside, recordOutside } from './outside'
import { churn, initSyncSchema, liveSync, parseChurn, parseSyncRecord, recordSync, rollSync } from './sync-stats'

export const STATS_PREFIX = '/api/stats/'
export const GAMES = ['arknights', 'endfield'] as const
type GameName = (typeof GAMES)[number]

export interface UsagePing {
  first: boolean
  newMonth: boolean
  games: GameName[]
  newGames: GameName[]
}

export interface UsageSummary {
  /** 累计参与统计的浏览器数 */
  users: number
  /** 累计有该游戏账号的浏览器数 */
  games: Record<GameName, number>
  today: number
  todayNew: number
  month: number
  /** 北京时间的日期，如 2026-10-16 */
  day: string
}

function gameList(value: unknown): GameName[] | null {
  return Array.isArray(value) && value.length <= GAMES.length && value.every((g) => (GAMES as readonly unknown[]).includes(g))
    ? [...new Set(value as GameName[])]
    : null
}

/** 只接受布尔值和白名单内的游戏名，其他内容一律拒绝 */
export function parsePing(body: unknown): UsagePing | null {
  if (typeof body !== 'object' || body === null) return null
  const b = body as Record<string, unknown>
  if (typeof b.first !== 'boolean' || typeof b.newMonth !== 'boolean') return null
  const games = gameList(b.games)
  const newGames = gameList(b.newGames)
  if (!games || !newGames || !newGames.every((g) => games.includes(g))) return null
  return { first: b.first, newMonth: b.newMonth, games, newGames }
}

const DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
export const cnDay = (ms: number) => DAY.format(ms)

/** Durable Object 的 ctx.storage.sql 中用到的部分（测试时用 node:sqlite 实现） */
export interface SqlLike {
  exec(query: string, ...bindings: (string | number)[]): { toArray(): Record<string, unknown>[] }
}

export function initSchema(sql: SqlLike): void {
  // scope：all（累计）/ day:YYYY-MM-DD / month:YYYY-MM
  sql.exec('CREATE TABLE IF NOT EXISTS counters (scope TEXT NOT NULL, key TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (scope, key))')
}

export function recordPing(sql: SqlLike, ping: UsagePing, now = Date.now()): void {
  const day = `day:${cnDay(now)}`
  const month = `month:${cnDay(now).slice(0, 7)}`
  const bump = (scope: string, key: string) =>
    sql.exec(
      'INSERT INTO counters (scope, key, value) VALUES (?, ?, 1) ON CONFLICT (scope, key) DO UPDATE SET value = value + 1',
      scope,
      key,
    )
  if (ping.first) {
    bump('all', 'users')
    bump(day, 'new')
  }
  for (const g of ping.newGames) bump('all', `users:${g}`)
  bump(day, 'active')
  for (const g of ping.games) bump(day, `active:${g}`)
  if (ping.newMonth) bump(month, 'active')
}

export function readSummary(sql: SqlLike, now = Date.now()): UsageSummary {
  const today = cnDay(now)
  const rows = sql
    .exec('SELECT scope, key, value FROM counters WHERE scope IN (?, ?, ?)', 'all', `day:${today}`, `month:${today.slice(0, 7)}`)
    .toArray()
  const get = (scope: string, key: string) => Number(rows.find((r) => r.scope === scope && r.key === key)?.value ?? 0)
  return {
    users: get('all', 'users'),
    games: { arknights: get('all', 'users:arknights'), endfield: get('all', 'users:endfield') },
    today: get(`day:${today}`, 'active'),
    todayNew: get(`day:${today}`, 'new'),
    month: get(`month:${today.slice(0, 7)}`, 'active'),
    day: today,
  }
}

/** 全部计数器（作者查看历史用）：范围 → 名称 → 数值。只有总数，没有任何个人的记录；同步统计的格子（sync-stats.ts）不在里面。
 * since：只要这一天以后的每日数字（总数和每月的照常返回）。管理工具自动刷新时用，免得反复读全部历史，超过免费额度 */
export function readHistory(sql: SqlLike, now = Date.now(), since = ''): Record<string, Record<string, number>> {
  const out = liveSync(sql, cnDay(now), since)
  const rows = since
    ? ['all', 'sync-meta', 'month:', 'sync-month:', `day:${since}`, `sync-day:${since}`].flatMap((from) =>
        sql.exec('SELECT scope, key, value FROM counters WHERE scope >= ? AND scope < ?', from, `${from.replace(/\d.*$/, '')}~`).toArray(),
      )
    : sql.exec('SELECT scope, key, value FROM counters').toArray()
  for (const r of rows) {
    ;(out[String(r.scope)] ??= {})[String(r.key)] = Number(r.value)
  }
  return out
}

const HOUR = 3_600_000

/**
 * 全站的统计共用一个实例（idFromName('global')）；外站借用记录用另一个（见 outside.ts），两边的数据不在一起。
 * Durable Object 单线程执行，计数不会互相覆盖；
 * SQLite 在实例本地，单次上报只需几微秒。
 */
export class UsageStats {
  private readonly sql: SqlLike
  /** 今天写了几行外站借用记录；太多就不再写，免得用完免费额度 */
  private outside = { day: '', writes: 0 }
  private readonly storage: Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm'>

  constructor(state: DurableObjectState) {
    this.sql = state.storage.sql as unknown as SqlLike
    this.storage = state.storage
    initSchema(this.sql)
    initSyncSchema(this.sql)
    initOutsideSchema(this.sql)
    // 闹钟平时由自己续。每次对象被唤醒（闲置后有人访问网站、部署新版本）时核对一次：
    // 没有闹钟、早就该响却没响、或者定得太远，都重新定，所以断了也会自己接上
    void state.blockConcurrencyWhile(async () => {
      const at = await this.storage.getAlarm()
      const wait = (at ?? 0) - Date.now()
      if (at === null || wait < -HOUR || wait > 25 * HOUR) await this.setNextAlarm()
    })
  }

  /** 每天北京时间 0:01 执行一次：整理同步统计。这次没做成，下一次会把漏掉的日子一起补上 */
  async alarm(): Promise<void> {
    // 先续上明天的，整理出错也不会断
    await this.setNextAlarm()
    rollSync(this.sql, cnDay(Date.now()))
    pruneOutside(this.sql)
    // 管理工具据此显示上次整理的时间，太久没有整理会报警
    this.sql.exec("INSERT INTO counters (scope, key, value) VALUES ('sync-meta', 'rolled', ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value", Date.now())
  }

  /** 下一个北京时间 0:01 */
  private setNextAlarm(): Promise<void> {
    return this.storage.setAlarm(Date.parse(`${cnDay(Date.now())}T00:00:00+08:00`) + 86_400_000 + 60_000)
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (request.method === 'POST' && pathname === '/ping') {
      const ping = parsePing(await request.json().catch(() => null))
      if (!ping) return new Response(null, { status: 400 })
      recordPing(this.sql, ping)
      return new Response(null, { status: 204 })
    }
    // 只由 proxy.ts 在转发之后调用
    if (request.method === 'POST' && pathname === '/sync') {
      const record = parseSyncRecord(await request.json().catch(() => null))
      if (!record) return new Response(null, { status: 400 })
      recordSync(this.sql, record, cnDay(Date.now()))
      return new Response(null, { status: 204 })
    }
    if (pathname === '/outside') {
      if (request.method === 'GET') return Response.json(readOutside(this.sql))
      const hits = parseOutside(await request.json().catch(() => null))
      if (!hits) return new Response(null, { status: 400 })
      const day = cnDay(Date.now())
      if (this.outside.day !== day) this.outside = { day, writes: 0 }
      if (this.outside.writes < MAX_WRITES) recordOutside(this.sql, hits)
      this.outside.writes += hits.length
      return new Response(null, { status: 204 })
    }
    // 只有登录过的作者能读（admin.ts）：全部计数器，按天、按月的历史也在内
    if (request.method === 'GET' && pathname === '/history') {
      const since = new URL(request.url).searchParams.get('since') ?? ''
      return /^(\d{4}-\d{2}-\d{2})?$/.test(since) ? Response.json(readHistory(this.sql, Date.now(), since)) : new Response(null, { status: 400 })
    }
    if (request.method === 'GET' && pathname === '/churn') {
      const today = cnDay(Date.now())
      const query = parseChurn(new URL(request.url).searchParams, today)
      return query ? Response.json(churn(this.sql, today, query)) : new Response(null, { status: 400 })
    }
    if (request.method === 'GET' && pathname === '/summary') return Response.json(readSummary(this.sql))
    return new Response(null, { status: 404 })
  }
}
