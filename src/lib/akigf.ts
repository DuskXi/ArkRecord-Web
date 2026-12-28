/**
 * AKIGF v1.0（草案，https://akigf.org）的导入导出：社区的寻访记录交换格式，用来和其他工具互通。
 * 和本站自己的导出格式（archive.ts 的 v2.0）是两套，互不影响：完整备份用 v2.0，它还包含昵称、源石充值和已拥有干员。
 *
 * 只读写普通版。签名版可以导入，但不验证签名（要联网查公钥），也不保留签名：重新导出的内容已经不是原来那一份。
 * 导出时缺必填字段的记录跳过并计数，不编造：0 星、没有游戏内 UID 时用绑定 uid 顶替之类的都不做。
 */
import { ensureAccount, makeAccountId, mergeLegacyPulls } from './archive'
import { db } from './db'
import { DEMO_ACCOUNT_ID } from './demo-account'
import type { EfRawRecord } from './hg/endfield'
import { jcs } from './jcs'
import { legacyToAkPulls } from './legacy'
import { type AkMeta, type EfMeta, loadAkMeta, loadEfMeta } from './meta'
import { HELD_PREFIX, listOriginals, mergeOriginals } from './originals'
import { akKey, mergeAkPulls } from './sync/arknights'
import { mergeEfPulls, toEfPull } from './sync/endfield'
import type { Account, AkPull, EfPull, OriginalRecord } from './types'

export const AKIGF_VERSION = 'v1.0'
export const AKIGF_URL = 'https://akigf.org/'
/** 本站只支持国服：终末地的服务器 ID 固定为 1 */
const CN_SERVER_ID = '1'
const UNKNOWN = 'unknown'

type Rec = Record<string, unknown>

export interface AkigfFile {
  info: { format: 'AKIGF'; version: string; export_app: string; export_app_version: string; export_timestamp: number }
  arknights: { uid: string; channelMasterId?: number; list: Rec[]; legacy_list?: Rec[] }[]
  endfield: { serverId: string; roleId: string; uid?: string; channelMasterId?: number; lang?: string; list: Rec[] }[]
}

// ───────────── 字段检查（与官方 JSON Schema 一致，未知字段不管） ─────────────

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isStar = (v: unknown): v is number => isCount(v) && v >= 1
const isMillis = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{12}$/.test(v)
const isSeq = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v)
const isBool = (v: unknown) => typeof v === 'boolean'
const isObject = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string => (isText(v) ? v : '')

type Check = (v: unknown) => boolean
const AK_OPTIONAL: Record<string, Check> = { category: isText, poolName: isText, charName: isText, isNew: isBool }
const EF_OPTIONAL: Record<string, Check> = {
  seq_id_source: isText,
  nameText: isText,
  rarity: isStar,
  isNew: isBool,
  poolName: isText,
  poolVersion: (v) => v === null || Number.isSafeInteger(v),
}
const EF_CHAR_OPTIONAL: Record<string, Check> = { pool_type: isText, charId: isText, charName: isText, isFree: isBool }
const EF_WEAPON_OPTIONAL: Record<string, Check> = { poolType: isText, weaponId: isText, weaponName: isText, weaponType: isText, giftRewardLabel: isText }

/** 去掉取值不合要求的选填字段（接口的空字符串、null）；标准没有定义的字段原样保留 */
function clean(record: Rec, optional: Record<string, Check>): Rec {
  return Object.fromEntries(Object.entries(record).filter(([k, v]) => v !== undefined && (!Object.hasOwn(optional, k) || optional[k]!(v))))
}

const efOptional = (type: unknown) =>
  type === 'char' ? { ...EF_OPTIONAL, ...EF_CHAR_OPTIONAL } : type === 'weapon' ? { ...EF_OPTIONAL, ...EF_WEAPON_OPTIONAL } : EF_OPTIONAL

// ───────────── 导出 ─────────────

export interface AkigfExport {
  file: AkigfFile
  /** 缺必填字段、没有导出的记录数 */
  skipped: number
  /** 还没有游戏内 UID、没有导出的终末地账号（昵称） */
  needSync: string[]
}

