/**
 * Cloudflare 的只读统计：今天的免费额度用了多少（整个账户，按 Worker 分）、云同步存档数、每天有几个不同的存档同步过、各接口每天的请求数。
 * 令牌从仓库根目录的 .env 读（CF_TOKEN=…，只读权限），只留在主进程里。只返回次数，不返回账号 ID、对象 ID、IP；报错也不带原文（原文里有账号 ID）。
 *
 * 从新到旧分批查，查到一批就交给 emit 一批。过去的日子不会再变，次数存进本机文件，以后只查今天和昨天；
 * Cloudflare 只能查最近 28 天，存下来的更早的日子会一直留着。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { net } from 'electron'

const DAYS = 28
const DAY = 86_400_000
const CN = 8 * 3_600_000
/** 一个请求查几天、同时发几个请求：再多 Cloudflare 那边会排队，反而更慢 */
const BATCH = 4
const PARALLEL = 2
const HOST = 'ark.kaltsit.dev'
const PATHS = { login: '/api/hg/as/user/oauth2%', hg: '/api/hg/%', cloud: '/api/cloud/v1/%', ping: '/api/stats/ping', feedback: '/api/feedback%' }

function readToken(from) {
  // 在 git worktree 里运行时，.env 在主工作区
  const dirs = [path.join(from, '../..')]
  try {
    dirs.push(path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: from, encoding: 'utf8' }).trim()))
  } catch {
    // 没有 git
  }
  for (const dir of dirs) {
    try {
      const token = /^CF_TOKEN=["']?([^"'\r\n]+)/m.exec(readFileSync(path.join(dir, '.env'), 'utf8'))?.[1]
      if (token) return token.trim()
    } catch {
      // 这里没有，看下一个
    }
  }
  return null
}

/** 日期 → 次数（vaults 是当天同步过的存档数，以前存的没有这一项）；只存已经过完的日子 */
function loadDays(file) {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    return new Map(Object.entries(saved).filter(([day, d]) => /^\d{4}-\d{2}-\d{2}$/.test(day) && Object.keys(PATHS).every((k) => Number.isSafeInteger(d?.[k]))))
  } catch {
    return new Map()
  }
}

/** 账号和域名的 ID 不会变，查一次就够 */
let ids = null

