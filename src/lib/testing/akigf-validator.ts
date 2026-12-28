// @ts-nocheck
// 来自 https://github.com/AKIGF/SchemaVerify 的 typescript/core.ts（提交 2e1e03d），除这两行外没有改动。更新标准时整份替换。
// SPDX-License-Identifier: MIT
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ErrorObject } from 'ajv'

type ArknightsAccount = {
  uid: string
  list: { gachaTs: string; pos: number }[]
  legacy_list?: { ts: number; pool: string }[]
}
type EndfieldAccount = {
  serverId: string
  roleId: string
  list: { record_type: string; seqId: string; gachaTs: string }[]
}
type Archive = { arknights?: ArknightsAccount[]; endfield?: EndfieldAccount[] }
export type Problem = { path: string; message: string }

// 两种语言使用同一份检查结果，界面按当前页面的语言显示说明。
const locales = {
  zh: {
    credentialHint: '请核对所列字段的用途。如含登录或查询凭据，请在交换前移除。',
    duplicateKey: '同一个对象中出现了重复的字段名。',
    integer: '此字段的值应为整数。',
    endfieldRarity: '终末地的 rarity 必须为正整数。赠礼没有星级或未提供星级时，请省略该字段。',
    emptyString: '字符串不能为空。',
    signatureFields: '该签名方案仅包含 profile、provider、kid 和 value 四个字段。',
    provider: '提供方 ID 应为 1 至 64 个小写英文字母、数字或连字符，首尾应为字母或数字。',
    kid: '公钥指纹应为 43 个字符的无填充 Base64url 编码。',
    value: '签名值应采用不带填充的 Base64url 编码，长度为 342、512 或 683 个字符。',
    omitSource: 'seqId 为 "unknown" 时，请省略 seq_id_source。',
    version: '请使用 v1.x 格式的版本号，例如 "v1.0"。',
    sequence: '请填写不带前导零的十进制数字字符串，或 "unknown"。',
    seconds: '时间精确到秒时，gachaTs 的最后三位应为 000。',
    milliseconds: '请填写 13 位的毫秒时间戳，首位不能为 0。',
    invalidValue: '请核对该字段的类型和取值。',
    uid: '同一份档案中，明日方舟账号的 uid 不应重复。',
    drawKey: '同一账号内的 gachaTs 和 pos 组合重复。',
    drawOrder: '记录应按 gachaTs 从大到小排列。时间相同时，按 pos 从大到小排列。',
    legacyOrder: '旧数据应按 ts 从大到小排列。',
    legacyKey: '同一账号内的 ts 和 pool 组合重复。',
    role: '同一份档案中，serverId 和 roleId 的组合不应重复。',
    recordOrder: '同类记录应按时间从新到旧排列。',
    sequenceOrder: '同类记录的已知序列号应按数值递减，不能重复。',
    start: '文件开头',
    content: '档案内容',
    bom: '请使用不带 BOM 的 UTF-8 编码。',
    empty: '档案为空，请选择 JSON 文件或粘贴内容。',
    json: 'JSON 语法有误，请检查引号、逗号和括号是否完整。',
    location: (line: number, column: number) => `第 ${line} 行，第 ${column} 列`,
    type: (type: string) => {
      const names: Record<string, string> = {
        array: '数组', object: '对象', string: '字符串', integer: '整数', boolean: '布尔值 true 或 false',
      }
      return '此处应为' + (names[type] ?? '整数或 null') + '。'
    },
    required: (name: string) => `缺少必填字段 ${name}。`,
    constant: (value: string) => `此字段的值应为 ${value}。`,
    minimum: (limit: number) => `此字段的值不能小于 ${limit}。`,
    maximum: (limit: number) => `此字段的值不能大于 ${limit}。`,
    minItems: (limit: number) => `数组至少应包含 ${limit} 项。`,
    drawFields: (options: string[]) => `抽取记录中至少应包含 ${options.join(' 或 ')}。`,
  },
  en: {
    credentialHint: 'Review the listed fields. Remove any login or query credentials before sharing the file.',
    duplicateKey: 'This object contains a duplicate field name.',
    integer: 'The value must be an integer.',
    endfieldRarity: 'Endfield rarity must be a positive integer. Omit rarity for gifts with no star rating or an unspecified rating.',
    emptyString: 'Enter a nonempty string.',
    signatureFields: 'This signature scheme allows only profile, provider, kid and value.',
    provider: 'Use 1 to 64 lowercase ASCII letters, digits or hyphens. The provider ID must start and end with a letter or digit.',
    kid: 'Use a 43-character unpadded Base64url string for the public key fingerprint.',
    value: 'Use an unpadded Base64url signature of 342, 512 or 683 characters.',
    omitSource: 'Omit seq_id_source when seqId is "unknown".',
    version: 'Use a version in the form v1.x, such as "v1.0".',
    sequence: 'Enter a string of decimal digits without leading zeros, or "unknown".',
    seconds: 'When the time is precise only to the second, gachaTs should end in 000.',
    milliseconds: 'Use a 13-digit timestamp in milliseconds with a nonzero first digit.',
    invalidValue: 'Check the type and value of this field.',
    uid: 'Each Arknights account must have a unique uid within the file.',
    drawKey: 'This account already has a record with the same gachaTs and pos.',
    drawOrder: 'Order records by descending gachaTs. For matching timestamps, order by descending pos.',
    legacyOrder: 'Order legacy records by descending ts.',
    legacyKey: 'This account already has a legacy record with the same ts and pool.',
    role: 'Another account in this file has the same serverId and roleId.',
    recordOrder: 'List records of the same type from newest to oldest.',
    sequenceOrder: 'Known sequence numbers for each record type must be in strictly decreasing numerical order.',
    start: 'Start of file',
    content: 'File contents',
    bom: 'Use UTF-8 without a byte order mark (BOM).',
    empty: 'The file is empty. Select a JSON file or paste its contents.',
    json: 'Invalid JSON. Check quotation marks, commas, braces and brackets.',
    location: (line: number, column: number) => `Line ${line}, column ${column}`,
    type: (type: string) => {
      const names: Record<string, string> = {
        array: 'an array', object: 'an object', string: 'a string', integer: 'an integer', boolean: 'a boolean (true or false)',
      }
      return 'Expected ' + (names[type] ?? 'an integer or null') + '.'
    },
    required: (name: string) => `The required field ${name} is missing.`,
    constant: (value: string) => `This field should contain ${value}.`,
    minimum: (limit: number) => `This value must be at least ${limit}.`,
    maximum: (limit: number) => `This value cannot exceed ${limit}.`,
    minItems: (limit: number) => `The array must contain at least ${limit} ${limit === 1 ? 'item' : 'items'}.`,
    drawFields: (options: string[]) => `A draw record must include ${options.join(' or ')}.`,
  },
}
type Messages = typeof locales.zh

