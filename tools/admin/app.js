/* 界面。反馈内容是用户写的，一律用 textContent 显示，不拼 HTML。 */
const { admin } = window
const RP_ID = 'kaltsit.dev'
const $ = (id) => document.getElementById(id)
const site = () => $('site').value
let tab = 'stats'
let expiresAt = null

const toB64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const fromB64 = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0))

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c !== null))
  return node
}
const card = (title, ...children) => el('section', { className: 'card' }, el('h2', { textContent: title }), ...children)
const note = (text) => el('p', { className: 'muted', textContent: text })
const time = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false })

// ───────────── 登录 ─────────────

const LOGIN_ERRORS = {
  401: '网站不认这把密钥：可能还没有登记到这个网站，或者登录超时了，请再试一次。',
  404: '这个网站还没有开启管理接口：需要先部署新版本，并在 Cloudflare 后台设置 ADMIN_PASSKEYS。',
  429: '请求太频繁，请过一分钟再试。',
}
const describe = (error) => (error?.name === 'NotAllowedError' ? '没有完成：取消了、超时了，或者插的不是登记过的密钥。' : `出错了：${error?.message ?? error}`)

async function login() {
  const { keys } = await admin.state(site())
  const begin = await admin.challenge(site())
  if (begin.status !== 200) throw new Error(LOGIN_ERRORS[begin.status] ?? `HTTP ${begin.status}`)
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: fromB64(begin.data.challenge),
      rpId: RP_ID,
      userVerification: 'required',
      timeout: 110_000,
      allowCredentials: keys.map(({ id }) => ({ type: 'public-key', id: fromB64(id), transports: ['usb', 'nfc'] })),
    },
  })
  const r = credential.response
  const res = await admin.login(site(), {
    id: credential.id,
    clientDataJSON: toB64(r.clientDataJSON),
    authenticatorData: toB64(r.authenticatorData),
    signature: toB64(r.signature),
  })
  if (res.status === 401 && keys.some((k) => k.id === credential.id)) {
    throw new Error(`密钥本身没有问题（编号 ${credential.id.slice(0, 8)}…），但网站上的 ADMIN_PASSKEYS 不是它的登记内容。请展开下面的“登记密钥”，复制登记内容，重新填到这个网站。`)
  }
  if (res.status !== 200) throw new Error(LOGIN_ERRORS[res.status] ?? `HTTP ${res.status}`)
}

async function enroll() {
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: { id: RP_ID, name: 'ArkRecord 管理' },
      user: { id: new TextEncoder().encode('arkrecord-admin'), name: 'arkrecord-admin', displayName: 'ArkRecord 作者' },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      // 只登记可以拔下来的安全密钥，不用这台电脑自带的 Windows Hello
      authenticatorSelection: { authenticatorAttachment: 'cross-platform', residentKey: 'required', userVerification: 'required' },
      attestation: 'none',
    },
  })
  const entry = { id: credential.id, publicKey: toB64(credential.response.getPublicKey()), name: `安全密钥 ${new Date().toLocaleDateString('zh-CN')}` }
  await admin.enrolled(entry)
  await showKeys()
  $('copied').textContent = '已登记，登记内容已经复制到剪贴板。'
}

async function showKeys() {
  const { keys } = await admin.state(site())
  $('enrolled').hidden = !keys.length
  $('keys').replaceChildren(
    ...keys.map((k) => {
      const copy = el('button', { textContent: '复制登记内容', disabled: !k.publicKey })
      copy.addEventListener('click', async () => {
        if (await admin.copyKey(k.id)) $('copied').textContent = `已复制，编号 ${k.id.slice(0, 8)}…`
      })
      return el('li', { className: 'row' }, el('code', { textContent: `${k.id.slice(0, 8)}…` }), el('span', { textContent: k.publicKey ? k.name : '旧版登记的，没有存下登记内容，请重新登记一次' }), copy)
    }),
  )
}

async function guarded(button, action) {
  button.disabled = true
  $('login-error').textContent = ''
  try {
    await action()
    return true
  } catch (error) {
    $('login-error').textContent = describe(error)
    return false
  } finally {
    button.disabled = false
  }
}

