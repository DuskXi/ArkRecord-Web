/** 生成一份虚构的 AKIGF 档案，用来手动测试导入：node scripts/fake-akigf.mjs 输出路径。UID 是编的，内容固定不变 */
import { writeFileSync } from 'node:fs'

const T = Date.parse('2026-12-20T20:00:00+08:00')
const AK = [['char_103_angel', '能天使', 5], ['char_151_myrtle', '桃金娘', 3], ['char_290_vigna', '红豆', 3], ['char_123_fang', '芬', 2], ['char_124_kroos', '克洛丝', 2], ['char_120_hibisc', '芙蓉', 2]]
const ten = (batch) => (_, i) => {
  const [charId, charName, rarity] = AK[batch === 3 && i === 5 ? 0 : 1 + ((batch * 3 + i) % 5)]
  return { gachaTs: String(T - batch * 86_400_000), pos: i, category: 'normal', poolId: 'NORM_FAKE_01', poolName: '常驻标准寻访', charId, charName, rarity, isNew: batch === 3 && i === 5 }
}
const list = Array.from({ length: 8 }, (_, b) => Array.from({ length: 10 }, ten(b)).toReversed()).flat()

const char = { record_type: 'char', poolId: 'special_1_6_1', poolName: '万物更新', poolVersion: null, pool_type: 'E_CharacterGachaPoolType_Special' }
const weapon = { record_type: 'weapon', poolId: 'weaponbox_1_6_1', poolName: '篆玉申领', poolVersion: null, poolType: 'normal' }
const at = (n) => String(T - 3_600_000 - (100 - n) * 60_000)
const draws = Array.from({ length: 40 }, (_, i) => {
  const six = i === 25
  const name = six ? '祀' : '安塔尔'
  return { ...char, seqId: String(1001 + i), kind: 'draw', nameText: name, rarity: six ? 6 : 4, isNew: six || i === 0, gachaTs: at(Math.floor(i / 10)), charId: six ? 'chr_0036_jsspsi' : 'chr_0023_antal', charName: name, isFree: i < 10 }
})
const endfield = [
  ...draws,
  { ...char, seqId: '1041', kind: 'gift_intel_book', nameText: '寻访情报书', gachaTs: at(4) },
  // 序列号未知：应当保留，但不计入统计
  { record_type: 'char', seqId: 'unknown', kind: 'draw', rarity: 4, charName: '安塔尔', gachaTs: at(5), poolId: 'special_1_6_1' },
  { ...weapon, seqId: '60', kind: 'draw', nameText: '玉中身', rarity: 6, isNew: true, gachaTs: at(6), weaponId: 'wpn_claym_0018', weaponName: '玉中身', weaponType: 'E_WeaponType_Claymores' },
  { ...weapon, seqId: '61', kind: 'gift_weapon', nameText: '玉中身', giftRewardLabel: '篆玉赠礼', gachaTs: at(7) },
].toReversed()

const file = {
  info: { format: 'AKIGF', version: 'v1.0', export_app: '虚构数据', export_app_version: '1.0.0', export_timestamp: T },
  arknights: [{ uid: '10000001', channelMasterId: 1, list, legacy_list: [{ ts: 1_718_000_000, pool: '常驻标准寻访', chars: [{ name: '红豆', rarity: 3, isNew: true }] }] }],
  endfield: [{ serverId: '1', roleId: '1000000001', uid: '100000001', channelMasterId: 1, lang: 'zh-cn', list: endfield }],
}
writeFileSync(process.argv[2] ?? 'fake-akigf.json', JSON.stringify(file, null, 2))
