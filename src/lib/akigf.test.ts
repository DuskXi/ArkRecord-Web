/** AKIGF 导入导出、原始字段的保存。样本全部是合成的。 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AkigfFile } from './akigf'
import type { ExportFile } from './archive'
import type { EfRawRecord } from './hg/endfield'
import schema from './testing/akigf-v1.0.schema.json'
import { createValidator } from './testing/akigf-validator'

const efMeta = { generatedAt: '', pools: {}, items: { chr_0001_a: { n: '甲', r: 6 }, wpn_0001: { n: '剑', r: 5 } } }
const akMeta = { version: '', generatedAt: '', upAvailable: false, chars: { char_1_a: { n: '阿', r: 6, p: 'X' } }, pools: {}, avatars: [] }
vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url.includes('ef-meta') ? efMeta : akMeta)))

vi.mock('./hg/auth', () => ({
  grantOAuthToken: vi.fn(async () => 'oauth'),
  getU8Token: vi.fn(async () => 'u8'),
  listBindings: vi.fn(async () => [{ game: 'endfield', uid: '900', nickName: '管理员', roleId: '1000000001', serverId: '1', channelMasterId: 1 }]),
}))
const pages = vi.hoisted(() => ({ char: [] as unknown[][], requests: 0 }))
vi.mock('./hg/endfield', () => ({
  fetchCharPoolTypes: async () => ['E_CharacterGachaPoolType_Special'],
  fetchCharPage: async (_t: string, _p: string, seq?: string) => {
    pages.requests++
    const i = seq ? pages.char.findIndex((p) => (p.at(-1) as EfRawRecord).seqId === seq) + 1 : 0
    return { list: pages.char[i] ?? [], hasMore: i < pages.char.length - 1 }
  },
  fetchWeaponPools: async () => [],
  fetchWeaponPage: async () => ({ list: [], hasMore: false }),
  fetchPoolContent: async () => {
    throw new Error('offline')
  },
}))

const { buildAkigf, importAkigf, isAkigfFile } = await import('./akigf')
const { buildExport, deleteAccountData, importExportFile } = await import('./archive')
const { encodeDataset } = await import('./cloud/codec')
const { readLocalDataset } = await import('./cloud/dataset')
const { db } = await import('./db')
const { syncEndfield } = await import('./sync/endfield')

/** 标准自己的校验器：除了 Schema，还检查主键唯一和记录顺序 */
const validate = createValidator(schema)
const T = 1_790_000_000_000
const EF = 'endfield:900'

const draw = (seq: number, extra: Partial<EfRawRecord> & Record<string, unknown> = {}): EfRawRecord =>
  ({
    kind: 'draw',
    nameText: '甲',
    poolId: 'special_1',
    poolName: '池',
    poolVersion: null,
    charId: 'chr_0001_a',
    charName: '甲',
    rarity: 6,
    isFree: false,
    isNew: false,
    gachaTs: String(T + seq * 1000),
    seqId: String(seq),
    ...extra,
  }) as EfRawRecord
const gift = (seq: number) => ({ kind: 'gift_intel_book', nameText: '寻访情报书', poolId: 'special_1', poolName: '池', poolVersion: null, gachaTs: String(T + seq * 1000), seqId: String(seq) }) as unknown as EfRawRecord

const addEf = (extra = {}) => db.accounts.put({ id: EF, game: 'endfield', uid: '900', nickName: '管理员', createdAt: 1, ...extra })
const syncEf = async () => syncEndfield((await db.accounts.get(EF))!, 'token')
const json = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

async function exported() {
  const result = await buildAkigf('test')
  const file = json(result.file)
  expect(validate(JSON.stringify(result.file))).toBeUndefined()
  return { ...result, file }
}
const archive = (part: Partial<AkigfFile>) => ({ info: { format: 'AKIGF', version: 'v1.0', export_app: 'x', export_app_version: '1', export_timestamp: T }, ...part })

beforeEach(async () => {
  await db.delete()
  await db.open()
  pages.char = []
  pages.requests = 0
})

