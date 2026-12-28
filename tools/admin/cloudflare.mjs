/**
 * Cloudflare 的只读统计：云同步存档数、最近 28 天各接口每天的请求数。
 * 令牌从仓库根目录的 .env 读（CF_TOKEN=…，只读权限），只留在主进程里。只返回次数，不返回账号 ID、对象 ID、IP；报错也不带原文（原文里有账号 ID）。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { net } from 'electron'

const DAYS = 28
const DAY = 86_400_000
const HOST = 'ark.kaltsit.dev'
const PATHS = { login: '/api/hg/as/user/oauth2%', hg: '/api/hg/%', cloud: '/api/cloud/v1/%', ping: '/api/stats/ping', feedback: '/api/feedback%' }

function readToken(from) {
  // 在 git worktree 里运行时，.env 在主工作区
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: from, encoding: 'utf8' }).trim()
  for (const dir of [path.join(from, '../..'), path.dirname(common)]) {
    try {
      const token = /^CF_TOKEN=["']?([^"'\r\n]+)/m.exec(readFileSync(path.join(dir, '.env'), 'utf8'))?.[1]
      if (token) return token.trim()
    } catch {
      // 这里没有，看下一个
    }
  }
  return null
}

export async function cloudflareReport(from) {
  let token = null
  try {
    token = readToken(from)
  } catch {
    // 没有 git
  }
  if (!token) return { error: '仓库根目录的 .env 里没有 CF_TOKEN。' }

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

  try {
    const account = (await call('/accounts')).result[0]?.id
    const zone = (await call('/zones?name=kaltsit.dev')).result[0]?.id
    if (!account || !zone) return { error: '令牌看不到账号或域名。' }

    const base = `/accounts/${account}/workers/durable_objects/namespaces`
    const vault = (await call(`${base}?per_page=100`)).result.find((n) => n.script === 'arkrecord' && n.class === 'CloudVault')
    let vaults = 0
    let cursor = ''
    do {
      if (!vault) break
      const page = await call(`${base}/${vault.id}/objects?limit=1000${cursor && `&cursor=${cursor}`}`)
      vaults += page.result.filter((o) => o.hasStoredData).length
      cursor = page.result_info?.cursor ?? ''
    } while (cursor)

    // 按北京时间分天；免费版一次最多查一天
    const today = Math.floor((Date.now() + 8 * 3_600_000) / DAY) * DAY - 8 * 3_600_000
    const fields = Object.entries(PATHS)
      .map(([k, like]) => `${k}: httpRequestsAdaptiveGroups(limit: 1, filter: {datetime_geq: $s, datetime_lt: $e, clientRequestHTTPHost: "${HOST}", requestSource: "eyeball", clientRequestPath_like: "${like}"}) { count }`)
      .join('\n')
    const query = `query($z: String!, $s: Time!, $e: Time!) { viewer { zones(filter: {zoneTag: $z}) { ${fields} } } }`
    const starts = Array.from({ length: DAYS }, (_, i) => today - (DAYS - 1 - i) * DAY)
    const days = []
    for (let i = 0; i < starts.length; i += 7) {
      days.push(
        ...(await Promise.all(
          starts.slice(i, i + 7).map(async (s) => {
            const variables = { z: zone, s: new Date(s).toISOString(), e: new Date(Math.min(s + DAY, Date.now())).toISOString() }
            const row = (await call('/graphql', { query, variables })).data.viewer.zones[0]
            return { day: new Date(s + 8 * 3_600_000).toISOString().slice(0, 10), ...Object.fromEntries(Object.keys(PATHS).map((k) => [k, row[k][0]?.count ?? 0])) }
          }),
        )),
      )
    }
    return { vaults, days }
  } catch (error) {
    return { error: error instanceof Error && error.message.startsWith('Cloudflare') ? error.message : '连接 Cloudflare 失败，请检查网络。' }
  }
}