function channelOf(a: Account): { channelMasterId?: number } {
  if (a.channelMasterId !== undefined) return { channelMasterId: a.channelMasterId }
  if (a.isOfficial || a.channelName === '官服') return { channelMasterId: 1 }
  return a.channelName && /bilibili|^B\s*服$/i.test(a.channelName) ? { channelMasterId: 2 } : {}
}

/**
 * 有原始字段时用原始字段。寻访记录来自接口、原始字段却来自别的工具的文件时，两边都有的以接口为准，
 * 导入的只用来补上缺的。
 */
function withOriginal(source: string, built: Rec, original: OriginalRecord | undefined): Rec {
  if (!original) return built
  if (original.source === 'api' || source !== 'api') return original.record
  // 接口给的就是官方序列号，不再是推算的
  const { seq_id_source: _source, ...imported } = original.record
  return { ...imported, ...built }
}

function akEvent(p: AkPull, original?: OriginalRecord): Rec | null {
  if (!isMillis(String(p.gachaTs)) || !isCount(p.pos) || !p.poolId || !p.charId || !isCount(p.rarity)) return null
  const built = {
    gachaTs: String(p.gachaTs),
    pos: p.pos,
    ...(p.category ? { category: p.category } : {}),
    poolId: p.poolId,
    poolName: p.poolName,
    charId: p.charId,
    charName: p.charName,
    rarity: p.rarity,
    isNew: p.isNew,
  }
  return clean(withOriginal(p.source, built, original), AK_OPTIONAL)
}

function legacyEvents(pulls: AkPull[]): { events: Rec[]; skipped: number } {
  const groups = new Map<string, AkPull[]>()
  let skipped = 0
  for (const p of pulls) {
    if (!p.poolName || !p.charName || !isCount(p.rarity) || p.tsSec < 1e9 || p.tsSec > 9_999_999_999) {
      skipped++
      continue
    }
    const key = JSON.stringify([p.tsSec, p.poolName])
    const list = groups.get(key)
    if (list) list.push(p)
    else groups.set(key, [p])
  }
  const events = [...groups.values()]
    .toSorted((a, b) => b[0]!.tsSec - a[0]!.tsSec)
    .map((list) => ({
      ts: list[0]!.tsSec,
      pool: list[0]!.poolName,
      chars: list.toSorted((a, b) => a.pos - b.pos).map((p) => ({ name: p.charName, rarity: p.rarity, isNew: p.isNew })),
    }))
  return { events, skipped }
}

function efEvent(p: EfPull, original?: OriginalRecord): Rec | null {
  const draw = p.kind === 'draw'
  const char = p.type === 'char'
  const fields: Rec = {
    record_type: p.type,
    seqId: isSeq(p.seqId) ? p.seqId : UNKNOWN,
    kind: p.kind || UNKNOWN,
    // 赠礼的名字是从 nameText 来的（见 toEfPull），不能写成干员 / 武器名；没有的星级、是否首次获得也不写
    ...(draw ? { isNew: p.isNew, [char ? 'charName' : 'weaponName']: p.itemName } : { nameText: p.itemName }),
    ...(draw && char ? { isFree: p.isFree } : {}),
    ...(p.rarity > 0 ? { rarity: p.rarity } : {}),
    gachaTs: String(p.gachaTs),
    poolId: p.poolId,
    ...(p.poolName ? { poolName: p.poolName } : {}),
    [char ? 'pool_type' : 'poolType']: p.poolType,
    ...(p.itemId ? { [char ? 'charId' : 'weaponId']: p.itemId } : {}),
  }
  const optional = efOptional(p.type)
  const record = clean({ kind: UNKNOWN, ...withOriginal(p.source, clean(fields, optional), original) }, optional)
  // 接口个别记录的星级不是整数：寻访记录里已经按游戏数据表修正
  if (draw && record.rarity === undefined && p.rarity > 0) record.rarity = p.rarity
  return isEfRecord(record) ? record : null
}

