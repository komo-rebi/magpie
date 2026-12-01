<script setup lang="ts">
// 登录页（独立布局，无侧栏）
useSeoMeta({ title: '登录 · Magpie 采集中心' })
// 独立布局：登录页不套侧边栏（否则登录卡与导航同屏错乱）
definePageMeta({ layout: false })

const username = ref('')
const password = ref('')
const error = ref('')
const loading = ref(false)

async function login() {
  error.value = ''
  loading.value = true
  try {
    await $fetch('/api/auth/login', { method: 'POST', body: { username: username.value, password: password.value } })
    await navigateTo('/')
  } catch (e: unknown) {
    const err = e as { statusCode?: number; statusMessage?: string; data?: { message?: string } }
    if (err?.statusCode === 503) {
      error.value = '服务端未配置登录（HUB_WEB_PASS 未设置），当前为开发模式，直接访问首页即可'
    } else if (err?.statusCode === 429) {
      error.value = '尝试次数过多，请 1 分钟后再试'
    } else {
      error.value = '用户名或密码错误'
    }
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-[#e8ecf5] via-[#f4f0fb] to-[#e9f6fa] dark:from-[#12151b] dark:via-[#141a22] dark:to-[#12151b]">
    <UCard class="w-full max-w-sm shadow-[0_24px_70px_rgba(16,24,40,0.12)] dark:shadow-[0_24px_70px_rgba(0,0,0,0.5)] rounded-2xl">
      <div class="flex flex-col items-center gap-2 mb-6">
        <span class="brand-mark size-13 rounded-2xl"><UIcon name="i-lucide-satellite-dish" class="size-7" /></span>
        <h1 class="text-lg font-semibold text-highlighted">Magpie 采集中心</h1>
        <p class="text-sm text-muted">请登录以继续</p>
      </div>

      <form class="space-y-4" @submit.prevent="login">
        <UFormField label="用户名">
          <UInput v-model="username" placeholder="用户名" class="w-full" autocomplete="username" />
        </UFormField>
        <UFormField label="密码">
          <UInput v-model="password" type="password" placeholder="密码" class="w-full" autocomplete="current-password" />
        </UFormField>
        <p v-if="error" class="text-sm text-error">{{ error }}</p>
        <UButton type="submit" label="登录" color="primary" block :loading="loading" />
      </form>

      <p class="text-xs text-dimmed text-center mt-4">内网部署 · 会话有效期 7 天</p>
    </UCard>
  </div>
</template>
