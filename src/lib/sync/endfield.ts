/**
 * 终末地增量同步：角色池按 pool_type、武器池按 poolId 逐页拉取，遇到本地已有记录即停止。
 */
import { HgError } from '../hg/client'
import { db } from '../db'
import { getU8Token, grantOAuthToken, listBindings } from '../hg/auth'
import {
  type EfRawRecord,
  fetchCharPage,
  fetchCharPoolTypes,
  fetchPoolContent,
  fetchWeaponPage,
  fetchWeaponPools,
} from '../hg/endfield'
import { dedupeBy, pickEfPool, pickEfPull, planWrites } from '../merge'
import { type EfMeta, loadEfMeta } from '../meta'
import { apiOriginalKeys, efOriginal, mergeOriginals } from '../originals'
import type { Account, EfPoolInfo, EfPull, OriginalRecord } from '../types'
import type { SyncProgress, SyncResult } from './arknights'

/** 卡池信息缓存一天；进行中的卡池可能更新 UP 信息 */
const POOL_INFO_TTL = 24 * 3600 * 1000

/**
 * 终末地记录的星级。接口个别条目（例如赠送）给的不是整数（字符串、null 或者没有），
 * 按游戏数据表用物品 ID 补上；都没有时记为 0（未知）。
 */
export function efRarity(value: unknown, itemId: string, meta?: Pick<EfMeta, 'items'>): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value === 0 ? 0 : value
  if (typeof value === 'string' && /^\d{1,2}$/.test(value.trim())) return Number(value.trim())
  const known = itemId ? meta?.items[itemId]?.r : undefined
  return typeof known === 'number' && Number.isSafeInteger(known) && known >= 0 ? known : 0
}

/** 修正本地已有记录里不是整数的星级（之前的版本原样保存了接口的值）；返回修正的条数 */
export async function repairEfRarity(accountId: string): Promise<number> {
  const pulls = await db.efPulls.where('accountId').equals(accountId).toArray()
  const bad = pulls.filter((p) => !(typeof p.rarity === 'number' && Number.isSafeInteger(p.rarity) && p.rarity >= 0) || Object.is(p.rarity, -0))
  if (!bad.length) return 0
  const meta = await loadEfMeta()
  await db.efPulls.bulkPut(bad.map((p) => ({ ...p, rarity: efRarity(p.rarity, p.itemId, meta) })))
  return bad.length
}

export function toEfPull(accountId: string, type: 'char' | 'weapon', poolType: string, raw: EfRawRecord, meta?: Pick<EfMeta, 'items'>): EfPull {
  const itemId = (type === 'char' ? raw.charId : raw.weaponId) ?? ''
  return {
    accountId,
    key: `${type}:${raw.poolId}:${raw.seqId}`,
    type,
    poolId: raw.poolId,
    poolName: raw.poolName,
    poolType: type === 'char' ? poolType : (raw.poolType ?? poolType),
    itemId,
    // 赠送条目没有 charName / weaponName 时，用官方页面显示的 nameText（之后按它和卡池补上干员 / 武器，见 stats/gifts.ts）
    itemName: (type === 'char' ? raw.charName : raw.weaponName) || (raw.nameText && raw.nameText !== '__unknown_item__' ? raw.nameText : '') || '',
    rarity: efRarity(raw.rarity, itemId, meta),
    isNew: Boolean(raw.isNew),
    isFree: Boolean(raw.isFree),
    kind: raw.kind ?? 'draw',
    gachaTs: Number(raw.gachaTs),
    seqId: String(raw.seqId),
    source: 'api',
  }
}