function location(source: string, offset: number, messages: Messages) {
  const lines = source.slice(0, offset).split(/\r\n?|\n/)
  return messages.location(lines.length, lines[lines.length - 1].length + 1)
}

// 仅核对标准中的整数字段。扩展字段可以有小数部分。
const integerFields = [
  /^info\/export_timestamp$/,
  /^(arknights|endfield)\/\d+\/channelMasterId$/,
  /^arknights\/\d+\/list\/\d+\/(pos|rarity)$/,
  /^arknights\/\d+\/legacy_list\/\d+\/(ts|chars\/\d+\/rarity)$/,
  /^endfield\/\d+\/list\/\d+\/(rarity|poolVersion)$/,
]

// 仅记录十进制位数和有效数字，不按指数展开零。pos 为非负数，符号和范围由 Schema 检查。
type Magnitude = { width: bigint; digits: string }

function integerMagnitude(raw: string): Magnitude | undefined {
  const [mantissa, exponent = '0'] = raw.split(/[eE]/)
  const [whole, fraction = ''] = mantissa.split('.')
  const digits = (whole + fraction).replace(/^-?0*/, '')
  if (!digits) return { width: 0n, digits: '' }
  const width = BigInt(digits.length - fraction.length) + BigInt(exponent)
  let end = digits.length
  while (digits[end - 1] === '0') end--
  if (width < end) return  // 小数点右侧有非零数字
  return { width, digits: digits.slice(0, end) }
}

function comparePositions(a: number | Magnitude, b: number | Magnitude) {
  // 只有超出安全整数范围的 pos 才使用 Magnitude。
  if (typeof a === 'number') return typeof b === 'number' ? a - b : -1
  if (typeof b === 'number') return 1
  if (a.width !== b.width) return a.width > b.width ? 1 : -1
  return a.digits === b.digits ? 0 : a.digits > b.digits ? 1 : -1
}

// 疑似凭据只作提醒，不影响校验结果。与 Python 校验器共用 fixtures/credentials-v1.json 中的样本。
const tokenName = '(?:(?:u8|access|refresh|auth|id|session|(?:x[-_]?)?(?:account|role))[-_]?)?token'
const credentialName = new RegExp('^(?:' + tokenName + '|cookies?|authorization|password|cred)$', 'i')
const credentialParam = new RegExp('[?&#]' + tokenName + '=[^&#\\s]', 'i')
const authorization = /^[ \t]*(?:(?:authorization[ \t]*:[ \t]*)?bearer[ \t]+[a-z0-9._~+/-]+=*|authorization[ \t]*:[ \t]*basic[ \t]+[a-z0-9+/]+=*)[ \t]*$/im
const sessionHeader = /^[ \t]*x-(?:account|role)-token[ \t]*:[ \t]*\S/im
const cookieHeader = /^[ \t]*cookie[ \t]*:/im