describe('终末地同步：保存原始字段', () => {
  it('导出的记录和接口返回的逐字段相同；赠礼不带编造的星级、名字', async () => {
    await addEf()
    pages.char = [[gift(3), draw(2, { futureField: { a: null } }), draw(1)]]
    expect((await syncEf()).added).toBe(3)
    const { file, skipped } = await exported()
    expect(skipped).toBe(0)
    expect(file.endfield[0]).toMatchObject({ serverId: '1', roleId: '1000000001', uid: '900', channelMasterId: 1 })
    const common = { record_type: 'char', pool_type: 'E_CharacterGachaPoolType_Special' }
    expect(file.endfield[0]!.list).toEqual([gift(3), draw(2, { futureField: { a: null } }), draw(1)].map((r) => ({ ...common, ...r })))
  })

  it('以前同步的记录没有原始字段：继续翻页补上，不算新增；补完之后遇到已有记录就停', async () => {
    await addEf()
    pages.char = [[draw(4), draw(3)], [draw(2), draw(1)]]
    await syncEf()
    await db.originals.clear()
    pages.requests = 0
    expect((await syncEf()).added).toBe(0)
    expect(pages.requests).toBe(2)
    expect(await db.originals.count()).toBe(4)
    pages.requests = 0
    pages.char = [[draw(5), draw(4)], [draw(3), draw(2)]]
    expect((await syncEf()).added).toBe(1)
    expect(pages.requests).toBe(1)
  })

  it('不影响云同步的编码', async () => {
    await addEf()
    pages.char = [[gift(2), draw(1)]]
    await syncEf()
    const text = encodeDataset(await readLocalDataset((await db.accounts.get(EF))!))
    expect(text).not.toContain('poolVersion')
    expect(text).not.toContain('1000000001')
  })
})

describe('本站格式 v2.0', () => {
  it('带上原始字段和游戏内 UID，删除账号后能完整恢复', async () => {
    await addEf()
    pages.char = [[gift(2), draw(1)]]
    await syncEf()
    const before = (await exported()).file.endfield
    const backup = json(await buildExport('test'))
    await deleteAccountData(EF)
    expect(await db.originals.count()).toBe(0)
    await importExportFile(backup)
    // 渠道编号不在 v2.0 里
    expect((await exported()).file.endfield[0]!.list).toEqual(before[0]!.list)
  })

  it('以前导出的文件没有这些字段，照常导入', async () => {
    const list = [{ ...draw(1), type: 'char', poolType: 'E_CharacterGachaPoolType_Special', source: 'api' }]
    await importExportFile({ info: { export_app: 'ArkRecord' }, arknights: [], endfield: [{ uid: '900', nickName: 'a', list }] } as unknown as ExportFile)
    expect(await db.efPulls.count()).toBe(1)
    expect(await db.originals.count()).toBe(0)
  })
})

describe('导出 AKIGF', () => {
  it('只有寻访记录、没有原始字段时也合法：0 星省略，赠礼的名字写进 nameText', async () => {
    await addEf({ roleId: '1000000001', serverId: '1' })
    const base = { accountId: EF, type: 'char', poolId: 'p', poolName: '池', poolType: '', isNew: false, isFree: false, source: 'api' } as const
    await db.efPulls.bulkPut([
      { ...base, key: 'a', itemId: 'chr_0001_a', itemName: '甲', rarity: 6, kind: 'draw', gachaTs: T, seqId: '9' },
      { ...base, key: 'b', itemId: '', itemName: '寻访情报书', rarity: 0, kind: 'gift_intel_book', gachaTs: T, seqId: '10' },
      { ...base, key: 'c', itemId: '', itemName: '', rarity: 0, kind: 'draw', gachaTs: T, seqId: '11' },
    ])
    const { file, skipped } = await exported()
    expect(skipped).toBe(1)
    // 序列号按数值比较：10 在 9 前面
    expect(file.endfield[0]!.list).toEqual([
      { record_type: 'char', seqId: '10', kind: 'gift_intel_book', nameText: '寻访情报书', gachaTs: String(T), poolId: 'p', poolName: '池' },
      { record_type: 'char', seqId: '9', kind: 'draw', isNew: false, charName: '甲', isFree: false, rarity: 6, gachaTs: String(T), poolId: 'p', poolName: '池', charId: 'chr_0001_a' },
    ])
  })

  it('没有游戏内 UID 的账号不导出，也不用绑定 uid 顶替', async () => {
    await addEf()
    const { file, needSync } = await exported()
    expect(file.endfield).toEqual([])
    expect(needSync).toEqual(['管理员'])
  })
})

