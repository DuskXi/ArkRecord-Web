# ArkRecord 桌面版

开发计划见 [../docs/desktop/plan.md](../docs/desktop/plan.md)。这里记录各部分之间的接口约定。

```
desktop/
  electron/   Electron 主进程、preload、开发启动脚本
  backend/    Python 后端（uv 管理）
```

## 常用命令（仓库根目录）

| 命令 | 做什么 |
|---|---|
| `npm run desktop:dev` | 编译主进程和 preload → 启动 Vite（desktop 模式）→ 启动 Electron → 主进程拉起后端并 ping。页面代码热更新；改了 `desktop/electron` 要重新运行 |
| `npm run desktop:smoke` | 冒烟测试：检查 `window.arkrecord`、页面里没有 Node、ping、白名单以外的方法被拒绝、`hg.request` 拒绝白名单以外的路径、应用内登录窗口（用本机的假登录页），不发出真实请求，跑完自动退出，退出码 0 表示通过。加 `-- --shots <目录>` 会把主窗口、登录弹窗、登录窗口截图存到这个目录。每次用一个新的临时数据目录（第一次打开的状态，跑完删掉），不碰开发版的数据，开发版开着也能跑 |
| `npm run desktop:build` | 游戏数据 + `vite build --mode desktop`（输出到 `desktop/electron/dist/renderer`）+ 编译主进程 |
| `npm run desktop:start` | 运行构建好的版本（页面从 `app://arkrecord/` 加载） |

- 需要 Node 22.12 以上、uv。Electron 版本写死在 `package.json`（目前 44.9.0）。
- 第一次 `npm install` 之后如果没有 Electron 本体，运行 `node node_modules/electron/install.js`。网页版的 CI 和部署设置了 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，不下载。
- desktop 模式不加载 `cloudflare()` 和给搜索引擎的文件。
- **只有桌面版才有的代码**（米哈游的数据层 `src/lib/mhy/`、页面 `src/pages/mhy/`、`src/components/mhy/`）只能从 `src/platform/desktop.ts` 引用：桌面构建把 `@/platform` 解析成它，网页构建用 `src/platform/index.ts`（空的）。网页构建和网页版开发服务器里只要有模块引用到这些文件就直接报错（`vite.config.ts` 的 `webWithoutDesktopCode`），所以网页版的产物里不会有米哈游的代码。
- **侧边栏是两层切换**：最上面是厂商（总览 / 鹰角 / 米哈游，`VendorSwitcher`），下面是这个厂商的游戏（`GameSwitcher`），再往下是这个游戏的账号和导航。米哈游这一层（`EXTRA_VENDORS`：游戏列表和侧边栏组件 `MhySidebar`）和它的页面（`EXTRA_ROUTES`）都由 `src/platform/desktop.ts` 提供；当前在哪个厂商、哪个游戏由页面路径决定（`src/platform/active.ts`）。切到米哈游进上次看的米哈游游戏（没有就进第一个），切回鹰角回到总览、还是上次的鹰角游戏（`app.game`）。网页版没有其他厂商，不显示厂商切换。米哈游页面用默认主题，不沿用上次鹰角游戏的。
- **总览**（厂商切换最前面，路由 `/home`）：四款游戏的合计、每款游戏一张卡片（总抽数、最高星和出货率、角色池平均出货抽数、每个账号的垫抽、米哈游的大小保底、运气）、四款游戏混在一起的最近出货、最近 12 个月每月抽数。页面在 `src/components/desktop/DashboardPage.vue`、`DashboardGameCard.vue`，统计在 `src/lib/desktop/summary.ts`（不含演示账号）。米哈游的运气按官方数字推算，标“推算，非官方”。
- 构建时常量 `__DESKTOP__`：桌面构建为 true。运行时判断是不是在桌面版里用 `isDesktop()`。
- 桌面版没有 Worker：鹰角的请求经 `src/lib/transport.ts` 的 `postHg` 交给后端的 `hg.request`，由本机直连鹰角；云同步（`cloud.ts`）、新卡池的 UP 名单和站内反馈（`site.ts`）由主进程转发到网站，其余 `/api/*` 不转发。
- 开发时主进程每次启动会清掉 HTTP 缓存：Vite 给依赖的地址带版本号并让浏览器长期缓存，上次运行留下的缓存会让依赖版本对不上（504，页面空白）。
- `npm run desktop:dev -- --fake-hg`：应用内登录用本机的假登录页（`desktop/electron/fake-hg.mjs`），不连接鹰角。假登录页的地址只在没打包时读取，`fake-hg.mjs` 不编译进 `dist`。

## Python 后端

```sh
cd desktop/backend
uv sync              # 安装依赖（Python 3.12 以上，uv 会自动选）
uv run pytest        # 测试
uv run ruff check .  # Lint
uv run ruff format . # 格式化
```

主进程在仓库根目录用这条命令启动后端（开发时）：

```sh
uv run --project desktop/backend python -m arkrecord_backend
```

手动测试时输入一行 `{"jsonrpc":"2.0","id":1,"method":"ping"}`，应该回一行 pong；输入结束（Ctrl+D，Windows 上 Ctrl+Z 回车）后退出。行首的 BOM 会被忽略（Windows PowerShell 5.1 用管道传入时会加）。