function containsCredential(value: string) {
  return [credentialParam, authorization, sessionHeader, cookieHeader].some((pattern) => pattern.test(value))
}

type Frame = { keys?: Set<string>; key: string | number; hidden?: boolean }

function hintPath(stack: Frame[], source: string, offset: number, messages: Messages) {
  // 网址也可能用作键名。此时只标明行列，避免将查询参数带入输出。
  if (stack.some(({ hidden }) => hidden)) return location(source, offset, messages)
  return '$' + stack.map(({ key }) => {
    if (typeof key === 'number') return '[' + key + ']'
    return /^[a-zA-Z_$][\w$-]*$/.test(key) ? '.' + key : '[' + JSON.stringify(key) + ']'
  }).join('')
}

function checkSource(source: string, largePositions: Map<string, Magnitude>, messages: Messages, hints?: Problem[]): Problem | undefined {
  const stack: Frame[] = []
  const tokens = /("(?:[^"\\]|\\.)*")(\s*:)?|[{}\[\],]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
  let problem: Problem | undefined // 发现错误后继续查找，以列全提醒。
  for (const token of source.matchAll(tokens)) {
    const [raw, quoted, colon] = token
    const parent = stack[stack.length - 1]
    if (quoted) {
      if (!colon) {
        if (!hints || parent?.hidden) continue
        const value = JSON.parse(quoted) as string
        if (containsCredential(value) || (credentialName.test(String(parent?.key)) && value.trim()))
          hints.push({ path: hintPath(stack, source, token.index!, messages), message: messages.credentialHint })
        continue
      }
      const key = JSON.parse(quoted) as string
      if (parent.keys!.has(key))
        problem ??= { path: location(source, token.index!, messages), message: messages.duplicateKey }
      parent.keys!.add(key)
      parent.key = key
      if (hints) {
        parent.hidden = containsCredential(key)
        if (parent.hidden) hints.push({ path: location(source, token.index!, messages), message: messages.credentialHint })
      }
    } else if (raw === '{') stack.push({ keys: new Set(), key: '' })
    else if (raw === '[') stack.push({ key: 0 })
    else if (raw === '}' || raw === ']') stack.pop()
    else if (raw === ',') {
      if (typeof parent.key === 'number') parent.key++
    } else if (/[.eE]/.test(raw) || (parent?.key === 'pos' && !Number.isSafeInteger(Number(raw)))) {
      const field = stack.map(({ key }) => String(key).replaceAll('/', '~1')).join('/')
      if (!integerFields.some((rule) => rule.test(field))) continue
      const integer = integerMagnitude(raw)
      if (integer === undefined)
        problem ??= { path: location(source, token.index!, messages), message: messages.integer }
      else if (parent.key === 'pos' && !Number.isSafeInteger(Number(raw)))
        largePositions.set(`${stack[1].key}/${stack[3].key}`, integer)
    }
  }
  return problem
}

function describe(error: ErrorObject, messages: Messages): string {
  const { keyword, params, instancePath: path } = error
  switch (keyword) {
    case 'type': return messages.type(params.type)
    case 'required': return messages.required(params.missingProperty)
    case 'const': return messages.constant(JSON.stringify(params.allowedValue))
    case 'minimum':
      if (path.endsWith('/rarity') && params.limit === 1)
        return messages.endfieldRarity
      return messages.minimum(params.limit)
    case 'maximum': return messages.maximum(params.limit)
    case 'minLength': return messages.emptyString
    case 'minItems': return messages.minItems(params.limit)
    case 'maxProperties': return messages.signatureFields
    case 'not': return messages.omitSource
    case 'pattern':
      if (path === '/signature/provider') return messages.provider
      if (path === '/signature/kid') return messages.kid
      if (path === '/signature/value') return messages.value
      if (path.endsWith('/version')) return messages.version
      if (path.endsWith('/seqId')) return messages.sequence
      if (params.pattern === '000$') return messages.seconds
      return messages.milliseconds
    default: return messages.invalidValue
  }
}

