import type { Env } from '../../app/types'
import { PROVIDERS, type Provider } from './types'

export async function publishUserUpdate(
  env: Env,
  userId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  if (!userId || !env.REALTIME_UPDATES) return false
  try {
    const stub = env.REALTIME_UPDATES.get(env.REALTIME_UPDATES.idFromName(userId))
    const resp = await stub.fetch('https://updates.internal/publish', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    return resp.ok
  } catch {
    return false
  }
}

export async function publishMailboxUpdate(
  env: Env,
  userId: string,
  detail: { messageId: string; mailboxAddress: string; status: 'processing' | 'ready' },
): Promise<boolean> {
  return publishUserUpdate(env, userId, {
    type: 'mailbox_updated',
    messageId: detail.messageId,
    mailboxAddress: detail.mailboxAddress,
    status: detail.status,
    indexedAt: Date.now(),
  })
}

export async function publishAccountIndexUpdate(
  env: Env,
  provider: Provider,
  accountId: string,
  userId?: string,
): Promise<boolean> {
  if (!env.REALTIME_UPDATES) return false
  let targetUserId = userId
  if (!targetUserId) {
    const row = await env.DB.prepare(
      `SELECT a.user_id FROM ${PROVIDERS[provider].table} a
       JOIN users u ON u.id = a.user_id AND u.status = 'active' AND u.deleted_at IS NULL
       WHERE a.id = ? LIMIT 1`,
    ).bind(accountId).first<{ user_id: string }>()
    targetUserId = row?.user_id
  }
  if (!targetUserId) return false
  return publishUserUpdate(env, targetUserId, {
    type: 'indexed',
    provider,
    accountId,
    indexedAt: Date.now(),
  })
}
