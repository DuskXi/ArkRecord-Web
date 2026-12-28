/**
 * 从鹰角同步记录的统计：每天同步成功、失败多少次，大约有多少个账号在用、有多少不再来。
 * 维护者 2026-12-28 决定；论证见 SECURITY.md 的“同步统计”。这是转发接口唯一会留下的东西。
 *
 * 账号数用“只留格子”的办法估算，不保存 UID，也不保存能还原出 UID 的东西：
 *   1. 鹰角确认这个 UID 属于请求的人之后，算 SHA-256(游戏 + UID)，只留 9 个二进制位，得到 0–511 的一个格子号，其余全部丢掉。
 *      几亿个可能的 UID 落在 512 个格子里，每格对应上百万个，没有任何办法（包括我们自己）从格子号算回 UID；
 *   2. 每格每天只记一个次数，不记时间、IP、token；两个游戏分开记，不关联。
 *      就算有人把某一格和某个人对上，能知道的也只是这个人哪天用过本站、同步了几次；
 *   3. 越旧越粗：每天的格子留 13 周，之后并成周桶（到半年）、月桶（到一年半）、年桶（一直保留），
 *      桶里每格只有“活跃几天、同步几次”，看不出是哪几天；
 *   4. 任何接口都只返回算好的数字，不返回格子。
 * 不同的账号会落在同一格，所以按空格的比例换算（linear counting）：512 格时 120 个账号的误差约 ±4，300 个约 ±10。
 *
 * 只存原始的“哪天、哪格、几次”，不把统计口径写死在存储里：一期几天、从哪天切、连续几期没来算流失，都在查询时定（churn）。
 */
import { type SqlLike } from './stats'

export const SYNC_GAMES = ['arknights', 'endfield'] as const
export type SyncGame = (typeof SYNC_GAMES)[number]
export const CELLS = 512
/** 每天的格子保留多久：13 周 */
export const KEEP_DAYS = 91
/** 周桶到多旧为止，之后并进月桶 */
const WEEK_DAYS = 182
/** 月桶到多旧为止，之后并进年桶 */
const MONTHS = 18
const DAY = 86_400_000

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY
const dayText = (n: number) => new Date(n * DAY).toISOString().slice(0, 10)
const addDays = (day: string, n: number) => dayText(dayNumber(day) + n)

/** UID → 格子号。在 Worker 里算完，UID 就不再往下传 */
export async function cellOf(game: SyncGame, uid: string): Promise<number> {
  const digest = new DataView(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`arkrecord-cell-v1:${game}:${uid}`)))
  return digest.getUint32(0) % CELLS
}

/** 有 used 个格子被占时，大约是多少个账号 */
export function estimate(used: number): number {
  // 加 0：避免 used 为 0 时得到 -0
  return Math.round(-CELLS * Math.log(1 - Math.min(used, CELLS - 0.5) / CELLS)) + 0
}

// ───────────── 一次请求的结果 ─────────────

/** 只看这几个接口：每次同步各一次，响应很小。寻访记录之类的响应不看 */
const WATCHED: Record<string, string> = {
  'as/user/oauth2/v2/grant': 'login',
  'binding/account/binding/v1/u8_token_by_uid': 'verify',
  'ak/user/api/role/login': 'sync:arknights',
  'ef/api/record/char/meta': 'sync:endfield',
}
export type Outcome = 'ok' | 'expired' | 'error'

export const watchedStep = (upstream: string, path: string): string | undefined => WATCHED[upstream + path]

/**
 * 鹰角的接口失效时，有的返回 HTTP 401，有的是 HTTP 200、错误码写在正文里（2026-12-28 实测），所以两个都要看。
 * 正文里还有 token：只取出状态数字，其他内容不使用、不保存。
 */
export function outcomeOf(status: number, text: string): Outcome {
  if (status === 401) return 'expired'
  let code: unknown
  try {
    const body = JSON.parse(text) as { status?: unknown; code?: unknown } | null
    code = body?.status ?? body?.code
  } catch {
    return 'error'
  }
  if (code === 0) return 'ok'
  return code === 3 || code === 100 || code === 40100 ? 'expired' : 'error'
}