async function refreshState() {
  expiresAt = (await admin.state(site())).expiresAt
  $('locked').hidden = Boolean(expiresAt)
  $('unlocked').hidden = $('logout').hidden = !expiresAt
  tick()
  reset()
  if (expiresAt) start()
}

function tick() {
  if (!expiresAt) return void ($('timer').textContent = '')
  const left = expiresAt - Date.now()
  if (left <= 0) {
    expiresAt = null
    void refreshState()
  } else $('timer').textContent = `${Math.ceil(left / 60_000)} 分钟后自动退出`
}
setInterval(tick, 5000)

// ───────────── 内容 ─────────────

async function call(method, route, body) {
  const res = await admin.call(site(), method, route, body)
  if (res.status === 401) {
    if (expiresAt) await refreshState()
    throw new Error('登录已经失效，请重新登录。')
  }
  if (res.status >= 400) throw new Error(`请求失败（HTTP ${res.status}）`)
  return res.data
}

/** 每天一根柱子：a 在下、b 叠在上面 */
function chart(rows, label) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  const [W, H, top] = [1000, 150, 16]
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
  svg.setAttribute('class', 'chart')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', label)
  const add = (tag, attrs, text) => {
    const node = document.createElementNS(NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    if (text !== undefined) node.textContent = text
    svg.append(node)
    return node
  }
  const max = Math.max(1, ...rows.map((r) => r.a + (r.b ?? 0)))
  // 天数少时柱子也不超过 1/30 宽，靠左排
  const step = W / Math.max(rows.length, 30)
  const scale = (H - top - 18) / max
  rows.forEach((r, i) => {
    let y = H - 18
    for (const key of ['a', 'b']) {
      const h = (r[key] ?? 0) * scale
      if (!h) continue
      y -= h
      const bar = add('rect', { x: i * step + step * 0.1, y, width: step * 0.8, height: h, class: key })
      const title = document.createElementNS(NS, 'title')
      title.textContent = `${r.day}　${r.tip}`
      bar.append(title)
    }
  })
  add('text', { x: 0, y: 11 }, `最高 ${max}`)
  if (rows.length) add('text', { x: 0, y: H - 3 }, rows[0].day)
  // 太少时两个日期会叠在一起
  if (rows.length >= 6) add('text', { x: rows.length * step, y: H - 3, 'text-anchor': 'end' }, rows.at(-1).day)
  return svg
}

function table(head, rows) {
  return el(
    'div',
    { className: 'scroll' },
    el('table', {}, el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { textContent: h })))), el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((c) => el('td', { textContent: String(c) })))))),
  )
}

const tiles = (items) => el('div', { className: 'tiles' }, ...items.map(([label, value]) => el('div', { className: 'card' }, el('span', { className: 'muted', textContent: label }), el('b', { textContent: String(value) }))))

/** 补上没有任何上报的日子 */
function eachDay(days) {
  if (!days.length) return []
  const out = []
  const end = Date.now() + 8 * 3_600_000
  for (let t = Date.parse(`${days[0]}T00:00:00Z`); t <= end; t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

const sum = (list, key) => list.reduce((n, r) => n + r[key], 0)

function stats(scopes) {
  const pick = (prefix) => Object.keys(scopes).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)).toSorted()
  const all = scopes.all ?? {}
  const rows = eachDay(pick('day:')).map((day) => {
    const d = scopes[`day:${day}`] ?? {}
    const [fresh, active] = [d.new ?? 0, d.active ?? 0]
    return { day, a: fresh, b: Math.max(0, active - fresh), tip: `新增 ${fresh}，回访 ${Math.max(0, active - fresh)}`, active, ak: d['active:arknights'] ?? 0, ef: d['active:endfield'] ?? 0 }
  })
  const week = rows.slice(-7)
  return [
    tiles([
      ['累计用户', all.users ?? 0],
      ['明日方舟', all['users:arknights'] ?? 0],
      ['终末地', all['users:endfield'] ?? 0],
      ['近 7 天新增', sum(week, 'a')],
      ['近 7 天日均活跃', (sum(week, 'active') / Math.max(week.length, 1)).toFixed(1)],
    ]),
    card('每天：深色是新增，浅色是回访', chart(rows, '每天的新增和回访用户')),
    card('按月', table(['月份', '活跃', '新增'], pick('month:').toReversed().map((m) => [m, scopes[`month:${m}`].active ?? 0, sum(rows.filter((r) => r.day.startsWith(m)), 'a')]))),
    card('按天', table(['日期', '活跃', '新增', '回访', '明日方舟', '终末地'], rows.toReversed().map((r) => [r.day, r.active, r.a, r.b, r.ak, r.ef]))),
    note('按浏览器计数，只包括同意了统计的用户。服务器只存总数，所以看不到某个人什么时候来过、有没有流失。'),
  ]
}

