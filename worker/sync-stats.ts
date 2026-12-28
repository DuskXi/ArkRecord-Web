/**
 * 从鹰角同步记录的统计：每天同步成功、失败多少次，大约有多少个账号在用、有多少不再来。
 * 主要用于了解服务器负载、预估扩容：只统计同意的人会低估用量，免费额度快用完了也看不出来。
 * 维护者 2026-12-28 决定；论证见 SECURITY.md 的“同步统计”。这是转发接口唯一会留下的东西。
 *
 * 不保存 UID，也不保存能还原出 UID 的东西：
 *   1. 信息丢掉：鹰角确认这个 UID 属于请求的人之后，算 HMAC-SHA256(密钥, 游戏 + UID)，只留 16 个二进制位，得到 0–65535 的一个格子号，
 *      其余全部丢掉。约 9 亿个可能的 UID 落在 65536 个格子里，每格约 1.4 万个，拿到密钥也没法从格子号算回是哪一个；
 *   2. 密钥：STATS_UID_SALT 是 Worker 机密，不在存储里。只拿到存储的人，连“某个 UID 在哪一格”都算不出来。
 *      没有设置密钥时只记次数，不记格子。密钥换了或丢了，新旧格子就对不上，所以要另外备份、不能换；
 *   3. 每格每天只记一个次数，不记时间、IP、token；两个游戏分开记，不关联；
 *   4. 越旧越粗：每天的格子留 13 周，到期时计入周桶（留半年）、月桶（留一年半）、年桶（一直保留），
 *      桶里每格只有“活跃几天、同步几次”，看不出是哪几天；
 *   5. 任何接口都只返回算好的数字，不返回格子。
 * 不同的账号偶尔会落在同一格（300 个账号里平均不到 1 对，1000 个里约 8 对），账号数按空格的比例换算（linear counting）。
 * 格子数定了就不能改：年桶一直保留，旧数据没法变细
 *
 * 只存原始的“哪天、哪格、几次”，不把统计口径写死在存储里：一期几天、从哪天切、连续几期没来算流失，都在查询时定（churn）。
 */
import { type SqlLike } from './stats'

export const SYNC_GAMES = ['arknights', 'endfield'] as const
export type SyncGame = (typeof SYNC_GAMES)[number]
export const CELLS = 65_536
/** 每天的格子保留多久：13 周 */
export const KEEP_DAYS = 91
/** 周桶留到多旧为止 */
const WEEK_DAYS = 182
/** 月桶留到多旧为止 */
const MONTHS = 18
const DAY = 86_400_000

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY
const dayText = (n: number) => new Date(n * DAY).toISOString().slice(0, 10)
const addDays = (day: string, n: number) => dayText(dayNumber(day) + n)

/** 密钥至少 32 个字符；没有设置或太短时当作没有 */
export const hasCellKey = (secret: string | undefined): secret is string => (secret?.trim().length ?? 0) >= 32

/** UID → 格子号；没有密钥时返回 null。在 Worker 里算完，UID 就不再往下传 */
export async function cellOf(secret: string | undefined, game: SyncGame, uid: string): Promise<number | null> {
  if (!hasCellKey(secret)) return null
  const text = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', text.encode(secret.trim()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  // 前缀和这把密钥的其他用途分开，算出来的值互相对不上
  const digest = await crypto.subtle.sign('HMAC', key, text.encode(`arkrecord-cell-v2:${game}:${uid}`))
  return new DataView(digest).getUint16(0)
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
  // tier：day（每天的格子）、week、month、year（到期后并成的桶，维护者 2026-12-28 定）；start 是这段时间的第一天。
  // cells 是 JSON：{ 格子号: [活跃几天, 同步几次] }，只有有人的格子。一个桶一行，300 个账号约 4 KB
  sql.exec('CREATE TABLE IF NOT EXISTS sync_cells (tier TEXT NOT NULL, start TEXT NOT NULL, game TEXT NOT NULL, cells TEXT NOT NULL, PRIMARY KEY (tier, start, game))')
  // 测试站上 2026-12-28 试用过的旧格式（没有密钥的格子），直接清掉。正式站没有这两张表
  sql.exec('DROP TABLE IF EXISTS sync_days')
  sql.exec('DROP TABLE IF EXISTS sync_buckets')
}