describe('导入 AKIGF', () => {
  const event = (pos: number, extra = {}) => ({ gachaTs: String(T), pos, category: 'normal', poolId: 'P1', poolName: '池', charId: 'char_1_a', charName: '阿', rarity: 5, isNew: false, ...extra })
  const minimal = { gachaTs: String(T), pos: 0, poolId: 'P1', charId: 'char_1_a', rarity: 5, someapp_note: 'x' }
  const ak = [
    {
      uid: '12345678',
      channelMasterId: 2,
      list: [event(1), minimal],
      legacy_list: [{ ts: 1_700_000_000, pool: '旧池', chars: [{ name: '阿', rarity: 5, isNew: true }, { name: '不认识', rarity: 2, isNew: false }] }],
    },
  ]

  it('明日方舟：导入后再导出内容不变（包括缺少的选填字段和自定义字段），重复导入不新增', async () => {
    const s = await importAkigf(archive({ arknights: ak }))
    expect(s).toMatchObject({ accounts: 1, pulls: 4, invalid: 0 })
    expect((await exported()).file.arknights).toEqual(ak)
    expect((await importAkigf(archive({ arknights: ak }))).pulls).toBe(0)
    // 只存需要另存的那一条
    expect(await db.originals.count()).toBe(1)
    expect((await db.akPulls.where('accountId').equals('arknights:12345678').toArray()).find((p) => p.pos === 0 && p.source === 'import')?.charName).toBe('阿')
  })

  const known = { record_type: 'char', ...draw(5), pool_type: 'x' }
  const noSeq = { record_type: 'char', seqId: 'unknown', kind: 'draw', rarity: 4, charName: '乙', gachaTs: String(T), poolId: 'p' }
  const other = { record_type: 'newtype', seqId: '7', kind: 'draw', gachaTs: String(T), poolId: 'n' }
  const entry = (extra: object) => ({ serverId: '1', roleId: '1000000001', list: [known], ...extra })
  const ef = [{ serverId: '1', roleId: '1000000001', uid: '900', lang: 'zh-cn', list: [known, noSeq, noSeq, other] }]

  it('终末地：序列号未知、类型不认识的逐条保留但不计入记录，重复导入不变多', async () => {
    const s = await importAkigf(archive({ endfield: ef }))
    expect(s).toMatchObject({ accounts: 1, pulls: 1, held: 3, invalid: 0 })
    expect(await db.efPulls.count()).toBe(1)
    await importAkigf(archive({ endfield: ef }))
    const list = (await exported()).file.endfield[0]!.list
    expect(list).toHaveLength(4)
    expect(list.filter((r) => r.seqId === 'unknown')).toEqual([noSeq, noSeq])
    expect(list).toContainEqual(other)
  })

  it('缺 ID 只有名字时按名字补上；之后从接口同步到同一条，以接口为准', async () => {
    const { charId: _, ...nameOnly } = known
    await importAkigf(archive({ endfield: [{ ...ef[0]!, list: [{ ...nameOnly, seq_id_source: 'batch_end' }] }] }))
    expect((await db.efPulls.toArray())[0]).toMatchObject({ itemId: 'chr_0001_a', source: 'import' })
    pages.char = [[draw(5)]]
    expect((await syncEf()).added).toBe(0)
    const [record] = (await exported()).file.endfield[0]!.list
    expect(record).toEqual({ record_type: 'char', pool_type: 'E_CharacterGachaPoolType_Special', ...draw(5) })
  })

  it('按游戏内 UID 对应到本地账号；没有绑定 uid、国际服、同一 uid 的另一个角色都不导入，并说明原因', async () => {
    await addEf({ roleId: '1000000001', serverId: '1' })
    expect(await importAkigf(archive({ endfield: [entry({})] }))).toMatchObject({ accounts: 1, pulls: 1 })
    const s = await importAkigf(archive({ endfield: [entry({ roleId: '2' }), entry({ serverId: '2' }), entry({ roleId: '2', uid: '900' })] }))
    expect(s.accounts).toBe(0)
    expect(s.rejected).toHaveLength(3)
    expect(await db.accounts.count()).toBe(1)
  })

  it('格式不对的记录跳过并计数，不影响其他记录；不支持的大版本直接拒绝', async () => {
    const bad = [{ ...known, rarity: 0 }, { ...known, gachaTs: '123' }, null, { ...known, seqId: '007' }]
    expect(await importAkigf(archive({ endfield: [{ ...ef[0]!, list: [known, ...bad] as never }] }))).toMatchObject({ pulls: 1, invalid: 4 })
    const v2 = archive({})
    v2.info.version = 'v2.0'
    await expect(importAkigf(v2)).rejects.toThrow('不支持的 AKIGF 版本')
    expect(isAkigfFile(v2)).toBe(true)
    expect(isAkigfFile(await buildExport('test'))).toBe(false)
  })
})
