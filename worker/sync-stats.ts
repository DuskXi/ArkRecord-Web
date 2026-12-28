/**
 * 从鹰角同步记录的统计：每天同步成功、失败多少次，大约有多少个账号在用、过一期还剩多少。
 * 维护者 2026-12-28 决定；论证见 SECURITY.md 的“同步统计”。这是转发接口唯一会留下的东西。
 *
 * 账号数用“只留格子”的办法估算，不保存 UID，也不保存能还原出 UID 的东西：
 *   1. 鹰角确认这个 UID 属于请求的人之后，算 SHA-256(游戏 + UID)，只留 9 个二进制位，得到 0–511 的一个格子号，其余全部丢掉。
 *      几亿个可能的 UID 落在 512 个格子里，每格对应上百万个，没有任何办法（包括我们自己）从格子号算回 UID；
 *   2. 每格只记这一期活跃了几天、同步了几次，不记具体时间、IP、token；两个游戏分开记，不关联。
 *      就算有人把某一格和某个人对上，能知道的也只是这个人多久用一次本站；
 *   3. 当天的格子第二天就删，只留估算出的账号数；按期（两周）的格子最多留 3 期，
 *      估算不到 MIN_KEEP 个账号的那一期，结束后也删（人太少时，格子更容易说明问题）；
 *   4. 任何接口都只返回算好的数字，不返回格子。
 * 不同的账号会落在同一格，所以按空格的比例换算（linear counting）：512 格时 120 个账号的误差约 ±4，300 个约 ±10。
 */
import { type SqlLike } from './stats'

export const SYNC_GAMES = ['arknights', 'endfield'] as const
export type SyncGame = (typeof SYNC_GAMES)[number]
export const CELLS = 512
export const MIN_KEEP = 50
/** 一期的天数：明日方舟、终末地的卡池大约两周换一次。固定长度，不跟着实际卡池 */
export const PERIOD_DAYS = 14
/** 除了正在进行的这一期，再留两期，才能算“连续两期没来” */
const KEEP_PERIODS = 2
const DAY = 86_400_000

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY
const dayText = (n: number) => new Date(n * DAY).toISOString().slice(0, 10)
/** 这一天所在的那一期的第一天。1970-01-01 是星期四，整除后每期都从星期四开始 */
export const periodOf = (day: string) => dayText(Math.floor(dayNumber(day) / PERIOD_DAYS) * PERIOD_DAYS)
const earlier = (period: string, n: number) => dayText(dayNumber(period) - n * PERIOD_DAYS)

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
  // 今天有哪些格子；每一期有哪些格子、各活跃几天、同步几次。没有别的列
  sql.exec('CREATE TABLE IF NOT EXISTS sync_day (day TEXT NOT NULL, game TEXT NOT NULL, cell INTEGER NOT NULL, PRIMARY KEY (day, game, cell))')
  sql.exec('CREATE TABLE IF NOT EXISTS sync_period (period TEXT NOT NULL, game TEXT NOT NULL, cell INTEGER NOT NULL, days INTEGER NOT NULL, times INTEGER NOT NULL, PRIMARY KEY (period, game, cell))')
}

const bump = (sql: SqlLike, scope: string, key: string) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, 1) ON CONFLICT (scope, key) DO UPDATE SET value = value + 1', scope, key)
const save = (sql: SqlLike, scope: string, key: string, value: number) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value', scope, key, value)
const countDay = (sql: SqlLike, day: string, game: string) =>
  Number(sql.exec('SELECT COUNT(*) AS n FROM sync_day WHERE day = ? AND game = ?', day, game).toArray()[0]!.n)
/** 这几期里任意一期有人的格子数 */
const union = (sql: SqlLike, game: string, periods: [string, string?, string?]) =>
  Number(
    sql
      .exec('SELECT COUNT(DISTINCT cell) AS n FROM sync_period WHERE game = ? AND period IN (?, ?, ?)', game, periods[0], periods[1] ?? '', periods[2] ?? '')
      .toArray()[0]!.n,
  )

