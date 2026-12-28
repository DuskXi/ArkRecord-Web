import 'fake-indexeddb/auto'
import { beforeEach, expect, it } from 'vitest'
import { db } from './db'
import type { Binding } from './hg/auth'
import { applyRelogin } from './relogin'
import type { Account } from './types'

const account = (id: string, extra: Partial<Account> = {}): Account => {
  const [game, uid] = id.split(':') as [Account['game'], string]
  return { id, game, uid, nickName: '旧名', createdAt: 1, lastSyncAt: 5, ...extra }
}
const binding = (id: string): Binding => {
  const [game, uid] = id.split(':') as [Account['game'], string]
  return { game, uid, nickName: '新名' }
}
const token = async (id: string) => (await db.accounts.get(id))?.accountToken

beforeEach(async () => {
  await db.delete()
  await db.open()
})

it('更新目标账号，同一通行证下记住过登录的也换成新 token；不添加本地没有的账号', async () => {
  const target = account('arknights:1', { accountToken: 'old', roleId: 'r' })
  await db.accounts.bulkPut([target, account('endfield:2', { accountToken: 'old' }), account('arknights:3'), account('arknights:9', { accountToken: 'other' })])
  const result = await applyRelogin(target, ['arknights:1', 'endfield:2', 'arknights:3', 'arknights:4'].map(binding), 'new', true)
  expect(result).toMatchObject({ nickName: '新名', accountToken: 'new', createdAt: 1, lastSyncAt: 5, roleId: 'r' })
  expect([await token('endfield:2'), await token('arknights:3'), await token('arknights:9')]).toEqual(['new', undefined, 'other'])
  expect(await db.accounts.count()).toBe(4)
})

it('不记住登录时清掉过期的 token', async () => {
  const target = account('arknights:1', { accountToken: 'old' })
  await db.accounts.put(target)
  expect((await applyRelogin(target, [binding('arknights:1')], 'new', false))?.accountToken).toBeUndefined()
})

it('通行证下没有目标账号时什么都不改', async () => {
  const target = account('arknights:1', { accountToken: 'old' })
  await db.accounts.bulkPut([target, account('endfield:2', { accountToken: 'old' })])
  expect(await applyRelogin(target, [binding('endfield:2')], 'new', true)).toBeNull()
  expect([await token('arknights:1'), await token('endfield:2')]).toEqual(['old', 'old'])
})
