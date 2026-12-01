<script setup lang="ts">
import { computed, h, onMounted, ref } from 'vue'
import { resolveComponent } from 'vue'

useSeoMeta({ title: '账号管理' })

interface AccountView {
  id: string
  platform: string
  label: string | null
  username: string | null
  loginMethod: string
  oauthAccountId: string | null
  hasPassword: boolean
  hasTotp: boolean
  recoveryCodesLeft: number
  hasCookies: boolean
  status: string
  lastLoginAt: number | null
  lastCheckAt: number | null
  lastError: string | null
  notes: string | null
}

interface LoginJob {
  id: string
  accountId: string
  status: string
  steps: Array<{ at: number; msg: string; kind: string }>
  error?: string
}

const PLATFORMS = ['facebook', 'x', 'instagram', 'reddit', 'youtube', 'tiktok', 'threads', 'google']

const accounts = ref<AccountView[]>([])
const loading = ref(false)
const toast = useToast()

async function refresh() {
  loading.value = true
  try {
    const r = await $fetch<{ accounts: AccountView[] }>('/api/accounts')
    accounts.value = r.accounts
  } finally {
    loading.value = false
  }
}
await refresh()

// ---- 新增/编辑弹窗 ----
const editOpen = ref(false)
const editing = ref<AccountView | null>(null)
const form = ref({
  platform: 'facebook',
  label: '',
  username: '',
  password: '',
  loginMethod: 'password',
  oauthAccountId: '',
  totpSecret: '',
  recoveryCodes: '',
  notes: '',
})

function openCreate() {
  editing.value = null
  form.value = { platform: 'facebook', label: '', username: '', password: '', loginMethod: 'password', oauthAccountId: '', totpSecret: '', recoveryCodes: '', notes: '' }
  editOpen.value = true
}

function openEdit(a: AccountView) {
  editing.value = a
  form.value = { platform: a.platform, label: a.label ?? '', username: a.username ?? '', password: '', loginMethod: a.loginMethod, oauthAccountId: a.oauthAccountId ?? '', totpSecret: '', recoveryCodes: '', notes: a.notes ?? '' }
  editOpen.value = true
}