/** 统计口径：一期几天、从哪天切、连续几期没来算流失。改了马上重新算，服务器上的数据不变 */
const standard = { length: 14, missed: 2, end: '' }
const churnBody = el('div')
const churnCard = card('按期统计和流失', churnControls(), churnBody)

function churnControls() {
  const option = (key, label, values, unit) => {
    const select = el('select', { ariaLabel: label }, ...values.map((v) => el('option', { value: v, textContent: `${v} ${unit}`, selected: v === standard[key] })))
    select.addEventListener('change', () => {
      standard[key] = Number(select.value)
      void load('churn')
    })
    return el('label', {}, `${label} `, select)
  }
  const end = el('input', { type: 'date', ariaLabel: '从哪天切' })
  end.addEventListener('change', () => {
    standard.end = end.value
    void load('churn')
  })
  return el('div', { className: 'row' }, option('length', '一期', [1, 7, 14, 21, 28], '天'), option('missed', '连续', [1, 2, 3], '期没来算流失'), el('label', {}, '从这天往前切 ', end), note('留空是到昨天为止；填新卡池开放的日子，就能对齐卡池。'))
}

const goneText = (r) => (r.gone === undefined ? '—' : `${r.gone}（${Math.round((r.gone / Math.max(r.accounts, 1)) * 100)}%）`)
const dayBefore = (day) => new Date(Date.parse(day) - 86_400_000).toISOString().slice(0, 10)

function renderChurn(data) {
  const list = (title, rows) =>
    rows.length
      ? [el('h2', { textContent: title }), table(['日期', '账号', '同步次数', '用过 1 天', '2–5 天', '6 天以上', '新来的', '之后流失'], rows.map((r) => [`${r.from} – ${dayBefore(r.to)}`, r.accounts, r.times, r.days1, r.days2, r.days6, r.fresh ?? '—', goneText(r)]))]
      : [note(`${title}：还没有完整的一期。`)]
  churnBody.replaceChildren(...list('明日方舟', data.arknights ?? []), ...list('终末地', data.endfield ?? []), note('“新来的”是前一期没来过的；“之后流失”是后面连续几期都没再来的，要等那几期过完才知道，所以显示“—”。'))
}

