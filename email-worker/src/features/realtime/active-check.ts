import type { Env } from '../../app/types'
import { DEFAULT_MAIL_SYNC_LIMIT } from '../../platform/imap/sync-limit'
import { syncGmailAccount } from '../gmail/gmail-sync'
import { syncMicrosoftAccount } from '../microsoft/microsoft-sync'
import { syncQqMailAccount } from '../qq-mail/qq-mail-sync'
import { syncNaverMailAccount } from '../naver-mail/naver-mail-sync'
import { syncYandexMailAccount } from '../yandex-mail/yandex-mail-sync'
import { syncExternalMailAccount } from '../external-mail/external-mail-sync'
import { enqueuePendingNotifications } from '../telegram/telegram-delivery'
import { PROVIDERS, type Provider } from './types'

const ACTIVE_CHECK_COOLDOWN_SECONDS = 20
const MAX_ACTIVE_CHECK_ACCOUNTS = 5

function providerAllowed(env: Env, target: Provider): boolean {
  if (target === 'gmail' && env.GMAIL_IMAP_ENABLED === 'false') return false
  if (target === 'microsoft' && env.MICROSOFT_MAIL_ENABLED === 'false') return false
  if (target === 'qq' && env.QQ_MAIL_IMAP_ENABLED === 'false') return false
  return true
}

async function healthyIdleAccountIds(
  env: Env,
  userId: string,
  target: Provider,
  now: number,
): Promise<Set<string>> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT s.account_id
         FROM realtime_subscriptions s
         JOIN realtime_devices d ON d.id = s.device_id
         JOIN settings cfg ON cfg.key = 'realtime_enabled' AND cfg.value = '1'
        WHERE s.user_id = ? AND s.provider = ? AND s.enabled = 1
          AND s.listener_state = 'idle' AND d.enabled = 1 AND d.last_seen_at >= ?`,
    ).bind(userId, target, now - 120).all<{ account_id: string }>()
    return new Set(results.map(({ account_id }) => account_id))
  } catch {
    return new Set()
  }
}

async function syncAccountFast(
  env: Env,
  target: Provider,
  accountId: string,
  now: number,
): Promise<{ status: 'synced' | 'skipped'; newMessages?: number }> {
  if (target === 'gmail') return syncGmailAccount(env, accountId, now, DEFAULT_MAIL_SYNC_LIMIT, true)
  if (target === 'microsoft') return syncMicrosoftAccount(env, accountId, now, true)
  if (target === 'qq') return syncQqMailAccount(env, accountId, now, DEFAULT_MAIL_SYNC_LIMIT, {}, true)
  if (target === 'naver') return syncNaverMailAccount(env, accountId, now, true)
  if (target === 'yandex') return syncYandexMailAccount(env, accountId, now, true)
  return syncExternalMailAccount(env, target, accountId, now, DEFAULT_MAIL_SYNC_LIMIT, true)
}

export async function checkActiveProviderAccounts(
  env: Env,
  userId: string,
  target: Provider,
  accountId?: string,
  now = Math.floor(Date.now() / 1000),
): Promise<{ checked: number; synced: number; newMessages: number }> {
  if (!providerAllowed(env, target)) return { checked: 0, synced: 0, newMessages: 0 }
  const table = PROVIDERS[target].table
  const extraCondition = target === 'icloud' ? "AND app_password_cipher <> ''" : ''
  const accountClause = accountId ? 'AND id = ?' : ''
  const bindings: unknown[] = [userId]
  if (accountId) bindings.push(accountId)
  bindings.push(now, now - ACTIVE_CHECK_COOLDOWN_SECONDS, MAX_ACTIVE_CHECK_ACCOUNTS)

  const { results } = await env.DB.prepare(
    `SELECT id FROM ${table}
      WHERE user_id = ? ${accountClause}
        AND status NOT IN ('credential_error', 'permission_error', 'pending_validation', 'disabled')
        ${extraCondition}
        AND (sync_lease_until IS NULL OR sync_lease_until <= ?)
        AND (last_synced_at IS NULL OR last_synced_at <= ?)
      ORDER BY COALESCE(last_synced_at, 0), id
      LIMIT ?`,
  ).bind(...bindings).all<{ id: string }>()

  if (!results.length) return { checked: 0, synced: 0, newMessages: 0 }
  const idleAccounts = await healthyIdleAccountIds(env, userId, target, now)
  const candidates = results.filter(({ id }) => !idleAccounts.has(id))
  if (!candidates.length) return { checked: 0, synced: 0, newMessages: 0 }

  const outcomes = await Promise.allSettled(
    candidates.map(({ id }) => syncAccountFast(env, target, id, now)),
  )
  let synced = 0
  let newMessages = 0
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value.status === 'synced') {
      synced += 1
      newMessages += outcome.value.newMessages ?? 0
    }
  }
  if (newMessages > 0) {
    await enqueuePendingNotifications(env).catch(() => undefined)
  }
  return { checked: candidates.length, synced, newMessages }
}