const saving = ref(false)
async function save() {
  saving.value = true
  try {
    const payload: Record<string, unknown> = {
      platform: form.value.platform,
      label: form.value.label || null,
      username: form.value.username || null,
      loginMethod: form.value.loginMethod,
      oauthAccountId: form.value.oauthAccountId || null,
      notes: form.value.notes || null,
    }
    // 密码/TOTP 留空 = 不修改已有值（编辑态）
    if (form.value.password) payload.password = form.value.password
    else if (!editing.value) payload.password = null
    if (form.value.totpSecret) payload.totpSecret = form.value.totpSecret
    else if (!editing.value) payload.totpSecret = null
    if (form.value.recoveryCodes.trim()) payload.recoveryCodes = form.value.recoveryCodes
    if (editing.value) await $fetch(`/api/accounts/${editing.value.id}`, { method: 'PUT', body: payload })
    else await $fetch('/api/accounts', { method: 'POST', body: payload })
    editOpen.value = false
    await refresh()
    toast.add({ title: editing.value ? '已更新' : '已添加', color: 'success' })
  } catch (e) {
    toast.add({ title: '保存失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  } finally {
    saving.value = false
  }
}

async function remove(a: AccountView) {
  if (!confirm(`删除账号 ${a.platform}/${a.username ?? a.label}？已存的登录凭据一并删除。`)) return
  await $fetch(`/api/accounts/${a.id}`, { method: 'DELETE' })
  await refresh()
}

// ---- 一键登录 ----
const jobs = ref<Record<string, LoginJob>>({})
let pollTimer: ReturnType<typeof setInterval> | undefined

function startPoll(jobId: string) {
  pollTimer ??= setInterval(async () => {
    const active = Object.values(jobs.value).filter((j) => j.status === 'running' || j.status === 'needs_manual')
    for (const j of active) {
      try {
        const latest = await $fetch<LoginJob>(`/api/accounts/login/${j.id}`)
        jobs.value[j.id] = latest
        if (latest.status !== 'running' && latest.status !== 'needs_manual') {
          const acc = accounts.value.find((a) => a.id === latest.accountId)
          toast.add({
            title: latest.status === 'success' ? `登录成功: ${acc?.platform ?? ''}/${acc?.username ?? ''}` : `登录失败: ${latest.error ?? ''}`,
            color: latest.status === 'success' ? 'success' : 'error',
          })
          await refresh()
        }
      } catch { /* 轮询容错 */ }
    }
    if (!Object.values(jobs.value).some((j) => j.status === 'running' || j.status === 'needs_manual')) {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = undefined }
    }
  }, 2000)
}

async function login(a: AccountView) {
  const r = await $fetch<{ jobId: string }>(`/api/accounts/${a.id}/login`, { method: 'POST' })
  jobs.value[r.jobId] = { id: r.jobId, accountId: a.id, status: 'running', steps: [] }
  startPoll()
  loginOpen.value = r.jobId
}

const loginAllLoading = ref(false)
async function loginAll() {
  if (!confirm('对所有账号串行执行自动登录？同平台依次进行，全程可见 Chrome 窗口。')) return
  loginAllLoading.value = true
  try {
    await $fetch('/api/accounts/login-all', { method: 'POST' })
    // 批量任务在服务端串行跑，这里轮询 jobs 列表展示
    pollTimer ??= setInterval(async () => {
      const r = await $fetch<{ jobs: LoginJob[] }>('/api/accounts/login-jobs')
      for (const j of r.jobs.slice(0, 30)) jobs.value[j.id] = j
      await refresh()
    }, 3000)
    toast.add({ title: '批量登录已启动', description: '进度见各账号状态', color: 'info' })
  } finally {
    setTimeout(() => (loginAllLoading.value = false), 1500)
  }
}

async function checkAll() {
  await $fetch('/api/accounts/check-all', { method: 'POST' })
  await refresh()
  toast.add({ title: '已刷新全部登录态', color: 'info' })
}

async function check(a: AccountView) {
  try {
    const r = await $fetch<{ loggedIn: boolean }>(`/api/accounts/${a.id}/check`, { method: 'POST' })
    toast.add({ title: `${a.platform}/${a.username}: ${r.loggedIn ? '已登录' : '未登录'}`, color: r.loggedIn ? 'success' : 'warning' })
    await refresh()
  } catch (e) {
    toast.add({ title: '检测失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  }
}

// ---- 登录进度弹窗 ----
const loginOpen = ref<string | null>(null)
const activeJob = computed(() => (loginOpen.value ? jobs.value[loginOpen.value] : undefined))

// ---- 导入导出 ----
async function exportJson(withSecrets: boolean) {
  if (withSecrets && !confirm('导出将包含明文密码/TOTP 密钥/备用码！导出文件请妥善保管，确定继续？')) return
  const r = await $fetch<Record<string, unknown>>(`/api/accounts/export${withSecrets ? '?include=secrets' : ''}`)
  const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `magpie-accounts-${new Date().toISOString().slice(0, 10)}${withSecrets ? '-SECRETS' : ''}.json`
  link.click()
  URL.revokeObjectURL(url)
  toast.add({ title: withSecrets ? '已导出（含明文凭据，注意保管）' : '已导出（脱敏）', color: withSecrets ? 'warning' : 'success' })
}

const importOpen = ref(false)
const importText = ref('')
async function doImport() {
  try {
    const parsed = JSON.parse(importText.value) as { accounts?: unknown[] } | unknown[]
    const body = Array.isArray(parsed) ? { accounts: parsed } : parsed
    const r = await $fetch<{ created: number; skipped: number; errors: string[] }>('/api/accounts/import', { method: 'POST', body })
    importOpen.value = false
    importText.value = ''
    await refresh()
    toast.add({ title: `导入 ${r.created} 条，跳过 ${r.skipped} 条`, description: r.errors?.slice(0, 3).join('\n'), color: 'success' })
  } catch (e) {
    toast.add({ title: '导入失败（JSON 格式错误？）', description: e instanceof Error ? e.message : String(e), color: 'error' })
  }
}

// ---- 表格 ----
const statusColor = (s: string): 'success' | 'warning' | 'error' | 'neutral' | 'info' =>
  s === 'logged_in' ? 'success' : s === 'needs_manual' || s === 'needs_2fa' ? 'warning' : s === 'login_failed' ? 'error' : 'neutral'
const statusLabel = (s: string): string =>
  (({
    logged_in: '已登录', logged_out: '未登录', needs_2fa: '待 2FA', needs_manual: '需人工', login_failed: '登录失败', disabled: '已禁用', unknown: '未检测',
  })[s] ?? s)

const columns = [
  { accessorKey: 'platform', header: '平台', cell: ({ row }) => h('span', { class: 'font-medium' }, row.original.platform) },
  {
    accessorKey: 'username',
    header: '账号',
    cell: ({ row }) => h('div', { class: 'flex flex-col' }, [
      h('span', { class: 'font-medium' }, row.original.username ?? row.original.label ?? '—'),
      h('span', { class: 'text-xs text-muted' }, row.original.label ?? ''),
    ]),
  },
  {
    accessorKey: 'loginMethod',
    header: '登录方式',
    cell: ({ row }) => h('span', { class: 'text-xs' }, ({ password: '密码', oauth_google: 'Google OAuth', manual: '人工' })[row.original.loginMethod] ?? row.original.loginMethod),
  },
  {
    accessorKey: 'hasTotp',
    header: '2FA',
    cell: ({ row }) => h('span', { class: 'text-xs' }, row.original.hasTotp ? 'TOTP ✓' : '—'),
  },
  {
    accessorKey: 'status',
    header: '状态',
    cell: ({ row }) => h(resolveComponent('UBadge'), { color: statusColor(row.original.status), variant: 'subtle' }, () => statusLabel(row.original.status)),
  },
  {
    accessorKey: 'lastLoginAt',
    header: '最近登录',
    cell: ({ row }) => h('span', { class: 'text-xs text-muted' }, row.original.lastLoginAt ? new Date(row.original.lastLoginAt).toLocaleString() : '—'),
  },
  {
    id: 'actions',
    header: '操作',
    cell: ({ row }) => {
      const a = row.original
      return h('div', { class: 'flex gap-1' }, [
        h(resolveComponent('UButton'), { size: 'xs', variant: 'soft', icon: 'i-lucide-log-in', loading: jobs.value[a.id]?.status === 'running', onClick: () => login(a) }, () => '登录'),
        h(resolveComponent('UButton'), { size: 'xs', variant: 'ghost', icon: 'i-lucide-shield-check', onClick: () => check(a) }, () => '检测'),
        h(resolveComponent('UButton'), { size: 'xs', variant: 'ghost', icon: 'i-lucide-pencil', onClick: () => openEdit(a) }),
        h(resolveComponent('UButton'), { size: 'xs', variant: 'ghost', color: 'error', icon: 'i-lucide-trash-2', onClick: () => remove(a) }),
      ])
    },
  },
]

onMounted(() => void 0)
</script>

<template>
  <UDashboardPanel id="accounts">
    <template #header>
      <UDashboardNavbar title="账号管理">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
        <template #right>
          <div class="flex gap-2">
            <UButton label="全部检测" variant="ghost" icon="i-lucide-shield-check" :loading="loading" @click="checkAll" />
            <UButton label="一键登录全部" variant="soft" icon="i-lucide-log-in" :loading="loginAllLoading" @click="loginAll" />
            <UButton label="导入" variant="ghost" icon="i-lucide-upload" @click="importOpen = true" />
            <UPopover>
              <UButton label="导出" variant="ghost" icon="i-lucide-download" />
              <template #content>
                <div class="flex flex-col p-2 gap-1 w-56">
                  <UButton label="脱敏导出（推荐）" variant="ghost" @click="exportJson(false)" />
                  <UButton label="含密码/2FA 导出…" color="warning" variant="ghost" @click="exportJson(true)" />
                </div>
              </template>
            </UPopover>
            <UButton label="添加账号" icon="i-lucide-plus" @click="openCreate" />
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <UAlert
        class="mb-4"
        icon="i-lucide-key-round"
        color="info"
        variant="subtle"
        title="凭据加密存储"
        description="密码 / TOTP 密钥 / cookie 快照均 AES-256-GCM 加密后落盘（master key 在 data/secret.key）。secret.key 丢失后已存凭据无法恢复。"
      />

      <UTable :data="accounts" :columns="columns" class="flex-1">
        <template #empty>
          <div class="flex flex-col items-center gap-2 py-10 text-muted">
            <UIcon name="i-lucide-user-plus" class="size-8" />
            <p>还没有账号。点右上角「添加账号」录入平台登录信息，即可一键自动登录。</p>
          </div>
        </template>
      </UTable>

      <!-- 添加/编辑 -->
      <UModal v-model:open="editOpen" :title="editing ? '编辑账号' : '添加账号'">
        <template #body>
          <form class="flex flex-col gap-4" @submit.prevent="save">
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="平台" required>
                <USelect v-model="form.platform" :items="PLATFORMS" class="w-full" />
              </UFormField>
              <UFormField label="显示名（可选）">
                <UInput v-model="form.label" placeholder="如：主号 / 汽车群组号" class="w-full" />
              </UFormField>
            </div>
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="登录方式" required>
                <USelect v-model="form.loginMethod" :items="[{ label: '账号密码', value: 'password' }, { label: 'Google OAuth', value: 'oauth_google' }, { label: '仅人工（不自动登录）', value: 'manual' }]" class="w-full" />
              </UFormField>
              <UFormField v-if="form.loginMethod === 'oauth_google'" label="依赖的 Google 账号" hint="先添加该 Google 账号，登录时自动先登它">
                <USelect
                  v-model="form.oauthAccountId"
                  :items="[{ label: '选择…', value: '' }, ...accounts.filter((a) => a.platform === 'google' || a.platform === 'youtube').map((a) => ({ label: `${a.username ?? a.label} (${a.platform})`, value: a.id }))]"
                  class="w-full"
                />
              </UFormField>
            </div>
            <UFormField label="用户名 / 邮箱 / 手机号">
              <UInput v-model="form.username" class="w-full" autocomplete="off" />
            </UFormField>
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="密码" :hint="editing && editing.hasPassword ? '已保存，留空不修改' : undefined">
                <UInput v-model="form.password" type="password" class="w-full" autocomplete="new-password" />
              </UFormField>
              <UFormField label="TOTP 密钥（2FA）" :hint="editing && editing.hasTotp ? '已保存，留空不修改' : 'Google Authenticator 的设置密钥'">
                <UInput v-model="form.totpSecret" placeholder="JBSWY3DPEHPK3PXP" class="w-full" autocomplete="off" />
              </UFormField>
            </div>
            <UFormField label="备用恢复码（可选，逗号/换行分隔）" hint="平台提供的 one-time 恢复码，TOTP 不可用时自动使用，用一条少一条">
              <UTextarea v-model="form.recoveryCodes" :rows="2" class="w-full" />
            </UFormField>
            <UFormField label="备注（可选）">
              <UTextarea v-model="form.notes" :rows="2" class="w-full" />
            </UFormField>
            <div class="flex justify-end gap-2">
              <UButton label="取消" variant="ghost" @click="editOpen = false" />
              <UButton :label="editing ? '保存' : '添加'" type="submit" :loading="saving" />
            </div>
          </form>
        </template>
      </UModal>

      <!-- 登录进度 -->
      <UModal :open="!!loginOpen" :dismissible="false" title="自动登录进度">
        <template #body>
          <div v-if="activeJob" class="flex flex-col gap-3">
            <UBadge :color="statusColor(activeJob.status === 'success' ? 'logged_in' : activeJob.status === 'needs_manual' ? 'needs_manual' : activeJob.status === 'failed' ? 'login_failed' : 'unknown')" variant="subtle" class="self-start">
              {{ activeJob.status === 'success' ? '登录成功' : activeJob.status === 'needs_manual' ? '需要人工接管（去 Chrome 窗口完成挑战）' : activeJob.status === 'failed' ? `失败: ${activeJob.error ?? ''}` : '进行中…' }}
            </UBadge>
            <div class="max-h-80 overflow-y-auto font-mono text-xs flex flex-col gap-1">
              <div v-for="(s, i) in activeJob.steps" :key="i" :class="{ 'text-warning': s.kind === 'warn', 'text-error': s.kind === 'error', 'text-success': s.kind === 'ok' }">
                [{{ new Date(s.at).toLocaleTimeString() }}] {{ s.msg }}
              </div>
            </div>
            <div class="flex justify-end">
              <UButton :label="activeJob.status === 'running' || activeJob.status === 'needs_manual' ? '后台运行（关闭窗口）' : '关闭'" variant="ghost" @click="loginOpen = null" />
            </div>
          </div>
        </template>
      </UModal>

      <!-- 导入 -->
      <UModal v-model:open="importOpen" title="导入账号">
        <template #body>
          <div class="flex flex-col gap-3">
            <p class="text-sm text-muted">
              粘贴导出的 JSON（{"version":1,"accounts":[…]} 或纯数组）。同平台同用户名自动去重。
            </p>
            <UTextarea v-model="importText" :rows="10" class="w-full font-mono text-xs" placeholder='{ "accounts": [ { "platform": "facebook", "username": "…", "password": "…", "totpSecret": "…" } ] }' />
            <div class="flex justify-end gap-2">
              <UButton label="取消" variant="ghost" @click="importOpen = false" />
              <UButton label="导入" :disabled="!importText.trim()" @click="doImport" />
            </div>
          </div>
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
