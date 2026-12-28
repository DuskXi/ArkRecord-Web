import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  ADMIN_ORIGIN,
  ADMIN_RP_ID,
  type AdminEnv,
  type Assertion,
  CHALLENGE_MS,
  checkSession,
  derToRaw,
  handleAdmin,
  initAdminSchema,
  login,
  newChallenge,
  parsePasskeys,
  registeredPasskeys,
  type Passkey,
  SESSION_MS,
  type SqlLike,
} from './admin'
import { fromBase64url, toBase64url } from './base64url'
import { FeedbackStore } from './feedback'
import { UsageStats } from './stats'

function memorySql(): SqlLike {
  const db = new DatabaseSync(':memory:')
  return {
    exec(query, ...bindings) {
      const statement = db.prepare(query)
      if (/^\s*select/i.test(query)) return { toArray: () => statement.all(...bindings) }
      statement.run(...bindings)
      return { toArray: () => [] }
    },
  }
}

function derInteger(v: Uint8Array): number[] {
  let i = 0
  while (i < 31 && v[i] === 0) i++
  const body = v[i]! >= 0x80 ? [0, ...v.subarray(i)] : [...v.subarray(i)]
  return [2, body.length, ...body]
}

/** r || s → DER（安全密钥返回的格式） */
function rawToDer(raw: Uint8Array): Uint8Array {
  const body = [...derInteger(raw.subarray(0, 32)), ...derInteger(raw.subarray(32))]
  return Uint8Array.from([0x30, body.length, ...body])
}

const utf8 = (s: string) => new Uint8Array(new TextEncoder().encode(s))
const sha = async (b: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))

/** 模拟一把安全密钥 */
async function securityKey(id: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const passkey: Passkey = { id, publicKey: toBase64url(new Uint8Array((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer)) }
  let count = 0
  const sign = async (challenge: string, o: { origin?: string; type?: string; rpId?: string; flags?: number; count?: number; crossOrigin?: boolean } = {}): Promise<Assertion> => {
    const clientData = utf8(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge, origin: o.origin ?? ADMIN_ORIGIN, crossOrigin: o.crossOrigin ?? false }))
    const auth = new Uint8Array(37)
    auth.set(await sha(utf8(o.rpId ?? ADMIN_RP_ID)))
    auth[32] = o.flags ?? 0x05
    new DataView(auth.buffer).setUint32(33, o.count ?? ++count)
    const data = Uint8Array.from([...auth, ...(await sha(clientData))])
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data))
    return { id, clientDataJSON: toBase64url(clientData), authenticatorData: toBase64url(auth), signature: toBase64url(rawToDer(raw)) }
  }
  return { passkey, sign }
}

const NOW = 1_800_000_000_000

