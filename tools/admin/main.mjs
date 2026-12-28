/**
 * 作者专用的管理工具（主进程）。服务端见 worker/admin.ts，用法见 README.md。
 *
 * - 界面的来源是 ADMIN_ORIGIN：这个域名没有解析，由这里拦截并返回本地文件。安全密钥的签名绑定这个来源，别的网页拿不到能用的签名。
 * - 会话令牌只在主进程的内存里，界面拿不到；到期、退出登录、关闭程序后清除。写进文件的只有登记过的密钥编号、流量页每天的请求次数，都不是秘密。
 * - 界面不能访问网络，只能通过下面几个 IPC 让主进程请求固定的接口。
 */
import { readFile } from 'node:fs/promises'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, clipboard, ipcMain, net, session } from 'electron'
import { cloudflareReport } from './cloudflare.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
export const ADMIN_ORIGIN = 'https://arkrecord-admin.kaltsit.dev'
/** 允许连接的网站 */
export const SITES = { production: 'https://ark.kaltsit.dev', preview: 'https://ark-next.kaltsit.dev' }
const PAGES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] }
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

/** 网站 → { token, expiresAt } */
const sessions = new Map()

async function request(site, method, route, body, token) {
  if (!Object.hasOwn(SITES, site)) throw new Error('未知的网站')
  // Electron 的 net.fetch 走系统代理，Node 自带的 fetch 不走
  const res = await net.fetch(`${SITES[site]}/api/admin/${route}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  })
  const type = res.headers.get('content-type') ?? ''
  // 旧版网站没有这个接口，会返回网页
  if (res.status !== 204 && !type.startsWith('application/json')) return { status: 404 }
  return { status: res.status, data: res.status === 204 ? null : await res.json() }
}

function current(site) {
  const s = sessions.get(site)
  if (s && s.expiresAt > Date.now()) return s
  sessions.delete(site)
  return null
}

const keyFile = () => path.join(app.getPath('userData'), 'passkeys.json')
function knownKeys() {
  try {
    const list = JSON.parse(readFileSync(keyFile(), 'utf8'))
    return Array.isArray(list) ? list.filter((id) => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** 正在进行的流量查询：重复点刷新时不再发一遍 */
let reporting = null

const handlers = {
  state: (site) => ({ expiresAt: current(site)?.expiresAt ?? null, keys: knownKeys() }),
  challenge: (site) => request(site, 'POST', 'challenge', {}),
  async login(site, assertion) {
    const res = await request(site, 'POST', 'login', assertion)
    if (res.status !== 200) return { status: res.status }
    sessions.set(site, res.data)
    return { status: 200, expiresAt: res.data.expiresAt }
  },
  async call(site, method, route, body) {
    if (!['GET stats', 'GET feedback', 'POST feedback'].includes(`${method} ${route}`)) throw new Error('不允许的接口')
    const s = current(site)
    if (!s) return { status: 401 }
    const res = await request(site, method, route, body, s.token)
    if (res.status === 401) sessions.delete(site)
    return res
  },
  async logout(site) {
    const s = current(site)
    sessions.delete(site)
    if (s) await request(site, 'POST', 'logout', {}, s.token).catch(() => {})
  },
  /** 结果分批用 cloudflare 事件发给界面 */
  cloudflare() {
    const page = this
    reporting ??= cloudflareReport(ROOT, path.join(app.getPath('userData'), 'cloudflare-days.json'), (part) => {
      if (!page.isDestroyed()) page.send('cloudflare', part)
    }).finally(() => (reporting = null))
    return reporting
  },
  /** 记住登记过的密钥编号，登录时直接指定它；把登记内容放进剪贴板 */
  enrolled(id, text) {
    mkdirSync(path.dirname(keyFile()), { recursive: true })
    writeFileSync(keyFile(), JSON.stringify([...new Set([...knownKeys(), String(id)])]))
    clipboard.writeText(String(text))
  },
}

for (const [name, handler] of Object.entries(handlers)) {
  ipcMain.handle(name, async (event, ...args) => {
    if (event.senderFrame?.origin !== ADMIN_ORIGIN || event.senderFrame.parent) throw new Error('来源不对')
    return handler.apply(event.sender, args)
  })
}

export async function openWindow(options = {}) {
  // 没有 persist: 前缀：不在硬盘上留任何浏览数据
  const ses = session.fromPartition('admin')
  if (!ses.protocol.isProtocolHandled('https')) {
    ses.protocol.handle('https', async (req) => {
      const url = new URL(req.url)
      const page = url.origin === ADMIN_ORIGIN && Object.hasOwn(PAGES, url.pathname) ? PAGES[url.pathname] : null
      if (!page) return new Response(null, { status: 404 })
      return new Response(await readFile(path.join(ROOT, page[0])), { headers: { 'content-type': `${page[1]}; charset=utf-8`, 'content-security-policy': CSP } })
    })
    ses.setPermissionRequestHandler((_w, _p, done) => done(false))
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 860,
    title: 'ArkRecord 管理',
    autoHideMenuBar: true,
    webPreferences: { session: ses, preload: path.join(ROOT, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    ...options,
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (e) => e.preventDefault())
  await window.loadURL(`${ADMIN_ORIGIN}/`)
  return window
}

if (!process.argv.some((a) => a.endsWith('smoke.mjs'))) {
  if (!app.requestSingleInstanceLock()) app.quit()
  else {
    app.on('window-all-closed', async () => {
      // 关闭程序就退出登录，不等到期
      await Promise.race([Promise.all(Object.keys(SITES).map((s) => handlers.logout(s))), new Promise((r) => setTimeout(r, 3000))])
      app.quit()
    })
    // 不能在这里 await：入口模块加载完之后 Electron 才会触发 ready，等它会卡死
    void app.whenReady().then(() => openWindow())
  }
}
