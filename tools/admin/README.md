# ArkRecord 管理工具

作者专用，只在本机运行：看统计的历史数据、查看和回复站内反馈、看 Cloudflare 的流量。服务端是 [worker/admin.ts](../../worker/admin.ts)，安全设计见 [SECURITY.md](../../SECURITY.md) 的“作者的管理接口”。

## 启动

在仓库根目录：

```powershell
.\tools\admin\start.cmd
```

第一次会自动安装 Electron。

## 第一次使用：登记安全密钥

1. 打开程序，展开“登记新的密钥”，插上 YubiKey，点“登记这把密钥”，设置或输入 PIN，碰一下。内容会复制到剪贴板（是公钥，不是秘密）。
2. 在 Cloudflare 后台打开 Worker → 设置 → 变量和机密 → 添加：类型“机密”，名称 `ADMIN_PASSKEYS`，值粘贴刚才的内容。测试站是 `arkrecord-next`，正式站是 `arkrecord`，两边可以填一样的。
3. 回到程序，选网站，登录。

建议再登记一把备用密钥：`ADMIN_PASSKEYS` 是数组，把两把的内容放进同一个方括号。密钥丢了就从里面删掉那一项，用它登录的会话立即失效。删掉整个变量，管理接口就关闭。

## 说明

- 登录 30 分钟后失效，关闭程序时自动退出。会话只在内存里，不写硬盘。
- “流量”页用仓库根目录 `.env` 里的 `CF_TOKEN`（只读令牌），不经过网站。
- 统计按浏览器计数，服务器只有总数，看不到单个用户。

## 检查

```powershell
npm run smoke
```

在这个目录里运行。用虚拟的安全密钥和本机的 Worker 走一遍完整流程，不连接线上网站。需要先在仓库根目录 `npm ci`。