/** 一期的账号数、总同步次数，和活跃 1 天、2–5 天、6 天以上的各多少（按格子的比例分摊，只反映整体分布） */
function periodNumbers(sql: SqlLike, period: string, game: string) {
  const cells = sql.exec('SELECT days, times FROM sync_period WHERE period = ? AND game = ?', period, game).toArray()
  const accounts = estimate(cells.length)
  const share = (test: (days: number) => boolean) => Math.round((cells.filter((r) => test(Number(r.days))).length / Math.max(cells.length, 1)) * accounts)
  return { accounts, times: cells.reduce((n, r) => n + Number(r.times), 0), days1: share((d) => d === 1), days2: share((d) => d >= 2 && d <= 5), days6: share((d) => d >= 6) }
}

function closePeriod(sql: SqlLike, period: string, game: string): void {
  const scope = `sync-period:${period}`
  const numbers = periodNumbers(sql, period, game)
  for (const [key, value] of Object.entries(numbers)) save(sql, scope, `${key}:${game}`, value)

  const [last, before] = [earlier(period, 1), earlier(period, 2)]
  const had = (p: string) => union(sql, game, [p]) > 0
  if (numbers.accounts >= MIN_KEEP && had(last)) {
    // 两期都来过的 = 上期 + 本期 − 至少来过一期的
    const kept = estimate(union(sql, game, [last])) + numbers.accounts - estimate(union(sql, game, [last, period]))
    save(sql, scope, `kept:${game}`, Math.max(0, kept))
    if (had(before)) {
      // 前两期来过、之后连续两期都没来
      save(sql, scope, `gone:${game}`, Math.max(0, estimate(union(sql, game, [before, last, period])) - estimate(union(sql, game, [last, period]))))
    }
  }
  if (numbers.accounts < MIN_KEEP) sql.exec('DELETE FROM sync_period WHERE period = ? AND game = ?', period, game)
}

/** 把过完的日子、过完的期算成数字，删掉不再需要的格子。每次记录、读取之前和每天零点过后都会执行 */
export function rollSync(sql: SqlLike, today: string): void {
  for (const r of sql.exec('SELECT DISTINCT day, game FROM sync_day WHERE day < ?', today).toArray()) {
    save(sql, `sync-day:${String(r.day)}`, `accounts:${String(r.game)}`, estimate(countDay(sql, String(r.day), String(r.game))))
  }
  sql.exec('DELETE FROM sync_day WHERE day < ?', today)
  const current = periodOf(today)
  for (const r of sql.exec('SELECT DISTINCT period, game FROM sync_period WHERE period < ? ORDER BY period', current).toArray()) {
    const [period, game] = [String(r.period), String(r.game)]
    // 已经算过的期留着格子只是为了和后面的期比较
    const closed = sql.exec('SELECT 1 FROM counters WHERE scope = ? AND key = ?', `sync-period:${period}`, `accounts:${game}`).toArray().length > 0
    if (!closed) closePeriod(sql, period, game)
  }
  sql.exec('DELETE FROM sync_period WHERE period < ?', earlier(current, KEEP_PERIODS))
}

export function recordSync(sql: SqlLike, record: SyncRecord, today: string): void {
  rollSync(sql, today)
  bump(sql, `sync-day:${today}`, `${record.step}:${record.outcome}`)
  if (record.game === undefined || record.cell === undefined || record.outcome !== 'ok') return
  const { game, cell } = record
  const seen = sql.exec('SELECT 1 FROM sync_day WHERE day = ? AND game = ? AND cell = ?', today, game, cell).toArray().length > 0
  if (!seen) sql.exec('INSERT INTO sync_day (day, game, cell) VALUES (?, ?, ?)', today, game, cell)
  sql.exec(
    'INSERT INTO sync_period (period, game, cell, days, times) VALUES (?, ?, ?, 1, 1) ON CONFLICT (period, game, cell) DO UPDATE SET days = days + ?, times = times + 1',
    periodOf(today),
    game,
    cell,
    seen ? 0 : 1,
  )
}

/** 今天和正在进行的这一期，到现在为止的数字（过完的在 counters 里）。不返回格子 */
export function liveSync(sql: SqlLike, today: string): Record<string, Record<string, number>> {
  const day: Record<string, number> = {}
  const period: Record<string, number> = {}
  for (const game of SYNC_GAMES) {
    day[`accounts:${game}`] = estimate(countDay(sql, today, game))
    for (const [key, value] of Object.entries(periodNumbers(sql, periodOf(today), game))) period[`${key}:${game}`] = value
  }
  return { [`sync-day:${today}`]: day, [`sync-period:${periodOf(today)}`]: period }
}