/** 是否满足终末地记录的必填要求 */
function isEfRecord(r: Rec): boolean {
  if (!isText(r.record_type) || !isText(r.kind) || !isMillis(r.gachaTs) || !isText(r.poolId)) return false
  if (r.seqId !== UNKNOWN && (!isSeq(r.seqId) || r.record_type === UNKNOWN)) return false
  if (r.kind !== 'draw' || (r.record_type !== 'char' && r.record_type !== 'weapon')) return true
  return isStar(r.rarity) && (r.record_type === 'char' ? isText(r.charId) || isText(r.charName) : isText(r.weaponId) || isText(r.weaponName))
}

/** 不带前导零的十进制数字按数值比较（可能超出安全整数） */
const compareSeq = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)

/** 从新到旧；同一时间内序列号大的在前，序列号未知的放在后面、保持原来的相对顺序 */
function sortEf(records: Rec[]): Rec[] {
  return records.toSorted((a, b) => {
    const [ta, tb, sa, sb] = [text(a.gachaTs), text(b.gachaTs), text(a.seqId), text(b.seqId)]
    if (ta !== tb) return ta < tb ? 1 : -1
    if (sa === UNKNOWN || sb === UNKNOWN) return Number(sa === UNKNOWN) - Number(sb === UNKNOWN)
    return compareSeq(sb, sa)
  })
}

