/**
 * 端到端检查：npm run smoke。用虚拟的安全密钥，在本机跑 Worker（wrangler dev），走一遍登记、登录、看统计、回复反馈、退出。
 * 不连接线上网站，不碰真的安全密钥；会向鹰角的授权接口发一次无效的假 token，用来产生同步统计。需要先在仓库根目录 npm ci。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { openWindow, output, SITES } from './main.mjs'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PORT = 8799
const BASE = `http://127.0.0.1:${PORT}`
const dir = mkdtempSync(path.join(tmpdir(), 'arkrecord-admin-'))
app.setPath('userData', path.join(dir, 'profile'))
SITES.production = BASE
/** 不写系统剪贴板：以前写过，把用户刚复制的登记内容顶掉了 */
let copied = ''
output.copy = (text) => (copied = text)

let server
const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? '通过' : '失败'}  ${name}${ok ? '' : `  ${detail}`}`)
}
async function until(name, test, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 150))) {
    const value = await test().catch(() => null)
    if (value) return value
  }
  throw new Error(`等不到：${name}`)
}

async function run() {
  await app.whenReady()
  const window = await openWindow({ show: false })
  const js = (code) => window.webContents.executeJavaScript(code, true)
  const dbg = window.webContents.debugger
  dbg.attach('1.3')
  await dbg.sendCommand('WebAuthn.enable')
  const key = { protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
  const { authenticatorId } = await dbg.sendCommand('WebAuthn.addVirtualAuthenticator', { options: key })

  await js("document.getElementById('enroll').click()")
  const passkeys = await until('登记', async () => copied)
  check('登记出一把公钥', JSON.parse(passkeys)[0].publicKey.length > 80)

  writeFileSync(
    path.join(dir, 'wrangler.json'),
    JSON.stringify({
      name: 'arkrecord-admin-smoke',
      main: path.join(REPO, 'worker/index.ts'),
      compatibility_date: '2026-10-01',
      durable_objects: { bindings: [['STATS', 'UsageStats'], ['FEEDBACK', 'FeedbackStore'], ['CLOUD', 'CloudVault']].map(([name, class_name]) => ({ name, class_name })) },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['UsageStats', 'FeedbackStore', 'CloudVault'] }],
      vars: { ADMIN_PASSKEYS: passkeys },
    }),
  )
  const wrangler = path.join(REPO, 'node_modules/wrangler/bin/wrangler.js')
  server = spawn('node', [wrangler, 'dev', '-c', path.join(dir, 'wrangler.json'), '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', path.join(dir, 'state')], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } })
  let log = ''
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (log += d))
  await until('Worker 启动', async () => (await fetch(`${BASE}/api/health`)).ok, 60_000).catch((e) => {
    throw new Error(`${e.message}\n${log.slice(-1500)}`)
  })

  // 外站借用：被拒绝，20 秒后写进单独的记录，最后再看
  for (let i = 0; i < 3; i++) await fetch(`${BASE}/api/hg/as/user/oauth2/v2/grant`, { method: 'OPTIONS', headers: { origin: 'https://other.example' } })
  const own = { 'content-type': 'application/json', 'x-arkrecord-client': '1', origin: BASE }
  await fetch(`${BASE}/api/stats/ping`, { method: 'POST', headers: own, body: JSON.stringify({ first: true, newMonth: true, games: ['arknights'], newGames: ['arknights'] }) })
  const text = '合成的反馈 <img src=x onerror=alert(1)>'
  const mine = await (await fetch(`${BASE}/api/feedback`, { method: 'POST', headers: own, body: JSON.stringify({ category: 'bug', message: text }) })).json()

  await js("document.getElementById('login').click()")
  await until('登录', () => js("!document.getElementById('unlocked').hidden && document.querySelectorAll('.tiles .card').length > 0")).catch(async (e) => {
    throw new Error(`${e.message} ${await js("document.getElementById('login-error').textContent")}`)
  })
  check('登录后看到统计', (await js("document.querySelector('.tiles b').textContent")) === '1')
  check('显示剩余时间', /30 分钟/.test(await js("document.getElementById('timer').textContent")))
  check('界面拿不到会话令牌', !(await js("window.admin.state('production').then(JSON.stringify)")).includes('token'))

  await js("document.querySelector('[data-tab=sync]').click()")
  const synced = await fetch(`${BASE}/api/hg/as/user/oauth2/v2/grant`, { method: 'POST', headers: own, body: JSON.stringify({ body: { token: 'x' } }) }).then((r) => r.status, () => 0)
  if (synced) {
    // 上游拒绝假 token 也会记一次结果，同步页就有内容了
    await js("document.getElementById('refresh').click()")
    check('同步页能打开，流失能换口径', await until('同步页', () => js("/还没有完整的一期/.test(document.getElementById('content').textContent)")))
    await js("{ const s = document.querySelector('#content select'); s.value = '7'; s.dispatchEvent(new Event('change')) }")
    await until('重新计算', async () => /\d 更新/.test(await js("document.getElementById('message').textContent")))
    check('换口径后没有报错', !(await js("document.getElementById('message').className")).includes('error'))
  }
  await js("document.querySelector('[data-tab=feedback]').click()")
  await until('反馈列表', () => js("document.querySelectorAll('article').length === 1"))
  check('反馈按纯文本显示', (await js("document.querySelector('article .body').textContent")) === text && (await js("document.querySelectorAll('#content img').length")) === 0)
  await js("{ const t = document.querySelector('article textarea'); t.value = '修好了'; t.dispatchEvent(new Event('input')); document.querySelector('article button').click() }")
  await until('保存回复', () => js("document.querySelector('article [role=status]').textContent === '已保存'"))
  const reply = await (await fetch(`${BASE}/api/feedback/${mine.id}`, { headers: { ...own, 'x-feedback-token': mine.token } })).json()
  check('提交者看到回复', reply.status === 'replied' && reply.reply === '修好了', JSON.stringify(reply))
  // 正在写回复时来了新反馈：自动出现，写到一半的内容还在
  await js("{ const t = document.querySelector('article textarea'); t.value = '写到一半'; t.dispatchEvent(new Event('input')) }")
  await fetch(`${BASE}/api/feedback`, { method: 'POST', headers: own, body: JSON.stringify({ category: 'other', message: '第二条合成反馈' }) })
  await js("document.getElementById('refresh').click()")
  await until('新反馈出现', () => js("document.querySelectorAll('article').length === 2"))
  check('刷新不覆盖写到一半的回复', (await js("[...document.querySelectorAll('article textarea')].map((t) => t.value).join()")) === ',写到一半')
  await js("document.querySelector('[data-tab=stats]').click()")
  check('切换页面立刻显示已有数据', (await js("document.querySelectorAll('.tiles .card').length")) > 0)
  await js("document.querySelector('[data-tab=outside]').click()")
  const foreign = await until('外站借用记录', async () => {
    await js("document.getElementById('refresh').click()")
    return js("/other\\.example/.test(document.getElementById('content').textContent)")
  }, 40_000)
  check('外站借用单独记录，不进统计', foreign && (await js("document.querySelector('.tiles b').textContent")) === '3')
  if (process.env.SMOKE_SHOTS) {
    // 等画面重画，不然会截到旧的
    const shot = async (name) => (await new Promise((r) => setTimeout(r, 800)), writeFileSync(path.join(process.env.SMOKE_SHOTS, `${name}.png`), (await window.webContents.capturePage()).toPNG()))
    await shot('outside')
    await js("document.querySelector('[data-tab=cloudflare]').click()")
    await until('额度', () => js("/今天的免费额度/.test(document.getElementById('content').textContent)"), 30_000)
    await shot('quota')
  }
  check('没登录读不到', (await fetch(`${BASE}/api/admin/feedback`)).status === 401)
  check('界面不能直接访问网络', await js(`fetch('${BASE}/api/health').then(() => false, () => true)`))

  await js("document.getElementById('logout').click()")
  await until('退出', () => js("!document.getElementById('locked').hidden"))
  check('退出后回到登录页', (await js("window.admin.call('production', 'GET', 'stats')")).status === 401)
  await js("document.getElementById('login').click()")
  check('可以再次登录', await until('再次登录', () => js("!document.getElementById('unlocked').hidden")))

  // 换一把没有登记的密钥
  await js("document.getElementById('logout').click()")
  await until('退出', () => js("!document.getElementById('locked').hidden"))
  await dbg.sendCommand('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
  await dbg.sendCommand('WebAuthn.addVirtualAuthenticator', { options: key })
  await js("document.getElementById('enroll').click()")
  await until('登记第二把', async () => copied !== passkeys)
  await js("document.getElementById('login').click()")
  const error = await until('报错', () => js("document.getElementById('login-error').textContent"))
  check('没有登记到网站的密钥登录不了，提示重新填登记内容', error.includes('不是它的登记内容'), error)
  copied = ''
  await js("[...document.querySelectorAll('#keys button')].at(-1).click()")
  check('可以重新复制登记内容', JSON.parse(await until('复制', async () => copied))[0].publicKey.length > 80)
}

setTimeout(() => finish(new Error('超过 2 分钟没有完成')), 120_000).unref()
function finish(error) {
  if (error) console.error(`失败  ${error.message}`)
  server?.kill()
  app.exit(error || results.includes(false) ? 1 : 0)
}
run().then(() => finish(), finish)
