/**
 * 作者专用的管理接口 /api/admin/*：查看使用统计的历史计数、查看和回复站内反馈。客户端在 tools/admin（只在作者电脑上运行）。
 *
 * 登录只用安全密钥（WebAuthn，YubiKey 等），没有密码：
 *   - 登记过的公钥放在 Worker secret 里（只能在 Cloudflare 后台设置），接口不提供登记功能；没有设置时整个 /api/admin 返回 404。
 *     每把密钥一条，名称是 ADMIN_PASSKEYS 或 ADMIN_PASSKEYS_ 加后缀：secret 保存后看不到内容，放在同一条里就没法再加第二把；
 *   - 只接受来源为 ADMIN_ORIGIN 的签名。这个域名没有解析、也没有网页，只有 tools/admin 在本机用它；
 *     所以本站或其他子域名的网页即使被注入脚本，诱导作者碰了安全密钥，得到的签名也不能用来登录；
 *   - 必须验证 PIN（user verification）；挑战 2 分钟内有效、只能用一次；签名计数倒退时拒绝（密钥可能被复制）；
 *   - 登录后得到随机的会话令牌，30 分钟后失效，不续期；服务器只存它的哈希，新的登录会让以前的会话失效。
 * 接口能读到的只有计数器和反馈内容。云同步的数据是密文，这里不提供任何访问。
 */
import { fromBase64url, toBase64url } from './base64url'
import { OUTSIDE } from './outside'
import { hasCellKey } from './sync-stats'

export const ADMIN_PREFIX = '/api/admin/'
export const ADMIN_RP_ID = 'kaltsit.dev'
export const ADMIN_ORIGIN = 'https://arkrecord-admin.kaltsit.dev'
export const SESSION_MS = 30 * 60_000
export const CHALLENGE_MS = 2 * 60_000

export interface Passkey {
  id: string
  /** SubjectPublicKeyInfo（DER），base64url；只支持 ES256（P-256） */
  publicKey: string
  name?: string
}

/** 读取一条 ADMIN_PASSKEYS：[{ id, publicKey, name }]；没有设置或格式不对时返回空 */
export function parsePasskeys(text: string | undefined): Passkey[] {
  if (!text) return []
  try {
    const value = JSON.parse(text) as unknown
    const list = (Array.isArray(value) ? value : [value]) as (Partial<Passkey> | null)[]
    return list.every((k) => k && isB64(k.id) && isB64(k.publicKey)) ? (list as Passkey[]) : []
  } catch {
    return []
  }
}

const isB64 = (v: unknown, max = 2048): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && /^[\w-]+$/.test(v)

/** 所有登记的密钥；某一条格式不对时只忽略那一条 */
export function registeredPasskeys(env: object): Passkey[] {
  return Object.entries(env).flatMap(([name, value]) => (/^ADMIN_PASSKEYS(_\w+)?$/.test(name) && typeof value === 'string' ? parsePasskeys(value) : []))
}

export interface Assertion {
  id: string
  clientDataJSON: string
  authenticatorData: string
  signature: string
}

export function parseAssertion(body: unknown): Assertion | null {
  if (typeof body !== 'object' || body === null) return null
  const { id, clientDataJSON, authenticatorData, signature } = body as Record<string, unknown>
  return isB64(id) && isB64(clientDataJSON) && isB64(authenticatorData) && isB64(signature) ? { id, clientDataJSON, authenticatorData, signature } : null
}

const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data))
const utf8 = (text: string) => new Uint8Array(new TextEncoder().encode(text))
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])

/** WebAuthn 的签名是 DER 编码，WebCrypto 要 r || s 各 32 字节 */
export function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null
  const out = new Uint8Array(64)
  let at = 2
  for (const end of [32, 64]) {
    const length = der[at + 1]
    if (der[at] !== 0x02 || !length || at + 2 + length > der.length) return null
    let value = der.subarray(at + 2, at + 2 + length)
    while (value.length > 32 && value[0] === 0) value = value.subarray(1)
    if (value.length > 32) return null
    out.set(value, end - value.length)
    at += 2 + length
  }
  return at === der.length ? out : null
}

/** 核对一次登录签名（WebAuthn Level 3 §7.2）；通过时返回挑战和签名计数 */
export async function verifyAssertion(assertion: Assertion, passkeys: readonly Passkey[]): Promise<{ challenge: string; signCount: number } | null> {
  const passkey = passkeys.find((k) => k.id === assertion.id)
  if (!passkey) return null
  try {
    const clientData = fromBase64url(assertion.clientDataJSON)
    const { type, challenge, origin, crossOrigin } = JSON.parse(new TextDecoder().decode(clientData)) as Record<string, unknown>
    if (type !== 'webauthn.get' || origin !== ADMIN_ORIGIN || crossOrigin === true || typeof challenge !== 'string') return null

    const auth = fromBase64url(assertion.authenticatorData)
    if (auth.length < 37 || !sameBytes(auth.subarray(0, 32), await sha256(utf8(ADMIN_RP_ID)))) return null
    // 0x01：碰了密钥；0x04：输了 PIN
    if ((auth[32]! & 0x05) !== 0x05) return null

    const signature = derToRaw(fromBase64url(assertion.signature))
    if (!signature) return null
    const signed = new Uint8Array(auth.length + 32)
    signed.set(auth)
    signed.set(await sha256(clientData), auth.length)
    const key = await crypto.subtle.importKey('spki', fromBase64url(passkey.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, signed))) return null
    return { challenge, signCount: new DataView(auth.buffer, auth.byteOffset).getUint32(33) }
  } catch {
    return null
  }
}