export async function cloudflareReport(from, file, emit = () => {}) {
  const token = readToken(from)
  if (!token) return emit({ error: '仓库根目录的 .env 里没有 CF_TOKEN。', done: true })

  const call = async (route, body) => {
    const res = await net.fetch(`https://api.cloudflare.com/client/v4${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json || json.errors?.length) throw new Error(`Cloudflare 查询失败（HTTP ${res.status}），令牌可能过期了或缺少权限。`)
    return json
  }

  const days = loadDays(file)
  const list = () => [...days].map(([day, d]) => ({ day, ...d })).toSorted((a, b) => (a.day < b.day ? -1 : 1))
  /** 日期 → 当天同步过的存档数 */
  const active = new Map([...days].flatMap(([day, d]) => (Number.isSafeInteger(d.vaults) ? [[day, d.vaults]] : [])))
  if (days.size) emit({ days: list(), activeByDay: Object.fromEntries(active) })

  const countVaults = async () => {
    const base = `/accounts/${ids.account}/workers/durable_objects/namespaces`
    const vault = (await call(`${base}?per_page=100`)).result.find((n) => n.script === 'arkrecord' && n.class === 'CloudVault')
    if (!vault) return
    // 存档的编号只在这里用来去重，不返回、不保存
    const stored = async () => {
      const found = new Set()
      let cursor = ''
      do {
        const page = await call(`${base}/${vault.id}/objects?limit=1000${cursor && `&cursor=${cursor}`}`)
        for (const o of page.result) if (o.hasStoredData) found.add(o.id)
        cursor = page.result_info?.cursor ?? ''
      } while (cursor)
      return found
    }
    const now = Date.now()
    const query = `query($a: String!, $n: String!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) {
      calls: durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: {namespaceId: $n, datetime_geq: $s, datetime_lt: $e}) { dimensions { datetimeHour objectId } } } } }`
    const variables = { a: ids.account, n: vault.id, s: new Date(now - DAYS * DAY).toISOString(), e: new Date(now).toISOString() }
    const [existing, res] = await Promise.all([stored(), call('/graphql', { query, variables })])
    const byDay = new Map()
    const recent = new Set()
    const week = new Set()
    for (const { dimensions: d } of res.data.viewer.accounts[0].calls) {
      // 没开通的账号只查过状态，也会有调用记录，不算
      if (!existing.has(d.objectId)) continue
      const time = Date.parse(d.datetimeHour)
      const day = new Date(time + CN).toISOString().slice(0, 10)
      if (!byDay.has(day)) byDay.set(day, new Set())
      byDay.get(day).add(d.objectId)
      recent.add(d.objectId)
      if (time >= now - 7 * DAY) week.add(d.objectId)
    }
    // 查了 28 天，没有记录的日子就是 0
    for (let i = 0; i < DAYS; i++) {
      const day = new Date(now - i * DAY + CN).toISOString().slice(0, 10)
      active.set(day, byDay.get(day)?.size ?? 0)
    }
    emit({ vaults: existing.size, vaults7: week.size, vaults28: recent.size, activeByDay: Object.fromEntries(active) })
  }

  /** 免费额度按整个账户算，UTC 零点重置，所以按 UTC 的今天查，不限定是哪个 Worker */
  const countQuota = async () => {
    const now = new Date()
    const range = 'filter: {datetime_geq: $s, datetime_leq: $e}'
    const query = `query($a: String!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) {
      workers: workersInvocationsAdaptive(limit: 1000, ${range}) { dimensions { scriptName } sum { requests } }
      objects: durableObjectsInvocationsAdaptiveGroups(limit: 1000, ${range}) { dimensions { scriptName } sum { requests } }
      rows: durableObjectsPeriodicGroups(limit: 1000, ${range}) { sum { rowsRead rowsWritten } } } } }`
    const res = await call('/graphql', { query, variables: { a: ids.account, s: `${now.toISOString().slice(0, 10)}T00:00:00Z`, e: now.toISOString() } })
    const { workers, objects, rows } = res.data.viewer.accounts[0]
    const split = (list) => {
      const by = {}
      for (const r of list) by[r.dimensions.scriptName] = (by[r.dimensions.scriptName] ?? 0) + r.sum.requests
      return { total: Object.values(by).reduce((a, b) => a + b, 0), by }
    }
    const add = (key) => ({ total: rows.reduce((n, r) => n + r.sum[key], 0) })
    emit({ quota: { workers: split(workers), objects: split(objects), rowsRead: add('rowsRead'), rowsWritten: add('rowsWritten') } })
  }

  const countDays = async () => {
    // 按北京时间分天；免费版每一项最多查一天的范围，但一个请求可以放好几项
    const today = Math.floor((Date.now() + CN) / DAY) * DAY - CN
    const name = (start) => new Date(start + CN).toISOString().slice(0, 10)
    const queue = Array.from({ length: DAYS }, (_, i) => today - i * DAY).filter((s, i) => i < 2 || !days.has(name(s)))
    const worker = async () => {
      while (queue.length) {
        const batch = queue.splice(0, BATCH)
        const fields = batch.flatMap((s, i) =>
          Object.entries(PATHS).map(
            ([k, like]) =>
              `${k}${i}: httpRequestsAdaptiveGroups(limit: 1, filter: {datetime_geq: "${new Date(s).toISOString()}", datetime_lt: "${new Date(Math.min(s + DAY, Date.now())).toISOString()}", clientRequestHTTPHost: "${HOST}", requestSource: "eyeball", clientRequestPath_like: "${like}"}) { count }`,
          ),
        )
        const res = await call('/graphql', { query: `query($z: String!) { viewer { zones(filter: {zoneTag: $z}) { ${fields.join('\n')} } } }`, variables: { z: ids.zone } })
        const row = res.data.viewer.zones[0]
        batch.forEach((s, i) => days.set(name(s), Object.fromEntries(Object.keys(PATHS).map((k) => [k, row[k + i][0]?.count ?? 0]))))
        emit({ days: list() })
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
  }

  /** 昨天的数据可能还没到齐，今天的还在变，都不存 */
  const save = () => {
    const limit = new Date(Date.now() + CN - DAY).toISOString().slice(0, 10)
    const past = [...days].filter(([day]) => day < limit).map(([day, d]) => [day, active.has(day) ? { ...d, vaults: active.get(day) } : d])
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(Object.fromEntries(past)))
  }

  try {
    if (!ids) {
      const [accounts, zones] = await Promise.all([call('/accounts'), call('/zones?name=kaltsit.dev')])
      if (!accounts.result[0] || !zones.result[0]) return emit({ error: '令牌看不到账号或域名。', done: true })
      ids = { account: accounts.result[0].id, zone: zones.result[0].id }
    }
    await Promise.all([countQuota(), countVaults(), countDays()])
    save()
    emit({ done: true })
  } catch (error) {
    emit({ error: error instanceof Error && error.message.startsWith('Cloudflare') ? error.message : '连接 Cloudflare 失败，请检查网络。', done: true })
  }
}