type Tier = 'day' | 'week' | 'month' | 'year'
/** 格子号 → [活跃几天, 同步几次]。整数键总是从小到大排列，所以存下来的顺序看不出当天谁先来 */
export type Cells = Record<number, [days: number, times: number]>

function load(sql: SqlLike, tier: Tier, start: string, game: string): Cells {
  const row = sql.exec('SELECT cells FROM sync_cells WHERE tier = ? AND start = ? AND game = ?', tier, start, game).toArray()[0]
  return row ? (JSON.parse(String(row.cells)) as Cells) : {}
}
const store = (sql: SqlLike, tier: Tier, start: string, game: string, cells: Cells) =>
  sql.exec('INSERT INTO sync_cells (tier, start, game, cells) VALUES (?, ?, ?, ?) ON CONFLICT (tier, start, game) DO UPDATE SET cells = excluded.cells', tier, start, game, JSON.stringify(cells))

/** 几份格子加在一起：天数、次数分别相加 */
function merge(parts: readonly Cells[]): Cells {
  const out: Cells = {}
  for (const part of parts) {
    for (const [cell, [days, times]] of Object.entries(part)) {
      const old = out[Number(cell)]
      out[Number(cell)] = [(old?.[0] ?? 0) + days, (old?.[1] ?? 0) + times]
    }
  }
  return out
}

const bump = (sql: SqlLike, scope: string, key: string) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, 1) ON CONFLICT (scope, key) DO UPDATE SET value = value + 1', scope, key)
const save = (sql: SqlLike, scope: string, key: string, value: number) =>
  sql.exec('INSERT INTO counters (scope, key, value) VALUES (?, ?, ?) ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value', scope, key, value)
/** 从 from 到 to（不含）每天的格子 */
const grids = (sql: SqlLike, game: string, from: string, to: string) =>
  sql
    .exec("SELECT start, cells FROM sync_cells WHERE tier = 'day' AND start >= ? AND start < ? AND game = ? ORDER BY start", from, to, game)
    .toArray()
    .map((r) => ({ day: String(r.start), cells: JSON.parse(String(r.cells)) as Cells }))
/** 这几天里有人的格子数，换算成账号数 */
const accountsOf = (days: readonly { cells: Cells }[]) => estimate(Object.keys(merge(days.map((d) => d.cells))).length)
const accountsIn = (sql: SqlLike, game: string, from: string, to: string) => accountsOf(grids(sql, game, from, to))

const monthStart = (day: string) => `${day.slice(0, 7)}-01`

/**
 * 还没有存成数字的日子和月份，直接从每天的格子算：日子或月份 → 账号数。
 * 格子只在整理时删，而整理会先把数字存好，所以没存的一定还能算出来。from：只要这一天以后的日子（月份不受限制）
 */
function unsaved(sql: SqlLike, today: string, from = ''): { scope: string; game: string; accounts: number; over: boolean }[] {
  const saved = (scope: string, game: string) => sql.exec('SELECT 1 FROM counters WHERE scope = ? AND key = ?', scope, `accounts:${game}`).toArray().length > 0
  const out: ReturnType<typeof unsaved> = []
  const months = new Set<string>()
  for (const row of sql.exec("SELECT start, game FROM sync_cells WHERE tier = 'day' AND start <= ?", today).toArray()) {
    const [day, game] = [String(row.start), String(row.game)]
    if (day >= from && !saved(`sync-day:${day}`, game)) out.push({ scope: `sync-day:${day}`, game, accounts: accountsIn(sql, game, day, addDays(day, 1)), over: day < today })
    const month = monthStart(day)
    const scope = `sync-month:${month.slice(0, 7)}`
    if (months.has(`${scope} ${game}`)) continue
    months.add(`${scope} ${game}`)
    const next = monthStart(addDays(month, 31))
    if (!saved(scope, game)) out.push({ scope, game, accounts: accountsIn(sql, game, month, next), over: next <= today })
  }
  return out
}