export interface SyncRecord {
  step: string
  outcome: Outcome
  game?: SyncGame
  cell?: number
}

export function parseSyncRecord(body: unknown): SyncRecord | null {
  if (typeof body !== 'object' || body === null) return null
  const { step, outcome, game, cell } = body as Record<string, unknown>
  if (!Object.values(WATCHED).includes(step as string) || !['ok', 'expired', 'error'].includes(outcome as string)) return null
  const base = { step: step as string, outcome: outcome as Outcome }
  if (game === undefined && cell === undefined) return base
  if (!(SYNC_GAMES as readonly unknown[]).includes(game) || !Number.isInteger(cell) || (cell as number) < 0 || (cell as number) >= CELLS) return null
  return { ...base, game: game as SyncGame, cell: cell as number }
}

// ───────────── 存储（在 stats.ts 的 UsageStats 里） ─────────────

export function initSyncSchema(sql: SqlLike): void {
  // 一天一个游戏一行，没有别的列。cells 固定 CELLS 个字符，第 n 个字符是第 n 格这天同步了几次（DIGITS，最多记到 63）。
  // 大小和人数无关：13 周、两个游戏一共 182 行，不到 100 KB
  sql.exec('CREATE TABLE IF NOT EXISTS sync_grid (day TEXT NOT NULL, game TEXT NOT NULL, cells TEXT NOT NULL, PRIMARY KEY (day, game))')
  // 降级后的桶（维护者 2026-12-28 定）。days、times 固定 2 × CELLS 个字符，每格两个字符：这个桶里活跃了几天、同步了几次
  sql.exec('CREATE TABLE IF NOT EXISTS sync_bucket (tier TEXT NOT NULL, start TEXT NOT NULL, game TEXT NOT NULL, days TEXT NOT NULL, times TEXT NOT NULL, PRIMARY KEY (tier, start, game))')
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_'
const EMPTY = '0'.repeat(CELLS)

const bump = (sql: SqlLike, scope: string, key: string) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, 1) ON CONFLICT (scope, key) DO UPDATE SET value = value + 1', scope, key)
const save = (sql: SqlLike, scope: string, key: string, value: number) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value', scope, key, value)
/** 从 from 到 to（不含）每天的格子 */
const grids = (sql: SqlLike, game: string, from: string, to: string) =>
  sql.exec('SELECT day, cells FROM sync_grid WHERE game = ? AND day >= ? AND day < ? ORDER BY day', game, from, to).toArray() as { day: string; cells: string }[]
/** 这几天里有人的格子数，换算成账号数 */
function accountsOf(days: readonly { cells: string }[]): number {
  let used = 0
  for (let i = 0; i < CELLS; i++) if (days.some((d) => d.cells[i] !== '0')) used++
  return estimate(used)
}
const accountsIn = (sql: SqlLike, game: string, from: string, to: string) => accountsOf(grids(sql, game, from, to))

const monthStart = (day: string) => `${day.slice(0, 7)}-01`

/** 把过完的日子、过完的月份存成数字，删掉过期的格子。只由每天零点过后的闹钟执行（stats.ts 的 alarm），处理请求时不做；哪天的闹钟没跑成，下一次会一起补上 */
export function rollSync(sql: SqlLike, today: string): void {
  const saved = (scope: string, game: string) => sql.exec('SELECT 1 FROM counters WHERE scope = ? AND key = ?', scope, `accounts:${game}`).toArray().length > 0
  for (const row of sql.exec('SELECT DISTINCT day, game FROM sync_grid WHERE day < ?', today).toArray()) {
    const [day, game] = [String(row.day), String(row.game)]
    if (!saved(`sync-day:${day}`, game)) save(sql, `sync-day:${day}`, `accounts:${game}`, accountsIn(sql, game, day, addDays(day, 1)))
    const month = monthStart(day)
    const next = monthStart(addDays(month, 31))
    if (next <= today && !saved(`sync-month:${month.slice(0, 7)}`, game)) save(sql, `sync-month:${month.slice(0, 7)}`, `accounts:${game}`, accountsIn(sql, game, month, next))
  }
  demote(sql, today)
}

