<script setup lang="ts">
import type { HubTaskStatus } from '~/types'

const props = defineProps<{ status: HubTaskStatus | string }>()

const map: Record<string, { color: 'neutral' | 'warning' | 'primary' | 'success' | 'error'; label: string }> = {
  queued: { color: 'neutral', label: '排队中' },
  dispatched: { color: 'primary', label: '执行中' },
  succeeded: { color: 'success', label: '成功' },
  success: { color: 'success', label: '成功' },
  failed: { color: 'error', label: '失败' },
  timeout: { color: 'warning', label: '超时' },
  canceled: { color: 'neutral', label: '已取消' }
}

const info = computed(() => map[props.status] ?? { color: 'neutral' as const, label: props.status })
</script>

<template>
  <UBadge :color="info.color" variant="subtle" class="shrink-0">{{ info.label }}</UBadge>
</template>
