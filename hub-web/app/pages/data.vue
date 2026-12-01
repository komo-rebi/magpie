<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui'
import type { HubPost, HubProfile, HubGroup, Platform } from '~/types'
import { PLATFORMS } from '~/types'

useSeoMeta({ title: '采集数据 · Magpie 采集中心' })

type Tab = 'posts' | 'profiles' | 'groups'
const tab = ref<Tab>('posts')
const platform = ref('all')
const limit = ref(100)

const platformOptions = [{ label: '全部平台', value: 'all' }, ...PLATFORMS.map((p) => ({ label: p, value: p }))]
/** USelect 不允许空串 value（Nuxt UI 4 硬校验，空串=清空语义）——全部平台用哨兵值 'all' */
const platformQuery = computed(() => (platform.value && platform.value !== 'all' ? platform.value : ''))

const posts = useFetch<{ posts: HubPost[] }>('/hub-api/data/posts', {
  query: computed(() => ({ ...(platformQuery.value ? { platform: platformQuery.value } : {}), limit: limit.value })),
  watch: [platformQuery, limit, tab],
  lazy: true
})
const profiles = useFetch<{ profiles: HubProfile[] }>('/hub-api/data/profiles', {
  query: computed(() => ({ ...(platformQuery.value ? { platform: platformQuery.value } : {}), limit: limit.value })),
  watch: [platformQuery, limit, tab],
  lazy: true
})
const groups = useFetch<{ groups: HubGroup[] }>('/hub-api/data/groups', {
  query: computed(() => ({ ...(platformQuery.value ? { platform: platformQuery.value } : {}), limit: limit.value })),
  watch: [platformQuery, limit, tab],
  lazy: true
})

function activeFetch(t: Tab) {
  return t === 'posts' ? posts : t === 'profiles' ? profiles : groups
}

function refresh() {
  activeFetch(tab.value).refresh()
}

