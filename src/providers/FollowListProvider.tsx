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
  followingPubkeys: string[]
  publicFollowingSet: Set<string>
  privateFollowingSet: Set<string>
  changing: boolean
  isFollowingListReady: boolean
  canEdit: boolean
  hasPublicFollows: boolean
  hasDecryptError: boolean
  follow: (pubkey: string) => Promise<void>
  followPublicly: (pubkey: string) => Promise<void>
  followPrivately: (pubkey: string) => Promise<void>
  unfollow: (pubkey: string) => Promise<void>
  getFollowType: (pubkey: string) => 'public' | 'private' | null
  switchToPublicFollow: (pubkey: string) => Promise<void>
  switchToPrivateFollow: (pubkey: string) => Promise<void>
  convertPublicFollowsToPrivate: () => Promise<number>
}

const FollowListContext = createContext<TFollowListContext | undefined>(undefined)

export const useFollowList = () => {
  const context = useContext(FollowListContext)
  if (!context) {
    throw new Error('useFollowList must be used within a FollowListProvider')
  }
  return context
}

type TDecryptedFollowList = {
  id: string
  tags: string[][]
  wasNip04: boolean
  failed: boolean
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

  const [decrypted, setDecrypted] = useState<TDecryptedFollowList>()
  const [finishedMigrationId, setFinishedMigrationId] = useState<string>()
  const [changing, setChanging] = useState(false)
  const changingRef = useRef(false)
  const migrationInProgressRef = useRef(false)
  const currentAccountPubkey = useRef(accountPubkey)
  currentAccountPubkey.current = accountPubkey

  const activeEvent = followListEvent?.pubkey === accountPubkey ? followListEvent : null
  const activeDecrypted = decrypted?.id === activeEvent?.id ? decrypted : undefined
  const privateTags = activeDecrypted?.tags
  const publicFollowingSet = useMemo(
    () => new Set(getPubkeysFromPTags(activeEvent?.tags ?? [])),
    [activeEvent]
  )
  const privateFollowingSet = useMemo(
    () => new Set(getPubkeysFromPTags(privateTags ?? [])),
    [privateTags]
  )
  const followingPubkeys = useMemo(() => {
    const pubkeys = Array.from(publicFollowingSet)
    const seen = new Set(pubkeys)
    privateFollowingSet.forEach((pubkey) => {
      if (!seen.has(pubkey)) {
        seen.add(pubkey)
        pubkeys.push(pubkey)
      }
    })
    return pubkeys
  }, [publicFollowingSet, privateFollowingSet])
  const followingSet = useMemo(() => new Set(followingPubkeys), [followingPubkeys])

  const needsMigration = !!(
    isAccountDataComplete &&
    activeEvent &&
    activeDecrypted &&
    !activeDecrypted.failed &&
    activeEvent.id !== finishedMigrationId &&
    activeDecrypted.wasNip04 &&
    activeDecrypted.tags.length > 0
  )
  const hasDecryptError = !!activeDecrypted?.failed
  const isFollowingListReady = !!isAccountDataReady && (!activeEvent || !!activeDecrypted)
  const canEdit =
    isAccountDataReady &&
    !needsMigration &&
    !hasDecryptError &&
    (activeEvent ? Boolean(activeDecrypted) : true)

  const getPrivateTags = useCallback(
    async (event: Event): Promise<{ privateTags: string[][]; wasNip04: boolean }> => {
      if (!event.content) return { privateTags: [], wasNip04: false }

      const wasNip04 = event.content.includes('?iv=')
      const storedPlainText = await indexedDb.getDecryptedContent(event.id)
      let plainText: string
      if (storedPlainText) {
        plainText = storedPlainText
      } else {
        // NIP-44 decryption fails for legacy NIP-02 relay maps and unknown content.
        // Callers must treat that as an error and must not overwrite the content.
        plainText = wasNip04
          ? await nip04Decrypt(event.pubkey, event.content)
          : await nip44Decrypt(event.pubkey, event.content)
      }

      const privateTags = z.array(z.array(z.string())).parse(JSON.parse(plainText))
      if (!storedPlainText) {
        await indexedDb.putDecryptedContent(event.id, plainText)
      }
      return { privateTags, wasNip04 }
    },
    [nip04Decrypt, nip44Decrypt]
  )

  useEffect(() => {
    let cancelled = false
    if (!activeEvent) {
      setDecrypted(undefined)
      return
    }

    const decrypt = async () => {
      try {
        const { privateTags: tags, wasNip04 } = await getPrivateTags(activeEvent)
        if (cancelled) return
        setDecrypted({ id: activeEvent.id, tags, wasNip04, failed: false })
      } catch (error) {
        console.error('[FollowList] Failed to decrypt follow list content', error)
        if (cancelled) return
        setDecrypted({ id: activeEvent.id, tags: [], wasNip04: false, failed: true })
      }
    }
    void decrypt()
    return () => {
      cancelled = true
    }
  }, [activeEvent, getPrivateTags])

  useEffect(() => {
    if (!isAccountDataReady || !needsMigration || !activeEvent || !activeDecrypted) return
    if (migrationInProgressRef.current) return

    migrationInProgressRef.current = true
    const migrationEventId = activeEvent.id
    const migrate = async () => {
      try {
        const latest = await client.fetchFollowListEvent(activeEvent.pubkey, false)
        if (
          !latest ||
          latest.id !== migrationEventId ||
          currentAccountPubkey.current !== activeEvent.pubkey
        ) {
          return
        }
        const { privateTags: tags } = await getPrivateTags(latest)
        if (currentAccountPubkey.current !== activeEvent.pubkey) return
        const cipherText = await nip44Encrypt(latest.pubkey, JSON.stringify(tags))
        if (currentAccountPubkey.current !== activeEvent.pubkey) return
        const newDraft = createFollowListDraftEvent(latest.tags, cipherText)
        newDraft.created_at = Math.max(newDraft.created_at, latest.created_at + 1)
        const newEvent = await publish(newDraft)
        if (currentAccountPubkey.current !== activeEvent.pubkey) return
        await updateFollowListEvent(newEvent, tags)
      } catch (error) {
        console.error('[FollowList] Failed to migrate to NIP-44', error)
      } finally {
        migrationInProgressRef.current = false
        setFinishedMigrationId(migrationEventId)
      }
    }
    void migrate()
  }, [
    isAccountDataReady,
    needsMigration,
    activeEvent,
    activeDecrypted,
    getPrivateTags,
    nip44Encrypt,
    publish,
    updateFollowListEvent
  ])

  const getFollowType = useCallback(
    (pubkey: string): 'public' | 'private' | null => {
      if (privateFollowingSet.has(pubkey)) return 'private'
      if (publicFollowingSet.has(pubkey)) return 'public'
      return null
    },
    [privateFollowingSet, publicFollowingSet]
  )

  const publishWithPrivateTags = useCallback(
    async (tags: string[][], privateTags: string[][], previousEvent?: Event | null) => {
      if (!accountPubkey) throw new Error('You need to login first')
      const content = privateTags.length
        ? await nip44Encrypt(accountPubkey, JSON.stringify(privateTags))
        : ''
      if (currentAccountPubkey.current !== accountPubkey) throw new Error('Account changed')
      const draft = createFollowListDraftEvent(tags, content)
      draft.created_at = Math.max(draft.created_at, (previousEvent?.created_at ?? 0) + 1)
      const event = await publish(draft)
      if (currentAccountPubkey.current !== accountPubkey) return
      await updateFollowListEvent(event, privateTags)
    },
    [accountPubkey, nip44Encrypt, publish, updateFollowListEvent]
  )

  const fetchLatestFollowListEvent = useCallback(async (pubkey: string) => {
    const remote = await client.fetchFollowListEvent(pubkey)
    const cached = await indexedDb.getReplaceableEvent(pubkey, 3)
    if (cached && (!remote || cached.created_at >= remote.created_at)) return cached
    return remote
  }, [])

  const checkFollowListEvent = useCallback(
    async (followListEvent: Event | null) => {
      if (!followListEvent) {
        const result = await dialogService.confirm(t('FollowListNotFoundConfirmation'))
        if (!result) throw new Error('Follow list not found')
      }
    },
    [t]
  )

  const withChanging = useCallback(async (action: () => Promise<void>) => {
    if (changingRef.current) return
    changingRef.current = true
    setChanging(true)
    try {
      await action()
    } finally {
      changingRef.current = false
      setChanging(false)
    }
  }, [])

  const followPublicly = useCallback(
    (pubkey: string) =>
      withChanging(async () => {
        if (!accountPubkey) return
        try {
          const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
          await checkFollowListEvent(followListEvent)
          if (currentAccountPubkey.current !== accountPubkey) return
          const { privateTags } = followListEvent
            ? await getPrivateTags(followListEvent)
            : { privateTags: [] as string[][] }
          if (currentAccountPubkey.current !== accountPubkey) return

          const existingTags = followListEvent?.tags ?? []
          const alreadyPublic = existingTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          const alreadyPrivate = privateTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          if (alreadyPublic && !alreadyPrivate) return

          const newTags = alreadyPublic ? existingTags : existingTags.concat([['p', pubkey]])
          const newPrivateTags = privateTags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
        } catch (error) {
          formatError(error).forEach((err) =>
            toast.error(t('Failed to follow') + ': ' + err, { duration: 10_000 })
          )
        }
      }),
    [
      accountPubkey,
      withChanging,
      fetchLatestFollowListEvent,
      checkFollowListEvent,
      getPrivateTags,
      publishWithPrivateTags,
      t
    ]
  )

  const followPrivately = useCallback(
    (pubkey: string) =>
      withChanging(async () => {
        if (!accountPubkey) return
        try {
          const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
          await checkFollowListEvent(followListEvent)
          if (currentAccountPubkey.current !== accountPubkey) return
          const { privateTags } = followListEvent
            ? await getPrivateTags(followListEvent)
            : { privateTags: [] as string[][] }
          if (currentAccountPubkey.current !== accountPubkey) return

          const existingTags = followListEvent?.tags ?? []
          const alreadyPublic = existingTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          const alreadyPrivate = privateTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          if (alreadyPrivate && !alreadyPublic) return

          const newTags = existingTags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          const newPrivateTags = alreadyPrivate
            ? privateTags
            : privateTags.concat([['p', pubkey]])
          await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
        } catch (error) {
          formatError(error).forEach((err) =>
            toast.error(t('Failed to follow') + ': ' + err, { duration: 10_000 })
          )
        }
      }),
    [
      accountPubkey,
      withChanging,
      fetchLatestFollowListEvent,
      checkFollowListEvent,
      getPrivateTags,
      publishWithPrivateTags,
      t
    ]
  )

  const unfollow = useCallback(
    (pubkey: string) =>
      withChanging(async () => {
        if (!accountPubkey) return
        try {
          const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
          if (!followListEvent) return
          if (currentAccountPubkey.current !== accountPubkey) return
          const { privateTags } = await getPrivateTags(followListEvent)
          if (currentAccountPubkey.current !== accountPubkey) return

          const newTags = followListEvent.tags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          const newPrivateTags = privateTags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
        } catch (error) {
          formatError(error).forEach((err) =>
            toast.error(t('Failed to unfollow') + ': ' + err, { duration: 10_000 })
          )
        }
      }),
    [
      accountPubkey,
      withChanging,
      fetchLatestFollowListEvent,
      getPrivateTags,
      publishWithPrivateTags,
      t
    ]
  )

  const switchToPublicFollow = useCallback(
    (pubkey: string) =>
      withChanging(async () => {
        if (!accountPubkey) return
        try {
          const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
          if (!followListEvent) return
          if (currentAccountPubkey.current !== accountPubkey) return
          const { privateTags } = await getPrivateTags(followListEvent)
          if (currentAccountPubkey.current !== accountPubkey) return

          const wasPrivate = privateTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          if (!wasPrivate) return
          const newPrivateTags = privateTags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          const alreadyPublic = followListEvent.tags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          const newTags = alreadyPublic
            ? followListEvent.tags
            : followListEvent.tags.concat([['p', pubkey]])
          await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
        } catch (error) {
          formatError(error).forEach((err) =>
            toast.error(t('Failed to switch follow visibility') + ': ' + err, {
              duration: 10_000
            })
          )
        }
      }),
    [
      accountPubkey,
      withChanging,
      fetchLatestFollowListEvent,
      getPrivateTags,
      publishWithPrivateTags,
      t
    ]
  )

  const switchToPrivateFollow = useCallback(
    (pubkey: string) =>
      withChanging(async () => {
        if (!accountPubkey) return
        try {
          const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
          if (!followListEvent) return
          if (currentAccountPubkey.current !== accountPubkey) return
          const { privateTags } = await getPrivateTags(followListEvent)
          if (currentAccountPubkey.current !== accountPubkey) return

          const wasPublic = followListEvent.tags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          if (!wasPublic) return
          const newTags = followListEvent.tags.filter(
            ([tagName, tagValue]) => tagName !== 'p' || tagValue !== pubkey
          )
          const alreadyPrivate = privateTags.some(
            ([tagName, tagValue]) => tagName === 'p' && tagValue === pubkey
          )
          const newPrivateTags = alreadyPrivate
            ? privateTags
            : privateTags.concat([['p', pubkey]])
          await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
        } catch (error) {
          formatError(error).forEach((err) =>
            toast.error(t('Failed to switch follow visibility') + ': ' + err, {
              duration: 10_000
            })
          )
        }
      }),
    [
      accountPubkey,
      withChanging,
      fetchLatestFollowListEvent,
      getPrivateTags,
      publishWithPrivateTags,
      t
    ]
  )

  const convertPublicFollowsToPrivate = useCallback(async (): Promise<number> => {
    if (!accountPubkey || changingRef.current) return 0
    changingRef.current = true
    setChanging(true)
    try {
      const followListEvent = await fetchLatestFollowListEvent(accountPubkey)
      if (!followListEvent) return 0
      if (currentAccountPubkey.current !== accountPubkey) return 0
      const { privateTags } = await getPrivateTags(followListEvent)
      if (currentAccountPubkey.current !== accountPubkey) return 0

      const publicPubkeys = getPubkeysFromPTags(followListEvent.tags)
      if (!publicPubkeys.length) return 0

      const newPrivateTags = [...privateTags]
      const seen = new Set(getPubkeysFromPTags(newPrivateTags))
      for (const pubkey of publicPubkeys) {
        if (seen.has(pubkey)) continue
        seen.add(pubkey)
        newPrivateTags.push(['p', pubkey])
      }
      const newTags = followListEvent.tags.filter(([tagName]) => tagName !== 'p')
      await publishWithPrivateTags(newTags, newPrivateTags, followListEvent)
      return publicPubkeys.length
    } catch (error) {
      formatError(error).forEach((err) =>
        toast.error(t('Failed to convert public follows') + ': ' + err, { duration: 10_000 })
      )
      return 0
    } finally {
      changingRef.current = false
      setChanging(false)
    }
  }, [
    accountPubkey,
    fetchLatestFollowListEvent,
    getPrivateTags,
    publishWithPrivateTags,
    t
  ])

  const follow = useCallback((pubkey: string) => followPublicly(pubkey), [followPublicly])
  const hasPublicFollows = publicFollowingSet.size > 0

  return (
    <FollowListContext.Provider
      value={{
        followingSet,
        followingPubkeys,
        publicFollowingSet,
        privateFollowingSet,
        changing,
        isFollowingListReady,
        canEdit,
        hasDecryptError,
        hasPublicFollows,
        follow,
        followPublicly,
        followPrivately,
        unfollow,
        getFollowType,
        switchToPublicFollow,
        switchToPrivateFollow,
        convertPublicFollowsToPrivate
      }}
    >
      {children}
    </FollowListContext.Provider>
  )
}