/** 按主键去重，先出现的优先；返回去掉的条数 */
function unique(records: Rec[], keyOf: (r: Rec) => string | null): { list: Rec[]; dropped: number } {
  const seen = new Set<string>()
  const list = records.filter((r) => {
    const key = keyOf(r)
    if (key === null) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { list, dropped: records.length - list.length }
}

export async function buildAkigf(appVersion: string): Promise<AkigfExport> {
  const file: AkigfFile = {
    info: { format: 'AKIGF', version: AKIGF_VERSION, export_app: 'ArkRecord', export_app_version: appVersion, export_timestamp: Date.now() },
    arknights: [],
    endfield: [],
  }
  let skipped = 0
  const needSync: string[] = []
  const collect = <P extends { key: string }>(pulls: P[], originals: Map<string, OriginalRecord>, build: (p: P, o?: OriginalRecord) => Rec | null) =>
    pulls.flatMap((p) => {
      const record = build(p, originals.get(p.key))
      if (!record) skipped++
      return record ? [record] : []
    })

  for (const account of await db.accounts.toArray()) {
    if (account.id === DEMO_ACCOUNT_ID) continue
    const originals = new Map((await listOriginals(account.id)).map((o) => [o.key, o]))
    if (account.game === 'arknights') {
      const pulls = await db.akPulls.where('accountId').equals(account.id).toArray()
      const modern = collect(
        pulls.filter((p) => p.source !== 'legacy').toSorted((a, b) => b.gachaTs - a.gachaTs || b.pos - a.pos),
        originals,
        akEvent,
      )
      const { list, dropped } = unique(modern, (r) => `${text(r.gachaTs)}:${Number(r.pos)}`)
      const legacy = legacyEvents(pulls.filter((p) => p.source === 'legacy'))
      skipped += dropped + legacy.skipped
      file.arknights.push({ uid: account.uid, ...channelOf(account), list, ...(legacy.events.length ? { legacy_list: legacy.events } : {}) })
      continue
    }
    if (!account.roleId) {
      needSync.push(account.nickName)
      continue
    }
    const pulls = await db.efPulls.where('accountId').equals(account.id).toArray()
    const held = [...originals.values()].filter((o) => o.key.startsWith(HELD_PREFIX)).toSorted((a, b) => (a.order ?? 0) - (b.order ?? 0))
    // 单独保留的记录放在后面：序列号相同时以寻访记录为准
    const all = [...collect(pulls, originals, efEvent), ...held.map((o) => o.record)]
    const { list, dropped } = unique(all, (r) => (r.seqId === UNKNOWN ? null : `${text(r.record_type)}:${text(r.seqId)}`))
    skipped += dropped
    file.endfield.push({
      serverId: account.serverId ?? CN_SERVER_ID,
      roleId: account.roleId,
      uid: account.uid,
      ...channelOf(account),
      lang: 'zh-cn',
      list: sortEf(list),
    })
  }
  return { file, skipped, needSync }
}

// ───────────── 导入 ─────────────

export interface AkigfImport {
  accounts: number
  pulls: number
  /** 缺序列号、类型不认识：保留在本地并随 AKIGF 导出，但不计入统计 */
  held: number
  /** 缺必填字段或格式不对，没有导入 */
  invalid: number
  /** 没有导入的账号和原因 */
  rejected: string[]
  signed: boolean
}

export function isAkigfFile(json: unknown): json is Rec {
  return isObject(json) && isObject(json.info) && json.info.format === 'AKIGF'
}

const rows = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

function channelInfo(id: unknown): Partial<Account> {
  if (!Number.isSafeInteger(id)) return {}
  const channelMasterId = id as number
  return { channelMasterId, ...(channelMasterId === 1 ? { channelName: '官服', isOfficial: true } : channelMasterId === 2 ? { channelName: 'bilibili服', isOfficial: false } : {}) }
}

function readAk(accountId: string, raw: unknown, meta: AkMeta): { pull: AkPull; original?: OriginalRecord } | null {
  if (!isObject(raw)) return null
  const { gachaTs, pos, poolId, charId, rarity } = raw
  if (!isMillis(gachaTs) || !isCount(pos) || !isText(poolId) || !isText(charId) || !isCount(rarity)) return null
  const key = akKey({ poolId, charId, gachaTs, pos })
  const pull: AkPull = {
    accountId,
    key,
    poolId,
    poolName: text(raw.poolName) || meta.pools[poolId]?.n || poolId,
    ...(isText(raw.category) ? { category: raw.category } : {}),
    charId,
    charName: text(raw.charName) || meta.chars[charId]?.n || charId,
    rarity,
    isNew: raw.isNew === true,
    gachaTs: Number(gachaTs),
    tsSec: Math.floor(Number(gachaTs) / 1000),
    pos,
    source: 'import',
  }
  // 字段正好都有、也没有别的字段时，寻访记录本身就是完整的，不用另存
  const known = ['gachaTs', 'pos', 'poolId', 'charId', 'rarity', ...Object.keys(AK_OPTIONAL)]
  const exact = isText(raw.poolName) && isText(raw.charName) && isBool(raw.isNew) && Object.keys(raw).every((k) => known.includes(k))
  return exact ? { pull } : { pull, original: { accountId, key, source: 'import', record: raw } }
}

/** 名称 → ID：重名的不用 */
function efNameIndex(meta: EfMeta): Map<string, string | null> {
  const index = new Map<string, string | null>()
  for (const [id, item] of Object.entries(meta.items)) {
    const key = `${id.startsWith('wpn_') ? 'weapon' : 'char'}:${item.n}`
    index.set(key, index.has(key) ? null : id)
  }
  return index
}

function readEfList(accountId: string, list: unknown[], meta: EfMeta) {
  const names = efNameIndex(meta)
  const pulls: EfPull[] = []
  const originals: OriginalRecord[] = []
  const repeats = new Map<string, number>()
  let held = 0
  let invalid = 0
  list.forEach((raw, order) => {
    if (!isObject(raw) || !isEfRecord(raw)) {
      invalid++
      return
    }
    const type = raw.record_type
    const kind = String(raw.kind)
    if ((type === 'char' || type === 'weapon') && raw.seqId !== UNKNOWN && (kind === 'draw' || kind.startsWith('gift'))) {
      const r = raw as unknown as EfRawRecord
      const id = type === 'char' ? r.charId : r.weaponId
      const name = type === 'char' ? r.charName : r.weaponName
      const found = id || (name && names.get(`${type}:${name}`)) || undefined
      const itemName = name || (found && meta.items[found]?.n) || undefined
      const poolName = r.poolName || meta.pools[r.poolId]?.n || r.poolId
      const patch = type === 'char' ? { charId: found, charName: itemName } : { weaponId: found, weaponName: itemName }
      const pull = toEfPull(accountId, type, text(type === 'char' ? raw.pool_type : raw.poolType), { ...r, ...patch, poolName }, meta)
      pulls.push({ ...pull, source: 'import' })
      originals.push({ accountId, key: pull.key, source: 'import', record: raw })
      return
    }
    // 不能确定是不是重复、算不算抽取：内容相同的也逐条保留。键带上是第几条，重复导入同一份文件不会变多
    const content = jcs(raw, false)
    const n = (repeats.get(content) ?? 0) + 1
    repeats.set(content, n)
    held++
    originals.push({ accountId, key: `${HELD_PREFIX}${n}:${content}`, source: 'import', record: raw, order })
  })
  return { pulls, originals, held, invalid }
}

/** 档案里的终末地账号对应本地哪个账号；对应不上时返回原因 */
async function matchEndfield(entry: Rec): Promise<Account | string> {
  const { serverId, roleId, uid } = entry
  const label = `终末地 UID ${text(roleId) || '未知'}`
  if (!isText(serverId) || !isText(roleId)) return `${label}：缺少 serverId 或 roleId`
  const accounts = await db.accounts.where('game').equals('endfield').toArray()
  const same = accounts.find((a) => a.roleId === roleId && (a.serverId ?? CN_SERVER_ID) === serverId)
  if (same) return same
  if (serverId !== CN_SERVER_ID) return `${label}：本站只支持国服`
  if (!isText(uid)) return `${label}：文件里没有账号绑定的 uid，请先在本站添加并同步这个账号，再导入一次`
  const bound = await db.accounts.get(makeAccountId('endfield', uid))
  if (bound?.roleId) return `${label}：同一个 uid 在本站对应的是另一个角色`
  return ensureAccount('endfield', uid, roleId, { roleId, serverId, ...channelInfo(entry.channelMasterId) })
}

export async function importAkigf(json: Rec): Promise<AkigfImport> {
  const version = (json.info as Rec).version
  if (typeof version !== 'string' || !/^v1\.(0|[1-9]\d*)$/.test(version)) throw new Error(`不支持的 AKIGF 版本：${String(version)}（支持 v1.x）`)
  const summary: AkigfImport = { accounts: 0, pulls: 0, held: 0, invalid: 0, rejected: [], signed: json.signature !== undefined }

  const arknights = rows(json.arknights)
  const akMeta = arknights.length ? await loadAkMeta() : undefined
  for (const entry of arknights) {
    if (!isObject(entry) || !isText(entry.uid)) {
      summary.rejected.push('明日方舟：账号缺少 uid')
      continue
    }
    const account = await ensureAccount('arknights', entry.uid, entry.uid, channelInfo(entry.channelMasterId))
    const read = rows(entry.list).map((r) => readAk(account.id, r, akMeta!))
    const good = read.filter((r) => r !== null)
    const legacy = rows(entry.legacy_list).flatMap((r) => {
      const chars = isObject(r) ? rows(r.chars) : []
      const ok = isObject(r) && isCount(r.ts) && r.ts >= 1e9 && r.ts <= 9_999_999_999 && isText(r.pool) && chars.length > 0
      if (!ok || !chars.every((c) => isObject(c) && isText(c.name) && isCount(c.rarity))) {
        summary.invalid++
        return []
      }
      return [{ timestamp: r.ts as number, pool: r.pool as string, result: chars as { name: string; rarity: number; isNew: boolean }[] }]
    })
    summary.accounts++
    summary.invalid += read.length - good.length
    summary.pulls += await mergeAkPulls(account.id, good.map((r) => r.pull))
    summary.pulls += await mergeLegacyPulls(account.id, legacyToAkPulls(account.id, legacy, akMeta!))
    await mergeOriginals(account.id, good.flatMap((r) => (r.original ? [r.original] : [])))
  }

  const endfield = rows(json.endfield)
  const efMeta = endfield.length ? await loadEfMeta() : undefined
  for (const entry of endfield) {
    const account = isObject(entry) ? await matchEndfield(entry) : '终末地：账号格式不对'
    if (typeof account === 'string') {
      summary.rejected.push(account)
      continue
    }
    const { pulls, originals, held, invalid } = readEfList(account.id, rows((entry as Rec).list), efMeta!)
    summary.accounts++
    summary.held += held
    summary.invalid += invalid
    summary.pulls += await mergeEfPulls(account.id, pulls)
    await mergeOriginals(account.id, originals)
  }
  return summary
}