/** 把过完的日子、过完的月份存成数字，删掉过期的格子。只由每天零点过后的闹钟执行（stats.ts 的 alarm），处理请求时不做；哪天的闹钟没跑成，下一次会一起补上 */
export function rollSync(sql: SqlLike, today: string): void {
  for (const { scope, game, accounts, over } of unsaved(sql, today)) if (over) save(sql, scope, `accounts:${game}`, accounts)
  demote(sql, today)
}

// ───────────── 降级：天 → 周、月、年 ─────────────

/** 这一天所在那一周的星期一 */
export const weekStart = (day: string) => addDays(day, -((dayNumber(day) + 3) % 7))

function monthsAgo(today: string, n: number): string {
  const date = new Date(`${monthStart(today)}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() - n)
  return date.toISOString().slice(0, 10)
}

/**
 * 每天的格子到期时，同时计入它所在的周、月、年，再删掉。三种桶都直接来自每天的数据，不互相转换，
 * 所以周桶总是完整的一周，跨月的那一周也不影响月桶；到期的周桶、月桶直接删，数据已经在更粗的桶里。
 * 最近 13 周还没有计入桶：算最近的周、月时要从每天的格子算。
 * 中间没有 await，Durable Object 会把这些写入作为一个整体提交，不会只计了一半。
 */
function demote(sql: SqlLike, today: string): void {
  const limit = addDays(today, -KEEP_DAYS)
  for (const game of SYNC_GAMES) {
    for (const { day, cells } of grids(sql, game, '', limit)) {
      const add = (tier: Tier, start: string) => store(sql, tier, start, game, merge([load(sql, tier, start, game), cells]))
      add('week', weekStart(day))
      add('month', monthStart(day))
      add('year', `${day.slice(0, 4)}-01-01`)
    }
  }
  const drop = (tier: Tier, before: string) => sql.exec('DELETE FROM sync_cells WHERE tier = ? AND start < ?', tier, before)
  drop('day', limit)
  drop('week', weekStart(addDays(today, -WEEK_DAYS)))
  drop('month', monthsAgo(today, MONTHS))
}

export function recordSync(sql: SqlLike, record: SyncRecord, today: string): void {
  bump(sql, `sync-day:${today}`, `${record.step}:${record.outcome}`)
  if (record.game === undefined || record.cell === undefined || record.outcome !== 'ok') return
  const cells = load(sql, 'day', today, record.game)
  cells[record.cell] = [1, (cells[record.cell]?.[1] ?? 0) + 1]
  store(sql, 'day', today, record.game, cells)
}

/** 还没有整理的数字，当场算出来：今天、这个月，以及闹钟没跑成时漏掉的日子（整理过的在 counters 里）。不返回格子 */
export function liveSync(sql: SqlLike, today: string, since = ''): Record<string, Record<string, number>> {
  const zero = () => Object.fromEntries(SYNC_GAMES.map((game) => [`accounts:${game}`, 0]))
  const out: Record<string, Record<string, number>> = { [`sync-day:${today}`]: zero(), [`sync-month:${today.slice(0, 7)}`]: zero() }
  for (const { scope, game, accounts } of unsaved(sql, today, since)) (out[scope] ??= {})[`accounts:${game}`] = accounts
  return out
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
      const cells = Object.values(merge(between(from, to).map((d) => d.cells)))
      const accounts = estimate(cells.length)
      const times = cells.reduce((n, [, t]) => n + t, 0)
      const share = (test: (days: number) => boolean) => Math.round((cells.filter(([d]) => test(d)).length / Math.max(cells.length, 1)) * accounts)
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