function metricsText(m: Record<string, number> | null): string {
  if (!m) return '—'
  const map: Record<string, string> = { like: '赞', comment: '评', share: '享', repost: '转', view: '看' }
  return Object.entries(m)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${map[k] ?? k} ${v}`)
    .join(' · ') || '—'
}

function statsText(m: Record<string, number> | null): string {
  if (!m) return '—'
  return Object.entries(m)
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ') || '—'
}

const postColumns: TableColumn<HubPost>[] = [
  {
    accessorKey: 'title',
    header: '内容',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col gap-0.5 min-w-0 max-w-xl' }, [
        h('span', { class: 'text-sm text-toned truncate', title: row.original.title ?? '' }, row.original.title || '(无标题)'),
        h('span', { class: 'text-xs text-muted line-clamp-1', title: row.original.content_text ?? '' }, row.original.content_text ?? '')
      ])
  },
  {
    accessorKey: 'author_name',
    header: '作者',
    meta: { class: { th: 'w-32' } },
    cell: ({ row }) => h('span', { class: 'text-sm text-muted truncate block max-w-32' }, row.original.author_name ?? '—')
  },
  {
    // 媒体列（2026-11-25 用户拍板）：图片/视频数徽标，点击弹全屏预览
    accessorKey: 'media',
    header: '媒体',
    meta: { class: { th: 'w-28' } },
    cell: ({ row }) => {
      const m = parseMedia(row.original.media)
      const nodes: ReturnType<typeof h>[] = []
      if (m.images.length)
        nodes.push(
          h(
            'button',
            {
              class: 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-primary/10 text-primary text-xs hover:bg-primary/20 cursor-pointer',
              title: '点击预览图片',
              onClick: () => openViewer(m.images, 0)
            },
            [h('span', '🖼'), h('span', String(m.images.length))]
          )
        )
      if (m.videos.length)
        nodes.push(
          h(
            'button',
            {
              class: 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-rose-500/10 text-rose-500 text-xs hover:bg-rose-500/20 cursor-pointer',
              title: '含视频，切到社交流播放',
              onClick: () => {
                tab.value = 'posts'
                postView.value = 'feed'
              }
            },
            [h('span', '🎬'), h('span', String(m.videos.length))]
          )
        )
      return nodes.length ? h('div', { class: 'flex items-center gap-1' }, nodes) : h('span', { class: 'text-xs text-dimmed' }, '—')
    }
  },
  { accessorKey: 'platform', header: '平台', meta: { class: { th: 'w-28' } }, cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform }) },
  {
    accessorKey: 'metrics',
    header: '互动',
    meta: { class: { th: 'w-40' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-muted' }, metricsText(row.original.metrics))
  },
  {
    accessorKey: 'published_at',
    header: '发布',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.published_at))
  },
  {
    accessorKey: 'last_updated_at',
    header: '采集',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.last_updated_at))
  }
]

const profileColumns: TableColumn<HubProfile>[] = [
  { accessorKey: 'platform', header: '平台', meta: { class: { th: 'w-28' } }, cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform }) },
  {
    accessorKey: 'name',
    header: '账号',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col' }, [
        h('span', { class: 'text-sm text-toned' }, row.original.name ?? row.original.account_ref),
        h('span', { class: 'text-xs text-dimmed' }, row.original.username ?? row.original.account_ref)
      ])
  },
  {
    accessorKey: 'stats',
    header: '指标',
    cell: ({ row }) => h('span', { class: 'text-xs text-muted' }, statsText(row.original.stats))
  },
  {
    accessorKey: 'last_updated_at',
    header: '采集',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.last_updated_at))
  }
]

const groupColumns: TableColumn<HubGroup>[] = [
  { accessorKey: 'platform', header: '平台', meta: { class: { th: 'w-28' } }, cell: ({ row }) => h(PlatformBadge, { platform: row.original.platform }) },
  {
    accessorKey: 'name',
    header: '群组',
    cell: ({ row }) =>
      h('div', { class: 'flex flex-col' }, [
        h('span', { class: 'text-sm text-toned truncate max-w-72' }, row.original.name ?? row.original.group_ref),
        h('span', { class: 'text-xs text-dimmed truncate max-w-72 font-mono', title: row.original.group_ref }, row.original.group_ref)
      ])
  },
  {
    accessorKey: 'member_count',
    header: '成员数',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-sm' }, row.original.member_count != null ? row.original.member_count.toLocaleString() : '—')
  },
  {
    accessorKey: 'description',
    header: '简介',
    cell: ({ row }) => h('span', { class: 'text-xs text-muted line-clamp-1 max-w-96', title: row.original.description ?? '' }, row.original.description ?? '—')
  },
  {
    accessorKey: 'last_updated_at',
    header: '采集',
    meta: { class: { th: 'w-24' } },
    cell: ({ row }) => h('span', { class: 'text-xs text-dimmed' }, fmtTime(row.original.last_updated_at))
  }
]

const tabs = [
  { label: `帖子（${posts.data.value?.posts.length ?? 0}）`, value: 'posts', icon: 'i-lucide-file-text' },
  { label: `账号资料（${profiles.data.value?.profiles.length ?? 0}）`, value: 'profiles', icon: 'i-lucide-user-round' },
  { label: `群组（${groups.data.value?.groups.length ?? 0}）`, value: 'groups', icon: 'i-lucide-users' }
]

// ---- 社交 feed 视图（2026-11-25 用户：聚合展示成社交平台上的样子） ----
const postView = ref<'feed' | 'table'>('feed')

interface PostVideo { url: string; coverUrl?: string | null }
interface PostMedia { links?: string[] | null; images?: string[]; videos: PostVideo[] }

/** media 兼容解析：videos 历史上存过裸 URL 字符串数组，2026-11-25 起契约口径为 [{url, coverUrl}] */
function parseMedia(raw: unknown): PostMedia {
  if (!raw || typeof raw !== 'object') return { images: [], videos: [] }
  const m = raw as Record<string, unknown>
  const vids: PostVideo[] = Array.isArray(m.videos)
    ? (m.videos as unknown[]).map((v) => (typeof v === 'string' ? { url: v, coverUrl: null } : ({ url: String(v?.url ?? ''), coverUrl: (v as PostVideo)?.coverUrl ?? null } as PostVideo))).filter((v) => v.url)
    : []
  return {
    images: Array.isArray(m.images) ? (m.images as string[]) : [],
    videos: vids
  }
}

// ---- 真实头像（2026-11-25 用户：用 profiles.avatar_url 渲染，失败回退字母块） ----
const brokenAvatars = ref(new Set<string>())
function avatarKey(p: HubPost): string {
  return `${p.platform}:${p.author_name ?? ''}:${p.author_url ?? ''}`
}
function handleOf(url: string | null): string {
  if (!url) return ''
  try {
    const seg = new URL(url).pathname.split('/').filter(Boolean)[0] ?? ''
    return decodeURIComponent(seg).toLowerCase()
  } catch {
    return ''
  }
}
const profileAvatarMap = computed(() => {
  const map = new Map<string, string>()
  for (const pf of profiles.data.value?.profiles ?? []) {
    if (!pf.avatar_url) continue
    const u = (pf.username ?? '').toLowerCase()
    const a = (pf.account_ref ?? '').toLowerCase()
    const n = (pf.name ?? '').toLowerCase()
    if (u && !map.has(`u:${pf.platform}:${u}`)) map.set(`u:${pf.platform}:${u}`, pf.avatar_url)
    if (a && !map.has(`u:${pf.platform}:${a}`)) map.set(`u:${pf.platform}:${a}`, pf.avatar_url)
    if (n && !map.has(`n:${pf.platform}:${n}`)) map.set(`n:${pf.platform}:${n}`, pf.avatar_url)
  }
  return map
})
function profileAvatar(p: HubPost): string | null {
  const key = avatarKey(p)
  if (brokenAvatars.value.has(key)) return null
  const map = profileAvatarMap.value
  const h = handleOf(p.author_url)
  if (h && map.get(`u:${p.platform}:${h}`)) return map.get(`u:${p.platform}:${h}`)! ?? null
  const n = (p.author_name ?? '').toLowerCase()
  if (n) return map.get(`n:${p.platform}:${n}`) ?? null
  return null
}

// ---- 全屏媒体预览（2026-11-25 用户：图片点击全屏，多图左右切换） ----
const viewer = ref<{ imgs: string[]; idx: number } | null>(null)
function openViewer(imgs: string[], idx = 0) {
  if (imgs.length) viewer.value = { imgs, idx }
}
function viewerStep(d: number) {
  if (!viewer.value) return
  const n = viewer.value.imgs.length
  viewer.value.idx = (viewer.value.idx + d + n) % n
}
function onViewerKey(e: KeyboardEvent) {
  if (!viewer.value) return
  if (e.key === 'Escape') viewer.value = null
  else if (e.key === 'ArrowRight') viewerStep(1)
  else if (e.key === 'ArrowLeft') viewerStep(-1)
}
onMounted(() => window.addEventListener('keydown', onViewerKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onViewerKey))

const AVATAR_GRADS = [
  'linear-gradient(135deg,#6d5aec,#08a6c9)',
  'linear-gradient(135deg,#f59e0b,#f43f5e)',
  'linear-gradient(135deg,#10b981,#08a6c9)',
  'linear-gradient(135deg,#6366f1,#ec4899)',
  'linear-gradient(135deg,#f43f5e,#f59e0b)'
]

function avatarStyle(name: string | null): string {
  const s = name ?? '?'
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return `background:${AVATAR_GRADS[h % AVATAR_GRADS.length]}`
}

function fmtCount(n: number | undefined): string {
  if (!n) return '0'
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

const PLATFORM_META: Record<string, { label: string; color: string }> = {
  facebook: { label: 'Facebook', color: '#1877f2' },
  x: { label: 'X', color: '#0f1419' },
  instagram: { label: 'Instagram', color: '#e4405f' },
  threads: { label: 'Threads', color: '#0f1419' },
  reddit: { label: 'Reddit', color: '#ff4500' },
  youtube: { label: 'YouTube', color: '#ff0000' }
}
</script>

<template>
  <UDashboardPanel>
    <template #header>
      <UDashboardNavbar title="采集数据">
        <template #right>
          <USelect v-model="platform" :items="platformOptions" class="w-36" />
          <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" @click="refresh()" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex items-center gap-3 mb-4">
        <UTabs v-model="tab" :items="tabs" variant="pill" class="w-fit" />
        <div v-if="tab === 'posts'" class="ml-auto flex items-center gap-1 bg-elevated border border-default rounded-lg p-0.5">
          <button
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer"
            :class="postView === 'feed' ? 'bg-primary/10 text-primary' : 'text-muted hover:text-default'"
            @click="postView = 'feed'"
          >
            <UIcon name="i-lucide-layout-grid" class="size-3.5" /> 社交流
          </button>
          <button
            class="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer"
            :class="postView === 'table' ? 'bg-primary/10 text-primary' : 'text-muted hover:text-default'"
            @click="postView = 'table'"
          >
            <UIcon name="i-lucide-table" class="size-3.5" /> 表格
          </button>
        </div>
      </div>

      <!-- 社交 feed 视图：像社交平台一样聚合展示每条采集内容 -->
      <div v-if="tab === 'posts' && postView === 'feed'" class="mx-auto max-w-2xl flex flex-col gap-4">
        <div v-if="posts.status.value === 'pending'" class="text-center text-sm text-muted py-12">加载中…</div>
        <div v-else-if="!(posts.data.value?.posts ?? []).length" class="text-center text-sm text-muted py-12">暂无帖子数据</div>
        <article
          v-for="p in posts.data.value?.posts ?? []"
          :key="`${p.platform}-${p.post_id}`"
          class="bg-elevated border border-default rounded-xl shadow-sm hover:shadow-md transition-shadow"
        >
          <!-- 卡片头：真实头像（加载失败回退字母块）+ 作者 + 平台 + 时间 -->
          <header class="flex items-center gap-3 px-4 pt-4 pb-3">
            <img
              v-if="profileAvatar(p)"
              :src="profileAvatar(p)!" loading="lazy" alt=""
              class="size-10 rounded-full object-cover shrink-0 bg-accented ring-1 ring-default"
              @error="brokenAvatars.add(avatarKey(p))"
            />
            <div v-else class="size-10 rounded-full grid place-items-center text-white font-bold text-base shrink-0" :style="avatarStyle(p.author_name)">
              {{ (p.author_name ?? '?').slice(0, 1) }}
            </div>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-sm font-semibold text-highlighted truncate">{{ p.author_name ?? '(未知作者)' }}</span>
                <span class="inline-flex items-center gap-1.5">
                  <PlatformIcon :platform="p.platform" :size="14" />
                  <span class="text-[11px] font-medium text-muted">{{ PLATFORM_META[p.platform]?.label ?? p.platform }}</span>
                </span>
              </div>
              <div class="text-xs text-dimmed mt-0.5 flex items-center gap-2">
                <UIcon name="i-lucide-clock-3" class="size-3" />
                发布 {{ fmtTime(p.published_at) }} · 采集 {{ fmtTime(p.last_updated_at) }}
              </div>
            </div>
            <a
              v-if="p.url"
              :href="p.url" target="_blank" rel="noopener"
              class="shrink-0 inline-flex items-center gap-1 text-xs text-muted hover:text-primary px-2 py-1 rounded-lg border border-default hover:border-accented transition-colors"
            >
              <UIcon name="i-lucide-external-link" class="size-3" /> 原文
            </a>
          </header>

          <!-- 正文 -->
          <div v-if="p.title || p.content_text" class="px-4 pb-3">
            <h3 v-if="p.title" class="text-sm font-semibold text-default leading-snug mb-1.5">{{ p.title }}</h3>
            <p v-if="p.content_text" class="text-sm text-toned whitespace-pre-line leading-relaxed line-clamp-12">{{ p.content_text }}</p>
          </div>

          <!-- 媒体：图片九宫格（点击全屏预览）/ 视频（原生播放器 + poster） -->
          <div v-if="parseMedia(p.media).images.length || parseMedia(p.media).videos.length" class="px-4 pb-3">
            <div
              v-if="parseMedia(p.media).images.length"
              class="grid gap-1 rounded-xl overflow-hidden"
              :style="{ gridTemplateColumns: parseMedia(p.media).images.length === 1 ? '1fr' : 'repeat(2, 1fr)' }"
            >
              <button
                v-for="(img, i) in parseMedia(p.media).images.slice(0, 4)"
                :key="i"
                class="block bg-accented relative group cursor-zoom-in"
                :class="parseMedia(p.media).images.length === 1 ? 'aspect-video' : 'aspect-square'"
                @click="openViewer(parseMedia(p.media).images, i)"
              >
                <img :src="img" loading="lazy" class="w-full h-full object-cover transition-transform group-hover:scale-[1.03]" :alt="`媒体 ${i + 1}`" />
                <span
                  v-if="i === 3 && parseMedia(p.media).images.length > 4"
                  class="absolute inset-0 bg-black/55 text-white grid place-items-center text-lg font-semibold"
                >+{{ parseMedia(p.media).images.length - 4 }}</span>
              </button>
            </div>
            <video
              v-for="(vid, i) in parseMedia(p.media).videos"
              :key="`v${i}`"
              :src="vid.url"
              :poster="vid.coverUrl ?? undefined"
              controls controlslist="nodownload" preload="metadata" playsinline
              class="w-full max-h-96 rounded-xl bg-black mt-1"
            >您的浏览器不支持视频播放</video>
          </div>

          <!-- 底部：互动数 -->
          <footer v-if="p.metrics && Object.keys(p.metrics).length" class="flex items-center gap-5 px-4 py-2.5 border-t border-muted text-xs text-muted">
            <span v-if="p.metrics.likeCount || p.metrics.like" class="inline-flex items-center gap-1.5">
              <UIcon name="i-lucide-heart" class="size-3.5 text-rose-500" /> {{ fmtCount(p.metrics.likeCount ?? p.metrics.like) }}
            </span>
            <span v-if="p.metrics.commentCount || p.metrics.comment" class="inline-flex items-center gap-1.5">
              <UIcon name="i-lucide-message-circle" class="size-3.5 text-sky-500" /> {{ fmtCount(p.metrics.commentCount ?? p.metrics.comment) }}
            </span>
            <span v-if="p.metrics.shareCount || p.metrics.share || p.metrics.repostCount" class="inline-flex items-center gap-1.5">
              <UIcon name="i-lucide-share-2" class="size-3.5 text-emerald-500" /> {{ fmtCount(p.metrics.shareCount ?? p.metrics.share ?? p.metrics.repostCount) }}
            </span>
            <span v-if="p.group_ref" class="ml-auto truncate max-w-48 text-dimmed" :title="p.group_ref">
              <UIcon name="i-lucide-users-round" class="size-3 inline mr-1" />{{ p.group_ref }}
            </span>
          </footer>
        </article>
      </div>

      <template v-else>
        <UTable v-if="tab === 'posts'" :data="posts.data.value?.posts ?? []" :columns="postColumns" :loading="posts.status.value === 'pending'">
          <template #empty><div class="text-center text-sm text-muted py-8">暂无帖子数据</div></template>
        </UTable>
        <UTable v-else-if="tab === 'profiles'" :data="profiles.data.value?.profiles ?? []" :columns="profileColumns" :loading="profiles.status.value === 'pending'">
          <template #empty><div class="text-center text-sm text-muted py-8">暂无账号资料</div></template>
        </UTable>
        <UTable v-else :data="groups.data.value?.groups ?? []" :columns="groupColumns" :loading="groups.status.value === 'pending'">
          <template #empty><div class="text-center text-sm text-muted py-8">暂无群组数据</div></template>
        </UTable>
      </template>

      <p class="text-xs text-dimmed mt-4">展示最近 {{ limit }} 条；消费者接口 GET /api/data/* 语义一致，可用于对账。</p>
    </template>
  </UDashboardPanel>

  <!-- 全屏图片预览层（Esc 关闭，←/→ 切换，点背景关闭） -->
  <Teleport to="body">
    <div
      v-if="viewer"
      class="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center"
      @click.self="viewer = null"
    >
      <button class="absolute top-4 right-4 text-white/80 hover:text-white cursor-pointer p-2" title="关闭 (Esc)" @click="viewer = null">
        <UIcon name="i-lucide-x" class="size-6" />
      </button>
      <template v-if="viewer.imgs.length > 1">
        <button class="absolute left-3 text-white/70 hover:text-white cursor-pointer p-2" title="上一张 (←)" @click.stop="viewerStep(-1)">
          <UIcon name="i-lucide-chevron-left" class="size-10" />
        </button>
        <button class="absolute right-3 text-white/70 hover:text-white cursor-pointer p-2" title="下一张 (→)" @click.stop="viewerStep(1)">
          <UIcon name="i-lucide-chevron-right" class="size-10" />
        </button>
      </template>
      <img :src="viewer.imgs[viewer.idx]" class="max-w-[92vw] max-h-[88vh] object-contain rounded-lg shadow-2xl" :alt="`预览 ${viewer.idx + 1}`" />
      <div v-if="viewer.imgs.length > 1" class="absolute bottom-5 text-white/80 text-sm tabular-nums bg-black/50 px-3 py-1 rounded-full">
        {{ viewer.idx + 1 }} / {{ viewer.imgs.length }}
      </div>
    </div>
  </Teleport>
</template>