打包后怎么带上 Python，在 M4 里定。

## 主进程和后端之间的协议

- stdin / stdout，一行一个 [JSON-RPC 2.0](https://www.jsonrpc.org/specification) 消息，UTF-8，以 `\n` 分隔（后端也接受 `\r\n` 和行首的 BOM）。
- stdout 只输出协议消息；日志写到 stderr，已经脱敏（`redact.py`），主进程可以原样写进日志文件。
- 不支持批量请求。通知（没有 `id`）不回复。
- stdin 关闭时后端退出，退出码 0。
- 请求交给线程池并发处理（最多 4 个），耗时的网络请求不会挡住 ping；回复顺序可能和请求不同，按 `id` 对应。stdin 关闭后，等已收到的请求处理完再退出。

### 方法

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `ping` | 无 | `{"pong": true, "protocol": 1, "backend": "0.1.0", "python": "3.12.x"}` | 启动后先调用一次，确认后端可用、协议版本一致 |
| `hg.request` | `{upstream, path, envelope}` | `{status, headers, body}` | 执行鹰角请求信封，代替网页版的 Worker 转发（见下） |
| `mhy.locate` | `{game}` | `{logs, searched, dataDirs}` | 读游戏日志找游戏数据目录（不读缓存、不发请求） |
| `mhy.cacheStamp` | `{game, dataDir?}` | `{mtime}` | 最新的 `data_2` 修改时间，“等待读取”时轮询 |
| `mhy.readCache` | `{game, dataDir?}` | `{handle, game, gameBiz, region, uid, source}` | 从缓存里找抽卡链接、校验，返回句柄 |
| `mhy.useLink` | `{url}` | 同上 | 校验用户粘贴的抽卡链接，返回句柄 |
| `mhy.fetchPage` | `{handle, gachaType, endId?, size?}` | `{list, region, regionTimeZone}` | 拉一页记录（从新到旧，`size` 最大 20） |
| `mhy.forget` | `{handle}` | `{ok}` | 丢掉这个链接 |

### `hg.request`

- `upstream`、`path`：和网页版请求 `/api/hg/{upstream}{path}` 相同，必须在 [`shared/upstreams/hg.json`](../shared/upstreams/hg.json) 的白名单里（路径精确匹配）。
- `envelope`：字符串，和网页版发给 Worker 的请求体完全相同（`{query?, body?, roleToken?, akCookie?}`，见 `worker/proxy.ts` 的 `ProxyEnvelope`），校验规则和大小上限也相同。
- 结果：`status` 是上游的状态码；`headers` 只有 `content-type`、`x-ak-user-center`（明日方舟登录下发的 Cookie）、`x-arkrecord-proxy`（转发层自己的错误，和 Worker 相同：`route_not_allowed`、`bad_request`、`body_too_large`、`upstream_unreachable`）；`body` 是响应内容（字符串）。前端用 `new Response(body, { status, headers })` 还原，`src/lib/hg/client.ts` 的解析不用改。
- 不跟随重定向，20 秒超时。请求头带 `user-agent: ArkRecord-Desktop/<版本>`，如实标明是桌面版。
- 日志只记上游名、路径、状态码和耗时，不记查询参数、请求体和响应内容。
- 参数格式不对（不是这三个字符串）时返回 JSON-RPC 错误 -32602；其余情况都按上表返回结果，和网页版的处理路径一致。

### 米哈游（`mhy.*`）

- `game` 是 `genshin` 或 `starrail`；`dataDir` 是用户手动选的目录（游戏安装目录、游戏数据目录或 `webCaches` 都行），不传就读日志自动找（只在 Windows 上）。
- 抽卡链接（含 authkey）只留在后端内存里，页面拿到的是随机句柄（最多保留 8 个，后端重启后失效）。
- 请求由本机直连米哈游官方接口，只发 [`shared/upstreams/mhy.json`](../shared/upstreams/mhy.json) 白名单里的抽卡记录接口；每个服务器两次请求至少间隔 0.5 秒（原神、星铁是不同的服务器，可以同时读）；日志不记地址。
- `gachaType`：原神 100、200、301（会同时返回 400）、302、500；星铁 1、2、11、12、21、22（21、22 走联动池接口）。
- 业务错误（-32000）的 `data.kind`：`game_not_found`、`cache_locked`（最新版本的缓存被游戏占用：先关闭游戏再读取；Windows 上已经用允许共享删除的方式打开，游戏独占时仍然读不了）、`no_link`（先在游戏里打开抽卡记录）、`link_expired`、`link_invalid`、`bad_link`、`handle_expired`、`rate_limited`（-110，稍后重试）、`network`、`upstream_error`、`unsupported`。
- 页面：原神 `/genshin`（统计）和 `/genshin/records`（记录），星铁 `/starrail` 和 `/starrail/records`，都是 `src/components/mhy/MhyGamePage.vue`（星铁的界面文字是“跃迁记录”）。统计按 `MHY_POOLS[game]` 的卡池组（星铁的联动跃迁各自一组），抽数都只在本卡池内计算，界面上写明“本卡池内”。最上面都有读取面板；账号（UID）在侧边栏 `MhySidebar` 里切换，和页面共用 `accounts.ts`，选中的记在本机。读取面板：从游戏缓存读取（先 `mhy.locate`，找不到时用 `app.pickDirectory` 手动选，选过的目录记在本机）、等待读取（每 3 秒查 `mhy.cacheStamp`，变了就读，最多 10 分钟）、粘贴链接（输入框不回显、不保存，提交后马上清空）、同步进度、出错时按 `kind` 给出下一步、中途出错时显示已经保存的部分。读取的状态按游戏分开放在 `reader.ts`（不放在面板里：切换原神 / 星铁时面板是复用的），所以两个游戏可以同时读取，切走再切回来能看到进度，等待读取离开页面后也继续；不在那个游戏的页面上时，读完或出错会弹提示。头像用 BWIKI 的图（维护者 2026-10-20 决定，“关于”页声明不拥有图片版权）：`src/components/mhy/icons.ts` 把页面用到的名称攒起来交给 `mhy.icons`（见下）查图片路径，图片走 `/api/img/bwiki/…`，只查带汉字的名称，查不到时显示文字；`CharAvatar` 通过 `provideRecords` 的 host.avatar 取图，鹰角页面不受影响。统计和记录列表只数事实，不写保底规则。
- 图标 `wiki.icons {game, names, ids?}` → `{items: {名称: "<来源>/<路径>"}, complete}`（`arkrecord_backend/wikiicons.py`；`game` 是 genshin、starrail、endfield；`mhy.icons` 是同一个方法，只接受原神、星铁）。值是 `bwiki/images/…` 或 `skland/image/…`，页面用 `/api/img/<值>` 显示：
  - 原神（`wiki.biligame.com/ys`）、星铁（`/sr`）查 BWIKI 上的“文件:<名称>.png”；终末地（`/zmd`）查“文件:<名称>头像.png”，没有时用“文件:<名称>图标.png”，名称去掉空格和下划线也试一次（和 `scripts/sync-gamedata.mjs` 的 `normalizeName` 一致）。用 MediaWiki 接口的 `prop=imageinfo`，一次 50 个标题；路径是图片在 `patchwiki.biligame.com` 上的原图（不要缩略图），不超过 1 MB；
  - 终末地在 BWIKI 查不到时（新角色 BWIKI 收录得慢），按 `ids`（`{名称: 物品 ID}`）用森空岛的头像，和网页版构建脚本一样（`docs/rewrite/data-sources.md`：图片 BWIKI 为主、森空岛为备）。森空岛图片的地址取自 cmyyx/cep 每日抓取的索引（GitHub 上的 `sources.json`，AGPL-3.0）：一天最多拉一次，失败后 1 小时内不再拉、继续用旧的；本机只保存其中 `avatar/<ID>` 的图片路径（`ARKRECORD_DATA_DIR/skland-avatars.json`），只认 `bbs.hycdn.cn/image/` 下两种形式的地址，不保存、不分发这个文件。管理员的 ID 按 `SKLAND_ALIASES` 对应（和脚本一致）。森空岛的头像是 456×564 的半身像，页面从顶部裁成方形；
  - 只查页面给的名称，不拉整个分类；一次调用最多 2 个请求，其余下次再查（`complete` 为 false）；
  - 查到的 30 天内不再查，没有的 1 天后再查；
  - 对 B 站低频（`arkrecord_backend/bili.py`）：接口两次请求至少间隔 8 秒；BWIKI 的图片同时最多下 2 张、两张开始之间至少 0.2 秒；接口或图片任何一边遇到 HTTP 567（B 站反爬）或 429，两边一起退避，15 分钟起每次翻倍、最多 1 天，记在 `ARKRECORD_DATA_DIR/bili-guard.json`（重启后也遵守）；退避期间接口只返回缓存、图片返回 502，都不发请求。2026-10-20 实测：星铁查了 3 次接口、下了几十张图后，原神的接口被 567 拦下；
  - 日志写“查到 x 个、没查到 y 个”，没查到的名称（公开的角色 / 武器名）列出前 30 个；
  - 缓存在 `ARKRECORD_DATA_DIR/wiki-icons/<game>.json`（原来原神、星铁的在 `mhy-icons/`，读得到就沿用）。主进程允许页面调用，超时 120 秒。
  - 桌面版不打包镜像的头像（维护者 2026-10-20：“本地全走转发限速这条路”）：明日方舟头像走 `img.fetch` 的 `prts-avatar`（只用 PRTS；构建脚本用作备份的 GitHub 上的游戏资源是解包数据，桌面版运行时不用），终末地头像按名称用 `wiki.icons` 查 BWIKI，查不到时按物品 ID 用森空岛的（维护者：“不能手动填，总会有新角色”，所以和网页版一样自动后备，不用手动覆盖表）。
- 本机只读检查（不输出参数值、不发请求）：`uv run --project desktop/backend python -m arkrecord_backend.mhy.inspect genshin`。
- 本机真实请求实验：`uv run --project desktop/backend python -m arkrecord_backend.mhy.probe genshin`。不加 `--yes` 只列出会发哪些请求；加 `--yes` 后走和应用相同的代码（校验链接、每个卡池拉到最后一页），只输出页数、条数、字段名和格式检查，不输出 authkey、UID 和记录内容。要先在游戏里打开一次抽卡记录，并经维护者同意（见 docs/desktop/plan.md 的调试规则）。

### 错误

| code | 含义 |
|---|---|
| -32700 | 不是合法 JSON |
| -32600 | 不是合法的 JSON-RPC 请求 |
| -32601 | 没有这个方法 |
| -32602 | 参数不对 |
| -32603 | 后端内部错误（详情只在 stderr 日志里） |
| -32000 | 业务错误，`error.data.kind` 说明类型；`error.message` 可以直接显示给用户，不含凭据 |

## 渲染进程能用的接口

preload 用 `contextBridge.exposeInMainWorld('arkrecord', …)` 暴露（类型见 `src/lib/transport.ts`）：

```ts
interface ArkrecordBridge {
  rpc(method: string, params?: unknown): Promise<unknown>
  readonly platform: 'win32' | 'darwin' | 'linux'
}
```

主进程收到 `arkrecord:rpc` 时：

- 只接受主窗口顶层页面、地址是应用自己的请求，其他的直接拒绝；
- `app.` 开头的方法由主进程自己处理，不转给后端（见下面的“应用内鹰角登录”）；
- 其他方法只放行白名单里的（`desktop/electron/main.ts` 的 `ALLOWED_METHODS`：`ping`、`hg.request`、`stats.status`、`stats.setEnabled`、`stats.report`、`mhy.*`），再交给后端。超时：`ping` 30 秒，`hg.request` 45 秒（后端对上游 20 秒超时，留出余量），`mhy.locate` / `mhy.cacheStamp` 15 秒，`mhy.readCache` 150 秒（最多校验 5 条链接），`mhy.useLink` / `mhy.fetchPage` 45 秒，`mhy.forget` 10 秒，启动时的 ping 120 秒（uv 第一次运行要建虚拟环境）。后端退出后，下一次请求会重新启动它。

### 应用内鹰角登录（`app.hgLogin`）

设计见 [../docs/desktop/plan.md](../docs/desktop/plan.md) 的“应用内鹰角登录窗口”，代码在 `desktop/electron/hg-login.ts`（规则在 `hg-login-rules.ts`）。

| 方法 | 结果 | 说明 |
|---|---|---|
| `app.hgLogin` | `{ token }` | 打开登录窗口，用户登录后返回账号 token（和 `account/info/hg` 的 `data.content` 相同）。用户关窗口：-32000 + `cancelled`；打不开登录页、超时（10 分钟）、多次读不到登录状态：-32000 + `login_failed`。同一时间只有一个登录窗口，再次调用时把它切到前面，拿到同一个结果 |
| `app.hgLoginCheck` | `{ checking }` | 用户点“我已登录”：马上查一次登录状态；没有打开的登录窗口时 `checking` 是 `false` |
| `app.setTitleBar` | `{}` | 参数 `{ color, symbolColor }`（`#rrggbb`）：设置右上角窗口按钮的背景色和图标色，由 `DesktopTitleBar.vue` 按深浅色调用；macOS 上不做什么 |
| `app.pickDirectory` | `{ path }` | 参数 `{ title? }`：打开系统的选择目录窗口（米哈游游戏目录找不到时手动选），取消时 `path` 为 null |

- 每次登录用新的内存分区 `hg-login-<随机>`，结束时清掉它的全部存储、缓存和认证缓存，再销毁窗口；不调用鹰角的退出接口。
- 登录窗口：沙盒、上下文隔离、不开 Node、**没有 preload**、不允许 `<webview>`、安装版关掉开发者工具；标题显示当前域名。权限请求和下载一律拒绝，证书错误不放行（保持默认）。
- 顶层页面只允许 `https://*.hypergryph.com`，子框架另外放行 `*.geetest.com`；其他链接交给系统浏览器，`window.open` 一律拒绝。主进程的全局跳转规则跳过登录窗口。
- 开发版（没打包）里，被拦下的跳转在终端输出一行 `[hg-login] 拦下：顶层页面 / 子框架 / 新窗口 <域名>`，只有域名，不记端口、路径、参数和 fragment；真机测试时用来确认白名单够不够。安装包里不输出。
- 取 token：在登录会话里请求 `https://web-api.hypergryph.com/account/info/hg`，时机是每次跳转后防抖 1 秒，或 `app.hgLoginCheck`；每个窗口最多 20 次。token 只作为这次 `rpc` 的返回值交给页面，不写日志、主进程不保存。

页面里鹰角的请求不用直接调 `rpc`：`postHg` 在桌面版里调用 `hg.request`，把结果还原成 `Response`（只保留上面三个响应头，`204` 等状态不带正文）；`rpc()` 失败或结果格式不对时抛 `TransportError`（继承 `TypeError`），`client.ts` 当作网络错误处理，和网页版 `fetch` 失败一样。

`rpc()` 失败时 reject 的是**普通对象** `{ code, message, data? }`，不是 `Error`，这样 `code` 和 `data` 经过 contextBridge 后还在（类型 `RpcErrorObject`，判断用 `isRpcErrorObject`，都在 `src/lib/transport.ts`）。除了后端返回的错误，主进程自己会产生：

| code | 含义 |
|---|---|
| -32601 | 不允许调用这个方法（不在白名单里） |
| -32602 | 参数不是对象或数组，或者不能转成 JSON |
| -32603 | 主进程内部错误 |
| -32000 | `data.kind` = `backend_unavailable`（没装 uv、后端启动失败或已退出）、`timeout`（超时）；`app.hgLogin` 还有 `cancelled`、`login_failed` |

## 图片（`img.fetch`）

维护者的决定：桌面版的图片由本机 Python 拉取，不经过 Worker。页面里的地址照旧是 `/api/img/<来源>/<路径>`（`src/lib/meta.ts`），由主进程转给后端：

| 方法 | 参数 | 结果 |
|---|---|---|
| `img.fetch` | `{source, target}` | `{status, contentType?, body?}`：`status` 200 时 `body` 是图片的 base64；404 是不在白名单里或来源站没有；502 是来源站出错或返回的不是图片 |

- 白名单是 [`shared/images.json`](../shared/images.json)，和 Worker（`worker/images.ts`）同一份；再加上桌面版专用的来源（`images.py` 的 `DESKTOP_SOURCES`，Worker 不转发）：`bwiki` 是原神、星铁、终末地的图标，只允许 `patchwiki.biligame.com` 上 `images/<ys|sr|zmd>/<哈希目录>/<文件名>` 这一种路径；`skland` 是终末地头像的后备，只允许 `bbs.hycdn.cn` 上 `image/common/<日期>/<数字>/<哈希>_<哈希>.png` 和 `image/<年>/<月>/<日>/<数字>/<哈希>.png` 两种路径，请求不带 Referer（森空岛有防盗链）。路径必须完整匹配，不跟随重定向，只接受 `image/*`、不超过 5 MB。
- 缓存在 `ARKRECORD_DATA_DIR/image-cache`：成功的 30 天，来源站 404 的 1 小时。
- `img.fetch` 在后端单独用一组线程（`serve` 的 `lanes`）：BWIKI 的图片排队下载时，不占读取记录等其他方法的线程。
- 同一张图同时被要多次时只下载一次（维护者：“哪怕相同图片并发，也应该合并为一个对云请求”）：主进程按“来源/路径”合并（`desktop/electron/images.ts`），后端再按地址合并（`images.py`，其余请求等第一次的结果，最多 120 秒）。成功的图片带 `cache-control: private, max-age=86400`。

## 对外请求的每分钟上限（`ratelimit.py`）

维护者 2026-10-20：“对云请求本身就要有rpm本地限制”。后端所有对外请求都经过 `hg.urllib_send`，在那里按主机取号：最近 60 秒内的请求数到了上限就排队等，不直接失败；计数只在内存里，重启后从零开始（B 站被拦后的退避另有持久记录，见 `bili.py`）。

| 主机 | 每分钟最多 |
|---|---|
| `wiki.biligame.com`（BWIKI 接口） | 6 |
| `patchwiki.biligame.com`（BWIKI 图片） | 60 |
| `torappu.prts.wiki`（明日方舟头像：一页可能有上百个干员） | 120 |
| `web.hycdn.cn`（终末地卡池图） | 60 |
| `bbs.hycdn.cn`（终末地头像的后备：森空岛） | 60 |
| `raw.githubusercontent.com`（森空岛头像的地址索引，一天最多一次） | 30 |
| `*.mihoyo.com`、`*.hoyoverse.com`（米哈游抽卡记录） | 100 |
| `*.hypergryph.com`（鹰角） | 120 |
| 其他（比如使用人数统计） | 60 |

这是最后一道保险，各处还有自己的节奏：米哈游接口每个服务器两次至少隔 0.5 秒，BWIKI 接口两次至少隔 8 秒、图片同时最多 2 张。
- 主进程这一侧：
  - 正式构建：`app://arkrecord/api/img/<来源>/<路径>` 由 `protocol.handle('app')` 交给 `img.fetch`，和页面同源，导出分享图时 canvas 不会因为跨域图片出错；
  - 开发时：页面在 Vite 开发服务器上，`/api/img/*` 也要转给 `img.fetch`（不要转到 Worker）；
  - 返回时带上 `content-type`、`x-content-type-options: nosniff`；地址里带查询参数的一律 404（和 Worker 一样）；`img.fetch` 加进主进程能调用的方法里，但**不要**放进页面能直接调用的白名单。
- 实现：`desktop/electron/images.ts`（`serveImage`，不依赖 Electron，有单元测试）。解析和 Worker 一样：第一段是来源，其余原样是路径，不解码；带查询参数、格式不对、不是 GET / HEAD 的直接 404 / 405，不交给后端。后端返回 404 / 502 时原样返回、不带正文；后端出错或结果不对时返回 502。
  - 正式构建：`main.ts` 的 `serveAppFile` 遇到 `/api/img/` 时交给 `serveImage`。
  - 开发模式：只在应用的默认会话里拦截 `http`，开发服务器地址下的 `/api/img/` 交给 `serveImage`，其余请求用 `net.fetch(request, { bypassCustomProtocolHandlers: true })` 原样交给 Vite；登录窗口用单独的会话，不受影响。
  - 冒烟测试只用白名单以外的来源名（不会真的去拉图片）：检查返回 404、交给了后端一次、临时数据目录的 `image-cache` 是空的（真的向来源站发过请求就会有缓存）；带查询参数时返回 404、不交给后端。

## 使用人数统计（`stats.*`）

维护者的决定：桌面版不弹 Cookie 同意，统计交给 Python 后端，默认开启、“关于”页可关闭；统计没登录的设备、加盐的 UID、设备，UID 和设备互不关联。上报什么、服务器保存什么见 [SECURITY.md](../SECURITY.md) 的“桌面版的使用人数统计”。

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `stats.status` | 无 | `{enabled, available}` | `available` 为 false 时（没设置上报地址或数据目录）不会上报 |
| `stats.setEnabled` | `{enabled}` | `{enabled}` | 关闭后不再发出任何统计请求，已经排好的也不发 |
| `stats.report` | `{accounts: [{game, uid}], user?}` | `{scheduled}` | 页面在账号列表变化时调用（`src/lib/desktop-stats.ts`）；`user` 是本机的同步识别码（32 位十六进制，开通过云同步才有）。后端每天去重，设备马上报，每个账号和同步识别码在 30 到 300 秒后单独、乱序上报 |

主进程启动后端时要传两个环境变量：

- `ARKRECORD_DATA_DIR`：应用数据目录（`app.getPath('userData')`），后端在这里存 `stats.json`（开关、随机设备 ID、今天报过什么）。
- `ARKRECORD_STATS_URL`：开发版 `https://ark-next.kaltsit.dev`；安装版**暂时不设、不上报**（维护者 2026-10-20：“打包版先不上报统计，等正式站有了接口、我同意后再开”，正式站还没有桌面版的统计接口），以后打开时用 `https://ark.kaltsit.dev`。后端只接受这两个地址，没设置时不上报。
- 主进程这一侧在 `desktop/electron/main.ts`（`STATS_URL`，经 `backend.ts` 的 `env` 传给后端）。**冒烟测试不设上报地址**，继承来的环境变量里有也会删掉，测试数据不算进统计；数据目录是冒烟测试的临时目录。冒烟测试检查页面上没有同意弹窗、`stats.status` 的 `available` 为 false。

## 鹰角 token 的保存（主进程，`app.tokens.*`）

维护者的要求：要记住，但只能用系统钥匙串加密；没有钥匙串就不记住。页面这一侧在 `src/lib/token-vault.ts`（账号表的钩子，token 不进 IndexedDB），主进程这一侧的约定：

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `app.tokens.status` | 无 | `{available, backend}` | `available` 为 true 才保存。Linux 上 `safeStorage.getSelectedStorageBackend()` 是 `basic_text` / `unknown`，或者 `isEncryptionAvailable()` 为 false 时，一律 false |
| `app.tokens.load` | 无 | `{tokens: {[accountId]: token}}` | 启动时读一次；解不开的条目（钥匙串变了）直接丢掉 |
| `app.tokens.save` | `{accountId, token}` | `{ok}` | `safeStorage.encryptString` 后存到应用数据目录的 `hg-tokens.json`（base64 密文，先写临时文件再改名）。不可用时返回 -32000 + `keychain_unavailable` |
| `app.tokens.delete` | `{accountId}` | `{ok}` | |

- `app.` 开头的方法由主进程自己处理，不转给后端；同样只接受应用自己页面的请求。
- `accountId` 形如 `arknights:<uid>` / `endfield:<uid>`；token 只能是可见 ASCII、长度有上限。
- token 和密文都不写日志。
- 实现：`desktop/electron/keychain.ts`（safeStorage、四个方法）和 `token-store.ts`（文件格式、校验、读写按顺序排队，不依赖 Electron，有单元测试）。`backend` 在 Windows 上是 `dpapi`，macOS 是 `keychain`，Linux 是 safeStorage 选中的后端。一条都不剩时删掉 `hg-tokens.json`。钥匙串不可用时 `load` 返回空、`delete` 照常删文件里的条目。
- 冒烟测试用假账号 `arknights:arkrecord-smoke-test` 和随机的假 token 走一遍 save → load → delete，并检查文件里只有密文、结束后没有残留。

## 卡池名单和反馈（主进程转发）

`desktop/electron/site.ts`：页面照旧 `fetch`，主进程只转发三个地址，规则和云同步一样（安装版到正式站，不带 Cookie、不跟随跳转、不记日志）：

- `GET /api/gamedata/prts-gacha`：网站缓存的 PRTS 卡池表，应用发布之后才开放的卡池也能判断 UP；和账号无关。
- `POST /api/feedback`：用户在反馈页主动提交的内容。
- `GET /api/feedback/<编号>`：查看自己那条的回复，凭证在请求头里。

## 云同步（主进程转发，`app.cloudSecrets.*`）

页面的云同步和网页版是同一份代码（`src/lib/cloud/`），照旧 `fetch('/api/cloud/v1/<op>')`。主进程在 `app://` 协议（开发时是拦截的 `http`）里接住，转发到网站的云同步接口（`desktop/electron/cloud.ts`）：

- 转发到哪里：安装版是正式站 `https://ark.kaltsit.dev`（维护者 2026-10-20：“打包版本要拉的是正式站点的数据，不拉测试站”）；开发版是测试站；冒烟测试是本机的假接口（`fake-cloud.mjs`），不连网站。正式站从 1.1.1 起就有云同步（含鹰角账号的无密码模式），安装版直接可用；转发的请求头能通过正式站的同源检查（2026-10-20 核对过）。
- 格式版本：桌面版带同步识别码，数据是格式版本 3，正式站现在的网页只读得了 1、2。所以上传前先看网站 `/info` 的 `dataFormat`：没有这一项（正式站更新之前）就不上传识别码、照旧写 1 或 2，免得网页那边读不了；网站更新后自动补传（`src/lib/cloud/engine.ts` 的 `siteDataFormat`，`docs/rewrite/sync-user-id.md`）。
- 只转发 `shared/cloud-protocol.ts` 的操作（POST）和 `info`（GET），其余返回 404，不发请求；请求体最多 1 MB 多一点（和 Worker 一样），响应最多 5 MB；不带 Cookie，不跟随跳转，90 秒超时。
- 请求体和响应体不解析、不写日志（里面有 authKey、鹰角 token 和密文）；只把 `content-type`、`x-arkrecord-cloud`（错误码）、`retry-after` 交回页面。
- Worker 的同源检查（`worker/security.ts` 的 `checkSameOrigin`）：带 `x-arkrecord-client: 1`，`Referer` 是网站首页。用 Node 自带的 fetch 发，不用 Electron 的 `net.fetch`：后者会加上 `Sec-Fetch-Site: none`，Worker 会拒绝。Node 的 fetch 不读系统代理设置。
- 服务器看到的内容和网页版一样（cloud-sync.md），Worker 不用改。

云同步的密码和钥匙（维护者 2026-10-20：“密码不存前端存钥匙串”）：桌面版选择“在这台设备上记住”时，同步配置（含云同步密码）和每个账号的 authKey、DEK 不写进 IndexedDB，交给主进程用系统钥匙串加密保存（页面这一侧在 `src/lib/cloud/secrets.ts`）。钥匙串能不能用看 `app.tokens.status`；不能用时只留在内存，关闭应用后要重新输入密码。

| 方法 | 参数 | 结果 | 说明 |
|---|---|---|---|
| `app.cloudSecrets.load` | 无 | `{secrets: {[id]: secret}}` | 启动时读一次；解不开、格式不对的条目丢掉 |
| `app.cloudSecrets.save` | `{id, secret}` | `{ok}` | `safeStorage.encryptString` 后存到应用数据目录的 `cloud-secrets.json`（和 `hg-tokens.json` 同样的格式）。不可用时返回 -32000 + `keychain_unavailable` |
| `app.cloudSecrets.delete` | `{id}` | `{ok}` | 退出云同步、忘掉钥匙、清除同步配置时删除 |

- `id` 是 `profile`（同步配置）或账号 ID（`arknights:<uid>` / `endfield:<uid>`）。`secret` 在页面里生成：同步配置是 `p1.<base64url(JSON)>`，钥匙是 `k1.<authKey>.<DEK>`（各 32 字节的 base64url）。主进程只核对格式和配对（`token-store.ts` 的 `CLOUD_SECRET_RULES`），不解析内容。
- 页面读回钥匙后把 DEK 重新导入成不可导出的 CryptoKey；只在要存进钥匙串的那一刻把 DEK 解成可导出的。
- 测试：`src/lib/cloud/desktop.test.ts` 把页面的云同步流程经 `cloud.ts` 交给真实的 Worker 代码跑一遍，核对钥匙和密码不进 IndexedDB、重启后能读回、没有钥匙串时只留在内存；冒烟测试核对 Electron 里真正发出去的请求头能通过同源检查，并用假账号走一遍 `app.cloudSecrets.*`。


- 渲染进程：`contextIsolation`、`sandbox`（`app.enableSandbox()` 对所有页面生效），不开 Node，不允许 `<webview>`。
- 正式构建从 `app://arkrecord/` 加载：协议注册成 standard + secure，页面来源固定，升级后 IndexedDB 里的数据还在。读文件时防路径穿越；没有扩展名的地址回退到 `index.html`（前端路由）；响应带 CSP（网页版的 CSP 去掉 Cloudflare 统计）和 `nosniff`。
- 开发服务器地址只接受本机（`localhost`、`127.0.0.1`、`[::1]`），只在没打包时读取。
- 不开新窗口；跳转到应用以外的地址一律拦下。`https:` 链接（关于页、GitHub 等）交给系统浏览器打开，其他协议直接忽略。
- 权限只放行 `clipboard-sanitized-write` 和 `persistent-storage`，其余一律拒绝。
- 开发版和安装版的数据目录分开（`ArkRecord Dev` / `ArkRecord`）。
- 主窗口不用系统标题栏：页面顶部是 40px 的自定义标题栏（`src/components/shell/DesktopTitleBar.vue`，和侧边栏同色，用来拖动窗口），页面整体往下让出这一条，通知也放到它下面。Windows / Linux 的最小化、最大化、关闭按钮由 Electron 画在右上角（`titleBarOverlay`，高 39px，不盖住底下的分隔线），颜色由页面按深浅色设置；macOS 的红绿灯在左上角。Windows / Linux 没有菜单栏，开发时按 F12 打开开发者工具。挂在 `body` 下的弹窗、菜单、通知设成不可拖动，盖到标题栏上时也能点到。登录窗口保留系统标题栏（标题里显示当前域名）。
- 还没做（M4）：Electron fuses、正式菜单、打包。

## 打包和发布（`desktop` 分支）

维护者 2026-10-20：“先做总览Dashboard，然后打包，发release，但是不要对ark那个网站有推送，原神和游戏综合和那边隔离，也不要产生对网页端的影响”。所以桌面版在 `desktop` 分支上开发和发布：推这个分支只跑 CI 的检查（`ci.yml`），不部署测试站和正式站。

- **后端**：PyInstaller 打成文件夹（onedir，不用单文件：启动快，不用每次解压到临时目录）。后端只用标准库，没有第三方依赖。在 `desktop/backend` 运行 `uv sync --locked --group package && uv run python packaging/build.py`，输出 `desktop/backend/dist/arkrecord-backend/`；打完会启动一次打好的后端，检查 `ping` 和读 `shared/`（`ARKRECORD_SHARED_DIR`）是否正常。Linux 上实测约 20 MB。
- **安装包**：`npm run desktop:build` 之后 `npm run desktop:package`（electron-builder，配置在 `desktop/electron-builder.yml`，输出 `desktop/release/`）。Windows 是 NSIS 安装程序（可以选安装目录，装在当前用户下），macOS 是 dmg 和 zip，Linux 是 AppImage。后端文件夹放进安装包的 `resources/backend/`，`shared/` 里的 JSON 放进 `resources/shared/`；打包后的主进程启动 `resources/backend/arkrecord-backend(.exe)`，并设 `ARKRECORD_SHARED_DIR=resources/shared`。安装包里只有 `desktop/electron/dist`（主进程、preload、页面）和 `package.json`，不带 `node_modules`（主进程只用 Node 和 Electron 自带的模块，页面的依赖已经打进 `renderer/`）。用已经装好的 Electron（`electronDist`），不再下载。
- **图标**：`desktop/resources/`。`icon.ico` 是网站的 `public/icons/record.ico`（256×256）；macOS 要求至少 512×512，`icon.png` 暂时是从 256×256 放大的，有更大的原图时换掉。
- **打包版冒烟测试**：`npm run desktop:smoke:packaged`（`desktop/electron/smoke-packaged.mjs`）启动 `desktop/release` 里没打成安装包的那个目录（`win-unpacked`、`mac-arm64` 等，内容和安装包一样），用新的临时数据目录跑和开发版一样的检查：打好的后端能 ping、读得到 `resources/shared/`，方法白名单，`app://` 和 asar 里的页面，钥匙串，侧边栏。安装版不读假登录页、假云同步的地址，所以不检查登录窗口和云同步转发；冒烟时云同步不转发、统计不上报，不连任何网站。Linux 上加 `--no-sandbox`（CI 的 chrome-sandbox 没有 setuid 权限）。安装版只有同时给了 `ARKRECORD_SMOKE=1` 和 `ARKRECORD_SMOKE_DATA_DIR` 才进冒烟测试，不碰自己的数据目录。
- **本机打包**（Windows 实测）：在 `desktop/backend` 打后端，再在仓库根目录 `npm run desktop:build`（要拉游戏数据；只想试打包可以换成 `npx vite build --mode desktop && npx tsc -p desktop/electron`），设 `CSC_IDENTITY_AUTO_DISCOVERY=false` 后 `npm run desktop:package`，最后 `npm run desktop:smoke:packaged`。
- **工作流**：`.github/workflows/desktop-release.yml`，三个平台各打一份。只在 `desktop` 分支（推送改了打包相关的文件时自动打包，只上传构建产物；手动触发要等工作流文件进了 master 才能用）和 `desktop-vX.Y.Z` 标签（建草稿 release）上运行。**标签不要用 `v` 开头**：`deploy-production.yml` 会把 `v*` 标签部署到正式站。草稿由维护者确认版本号和说明后再发布。
- **不签名**：macOS 首次打开要在“系统设置 → 隐私与安全性”里允许，Windows 可能出现 SmartScreen 提示。
- **版本号**：和网站一致，跟 `package.json` 走（维护者 2026-10-20：“桌面版版本号跟网页版一致，用 1.1.9，标签 desktop-v1.1.9”）。标签是 `desktop-v` 加版本号。
- **发布说明**：`desktop/release-notes/<版本号>.md`，写给玩家看（能做什么、下载哪个文件、已知情况）。UIGF 不在发布说明里宣传（维护者：“UIGF别高调宣传”）。

## 安全规则

- 凭据（鹰角 token、抽卡链接里的 authkey 等）不写日志、不写文件、不出现在报错信息里；测试只用合成的假值。
- 只读游戏文件，不修改。
- 详见 [../CLAUDE.md](../CLAUDE.md) 和计划里的“凭据和隐私”。