// ───────────── 降级：天 → 周 → 月 → 年 ─────────────

type Tier = 'week' | 'month' | 'year'

/** 两个字符记一个数，最多 4095 */
const pack = (counts: readonly number[]) => counts.map((n) => DIGITS[Math.min(n, 4095) >> 6]! + DIGITS[Math.min(n, 4095) & 63]!).join('')
export const unpack = (text: string) => Array.from({ length: CELLS }, (_, i) => DIGITS.indexOf(text[i * 2]!) * 64 + DIGITS.indexOf(text[i * 2 + 1]!))

/** 周桶从星期一开始，但不跨月（月底切开），这样周并进月、月并进年都严格相等 */
export function weekStart(day: string): string {
  const monday = addDays(day, -((dayNumber(day) + 3) % 7))
  return monday < monthStart(day) ? monthStart(day) : monday
}

function monthsAgo(today: string, n: number): string {
  const date = new Date(`${monthStart(today)}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() - n)
  return date.toISOString().slice(0, 10)
}

function addTo(sql: SqlLike, tier: Tier, start: string, game: string, days: readonly number[], times: readonly number[]): void {
  const old = sql.exec('SELECT days, times FROM sync_bucket WHERE tier = ? AND start = ? AND game = ?', tier, start, game).toArray()[0]
  const plus = (a: readonly number[], b: unknown) => pack(old ? unpack(String(b)).map((n, i) => n + a[i]!) : a)
  sql.exec(
    'INSERT INTO sync_bucket (tier, start, game, days, times) VALUES (?, ?, ?, ?, ?) ON CONFLICT (tier, start, game) DO UPDATE SET days = excluded.days, times = excluded.times',
    tier,
    start,
    game,
    plus(days, old?.days),
    plus(times, old?.times),
  )
}

/**
 * 到期的并进粗一级的桶，再从原来那一级删掉：同一天的数据任何时候都只在一处。
 * 中间没有 await，Durable Object 会把这些写入作为一个整体提交，不会并了一半。
 */
function demote(sql: SqlLike, today: string): void {
  const dayLimit = addDays(today, -KEEP_DAYS)
  for (const r of sql.exec('SELECT day, game, cells FROM sync_grid WHERE day < ? ORDER BY day', dayLimit).toArray()) {
    const times = [...String(r.cells)].map((c) => DIGITS.indexOf(c))
    addTo(sql, 'week', weekStart(String(r.day)), String(r.game), times.map((n) => (n > 0 ? 1 : 0)), times)
  }
  sql.exec('DELETE FROM sync_grid WHERE day < ?', dayLimit)

  const move = (from: Tier, to: Tier, limit: string, startOf: (start: string) => string) => {
    for (const r of sql.exec('SELECT start, game, days, times FROM sync_bucket WHERE tier = ? AND start < ? ORDER BY start', from, limit).toArray()) {
      addTo(sql, to, startOf(String(r.start)), String(r.game), unpack(String(r.days)), unpack(String(r.times)))
    }
    sql.exec('DELETE FROM sync_bucket WHERE tier = ? AND start < ?', from, limit)
  }
  move('week', 'month', addDays(today, -WEEK_DAYS), monthStart)
  move('month', 'year', monthsAgo(today, MONTHS), (start) => `${start.slice(0, 4)}-01-01`)
}

export function recordSync(sql: SqlLike, record: SyncRecord, today: string): void {
  bump(sql, `sync-day:${today}`, `${record.step}:${record.outcome}`)
  if (record.game === undefined || record.cell === undefined || record.outcome !== 'ok') return
  const cells = grids(sql, record.game, today, addDays(today, 1))[0]?.cells ?? EMPTY
  const next = DIGITS[Math.min(DIGITS.indexOf(cells[record.cell]!) + 1, DIGITS.length - 1)]!
  const updated = cells.slice(0, record.cell) + next + cells.slice(record.cell + 1)
  sql.exec('INSERT INTO sync_grid (day, game, cells) VALUES (?, ?, ?) ON CONFLICT (day, game) DO UPDATE SET cells = excluded.cells', today, record.game, updated)
}

/** 今天、这个月到现在为止的数字（过完的在 counters 里）。不返回格子 */
export function liveSync(sql: SqlLike, today: string): Record<string, Record<string, number>> {
  const tomorrow = addDays(today, 1)
  const since = (from: string) => Object.fromEntries(SYNC_GAMES.map((game) => [`accounts:${game}`, accountsIn(sql, game, from, tomorrow)]))
  return { [`sync-day:${today}`]: since(today), [`sync-month:${today.slice(0, 7)}`]: since(monthStart(today)) }
}

// ───────────── 按期统计和流失：口径在查询时定 ─────────────

export interface ChurnQuery {
  /** 一期几天 */
  length: number
  /** 连续几期没来算流失 */
  missed: number
  /** 从哪天往前切（不含这天）；对齐卡池时填新卡池开放的日子 */
  end: string
}

export interface PeriodRow {
  from: string
  /** 不含这天 */
  to: string
  accounts: number
  times: number
  /** 这一期里活跃 1 天、2–5 天、6 天以上的（按格子的比例分摊，只反映整体分布） */
  days1: number
  days2: number
  days6: number
  /** 前一期没来过的；更早的数据不够时没有 */
  fresh?: number
  /** 之后连续 missed 期都没来的；还没过完时没有 */
  gone?: number
}

export function parseChurn(params: URLSearchParams, today: string): ChurnQuery | null {
  const [length, missed] = [Number(params.get('length')), Number(params.get('missed'))]
  const end = params.get('end') || today
  if (!Number.isInteger(length) || !Number.isInteger(missed) || length < 1 || missed < 1 || length * (missed + 1) > KEEP_DAYS) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || Number.isNaN(dayNumber(end)) || dayText(dayNumber(end)) !== end || end > today) return null
  return { length, missed, end }
}

/** 从 end 往前一期一期切，新的在前。只算完整的期：今天还没过完，不算在内；开始统计之前的也不算 */
export function churn(sql: SqlLike, today: string, { length, missed, end }: ChurnQuery): Record<string, PeriodRow[]> {
  const out: Record<string, PeriodRow[]> = {}
  for (const game of SYNC_GAMES) {
    out[game] = []
    // 一次读出来，后面都在内存里算
    const all = grids(sql, game, '', addDays(today, 1))
    const first = all[0]?.day
    if (!first) continue
    const between = (from: string, to: string) => all.filter((d) => d.day >= from && d.day < to)
    const accountsBetween = (from: string, to: string) => accountsOf(between(from, to))
    for (let to = end; addDays(to, -length) >= first; to = addDays(to, -length)) {
      const from = addDays(to, -length)
      const days = between(from, to)
      const used: number[] = []
      let times = 0
      for (let i = 0; i < CELLS; i++) {
        const counts = days.map((d) => DIGITS.indexOf(d.cells[i]!)).filter((n) => n > 0)
        if (counts.length) used.push(counts.length)
        times += counts.reduce((n, c) => n + c, 0)
      }
      const accounts = estimate(used.length)
      const share = (test: (days: number) => boolean) => Math.round((used.filter(test).length / Math.max(used.length, 1)) * accounts)
      const row: PeriodRow = { from, to, accounts, times, days1: share((d) => d === 1), days2: share((d) => d >= 2 && d <= 5), days6: share((d) => d >= 6) }
      const before = addDays(from, -length)
      if (before >= first) row.fresh = Math.max(0, accountsBetween(before, to) - accountsBetween(before, from))
      const until = addDays(to, missed * length)
      if (until <= today) row.gone = Math.max(0, accountsBetween(from, until) - accountsBetween(to, until))
      out[game].push(row)
    }
  }
  return out
}
