// Failed-send recovery bar shown above the composer when a message fails to send
// while the user is already typing the next message (or after switching back).
// Keeps the user's active draft separate from failed messages.
// State and reload-guard registration live in `ds-bot/src/client/team-core/drafts.js`.
import { createElement as h, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { CloseIcon } from '../../../ds-bot/src/client/icons.js'
export {
  pendingFailedByChat,
  heldFailedUrls,
  inFlightUrls,
  hasPendingFailedAttachments,
  revokeUrl,
  trackFailedUrls,
  trackInFlightUrls,
  pruneFailedSends,
  clearFailedSends,
} from '../../../ds-bot/src/client/team-core/drafts.js'

function previewText(entry) {
  const flat = String(entry?.text ?? '').replace(/\s+/g, ' ').trim()
  if (flat !== '') return flat.length > 96 ? `${flat.slice(0, 95)}…` : flat
  const count = entry?.items?.length ?? 0
  if (count === 1) return t('1 attachment')
  if (count > 1) return t('{n} attachments', { n: count })
  return t('Message could not be sent')
}

export function FailedSendBar({ items, disabled = false, allowTextRestore = false, retryingId = null, onRetry, onRestore, onDismiss }) {
  const [discardId, setDiscardId] = useState(null)
  if (!Array.isArray(items) || items.length === 0) return null
  return h('div', { className: 'dsb-failed-list', 'data-failed-sends': '', role: 'region', 'aria-label': t('Failed to send') },
    items.map((entry) => {
      const busy = retryingId === entry.id
      const confirming = discardId === entry.id
      const attCount = entry.items?.length ?? 0
      const hasText = String(entry.text ?? '').trim() !== ''
      return h('div', { key: entry.id, className: 'dsb-failed-row', role: 'alert' },
        h('span', { className: 'dsb-failed-dot', 'aria-hidden': true }),
        h('div', { className: 'dsb-failed-copy' },
          h('div', { className: 'dsb-failed-top' },
            h('span', { className: 'dsb-failed-preview', title: entry.text || undefined }, previewText(entry)),
            hasText && attCount > 0 ? h('span', { className: 'dsb-failed-att' }, attCount === 1 ? t('1 attachment') : t('{n} attachments', { n: attCount })) : null),
          entry.error ? h('span', { className: 'dsb-failed-err' }, entry.error) : null),
        confirming ? h('div', { className: 'dsb-failed-acts' },
          h('button', {
            type: 'button',
            className: 'dsb-failed-btn',
            autoFocus: true,
            onClick: () => setDiscardId(null),
          }, t('Cancel')),
          h('button', {
            type: 'button',
            className: 'dsb-failed-btn bt-danger',
            onClick: () => { setDiscardId(null); onDismiss?.(entry) },
          }, t('Discard')))
          : h('div', { className: 'dsb-failed-acts' },
          entry.restoreOnly ? null : h('button', {
            type: 'button',
            className: 'dsb-failed-btn',
            disabled: disabled || retryingId !== null,
            'aria-label': t(busy ? 'Retrying…' : 'Retry send'),
            onClick: () => onRetry?.(entry),
          }, t(busy ? 'Retrying…' : 'Retry')),
          h('button', {
            type: 'button',
            className: 'dsb-failed-btn',
            disabled: busy || (disabled && !(allowTextRestore && hasText && attCount === 0)),
            'aria-label': t('Restore failed message to input'),
            onClick: () => onRestore?.(entry),
          }, t('Restore to input')),
          h('button', {
            type: 'button',
            className: 'dsb-failed-x',
            disabled: busy,
            'aria-label': t('Discard'),
            title: t('Discard'),
            onClick: () => setDiscardId(entry.id),
          }, h(CloseIcon))))
    }))
}
