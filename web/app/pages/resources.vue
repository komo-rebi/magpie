<script setup lang="ts">
import type { Artifact, Task } from '~/types'

useSeoMeta({ title: '采集资源' })

// M0：资源=每任务的 raw 留档索引（raw_artifact 表）。M1 起引擎写入结果 JSON/截图。
const { data, refresh } = await useFetch<{ tasks: Task[] }>('/api/tasks?limit=200', { lazy: true })

const withArchive = computed(() => (data.value?.tasks ?? []).filter(t => t.status === 'success' || t.resultRef))
const total = computed(() => data.value?.total ?? 0)
</script>

<template>
  <UDashboardPanel id="resources">
    <template #header>
      <UDashboardNavbar title="采集资源">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
        <template #right>
          <UButton icon="i-lucide-refresh-cw" variant="ghost" color="neutral" size="sm" square aria-label="刷新" @click="refresh" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex flex-col gap-4 max-w-4xl">
        <UAlert
          icon="i-lucide-info"
          color="info"
          variant="subtle"
          title="资源 = 采集结果的 raw 留档"
          description="每任务的统一 schema JSON 与截图存于 data/raw/<taskId>/；M1 引擎执行后此页自动有数据。结构化资源（按平台/动作浏览）在 M2 铺开。"
        />

        <UCard :ui="{ body: 'p-0 sm:p-0' }">
          <template #header>
            <span class="font-semibold text-highlighted text-sm">已归档任务（{{ withArchive.length }} / {{ total }}）</span>
          </template>

          <div v-if="withArchive.length === 0" class="px-4 py-10 flex flex-col items-center gap-2 text-muted">
            <UIcon name="i-lucide-package-open" class="size-8" />
            <span class="text-sm">暂无已归档任务 — M0 阶段任务停在 pending，M1 起执行产生留档</span>
          </div>

          <div v-else class="divide-y divide-default">
            <NuxtLink
              v-for="t in withArchive"
              :key="t.taskId"
              :to="`/tasks/${t.taskId}`"
              class="flex items-center gap-3 px-4 py-3 hover:bg-elevated/50"
            >
              <UIcon name="i-lucide-folder-archive" class="size-4 text-muted shrink-0" />
              <span class="text-sm font-mono text-highlighted">{{ t.resultRef ?? `raw/${t.taskId}/` }}</span>
              <span class="ml-auto text-xs text-muted capitalize shrink-0">{{ t.platform }} · {{ t.action }}</span>
              <TaskStatusBadge :status="t.status" class="shrink-0" />
            </NuxtLink>
          </div>
        </UCard>
      </div>
    </template>
  </UDashboardPanel>
</template>