/** 同步统计（worker/sync-stats.ts）：和统计页是同一次请求拿到的数据 */
function sync(scopes) {
  const pick = (prefix) => Object.keys(scopes).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)).toSorted()
  const get = (scope, key) => scopes[scope]?.[key] ?? 0
  const days = eachDay(pick('sync-day:')).map((day) => {
    const n = (key) => get(`sync-day:${day}`, key)
    const steps = ['login', 'verify', 'sync:arknights', 'sync:endfield']
    const all = (outcome) => steps.reduce((t, s) => t + n(`${s}:${outcome}`), 0)
    const [ak, ef] = [n('accounts:arknights'), n('accounts:endfield')]
    const [akTimes, efTimes] = [n('sync:arknights:ok'), n('sync:endfield:ok')]
    return { day, a: ak, b: ef, tip: `方舟 ${ak} 个账号，终末地 ${ef} 个`, ak, ef, akTimes, efTimes, ok: all('ok'), expired: all('expired'), error: all('error') }
  })
  const today = days.at(-1)
  if (!today) return [note('还没有数据：这个网站还没有部署同步统计，或者部署之后还没有人同步。')]
  const rate = today.ok + today.error ? `${((today.ok / (today.ok + today.error)) * 100).toFixed(1)}%` : '—'
  // 次数直接由每天的相加，和密钥、账号都无关；没有设置密钥的日子也有
  const total = (key, prefix = '') => days.filter((d) => d.day.startsWith(prefix)).reduce((n, d) => n + d[key], 0)
  const months = [...new Set(days.map((d) => d.day.slice(0, 7)))].toReversed().map((m) => [m, get(`sync-month:${m}`, 'accounts:arknights'), total('akTimes', m), get(`sync-month:${m}`, 'accounts:endfield'), total('efTimes', m)])
  // 整理每天 0:01 由服务器的闹钟执行；26 小时没有执行就是出问题了
  const rolled = get('sync-meta', 'rolled')
  const late = rolled && Date.now() - rolled > 26 * 3_600_000
  const health = el('p', { className: late ? 'error' : 'muted', textContent: rolled ? `上次每日整理：${time(rolled)}${late ? '。超过一天没有整理，每日闹钟可能停了。下面的数字照常实时计算，不受影响，但过期的明细不会合并和清理' : ''}` : '还没有执行过每日整理（每天 0:01）。没整理的数字会直接从明细算，不影响查看' })
  // 旧版服务器没有 keyed，不提醒
  const unkeyed = scopes['sync-meta']?.keyed === 0
  return [
    ...(unkeyed ? [el('p', { className: 'error', textContent: '还没有设置密钥 STATS_UID_SALT，现在只统计次数，账号数是 0。设置方法见 docs/rewrite/README.md 的“同步统计的 Worker Secret”。' })] : []),
    health,
    tiles([
      ['今天的账号（方舟）', today.ak],
      ['今天的账号（终末地）', today.ef],
      ['今天成功同步次数', today.akTimes + today.efTimes],
      ['累计成功同步次数', total('akTimes') + total('efTimes')],
      ['今天登录过期', today.expired],
      ['今天接口成功率', rate],
    ]),
    card('每天的账号数：深色是方舟，浅色是终末地', chart(days, '每天同步的账号数')),
    churnCard,
    card('每月：去重的账号、成功同步次数', table(['月份', '方舟账号', '方舟同步', '终末地账号', '终末地同步'], months)),
    card('每天', table(['日期', '方舟账号', '方舟同步', '终末地账号', '终末地同步', '接口成功', '登录过期', '出错'], days.toReversed().map((d) => [d.day, d.ak, d.akTimes, d.ef, d.efTimes, d.ok, d.expired, d.error]))),
    note('账号数几乎精确：偶尔有两个账号落在同一格，按比例换算后，1000 个账号误差约 ±3。同步次数不是估算的，同一个账号同步几次就算几次，和密钥无关。一次同步会调用 3 个接口（授权、确认 UID、进入游戏），“接口成功”按接口次数算；成功率不算登录过期。桌面版直接连接鹰角，不在里面。'),
  ]
}

const CATEGORY = { bug: '问题 / 报错', data: '数据不对', suggestion: '建议', other: '其他' }
const STATUS = { new: '未处理', read: '已查看', replied: '已回复', closed: '已关闭' }
const GAME = { arknights: '明日方舟', endfield: '终末地' }

