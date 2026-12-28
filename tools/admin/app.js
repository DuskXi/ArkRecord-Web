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
  const start = await admin.challenge(site())
  if (start.status !== 200) throw new Error(LOGIN_ERRORS[start.status] ?? `HTTP ${start.status}`)
  const credential = await navigator.credentials.get({
    publicKey: {
      challenge: fromB64(start.data.challenge),
      rpId: RP_ID,
      userVerification: 'required',
      timeout: 110_000,
      allowCredentials: keys.map((id) => ({ type: 'public-key', id: fromB64(id), transports: ['usb', 'nfc'] })),
    },
  })
  const r = credential.response
  const res = await admin.login(site(), {
    id: credential.id,
    clientDataJSON: toB64(r.clientDataJSON),
    authenticatorData: toB64(r.authenticatorData),
    signature: toB64(r.signature),
  })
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
  const text = JSON.stringify([entry])
  await admin.enrolled(entry.id, text)
  $('passkey').value = text
  $('enrolled').hidden = false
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
  if (expiresAt) await show()
  else $('content').replaceChildren()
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
    await refreshState()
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
  const step = W / Math.max(rows.length, 1)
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
  if (rows.length) {
    add('text', { x: 0, y: H - 3 }, rows[0].day)
    add('text', { x: W, y: H - 3, 'text-anchor': 'end' }, rows.at(-1).day)
  }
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

async function stats() {
  const scopes = await call('GET', 'stats')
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

const CATEGORY = { bug: '问题 / 报错', data: '数据不对', suggestion: '建议', other: '其他' }
const STATUS = { new: '未处理', read: '已查看', replied: '已回复', closed: '已关闭' }
const GAME = { arknights: '明日方舟', endfield: '终末地' }

function feedbackCard(f) {
  const status = el('select', { ariaLabel: '状态' }, ...Object.entries(STATUS).map(([value, label]) => el('option', { value, textContent: label, selected: value === f.status })))
  const reply = el('textarea', { rows: 3, maxLength: 2000, value: f.reply ?? '', placeholder: '回复（提交的人在反馈页能看到）', ariaLabel: '回复' })
  const result = el('span', { className: 'muted', role: 'status' })
  const save = el('button', { textContent: '保存' })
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
  return el(
    'article',
    { className: 'card' },
    el('div', { className: 'row' }, el('b', { textContent: f.id }), ...tags.map((t) => el('span', { className: 'tag', textContent: t })), el('span', { className: 'muted', textContent: time(f.created_at) })),
    el('p', { className: 'body', textContent: f.message }),
    f.contact ? el('p', { className: 'body', textContent: `联系方式：${f.contact}` }) : null,
    reply,
    el('div', { className: 'row' }, status, save, result),
  )
}

async function feedback() {
  const list = await call('GET', 'feedback')
  return list.length ? list.map(feedbackCard) : [note('还没有反馈。')]
}

async function cloudflare() {
  const r = await admin.cloudflare()
  if (r.error) return [note(r.error)]
  const rows = (key) => r.days.map((d) => ({ day: d.day, a: d[key], tip: `${d[key]} 次` }))
  return [
    tiles([['云同步存档', r.vaults]]),
    card('登录（鹰角登录转发）', chart(rows('login'), '每天的登录转发次数')),
    card('云同步请求', chart(rows('cloud'), '每天的云同步请求次数')),
    card('每天', table(['日期', '登录', '鹰角转发', '云同步', '统计上报', '反馈'], r.days.toReversed().map((d) => [d.day, d.login, d.hg, d.cloud, d.ping, d.feedback]))),
    note('只看正式站。云同步存档按游戏账号算，一个人可能有两个。请求数由 Cloudflare 抽样估算，次数少的日子不准；免费版只能查最近 28 天。'),
  ]
}

const VIEWS = { stats, feedback, cloudflare }

async function show() {
  const mine = tab
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', String(b.dataset.tab === tab))
  $('message').textContent = '正在读取…'
  $('content').replaceChildren()
  try {
    const nodes = await VIEWS[mine]()
    if (mine !== tab || !expiresAt) return
    $('content').replaceChildren(...nodes)
    $('message').textContent = ''
  } catch (error) {
    if (mine === tab) $('message').textContent = error.message
  }
}

$('login').addEventListener('click', async () => {
  if (await guarded($('login'), login)) await refreshState()
})
$('enroll').addEventListener('click', () => void guarded($('enroll'), enroll))
$('logout').addEventListener('click', async () => {
  await admin.logout(site())
  await refreshState()
})
$('site').addEventListener('change', () => void refreshState())
$('refresh').addEventListener('click', () => void show())
for (const b of document.querySelectorAll('[data-tab]')) {
  b.addEventListener('click', () => {
    tab = b.dataset.tab
    void show()
  })
}
await refreshState()
