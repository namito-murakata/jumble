import { Button } from '@/components/ui/button'
import UserAvatar from '@/components/UserAvatar'
import Username from '@/components/Username'
import Nip05 from '@/components/Nip05'
import ProfileList from '@/components/ProfileList'
import { useFetchFollowings, useFetchProfile } from '@/hooks'
import SecondaryPageLayout from '@/layouts/SecondaryPageLayout'
import { useFollowList } from '@/providers/FollowListProvider'
import { useNostr } from '@/providers/NostrProvider'
import { Loader, Lock, Unlock } from 'lucide-react'
import { forwardRef, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

const FollowingListPage = forwardRef(({ id, index }: { id?: string; index?: number }, ref) => {
  const { t } = useTranslation()
  const { profile } = useFetchProfile(id)
  const { pubkey: accountPubkey } = useNostr()

  const { followings } = useFetchFollowings(profile?.pubkey)
  const isOwnProfile = !!accountPubkey && profile?.pubkey === accountPubkey

  if (isOwnProfile) {
    return (
      <SecondaryPageLayout
        ref={ref}
        index={index}
        title={
          profile?.username
            ? t("username's following", { username: profile.username })
            : t('Following')
        }
        displayScrollToTopButton
      >
        <OwnFollowingList />
      </SecondaryPageLayout>
    )
  }

  return (
    <SecondaryPageLayout
      ref={ref}
      index={index}
      title={
        profile?.username
          ? t("username's following", { username: profile.username })
          : t('Following')
      }
      displayScrollToTopButton
    >
      <ProfileList pubkeys={followings} />
    </SecondaryPageLayout>
  )
})

function OwnFollowingList() {
  const { followingPubkeys } = useFollowList()
  const [visiblePubkeys, setVisiblePubkeys] = useState<string[]>([])
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setVisiblePubkeys(followingPubkeys.slice(0, 10))
  }, [followingPubkeys])

  useEffect(() => {
    const options = { root: null, rootMargin: '10px', threshold: 1 }
    const observerInstance = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && followingPubkeys.length > visiblePubkeys.length) {
        setVisiblePubkeys((prev) => [
          ...prev,
          ...followingPubkeys.slice(prev.length, prev.length + 10)
        ])
      }
    }, options)

    const currentBottomRef = bottomRef.current
    if (currentBottomRef) observerInstance.observe(currentBottomRef)
    return () => {
      if (observerInstance && currentBottomRef) observerInstance.unobserve(currentBottomRef)
    }
  }, [visiblePubkeys, followingPubkeys])

  return (
    <div className="space-y-2 px-4 pt-2">
      {visiblePubkeys.map((pubkey, index) => (
        <OwnFollowingItem key={`${index}-${pubkey}`} pubkey={pubkey} />
      ))}
      {followingPubkeys.length > visiblePubkeys.length && <div ref={bottomRef} />}
    </div>
  )
}

function OwnFollowingItem({ pubkey }: { pubkey: string }) {
  const { getFollowType, switchToPublicFollow, switchToPrivateFollow, changing } = useFollowList()
  const followType = useMemo(() => getFollowType(pubkey), [pubkey, getFollowType])
  const [switching, setSwitching] = useState(false)

  return (
    <div className="flex h-14 items-center gap-2">
      <UserAvatar userId={pubkey} className="shrink-0" />
      <div className="w-full overflow-hidden">
        <div className="flex items-center gap-2">
          <Username userId={pubkey} className="w-fit max-w-full truncate font-semibold" skeletonClassName="h-4" />
        </div>
        <Nip05 pubkey={pubkey} />
      </div>
      <div className="flex items-center gap-2">
        {switching ? (
          <Button disabled variant="ghost" size="icon">
            <Loader className="animate-spin" />
          </Button>
        ) : followType === 'private' ? (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              if (switching) return
              setSwitching(true)
              switchToPublicFollow(pubkey).finally(() => setSwitching(false))
            }}
            disabled={changing}
          >
            <Lock className="text-green-400" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              if (switching) return
              setSwitching(true)
              switchToPrivateFollow(pubkey).finally(() => setSwitching(false))
            }}
            disabled={changing}
          >
            <Unlock className="text-muted-foreground" />
          </Button>
        )}
      </div>
    </div>
  )
}

FollowingListPage.displayName = 'FollowingListPage'
export default FollowingListPage