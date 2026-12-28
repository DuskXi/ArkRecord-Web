/** 登录过期后重新登录：只更新本地已有账号的登录信息，不添加账号、不动记录 */
import { db } from './db'
import type { Binding } from './hg/auth'
import { forgetToken } from './token-vault'
import type { Account } from './types'

/** 绑定接口返回的账号信息，写进本地账号的那部分 */
export function bindingInfo(b: Binding, existing?: Account): Partial<Account> {
  return {
    nickName: b.nickName,
    channelName: b.channelName,
    isOfficial: b.isOfficial,
    channelMasterId: b.channelMasterId ?? existing?.channelMasterId,
    roleId: b.roleId ?? existing?.roleId,
    serverId: b.serverId ?? existing?.serverId,
    metaAt: Date.now(),
  }
}

/**
 * 用新 token 更新目标账号；同一个通行证下以前记住过登录的其他账号，token 也一起过期了，顺便换成新的。
 * 目标账号不在这个通行证下时什么都不改，返回 null。
 */
export async function applyRelogin(target: Account, bindings: readonly Binding[], token: string, remember: boolean): Promise<Account | null> {
  const find = (a: Account) => bindings.find((b) => b.game === a.game && b.uid === a.uid)
  if (!find(target)) return null
  const updated: string[] = []
  await db.transaction('rw', db.accounts, async () => {
    for (const a of await db.accounts.toArray()) {
      const b = find(a)
      if (!b || (a.id !== target.id && !a.accountToken)) continue
      await db.accounts.update(a.id, { ...bindingInfo(b, a), accountToken: remember ? token : undefined })
      updated.push(a.id)
    }
  })
  // 桌面版的 token 在系统钥匙串里，要另外删
  if (!remember) updated.forEach(forgetToken)
  return (await db.accounts.get(target.id)) ?? null
}
