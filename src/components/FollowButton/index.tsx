import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { useFollowList } from '@/providers/FollowListProvider'
import { useNostr } from '@/providers/NostrProvider'
import { useUserPreferences } from '@/providers/UserPreferencesProvider'
import { Loader, Lock, UserPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

export default function FollowButton({ pubkey }: { pubkey: string }) {
  const { t } = useTranslation()
  const { pubkey: accountPubkey, checkLogin } = useNostr()
  const { followPrivatelyByDefault } = useUserPreferences()
  const {
    followingSet,
    followPublicly,
    followPrivately,
    unfollow,
    getFollowType,
    changing
  } = useFollowList()
  const [updating, setUpdating] = useState(false)
  const [hover, setHover] = useState(false)
  const isFollowing = useMemo(() => followingSet.has(pubkey), [followingSet, pubkey])
  const followType = useMemo(() => getFollowType(pubkey), [getFollowType, pubkey])

  if (!accountPubkey || (pubkey && pubkey === accountPubkey)) return null

  const handleFollowPublicly = async (e: React.MouseEvent) => {
    e.stopPropagation()
    checkLogin(async () => {
      if (isFollowing) return
      setUpdating(true)
      try {
        await followPublicly(pubkey)
      } finally {
        setUpdating(false)
      }
    })
  }

  const handleFollowPrivately = async (e: React.MouseEvent) => {
    e.stopPropagation()
    checkLogin(async () => {
      if (isFollowing) return
      setUpdating(true)
      try {
        await followPrivately(pubkey)
      } finally {
        setUpdating(false)
      }
    })
  }

  const handleUnfollow = async (e: React.MouseEvent) => {
    e.stopPropagation()
    checkLogin(async () => {
      if (!isFollowing) return
      setUpdating(true)
      try {
        await unfollow(pubkey)
      } finally {
        setUpdating(false)
      }
    })
  }

  if (isFollowing) {
    return (
      <div onClick={(e) => e.stopPropagation()}>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              className="min-w-28 rounded-full"
              variant={hover ? 'destructive' : 'secondary'}
              disabled={updating || changing}
              onMouseEnter={() => setHover(true)}
              onMouseLeave={() => setHover(false)}
            >
              {updating ? (
                <Loader className="animate-spin" />
              ) : hover ? (
                t('Unfollow')
              ) : followType === 'private' ? (
                <>
                  <Lock className="me-1 size-4" />
                  {t('buttonFollowing')}
                </>
              ) : (
                t('buttonFollowing')
              )}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('Unfollow')}?</AlertDialogTitle>
              <AlertDialogDescription>
                {t('Are you sure you want to unfollow this user?')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={handleUnfollow} variant="destructive">
                {t('Unfollow')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    )
  }

  const followOptions = followPrivatelyByDefault
    ? [
        { key: 'private', icon: Lock, label: t('Follow privately'), onClick: handleFollowPrivately },
        { key: 'public', icon: UserPlus, label: t('Follow publicly'), onClick: handleFollowPublicly }
      ]
    : [
        { key: 'public', icon: UserPlus, label: t('Follow publicly'), onClick: handleFollowPublicly },
        { key: 'private', icon: Lock, label: t('Follow privately'), onClick: handleFollowPrivately }
      ]

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="min-w-28 rounded-full" disabled={updating || changing}>
          {updating ? <Loader className="animate-spin" /> : t('Follow')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {followOptions.map((option) => {
          const Icon = option.icon
          return (
            <DropdownMenuItem key={option.key} onClick={option.onClick}>
              <Icon className="me-2 size-4" />
              {option.label}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}