function feedbackCard(f) {
  const status = el('select', { ariaLabel: '状态' }, ...Object.entries(STATUS).map(([value, label]) => el('option', { value, textContent: label, selected: value === f.status })))
  const reply = el('textarea', { rows: 3, maxLength: 2000, value: f.reply ?? '', placeholder: '回复（提交的人在反馈页能看到）', ariaLabel: '回复' })
  const result = el('span', { className: 'muted', role: 'status' })
  const save = el('button', { textContent: '保存' })
  const article = el('article', { className: 'card' })
  // 写到一半的内容，自动刷新时不能覆盖
  article.editing = () => reply.value.trim() !== (f.reply ?? '') || status.value !== f.status
  reply.addEventListener('input', () => {
    if (reply.value.trim() && status.value !== 'closed') status.value = 'replied'
  })
  save.addEventListener('click', async () => {
    save.disabled = true
    result.textContent = ''
    try {
      const changed = reply.value.trim() !== (f.reply ?? '')
      await call('POST', 'feedback', { id: f.id, status: status.value, ...(changed ? { reply: reply.value } : {}) })
      Object.assign(f, { status: status.value, reply: reply.value.trim() || null })
      result.textContent = '已保存'
    } catch (error) {
      result.textContent = error.message
    } finally {
      save.disabled = false
    }
  })
  const tags = [CATEGORY[f.category] ?? f.category, GAME[f.game], f.app_version && `v${f.app_version}`].filter(Boolean)
  article.append(
    el('div', { className: 'row' }, el('b', { textContent: f.id }), ...tags.map((t) => el('span', { className: 'tag', textContent: t })), el('span', { className: 'muted', textContent: time(f.created_at) })),
    el('p', { className: 'body', textContent: f.message }),
    ...(f.contact ? [el('p', { className: 'body', textContent: `联系方式：${f.contact}` })] : []),
    reply,
    el('div', { className: 'row' }, status, save, result),
  )
  return article
}

/** 编号 → { card, version }；内容没变、或者正在写回复的，保留原来的卡片 */
const cards = new Map()

function feedback(list) {
  for (const f of list) {
    const version = JSON.stringify(f)
    const old = cards.get(f.id)
    if (!old || (old.version !== version && !old.card.editing())) cards.set(f.id, { card: feedbackCard({ ...f }), version })
  }
  return list.length ? list.map((f) => cards.get(f.id).card) : [note('还没有反馈。')]
}

const REASON = { preflight: '预检被拒', cross_origin: '跨域被拒', missing_client_header: '缺少本站标记' }

/** 外站借用记录（worker/outside.ts）：全是已经被拒绝的请求，和本站用户无关 */
function outside(list) {
  const about = note('其他网站或脚本想用本站接口、已经被拒绝的请求，没有转发给鹰角，也不算进“同步”页。大约 20 秒写一次，次数略有出入。“预检”是浏览器跨域前的试探。假装成本站页面的脚本认不出来，不在里面。保留 180 天。')
  if (!list.length) return [note('还没有外站借用的记录。'), about]
  const total = (rows) => rows.reduce((n, r) => n + r.hits, 0)
  const byDay = eachDay([...new Set(list.map((r) => r.day))].toSorted()).map((day) => {
    const a = total(list.filter((r) => r.day === day))
    return { day, a, tip: `${a} 次` }
  })
  const source = (r) => r.source || `没有来源${r.network ? `（${r.network}）` : ''}`
  const sources = [...Map.groupBy(list, source)].map(([name, rows]) => [name, total(rows), new Set(rows.map((r) => r.day)).size, [...new Set(rows.map((r) => r.client))].join('、'), time(Math.max(...rows.map((r) => r.last)))]).toSorted((a, b) => b[1] - a[1])
  return [
    tiles([
      ['今天被拒绝', byDay.at(-1).a],
      ['近 7 天', byDay.slice(-7).reduce((n, d) => n + d.a, 0)],
      ['来源数', sources.length],
    ]),
    card('每天被拒绝的次数', chart(byDay, '每天被拒绝的外站请求')),
    card('按来源', table(['来源', '次数', '出现天数', '工具', '最近一次'], sources)),
    card('明细', table(['日期', '来源', '接口', '原因', '工具', '次数', '最近一次'], list.map((r) => [r.day, source(r), r.api, REASON[r.reason] ?? r.reason, r.client, r.hits, time(r.last)]))),
    about,
  ]
}

/** 免费版每天的额度，按整个 Cloudflare 账户算，UTC 零点（北京时间 8:00）重置 */
const LIMITS = [
  ['workers', 'Worker 请求', 100_000],
  ['objects', '存储对象请求', 100_000],
  ['rowsRead', '存储读取行数', 5_000_000],
  ['rowsWritten', '存储写入行数', 100_000],
]
const OURS = { arkrecord: '正式站', 'arkrecord-next': '测试站' }

