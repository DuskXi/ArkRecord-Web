/**
 * 在本机校验 AKIGF 档案：npm run check:akigf -- 文件路径
 * 用标准自己的校验器（src/lib/testing/akigf-validator.ts），不联网，只输出问题和条数，不输出 UID 和记录内容。
 */
import { readFileSync } from 'node:fs'
import { createValidator } from '../src/lib/testing/akigf-validator.ts'

const count = (list, test) => list.filter(test).length
const file = process.argv[2]
if (!file) {
  console.error('用法：npm run check:akigf -- 文件路径')
  process.exit(2)
}
const schema = JSON.parse(readFileSync(new URL('../src/lib/testing/akigf-v1.0.schema.json', import.meta.url), 'utf8'))
const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
const hints = []
const problem = createValidator(schema)(source, hints)
if (problem) {
  console.log(`校验未通过\n  位置：${problem.path}\n  问题：${problem.message}`)
  process.exitCode = 1
} else {
  const { info, arknights = [], endfield = [] } = JSON.parse(source)
  console.log(`校验通过：AKIGF ${info.version}，由 ${info.export_app} ${info.export_app_version} 导出`)
  arknights.forEach((a, i) => console.log(`  明日方舟账号 ${i + 1}：寻访 ${a.list.length} 条，旧数据 ${a.legacy_list?.length ?? 0} 次`))
  endfield.forEach((a, i) => {
    const l = a.list
    console.log(`  终末地账号 ${i + 1}：共 ${l.length} 条，抽取 ${count(l, (r) => r.kind === 'draw')}，赠礼 ${count(l, (r) => r.kind.startsWith('gift'))}，序列号未知 ${count(l, (r) => r.seqId === 'unknown')}，带接口原始字段 ${count(l, (r) => 'poolVersion' in r)}`)
  })
}
if (hints.length) console.log(`提醒：有 ${hints.length} 处看起来像登录凭据，分享前请核对：${hints.map((h) => h.path).join('、')}`)