export async function syncEndfield(
  account: Account,
  accountToken: string,
  options: { full?: boolean; onProgress?: (p: SyncProgress) => void } = {},
): Promise<SyncResult> {
  const collected: EfPull[] = []
  let freshCount = 0
  const report = (stage: string, detail?: string) => options.onProgress?.({ stage, detail, added: freshCount })
  let fetched = 0

  report('正在登录')
  const meta = await loadEfMeta()
  const oauth = await grantOAuthToken(accountToken)
  const token = await getU8Token(oauth, account.uid, 'endfield')
  await fillRole(account, oauth)

  const existing = new Set(
    (await db.efPulls.where('accountId').equals(account.id).primaryKeys()).map(([, key]) => key),
  )
  // 已经存有接口原始字段的记录。遇到它们才停止翻页：以前的版本、云同步来的记录没有原始字段，趁接口还查得到（90 天）补上
  const complete = await apiOriginalKeys(account.id)
  const originals: OriginalRecord[] = []

  async function paginate(
    label: string,
    type: 'char' | 'weapon',
    poolType: string,
    fetchPage: (seqId?: string) => ReturnType<typeof fetchCharPage>,
  ) {
    let seqId: string | undefined
    for (let page = 1; ; page++) {
      report(label, `第 ${page} 页`)
      const result = await fetchPage(seqId)
      fetched += result.list.length
      const records = result.list.map((raw) => toEfPull(account.id, type, poolType, raw, meta))
      const fresh = records.filter((r) => !existing.has(r.key))
      for (const r of fresh) existing.add(r.key)
      freshCount += fresh.length
      const incomplete = result.list.filter((_, i) => !complete.has(records[i]!.key))
      originals.push(...incomplete.map((raw) => efOriginal(account.id, type, poolType, raw)))
      // 完整同步时已有的记录也交给合并规则
      collected.push(...(options.full ? records : fresh))
      if (!options.full && incomplete.length < records.length) break
      const last = result.list.at(-1)
      if (!result.hasMore || !last) break
      seqId = String(last.seqId)
    }
  }

  report('正在读取卡池类型')
  for (const poolType of await fetchCharPoolTypes(token)) {
    await paginate(charPoolLabel(poolType), 'char', poolType, (seq) => fetchCharPage(token, poolType, seq))
  }
  for (const pool of await fetchWeaponPools(token)) {
    await paginate(pool.poolName, 'weapon', pool.poolType, (seq) => fetchWeaponPage(token, pool.poolId, seq))
  }

  report('正在保存')
  const added = await mergeEfPulls(account.id, collected)
  await mergeOriginals(account.id, originals)
  await db.accounts.update(account.id, { lastSyncAt: Date.now() })

  report('正在更新卡池信息')
  await refreshPoolInfo([...new Set(collected.map((p) => p.poolId))])
  return { added, fetched }
}

/** 旧账号没有存游戏内 UID（AKIGF 导出要用），同步时补一次；查不到不影响同步 */
async function fillRole(account: Account, oauth: string): Promise<void> {
  if (account.roleId) return
  try {
    const binding = (await listBindings(oauth, 'endfield')).find((b) => b.uid === account.uid)
    if (!binding?.roleId) return
    await db.accounts.update(account.id, {
      roleId: binding.roleId,
      serverId: binding.serverId,
      ...(binding.channelMasterId === undefined ? {} : { channelMasterId: binding.channelMasterId }),
    })
  } catch {
    // 下次同步再试
  }
}

/** 写入终末地寻访记录，返回新增的条数；已有同键记录时按 merge.ts 的规则保留更好的版本 */
export async function mergeEfPulls(accountId: string, pulls: EfPull[]): Promise<number> {
  const incoming = dedupeBy(pulls, (p) => p.key, pickEfPull)
  if (!incoming.length) return 0
  let added = 0
  await db.transaction('rw', db.efPulls, async () => {
    const existing = await db.efPulls.bulkGet(incoming.map((p): [string, string] => [accountId, p.key]))
    const plan = planWrites(incoming, existing, pickEfPull)
    if (plan.writes.length) await db.efPulls.bulkPut(plan.writes)
    added = plan.added
  })
  return added
}

/** 写入终末地卡池信息（按 poolId 共用），fetchedAt 更新的版本优先；返回写入的条数 */
export async function mergeEfPools(pools: EfPoolInfo[]): Promise<number> {
  const incoming = dedupeBy(pools, (p) => p.poolId, pickEfPool)
  if (!incoming.length) return 0
  let written = 0
  await db.transaction('rw', db.efPools, async () => {
    const existing = await db.efPools.bulkGet(incoming.map((p) => p.poolId))
    const plan = planWrites(incoming, existing, pickEfPool)
    if (plan.writes.length) await db.efPools.bulkPut(plan.writes)
    written = plan.writes.length
  })
  return written
}

const GONE_KEY = 'efPoolGone'
const GONE_TTL = 7 * 24 * 3600 * 1000

/**
 * 补全卡池信息（当期 UP、卡池图等）；失败不影响同步结果。
 * 官方接口只保留当期卡池，已下线的返回 40402，记下来一周内不再请求（UP 名单改由构建时的游戏数据表提供）。
 */
export async function refreshPoolInfo(poolIds: string[]): Promise<void> {
  const gone = ((await db.kv.get(GONE_KEY))?.value ?? {}) as Record<string, number>
  let goneChanged = false
  for (const poolId of poolIds) {
    const cached = await db.efPools.get(poolId)
    if (cached && Date.now() - cached.fetchedAt < POOL_INFO_TTL) continue
    if (Date.now() - (gone[poolId] ?? 0) < GONE_TTL) continue
    try {
      await db.efPools.put(await fetchPoolContent(poolId))
    } catch (error) {
      if (error instanceof HgError && error.code === '40402') {
        gone[poolId] = Date.now()
        goneChanged = true
      }
      // 其他错误忽略，下次同步再试
    }
  }
  if (goneChanged) await db.kv.put({ key: GONE_KEY, value: gone })
}

export function charPoolLabel(poolType: string): string {
  const name = poolType.replace('E_CharacterGachaPoolType_', '')
  return (
    {
      Special: '特许寻访',
      Rerun: '重构寻访',
      Joint: '辉光庆典',
      Standard: '基础寻访',
      Beginner: '启程寻访',
    }[name] ?? name
  )
}