function quota(q) {
  if (!q) return []
  const percent = (n, limit) => `${((n / limit) * 100).toFixed(1)}%`
  const rows = LIMITS.map(([key, label, limit]) => {
    const used = q[key].total ?? 0
    const line = el('p', { className: used / limit > 0.7 ? 'error' : '', textContent: `${label}：${used.toLocaleString()} / ${limit.toLocaleString()}（${percent(used, limit)}）${used / limit > 0.7 ? '，快用完了' : ''}` })
    return line
  })
  const names = [...new Set([...Object.keys(OURS), ...Object.keys(q.workers.by).toSorted((a, b) => q.workers.by[b] - q.workers.by[a])])]
  const cell = (part, name) => `${(part.by[name] ?? 0).toLocaleString()}`
  return [
    card(
      '今天的免费额度：整个账户共用',
      ...rows,
      table(['Worker', 'Worker 请求', '占账户额度', '存储对象请求'], names.map((n) => [OURS[n] ? `${OURS[n]}（${n}）` : n === '__unknown__' ? '（Cloudflare 没有标明）' : n, cell(q.workers, n), percent(q.workers.by[n] ?? 0, LIMITS[0][2]), cell(q.objects, n)])),
      note('Cloudflare 的免费额度按账户算，不按网站算：你其他 Worker 用掉的也从里面扣，任何一个用完，本站也会受影响。每天北京时间 8:00 重置。数字是抽样估算的，有几分钟延迟；超过 70% 变红。'),
    ),
  ]
}

function cloudflare(r) {
  const days = r.days ?? []
  const used = r.activeByDay ?? {}
  const logins = days.map((d) => ({ day: d.day, a: d.login, tip: `${d.login} 次` }))
  const synced = days.map((d) => ({ day: d.day, a: used[d.day] ?? 0, tip: `${used[d.day] ?? '没有数据'} 个存档，请求 ${d.cloud} 次` }))
  return [
    ...(r.error ? [note(r.error)] : []),
    ...quota(r.quota),
    tiles([
      ['云同步存档（全部）', r.vaults ?? '…'],
      ['近 28 天同步过', r.vaults28 ?? '…'],
      ['近 7 天同步过', r.vaults7 ?? '…'],
      ['今天同步过', used[days.at(-1)?.day] ?? '…'],
      ['今天登录次数', days.at(-1)?.login ?? '…'],
    ]),
    ...(days.length
      ? [
          card('每天同步过的存档数（同一个存档一天算一次）', chart(synced, '每天同步过的存档数')),
          card('每天登录次数（鹰角登录转发）', chart(logins, '每天的登录转发次数')),
          card('每天', table(['日期', '同步过的存档', '云同步请求', '登录', '鹰角转发', '统计上报', '反馈'], days.toReversed().map((d) => [d.day, used[d.day] ?? '—', d.cloud, d.login, d.hg, d.ping, d.feedback]))),
        ]
      : []),
    note('除了免费额度，其余只看正式站，和右上角选哪个站无关。“同步过”已经按存档去重，一天同步几次都只算一个。存档按游戏账号算，方舟和终末地都开通的人占两个，所以实际人数在存档数的一半到全部之间。“请求”和“登录”是次数，不是人数，由 Cloudflare 抽样估算，次数少的日子不准。Cloudflare 只能查最近 28 天，查过的会存在这台电脑上，以后能看到更早的。'),
  ]
}

// ───────────── 加载：登录后几页一起在后台加载，之后自动刷新，有变化才更新画面 ─────────────

const VIEWS = { stats, sync, feedback, cloudflare, outside }
/** 同步页的数据就在统计接口里，不单独请求 */
const SOURCE = { sync: 'stats' }
const sourceOf = (name) => SOURCE[name] ?? name
const REFRESH_MS = 30_000
/** 每一页的数据、错误、是否正在读、上次更新时间 */
let pages = {}
/** 换网站、退出登录后加一：之前发出的请求回来时丢掉 */
let round = 0

