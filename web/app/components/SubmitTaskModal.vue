<script setup lang="ts">
import { ACTIONS, PLATFORMS, type CollectAction, type Platform } from '~/types'

const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ submitted: [task: { taskId: string }] }>()

const toast = useToast()

const state = reactive({
  platform: 'facebook' as Platform,
  action: 'post' as CollectAction,
  priority: 3 as number,
  url: ''
})

const PRIORITY_OPTIONS = [
  { label: '最高（1）', value: 1 },
  { label: '高（2）', value: 2 },
  { label: '普通（3）', value: 3 },
  { label: '低（4）', value: 4 },
  { label: '最低（5）', value: 5 }
]

const urlValid = computed(() => {
  try {
    new URL(state.url)
    return true
  } catch {
    return false
  }
})

const submitting = ref(false)

async function submit(close: () => void) {
  if (!urlValid.value) {
    toast.add({ title: '请输入合法的目标 URL', color: 'error' })
    return
  }
  submitting.value = true
  try {
    const res = await $fetch<{ task: { taskId: string }; deduped: boolean }>('/api/tasks', {
      method: 'POST',
      body: {
        platform: state.platform,
        action: state.action,
        priority: state.priority,
        target: { url: state.url }
      }
    })
    toast.add({
      title: res.deduped ? '窗口内已有同目标任务，已复用' : '任务已提交',
      description: res.task.taskId,
      color: res.deduped ? 'warning' : 'success',
      icon: res.deduped ? 'i-lucide-copy' : 'i-lucide-check'
    })
    state.url = ''
    close()
    emit('submitted', { taskId: res.task.taskId })
  } catch (err: unknown) {
    const detail = (err as { data?: { error?: string } })?.data?.error
    toast.add({ title: '提交失败', description: detail ?? String(err), color: 'error' })
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="提交采集任务" description="选择平台与动作，粘贴目标 URL">
    <template #body>
      <form class="flex flex-col gap-4" @submit.prevent="submit(() => (open = false))">
        <div class="grid grid-cols-2 gap-4">
          <UFormField label="平台">
            <USelect v-model="state.platform" :items="[...PLATFORMS]" class="w-full" />
          </UFormField>
          <UFormField label="动作">
            <USelect v-model="state.action" :items="[...ACTIONS]" class="w-full" />
          </UFormField>
        </div>
        <UFormField label="优先级" hint="影响调度顺序（M3 起生效）">
          <USelect v-model="state.priority" :items="PRIORITY_OPTIONS" class="w-full" />
        </UFormField>
        <UFormField label="目标 URL" hint="帖子/主页/群组链接">
          <UInput
            v-model="state.url"
            placeholder="https://www.facebook.com/..."
            class="w-full"
            size="lg"
            :icon="urlValid ? 'i-lucide-link-2' : 'i-lucide-link'"
          />
        </UFormField>

        <div class="flex justify-end gap-2">
          <UButton variant="ghost" color="neutral" label="取消" @click="open = false" />
          <UButton type="submit" icon="i-lucide-plus" :loading="submitting" label="提交任务" />
        </div>
      </form>
    </template>
  </UModal>
</template>
