/**
 * 寻访记录的原始字段（表 originals，结构见 types.ts 的 OriginalRecord）。
 *
 * AkPull / EfPull 只保留统计用得到的字段，并且把缺少的补成默认值（没有 isFree 记为 false、没有星级记为 0）。
 * 接口只能查 90 天，当时没存下来的字段以后再也拿不到，所以原样另存一份：导出 AKIGF 时用它，以后要用到新字段时也有数据。
 * 只存在本地和导出文件里，不随云同步上传（云端编码遇到字段表以外的内容会拒绝，加字段要升格式版本）。
 */
import { db } from './db'
import type { EfRawRecord } from './hg/endfield'
import { dedupeBy, fieldCount, pickBetter, planWrites } from './merge'
import type { OriginalRecord } from './types'

/** 没法对应到寻访记录、单独保留的记录：键的开头 */
export const HELD_PREFIX = 'held:'

const rank = (o: OriginalRecord) => [o.source === 'api' ? 1 : 0, fieldCount(o.record)] as const
const pick = (a: OriginalRecord, b: OriginalRecord) => pickBetter(a, b, rank)

/** 终末地接口的一条记录 → 原始字段（接口字段原样，加上查询时才知道的记录类型和角色池类型） */
export function efOriginal(accountId: string, type: 'char' | 'weapon', poolType: string, raw: EfRawRecord): OriginalRecord {
  return {
    accountId,
    key: `${type}:${raw.poolId}:${raw.seqId}`,
    source: 'api',
    record: { record_type: type, ...(type === 'char' ? { pool_type: poolType } : {}), ...raw },
  }
}

/** 写入原始字段：来自接口的优先，其次字段更全的；结果与写入顺序无关 */
export async function mergeOriginals(accountId: string, originals: OriginalRecord[]): Promise<void> {
  const incoming = dedupeBy(originals, (o) => o.key, pick)
  if (!incoming.length) return
  await db.transaction('rw', db.originals, async () => {
    const existing = await db.originals.bulkGet(incoming.map((o): [string, string] => [accountId, o.key]))
    const { writes } = planWrites(incoming, existing, pick)
    if (writes.length) await db.originals.bulkPut(writes)
  })
}

export async function listOriginals(accountId: string): Promise<OriginalRecord[]> {
  return db.originals.where('accountId').equals(accountId).toArray()
}

/** 已经存有接口原始字段的记录的键 */
export async function apiOriginalKeys(accountId: string): Promise<Set<string>> {
  return new Set((await listOriginals(accountId)).filter((o) => o.source === 'api').map((o) => o.key))
}