function schemaProblem(ajv: Ajv2020, root: string, archive: unknown, errors: ErrorObject[], messages: Messages): Problem {
  // oneOf 失败时仅解释与记录类型对应的分支，避免向武器记录索要干员 ID。
  const branch = errors.find((error) => error.keyword === 'oneOf' && /^\/endfield\/\d+\/list\/\d+$/.test(error.instancePath))
  let base = ''
  if (branch) {
    const [, , account, , index] = branch.instancePath.split('/')
    const record = (archive as Archive).endfield![Number(account)].list[Number(index)]
    const type = record?.record_type
    const name = type === 'char' ? 'EndfieldCharEvent' : type === 'weapon' ? 'EndfieldWeaponEvent' : 'EndfieldOtherEvent'
    const selected = ajv.getSchema(root + '#/$defs/' + name)
    if (selected && !selected(record) && selected.errors?.length) {
      base = branch.instancePath
      errors = selected.errors
    }
  }
  const first = errors[0]
  const path = '$' + (base + first.instancePath).replace(/\/(\d+)(?=\/|$)/g, '[$1]').replaceAll('/', '.')
  if (errors.some((error) => error.keyword === 'anyOf')) {
    const choices = errors.filter((error) => error.keyword === 'required').map((error) => error.params.missingProperty)
    return { path, message: messages.drawFields(choices) }
  }
  return { path, message: describe(first, messages) }
}

// 第 3、4 节。只比较同一账号、同一组记录，不根据时间差推断 list 和 legacy_list 中的记录是否属于同一次寻访。
function checkRecords(archive: Archive, largePositions: Map<string, Magnitude>, messages: Messages): Problem | undefined {
  const doctors = new Set<string>()
  for (const [i, account] of (archive.arknights ?? []).entries()) {
    const root = '$.arknights[' + i + ']'
    if (doctors.has(account.uid)) return { path: root + '.uid', message: messages.uid }
    doctors.add(account.uid)
    const position = (j: number) => largePositions.get(`${i}/${j}`) ?? account.list[j].pos
    for (const [j, { gachaTs }] of account.list.entries()) {
      if (!j) continue
      const prev = account.list[j - 1]
      const path = root + '.list[' + j + ']'
      if (gachaTs > prev.gachaTs) return { path, message: messages.drawOrder }
      if (gachaTs === prev.gachaTs) {
        const order = comparePositions(position(j), position(j - 1))
        if (order === 0) return { path, message: messages.drawKey }
        if (order > 0) return { path, message: messages.drawOrder }
      }
    }
    const pools = new Set<string>()
    let last = Infinity
    for (const [j, { ts, pool }] of (account.legacy_list ?? []).entries()) {
      const path = root + '.legacy_list[' + j + ']'
      if (ts > last) return { path, message: messages.legacyOrder }
      if (ts !== last) pools.clear()
      if (pools.has(pool)) return { path, message: messages.legacyKey }
      pools.add(pool)
      last = ts
    }
  }

  const roles = new Set<string>()
  for (const [i, account] of (archive.endfield ?? []).entries()) {
    const root = '$.endfield[' + i + ']'
    const role = JSON.stringify([account.serverId, account.roleId])
    if (roles.has(role)) return { path: root, message: messages.role }
    roles.add(role)
    const times = new Map<string, string>()
    const sequences = new Map<string, string>()
    for (const [j, { record_type: type, seqId, gachaTs }] of account.list.entries()) {
      const path = root + '.list[' + j + ']'
      if (gachaTs > (times.get(type) ?? gachaTs))
        return { path: path + '.gachaTs', message: messages.recordOrder }
      times.set(type, gachaTs)
      if (seqId === 'unknown') continue
      // 已验证十进制写法，按位数和字典序比较，避免大序列号被舍入。
      const prev = sequences.get(type)
      if (prev && (seqId.length > prev.length || (seqId.length === prev.length && seqId >= prev)))
        return { path: path + '.seqId', message: messages.sequenceOrder }
      sequences.set(type, seqId)
    }
  }
}

/** Compile an AKIGF v1 JSON Schema once and reuse the returned validator for each JSON text. */
export function createValidator(schema: object) {
  // JSON.parse 已拒绝 NaN 和 Infinity 字面量。大整数可能溢出 Number，
  // 因此整数判定和 pos 比较另按原文进行，数值上下限仍由 Schema 检查。
  const ajv = new Ajv2020({ ownProperties: true, strictNumbers: false })
  const validate = ajv.compile<Archive>(schema)
  const root = (schema as { $id?: string }).$id?.replace(/#\/?$/, '') ?? ''

  return function checkArchive(source: string, hints?: Problem[], lang = 'zh-CN'): Problem | undefined {
    const messages = lang === 'en' ? locales.en : locales.zh
    if (source.startsWith('\uFEFF')) return { path: messages.start, message: messages.bom }
    if (!source.trim()) return { path: messages.content, message: messages.empty }
    let archive: unknown
    try {
      archive = JSON.parse(source)
    } catch (error) {
      const offset = /position (\d+)/i.exec((error as Error).message)
      const path = offset ? location(source, Number(offset[1]), messages) : messages.content
      return { path, message: messages.json }
    }
    const largePositions = new Map<string, Magnitude>()
    const problem = checkSource(source, largePositions, messages, hints)
    if (problem) return problem
    if (!validate(archive)) return schemaProblem(ajv, root, archive, validate.errors!, messages)
    return checkRecords(archive, largePositions, messages)
  }
}