describe('安全密钥登录', () => {
  let sql: SqlLike
  let key: Awaited<ReturnType<typeof securityKey>>
  beforeEach(async () => {
    sql = memorySql()
    initAdminSchema(sql)
    key = await securityKey('key1')
  })

  it('签名正确时登录，会话 30 分钟后失效', async () => {
    const session = await login(sql, await key.sign(await newChallenge(sql, NOW)), [key.passkey], NOW)
    expect(session!.expiresAt).toBe(NOW + SESSION_MS)
    expect(await checkSession(sql, session!.token, [key.passkey], NOW + SESSION_MS - 1)).toBe(true)
    expect(await checkSession(sql, session!.token, [key.passkey], NOW + SESSION_MS)).toBe(false)
    expect(await checkSession(sql, 'x'.repeat(43), [key.passkey], NOW)).toBe(false)
    // 从登记里删掉这把密钥，会话立即失效
    expect(await checkSession(sql, session!.token, [], NOW)).toBe(false)
    // 存的是哈希，不是令牌本身
    expect(JSON.stringify(sql.exec('SELECT * FROM session').toArray())).not.toContain(session!.token)
  })

  it('来源、类型、域名、PIN 任何一项不对都拒绝', async () => {
    const cases = [
      { origin: 'https://ark.kaltsit.dev' },
      { origin: `${ADMIN_ORIGIN}.evil.com` },
      { type: 'webauthn.create' },
      { rpId: 'ark.kaltsit.dev' },
      { flags: 0x01 },
      { flags: 0x04 },
      { crossOrigin: true },
    ]
    for (const c of cases) expect(await login(sql, await key.sign(await newChallenge(sql, NOW), c), [key.passkey], NOW), JSON.stringify(c)).toBeNull()
  })

  it('没登记的密钥、冒用别人编号的密钥、改动过的内容都拒绝', async () => {
    const other = await securityKey('key1')
    expect(await login(sql, await other.sign(await newChallenge(sql, NOW)), [key.passkey], NOW)).toBeNull()
    expect(await login(sql, await key.sign(await newChallenge(sql, NOW)), [{ ...key.passkey, id: 'key2' }], NOW)).toBeNull()
    const good = await key.sign(await newChallenge(sql, NOW))
    const auth = fromBase64url(good.authenticatorData)
    auth[36]! ^= 1
    expect(await login(sql, { ...good, authenticatorData: toBase64url(auth) }, [key.passkey], NOW)).toBeNull()
  })

  it('挑战只能用一次、会过期、不能自己编', async () => {
    const challenge = await newChallenge(sql, NOW)
    expect(await login(sql, await key.sign(challenge), [key.passkey], NOW)).not.toBeNull()
    expect(await login(sql, await key.sign(challenge), [key.passkey], NOW)).toBeNull()
    expect(await login(sql, await key.sign(await newChallenge(sql, NOW)), [key.passkey], NOW + CHALLENGE_MS)).toBeNull()
    expect(await login(sql, await key.sign(toBase64url(new Uint8Array(64).fill(255))), [key.passkey], NOW)).toBeNull()
    // 末尾多余的位不同、解码后相同的写法
    const fresh = await newChallenge(sql, NOW)
    const alias = fresh.slice(0, -1) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('').find((c) => c !== fresh.at(-1) && toBase64url(fromBase64url(fresh.slice(0, -1) + c)) === fresh)
    expect(await login(sql, await key.sign(alias), [key.passkey], NOW)).toBeNull()
  })

  it('签名计数倒退时拒绝；不支持计数的密钥一直是 0，可以用', async () => {
    const go = async (count: number) => Boolean(await login(sql, await key.sign(await newChallenge(sql, NOW), { count }), [key.passkey], NOW))
    expect([await go(0), await go(0), await go(5), await go(5), await go(4), await go(0), await go(6)]).toEqual([true, true, true, false, false, false, true])
  })

  it('新的登录让以前的会话失效；反复要挑战不写存储', async () => {
    const enter = async () => (await login(sql, await key.sign(await newChallenge(sql, NOW)), [key.passkey], NOW))!.token
    const [first, second] = [await enter(), await enter()]
    expect([await checkSession(sql, first, [key.passkey], NOW), await checkSession(sql, second, [key.passkey], NOW)]).toEqual([false, true])
    const used = sql.exec('SELECT * FROM used').toArray().length
    for (let i = 0; i < 5; i++) await newChallenge(sql, NOW)
    expect(sql.exec('SELECT * FROM used').toArray()).toHaveLength(used)
  })

  it('DER 签名：长度不对、有多余内容时拒绝', () => {
    expect(derToRaw(rawToDer(new Uint8Array(64).fill(0x90)))).toEqual(new Uint8Array(64).fill(0x90))
    expect(derToRaw(Uint8Array.from([0x30, 2, 2, 0]))).toBeNull()
    expect(derToRaw(Uint8Array.from([...rawToDer(new Uint8Array(64).fill(1)), 0]))).toBeNull()
  })
})

const namespace = (make: (state: DurableObjectState) => { fetch(r: Request): Promise<Response> }) => {
  const instances = new Map<string, { fetch(r: Request): Promise<Response> }>()
  const get = (name: string) => {
    if (!instances.has(name)) instances.set(name, make({ storage: { sql: memorySql(), getAlarm: async () => Date.now() }, blockConcurrencyWhile: (run: () => Promise<unknown>) => run() } as unknown as DurableObjectState))
    return { fetch: (u: string, i?: RequestInit) => instances.get(name)!.fetch(new Request(u, i)) }
  }
  return { idFromName: (name: string) => name, get } as unknown as DurableObjectNamespace
}

const stub = (ns: DurableObjectNamespace) => ns.get(ns.idFromName('global'))

