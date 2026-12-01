<script setup lang="ts">
import type { TaskStatus } from '~/types'

const props = defineProps<{ status: TaskStatus }>()

const map: Record<TaskStatus, { label: string; color: 'primary' | 'success' | 'warning' | 'error' | 'neutral' }> = {
  pending: { label: '待执行', color: 'neutral' },
  running: { label: '执行中', color: 'primary' },
  retry: { label: '待重试', color: 'warning' },
  success: { label: '成功', color: 'success' },
  failed: { label: '失败', color: 'error' },
  canceled: { label: '已取消', color: 'neutral' }
}

const badge = computed(() => map[props.status] ?? { label: props.status, color: 'neutral' as const })
</script>

<template>
  <UBadge :color="badge.color" variant="subtle" :label="badge.label" />
</template>