function reset() {
  round++
  pages = { stats: {}, churn: {}, feedback: {}, cloudflare: {}, outside: {} }
  cards.clear()
  $('content').replaceChildren()
  $('message').textContent = ''
}

function start() {
  render()
  for (const name of Object.keys(pages)) void load(name)
}

async function load(view) {
  const name = sourceOf(view)
  const page = pages[name]
  if (page.loading) return
  const mine = round
  page.loading = true
  showStatus()
  try {
    // 流量的数据由 onCloudflare 一批批送来
    if (name === 'cloudflare') await admin.cloudflare()
    else if (name === 'churn') {
      const query = JSON.stringify(standard)
      const data = await call('GET', `churn?length=${standard.length}&missed=${standard.missed}${standard.end ? `&end=${standard.end}` : ''}`)
      if (mine === round) renderChurn(data)
      // 读的过程中又改了口径：再读一次
      if (query !== JSON.stringify(standard)) setTimeout(() => void load('churn'))
    }
    else if (name === 'stats' && page.data) {
      // 过完的日子不会再变：以后只取昨天和今天的，合并进已有的
      const since = new Date(Date.now() + 8 * 3_600_000 - 86_400_000).toISOString().slice(0, 10)
      const recent = await call('GET', `stats?since=${since}`)
      update(name, mine, { ...page.data, ...recent })
    } else update(name, mine, await call('GET', name))
    page.error = ''
  } catch (error) {
    page.error = error.message
  }
  page.loading = false
  page.at = Date.now()
  if (mine === round) showStatus()
}

function update(name, mine, data) {
  if (mine !== round) return
  const version = JSON.stringify(data)
  if (version === pages[name].version) return
  Object.assign(pages[name], { data, version })
  if (name === sourceOf(tab)) render()
}

admin.onCloudflare((part) => {
  if (!expiresAt) return
  const { done: _, ...rest } = part
  update('cloudflare', round, { ...pages.cloudflare.data, error: undefined, ...rest })
})

function render() {
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', String(b.dataset.tab === tab))
  const { data } = pages[sourceOf(tab)]
  // 重画时保留表格滚动到的位置
  const scroll = [...document.querySelectorAll('.scroll')].map((n) => n.scrollTop)
  const nodes = data ? VIEWS[tab](data) : []
  const old = [...$('content').children]
  // 反馈页的卡片会重复使用：没有变化就不碰，免得打断输入
  if (nodes.length !== old.length || nodes.some((n, i) => n !== old[i])) $('content').replaceChildren(...nodes)
  document.querySelectorAll('.scroll').forEach((n, i) => (n.scrollTop = $('content').dataset.tab === tab ? (scroll[i] ?? 0) : 0))
  $('content').dataset.tab = tab
  showStatus()
}

function showStatus() {
  const page = pages[sourceOf(tab)]
  $('message').textContent = page.error || (page.loading ? (page.data ? '正在更新…' : '正在读取…') : page.at ? `${new Date(page.at).toLocaleTimeString('zh-CN', { hour12: false })} 更新，每 ${REFRESH_MS / 1000} 秒自动刷新` : '')
  $('message').className = page.error ? 'error' : 'muted'
}

setInterval(() => {
  // 只刷新正在看的那一页；窗口最小化时不刷新
  if (expiresAt && document.visibilityState === 'visible') void load(tab)
}, REFRESH_MS)

$('login').addEventListener('click', async () => {
  if (await guarded($('login'), login)) await refreshState()
})
void showKeys()
$('enroll').addEventListener('click', () => void guarded($('enroll'), enroll))
$('logout').addEventListener('click', async () => {
  await admin.logout(site())
  await refreshState()
})
$('site').addEventListener('change', () => void refreshState())
$('refresh').addEventListener('click', () => void load(tab))
for (const b of document.querySelectorAll('[data-tab]')) {
  b.addEventListener('click', () => {
    tab = b.dataset.tab
    render()
    void load(tab)
    if (tab === 'sync') void load('churn')
  })
}
await refreshState()