describe('管理接口', () => {
  const setup = async () => {
    const key = await securityKey('key1')
    const env: AdminEnv = {
      ADMIN_PASSKEYS: JSON.stringify([key.passkey]),
      STATS: namespace((s) => new UsageStats(s)),
      FEEDBACK: namespace((s) => new FeedbackStore(s)),
    }
    const call = (method: string, path: string, body?: unknown, token?: string, allowed = true) => {
      const url = `https://ark.kaltsit.dev/api/admin/${path}`
      const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
      return handleAdmin(new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, new URL(url), async () => allowed)
    }
    const enter = async () => {
      const { challenge } = (await (await call('POST', 'challenge', {})).json()) as { challenge: string }
      return ((await (await call('POST', 'login', await key.sign(challenge))).json()) as { token: string }).token
    }
    return { env, call, enter }
  }

  it('没有登记安全密钥时整个接口不存在', async () => {
    const { env, call } = await setup()
    for (const value of [undefined, '', 'nope', '[]', '[{"id":"a"}]', '[null]']) {
      env.ADMIN_PASSKEYS = value
      expect((await call('POST', 'challenge', {})).status, String(value)).toBe(404)
    }
    expect(parsePasskeys('{"id":"a","publicKey":"b"}')).toHaveLength(1)
  })

  it('每把密钥单独一条变量，可以再加、单独删；某一条写坏了不影响其他的', async () => {
    const { env, enter } = await setup()
    const backup = await securityKey('key2')
    const all = { ...env, ADMIN_PASSKEYS_2: JSON.stringify([backup.passkey]), ADMIN_PASSKEYS_BAD: '{', ADMIN_PASSKEYSX: env.ADMIN_PASSKEYS, SYNC_PEPPER: env.ADMIN_PASSKEYS }
    expect(registeredPasskeys(all).map((k) => k.id)).toEqual(['key1', 'key2'])
    expect(registeredPasskeys({ ADMIN_PASSKEYS_2: all.ADMIN_PASSKEYS_2 })).toHaveLength(1)
    Object.assign(env, { ADMIN_PASSKEYS_2: all.ADMIN_PASSKEYS_2 })
    expect(await enter()).toHaveLength(43)
  })

  it('没登录时什么都读不到，超过频率时拒绝', async () => {
    const { call } = await setup()
    for (const [m, p] of [['GET', 'stats'], ['GET', 'churn?length=14&missed=2'], ['GET', 'outside'], ['GET', 'feedback'], ['POST', 'feedback'], ['POST', 'logout'], ['GET', 'x']] as const) {
      expect((await call(m, p, m === 'POST' ? {} : undefined)).status, p).toBe(401)
      expect((await call(m, p, m === 'POST' ? {} : undefined, 'A'.repeat(43))).status, p).toBe(401)
    }
    expect((await call('POST', 'challenge', {}, undefined, false)).status).toBe(429)
  })

  it('登录后读统计、看反馈、回复；提交者用自己的凭证能看到回复；退出后失效', async () => {
    const { env, call, enter } = await setup()
    await stub(env.STATS!).fetch('https://s/ping', { method: 'POST', body: JSON.stringify({ first: true, newMonth: true, games: ['endfield'], newGames: ['endfield'] }) })
    const tokenHash = 'a'.repeat(64)
    await stub(env.FEEDBACK!).fetch('https://f/submit', { method: 'POST', body: JSON.stringify({ id: 'FB-AAAAA-BBBBB', tokenHash, category: 'bug', message: '有问题啊', contact: 'qq' }) })
    const token = await enter()

    expect(await (await call('GET', 'stats', undefined, token)).json()).toMatchObject({ all: { users: 1, 'users:endfield': 1 }, 'sync-meta': { keyed: 0 } })
    Object.assign(env, { STATS_UID_SALT: 'synthetic-test-key-0123456789abcdef' })
    const keyed = await (await call('GET', 'stats', undefined, token)).text()
    expect(JSON.parse(keyed)).toMatchObject({ 'sync-meta': { keyed: 1 } })
    expect(keyed).not.toContain('synthetic')
    expect(await (await call('GET', 'churn?length=14&missed=2', undefined, token)).json()).toEqual({ arknights: [], endfield: [] })
    expect((await call('GET', 'churn?length=60&missed=9', undefined, token)).status).toBe(400)
    expect(await (await call('GET', 'outside', undefined, token)).json()).toEqual([])
    const res = await call('GET', 'feedback', undefined, token)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const text = await res.text()
    expect(JSON.parse(text)).toMatchObject([{ id: 'FB-AAAAA-BBBBB', message: '有问题啊', contact: 'qq', status: 'new', reply: null }])
    expect(text).not.toContain(tokenHash)

    expect((await call('POST', 'feedback', { id: 'FB-AAAAA-BBBBB', status: 'replied', reply: '已经修好了' }, token)).status).toBe(204)
    for (const bad of [{ id: 'FB-XXXXX-XXXXX', status: 'read' }, { id: 'FB-AAAAA-BBBBB', status: 'x' }, { id: 'FB-AAAAA-BBBBB', status: 'read', reply: 'x'.repeat(2001) }, null]) {
      expect((await call('POST', 'feedback', bad, token)).status).toBe(400)
    }
    const mine = (hash: string) => stub(env.FEEDBACK!).fetch('https://f/status', { method: 'POST', body: JSON.stringify({ id: 'FB-AAAAA-BBBBB', tokenHash: hash }) })
    expect(await (await mine(tokenHash)).json()).toMatchObject({ status: 'replied', reply: '已经修好了' })
    expect((await mine('b'.repeat(64))).status).toBe(404)

    // 只改状态不动回复；空字符串删除回复
    await call('POST', 'feedback', { id: 'FB-AAAAA-BBBBB', status: 'closed' }, token)
    expect(await (await mine(tokenHash)).json()).toMatchObject({ status: 'closed', reply: '已经修好了' })
    await call('POST', 'feedback', { id: 'FB-AAAAA-BBBBB', status: 'read', reply: ' ' }, token)
    expect(await (await mine(tokenHash)).json()).toEqual({ status: 'read', reply: null, repliedAt: null })

    expect((await call('POST', 'logout', {}, token)).status).toBe(204)
    expect((await call('GET', 'stats', undefined, token)).status).toBe(401)
  })
})