// ───────────── 挑战和会话（Durable Object） ─────────────

export interface SqlLike {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] }
}

export function initAdminSchema(sql: SqlLike): void {
  // meta：签发挑战用的随机钥匙；used：已经用过、还没过期的挑战；counter：每把密钥上次的签名计数
  sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  sql.exec('CREATE TABLE IF NOT EXISTS used (challenge TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
  sql.exec('CREATE TABLE IF NOT EXISTS counter (id TEXT PRIMARY KEY, value INTEGER NOT NULL)')
  sql.exec('CREATE TABLE IF NOT EXISTS session (hash TEXT PRIMARY KEY, passkey TEXT NOT NULL, expires INTEGER NOT NULL)')
}

const random = (bytes: number) => toBase64url(crypto.getRandomValues(new Uint8Array(bytes)))
const hashText = async (text: string) => toBase64url(await sha256(utf8(text)))

async function hmacKey(sql: SqlLike): Promise<CryptoKey> {
  sql.exec("INSERT INTO meta (key, value) VALUES ('challenge', ?) ON CONFLICT (key) DO NOTHING", random(32))
  const secret = String(sql.exec("SELECT value FROM meta WHERE key = 'challenge'").toArray()[0]!.value)
  return crypto.subtle.importKey('raw', fromBase64url(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

/**
 * 挑战 = 过期时间（8 字节）|| 随机数（24 字节）|| HMAC（32 字节）。
 * 挑战自带签名，发出时不用保存：没登录的人反复请求也不会往存储里写东西，或者把作者挤掉。
 */
export async function newChallenge(sql: SqlLike, now = Date.now()): Promise<string> {
  const data = crypto.getRandomValues(new Uint8Array(32))
  new DataView(data.buffer).setBigUint64(0, BigInt(now + CHALLENGE_MS))
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(sql), data))
  const out = new Uint8Array(64)
  out.set(data)
  out.set(mac, 32)
  return toBase64url(out)
}

async function challengeExpiry(sql: SqlLike, challenge: string, now: number): Promise<number | null> {
  const bytes = fromBase64url(challenge)
  // 重新编码后要一样：同一个挑战只有一种写法，否则“只能用一次”可以被绕过
  if (bytes.length !== 64 || toBase64url(bytes) !== challenge) return null
  if (!(await crypto.subtle.verify('HMAC', await hmacKey(sql), bytes.subarray(32), bytes.subarray(0, 32)))) return null
  const expires = Number(new DataView(bytes.buffer).getBigUint64(0))
  return expires > now ? expires : null
}

export async function login(sql: SqlLike, assertion: Assertion, passkeys: readonly Passkey[], now = Date.now()): Promise<{ token: string; expiresAt: number } | null> {
  const verified = await verifyAssertion(assertion, passkeys)
  if (!verified) return null
  const expires = await challengeExpiry(sql, verified.challenge, now)
  if (expires === null) return null
  const token = random(32)
  const hash = await hashText(token)

  // 从这里到结束没有 await：Durable Object 单线程，检查和写入之间不会插进别的请求
  sql.exec('DELETE FROM used WHERE expires <= ?', now)
  if (sql.exec('SELECT 1 FROM used WHERE challenge = ?', verified.challenge).toArray().length) return null
  const last = Number(sql.exec('SELECT value FROM counter WHERE id = ?', assertion.id).toArray()[0]?.value ?? 0)
  if ((verified.signCount !== 0 || last !== 0) && verified.signCount <= last) return null
  sql.exec('INSERT INTO used (challenge, expires) VALUES (?, ?)', verified.challenge, expires)
  sql.exec('INSERT INTO counter (id, value) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value', assertion.id, verified.signCount)
  sql.exec('DELETE FROM session')
  sql.exec('INSERT INTO session (hash, passkey, expires) VALUES (?, ?, ?)', hash, assertion.id, now + SESSION_MS)
  return { token, expiresAt: now + SESSION_MS }
}

/** 会话是否有效；登记的密钥被删掉后，用它登录的会话立即失效 */
export async function checkSession(sql: SqlLike, token: string, passkeys: readonly Passkey[], now = Date.now()): Promise<boolean> {
  const row = sql.exec('SELECT passkey, expires FROM session WHERE hash = ?', await hashText(token)).toArray()[0]
  return Boolean(row && Number(row.expires) > now && passkeys.some((k) => k.id === row.passkey))
}

/**
 * 登录会话保存在 FeedbackStore 类的另一个实例里（idFromName('admin')），和反馈的数据是分开的两份存储。
 * 没有另建一个类：新类要做 Durable Object 迁移，迁移过之后，没有这个类的旧版本就不能再部署（没法回滚）。
 * 只由 handleAdmin 调用（feedback.ts 把 /admin/ 开头的内部请求交到这里）。
 */
export async function adminGate(sql: SqlLike, pathname: string, request: Request): Promise<Response> {
  initAdminSchema(sql)
  const body = (await request.json().catch(() => ({}))) as { passkeys?: Passkey[]; assertion?: Assertion; token?: string }
  if (pathname === '/admin/challenge') return Response.json({ challenge: await newChallenge(sql) })
  if (pathname === '/admin/login' && body.assertion) {
    const session = await login(sql, body.assertion, body.passkeys ?? [])
    return session ? Response.json(session) : new Response(null, { status: 401 })
  }
  if (pathname === '/admin/check' && body.token) {
    return new Response(null, { status: (await checkSession(sql, body.token, body.passkeys ?? [])) ? 204 : 401 })
  }
  if (pathname === '/admin/logout') {
    sql.exec('DELETE FROM session')
    return new Response(null, { status: 204 })
  }
  return new Response(null, { status: 404 })
}

// ───────────── HTTP 入口 ─────────────

const stub = (ns: DurableObjectNamespace, name = 'global') => ns.get(ns.idFromName(name))

export interface AdminEnv {
  /** 登记的安全密钥（公钥），见文件开头；另外还有 ADMIN_PASSKEYS_2 这样带后缀的。在 Cloudflare 后台设置，不进仓库 */
  ADMIN_PASSKEYS?: string
  STATS?: DurableObjectNamespace
  /** 同步统计算格子号用的密钥（见 sync-stats.ts）。在 Cloudflare 后台设置，不进仓库 */
  STATS_UID_SALT?: string
  FEEDBACK?: DurableObjectNamespace
}

const MAX_ADMIN_BYTES = 16_384
const NO_STORE = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

const fail = (status: number, code: string) => Response.json({ error: code }, { status, headers: NO_STORE })

export async function handleAdmin(request: Request, env: AdminEnv, url: URL, allow: () => Promise<boolean>): Promise<Response> {
  const passkeys = registeredPasskeys(env)
  if (!passkeys.length || !env.STATS || !env.FEEDBACK) return fail(404, 'not_found')
  if (!(await allow())) return fail(429, 'rate_limited')

  const feedback = env.FEEDBACK
  const gate = (path: string, body: unknown) => stub(feedback, 'admin').fetch(`https://internal/admin/${path}`, { method: 'POST', body: JSON.stringify(body) })
  const route = `${request.method} ${url.pathname.slice(ADMIN_PREFIX.length)}`
  const relay = async (res: Response) =>
    res.ok ? new Response(res.status === 204 ? null : await res.text(), { status: res.status, headers: { ...NO_STORE, 'content-type': 'application/json' } }) : fail(res.status, 'failed')

  let body: unknown
  if (request.method === 'POST') {
    const text = await request.text()
    if (text.length > MAX_ADMIN_BYTES) return fail(413, 'body_too_large')
    try {
      body = JSON.parse(text)
    } catch {
      return fail(400, 'bad_request')
    }
  }

  if (route === 'POST challenge') return relay(await gate('challenge', {}))
  if (route === 'POST login') {
    const assertion = parseAssertion(body)
    return assertion ? relay(await gate('login', { assertion, passkeys })) : fail(400, 'bad_request')
  }

  // 其余接口都要先登录
  const token = /^Bearer ([\w-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1]
  if (!token || !(await gate('check', { token, passkeys })).ok) return fail(401, 'unauthorized')

  if (route === 'POST logout') return relay(await gate('logout', {}))
  if (route === 'GET stats') {
    const res = await stub(env.STATS).fetch(`https://internal/history${url.search}`)
    if (!res.ok) return relay(res)
    // 管理工具据此提醒还没有设置密钥；只说有没有，不返回密钥
    const scopes: Record<string, Record<string, number>> = await res.json()
    scopes['sync-meta'] = { ...scopes['sync-meta'], keyed: hasCellKey(env.STATS_UID_SALT) ? 1 : 0 }
    return Response.json(scopes, { headers: NO_STORE })
  }
  // 统计口径（一期几天、从哪天切、连续几期没来算流失）由查询参数给出，在存储里算好再返回
  if (route === 'GET churn') return relay(await stub(env.STATS).fetch(`https://internal/churn${url.search}`))
  if (route === 'GET outside') return relay(await stub(env.STATS, OUTSIDE).fetch('https://internal/outside'))
  if (route === 'GET feedback') return relay(await stub(feedback).fetch('https://internal/list'))
  if (route === 'POST feedback') return relay(await stub(feedback).fetch('https://internal/reply', { method: 'POST', body: JSON.stringify(body) }))
  return fail(404, 'not_found')
}
