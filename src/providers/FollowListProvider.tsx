import dialogService from '@/services/dialog.service'
import { createFollowListDraftEvent } from '@/lib/draft-event'
import { getPubkeysFromPTags } from '@/lib/tag'
import client from '@/services/client.service'
import indexedDb from '@/services/indexed-db.service'
import { Event } from 'nostr-tools'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNostr } from './NostrProvider'
import { formatError } from '@/lib/error'
import { toast } from 'sonner'
import { z } from 'zod'

type TFollowListContext = {
  followingSet: Set<string>
  follow: (pubkey: string) => Promise<void>
  followPublicly: (pubkey: string) => Promise<void>
  followPrivately: (pubkey: string) => Promise<void>
  unfollow: (pubkey: string) => Promise<void>
  getFollowType: (pubkey: string) => 'public' | 'private' | null
  switchToPublicFollow: (pubkey: string) => Promise<void>
  switchToPrivateFollow: (pubkey: string) => Promise<void>
}

const FollowListContext = createContext<TFollowListContext | undefined>(undefined)

export const useFollowList = () => {
  const context = useContext(FollowListContext)
  if (!context) {
    throw new Error('useFollowList must be within a FollowListProvider')
  }
  return context
}

export function FollowListProvider({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation()
  const {
    pubkey: accountPubkey,
    isAccountDataReady,
    isAccountDataComplete,
    followListEvent,
    publish,
    updateFollowListEvent,
    nip04Decrypt,
    nip44Encrypt,
    nip44Decrypt
  } = useNostr()

  const [decrypted, setDecrypted] = useState<{ id: string; tags: string[][]; wasNip04: boolean }>()
  const [finishedMigration, setFinishedMigration] = useState<string>()
  const currentAccountPubkey = useRef(accountPubkey)
  currentAccountPubkey.current = accountPubkey

  const activeEvent = followListEvent?.pubkey === accountPubkey ? followListEvent : null

  const privateTags = decrypted?.id === activeEvent?.id ? decrypted?.tags : undefined

  const publicFollowingSet = useMemo(
    () => new Set(getPubkeysFromPTags(activeEvent?.tags ?? [])),
    [activeEvent]
  )
  const privateFollowingSet = useMemo(
    () => new Set(getPubkeysFromPTags(privateTags ?? [])),
    [privateTags]
  )
  const followingSet = useMemo(() => {
    return new Set([...Array.from(publicFollowingSet), ...Array.from(privateFollowingSet)])
  }, [publicFollowingSet, privateFollowingSet])

  const needsMigration = !!(
    isAccountDataComplete &&
    activeEvent &&
    activeEvent.id !== finishedMigration &&
    decrypted?.wasNip04 &&
    privateTags?.length
  )

  const canEdit = !!(
    isAccountDataReady &&
    !needsMigration &&
    !(activeEvent?.content?.includes('?iv=') && !privateTags)
  )

  useEffect(() => {
    if (!isAccountDataReady || !needsMigration || !activeEvent || !privateTags) return

    const migrate = async () => {
      try {
        const cipherText = await nip44Encrypt(activeEvent.pubkey, JSON.stringify(privateTags))
        if (currentAccountPubkey.current !== accountPubkey) return
        const newDraft = createFollowListDraftEvent(activeEvent.tags, cipherText)
        newDraft.created_at = Math.max(newDraft.created_at, activeEvent.created_at + 1)
        const newEvent = await publish(newDraft)
        await updateFollowListEvent(newEvent, privateTags)
      } catch (error) {
        console.error('[FollowList] Failed to migrate to NIP-44', error)
      } finally {
        setFinishedMigration(activeEvent.id)
      }
    }
    void migrate()
  }, [isAccountDataReady, needsMigration, activeEvent, privateTags, accountPubkey, nip44Encrypt, publish, updateFollowListEvent])

  useEffect(() => {
    if (!activeEvent) {
      setDecrypted(undefined)
      return
    }
    let cancelled = false
    const updatePrivateTags = async () => {
      const { privateTags: pt, wasNip04 } = await getPrivateTags(activeEvent).catch(() => ({
        privateTags: [] as string[][],
        wasNip04: false
      }))
      if (cancelled) return
      setDecrypted({ id: activeEvent.id, tags: pt, wasNip04 })
    }
    void updatePrivateTags()
    return () => {
      cancelled = true
    }
  }, [activeEvent])

  const getPrivateTags = useCallback(
    async (event: Event): Promise<{ privateTags: string[][]; wasNip04: boolean }> => {
      if (!event.content) return { privateTags: [], wasNip04: false }

      try {
        const wasNip04 = event.content.includes('?iv=')
        const storedPlainText = await indexedDb.getDecryptedContent(event.id)

        let plainText: string
        if (storedPlainText) {
          plainText = storedPlainText
        } else {
          plainText = wasNip04
            ? await nip04Decrypt(event.pubkey, event.content)
            : await nip44Decrypt(event.pubkey, event.content)
          await indexedDb.putDecryptedContent(event.id, plainText)
        }

        const privateTags = z.array(z.array(z.string())).parse(JSON.parse(plainText))
        return { privateTags, wasNip04 }
      } catch (error) {
        console.error('Failed to decrypt follow list content', error)
        return { privateTags: [], wasNip04: false }
      }
    },
    [nip04Decrypt, nip44Decrypt]
  )

  const getFollowType = useCallback(
    (pubkey: string): 'public' | 'private' | null => {
      if (privateFollowingSet.has(pubkey)) return 'private'
      if (publicFollowingSet.has(pubkey)) return 'public'
      return null
    },
    [privateFollowingSet, publicFollowingSet]
  )

  const followPublicly = useCallback(
    async (pubkey: string) => {
      if (!accountPubkey || followingSet.has(pubkey)) return
      if (!canEdit) return

      const followListEvent = await client.fetchFollowListEvent(accountPubkey)
      if (!followListEvent) {
        const result = await dialogService.confirm(t('FollowListNotFoundConfirmation'))
        if (!result) return
      }
      if (currentAccountPubkey.current !== accountPubkey) return

      const newTags = (followListEvent?.tags ?? []).concat([['p', pubkey]])
      const newPrivateTags = privateTags ?? []
      const newDraft = createFollowListDraftEvent(newTags, followListEvent?.content ?? '')
      try {
        const newEvent = await publish(newDraft)
        if (newEvent.pubkey !== accountPubkey) return
        await updateFollowListEvent(newEvent, newPrivateTags.length ? newPrivateTags : undefined)
      } catch (error) {
        const errors = formatError(error)
        errors.forEach((err) => toast.error(`Failed to follow: ${err}`, { duration: 10_000 }))
      }
    },
    [accountPubkey, followingSet, canEdit, publish, updateFollowListEvent, privateTags, t]
  )

  const followPrivately = useCallback(
    async (pubkey: string) => {
      if (!accountPubkey || followingSet.has(pubkey)) return
      if (!canEdit) return

      const followListEvent = await client.fetchFollowListEvent(accountPubkey)
      if (!followListEvent) {
        const result = await dialogService.confirm(t('FollowListNotFoundConfirmation'))
        if (!result) return
      }
      if (currentAccountPubkey.current !== accountPubkey) return

      const newTags = followListEvent?.tags ?? []
      const newPrivateTags = (privateTags ?? []).concat([['p', pubkey]])
      const cipherText = await nip44Encrypt(accountPubkey, JSON.stringify(newPrivateTags))
      const newDraft = createFollowListDraftEvent(newTags, cipherText)
      try {
        const newEvent = await publish(newDraft)
        if (newEvent.pubkey !== accountPubkey) return
        await updateFollowListEvent(newEvent, newPrivateTags)
      } catch (error) {
        const errors = formatError(error)
        errors.forEach((err) => toast.error(`Failed to follow: ${err}`, { duration: 10_000 }))
      }
    },
    [accountPubkey, followingSet, canEdit, publish, updateFollowListEvent, privateTags, nip44Encrypt, t]
  )

  const unfollow = useCallback(
    async (pubkey: string) => {
      if (!accountPubkey || !followingSet.has(pubkey)) return

      const followListEvent = await client.fetchFollowListEvent(accountPubkey)
      if (!followListEvent) return
      if (currentAccountPubkey.current !== accountPubkey) return

      const isPrivate = privateFollowingSet.has(pubkey)
      const newTags = followListEvent.tags.filter(
        ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
      )
      const newPrivateTags = (privateTags ?? []).filter(
        ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
      )

      let newContent = followListEvent.content
      if (isPrivate && newPrivateTags.length !== (privateTags ?? []).length) {
        if (newPrivateTags.length > 0) {
          newContent = await nip44Encrypt(accountPubkey, JSON.stringify(newPrivateTags))
        } else {
          newContent = ''
        }
      }

      const newDraft = createFollowListDraftEvent(newTags, newContent)
      try {
        const newEvent = await publish(newDraft)
        if (newEvent.pubkey !== accountPubkey) return
        await updateFollowListEvent(newEvent, newPrivateTags.length ? newPrivateTags : undefined)
      } catch (error) {
        const errors = formatError(error)
        errors.forEach((err) => toast.error(`Failed to unfollow: ${err}`, { duration: 10_000 }))
      }
    },
    [accountPubkey, followingSet, publish, updateFollowListEvent, privateTags, privateFollowingSet, nip44Encrypt]
  )

  const switchToPublicFollow = useCallback(
    async (pubkey: string) => {
      if (!accountPubkey || changing) return
      // Implementation: move from private to public
      // For simplicity, unfollow privately then follow publicly
      await unfollow(pubkey)
      await followPublicly(pubkey)
    },
    [accountPubkey, unfollow, followPublicly]
  )

  const switchToPrivateFollow = useCallback(
    async (pubkey: string) => {
      if (!accountPubkey || changing) return
      await unfollow(pubkey)
      await followPrivately(pubkey)
    },
    [accountPubkey, unfollow, followPrivately]
  )

  const [changing] = useState(false)

  // Backward compat: provide follow/unfollow
  const follow = async (pubkey: string) => followPublicly(pubkey)

  return (
    <FollowListContext.Provider
      value={{
        followingSet,
        follow,
        followPublicly,
        followPrivately,
        unfollow,
        getFollowType,
        switchToPublicFollow,
        switchToPrivateFollow
      }}
    >
      {children}
    </FollowListContext.Provider>
  )
}

// Backward compat export
export { FollowListProvider as default }
