<script setup lang="ts">
import type { Platform, CollectAction } from '~/types'
import { PLATFORMS, ACTIONS } from '~/types'

const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ submitted: [taskId: string] }>()

const { api } = useApi()

const form = reactive({
  platform: 'facebook' as Platform,
  action: 'post' as CollectAction,
  targetUrl: '',
  priority: 3,
  consumer: 'magpie-console'
})

const submitting = ref(false)
const error = ref('')

async function submit() {
  error.value = ''
  if (!form.targetUrl.trim()) {
    error.value = '请填写目标 URL'
    return
  }
  submitting.value = true
  try {
    const r = await api<{ taskId: string; dispatched: boolean }>('/hub-api/jobs', {
      method: 'POST',
      body: {
        platform: form.platform,
        action: form.action,
        targetUrl: form.targetUrl.trim(),
        priority: form.priority,
        consumer: form.consumer || 'magpie-console'
      }
    })
    emit('submitted', r.taskId)
    open.value = false
    form.targetUrl = ''
  } catch (e: unknown) {
    const err = e as { data?: { detail?: { message?: string }[] }; message?: string }
    error.value = err?.data?.detail?.[0]?.message ?? err?.message ?? '提交失败'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="提交即时采集任务" description="与消费者 API 同语义：去重窗口 30 分钟，暂无在线节点自动排队">
    <template #body>
      <div class="space-y-4">
        <div class="grid grid-cols-2 gap-4">
          <UFormField label="平台">
            <USelect v-model="form.platform" :items="PLATFORMS" class="w-full" />
          </UFormField>
          <UFormField label="动作">
            <USelect v-model="form.action" :items="ACTIONS" class="w-full" />
          </UFormField>
        </div>
        <UFormField label="目标 URL" hint="帖子 / 账号主页 / 群组链接">
          <UInput v-model="form.targetUrl" placeholder="https://www.facebook.com/groups/..." class="w-full" />
        </UFormField>
        <UFormField label="优先级" hint="1-5，数字越大越优先">
          <USelect v-model="form.priority" :items="[1, 2, 3, 4, 5]" class="w-32" />
        </UFormField>
        <UFormField label="消费者标识" hint="来源审计用">
          <UInput v-model="form.consumer" class="w-full" />
        </UFormField>

        <p v-if="error" class="text-sm text-error">{{ error }}</p>
      </div>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton label="取消" color="neutral" variant="ghost" @click="open = false" />
        <UButton label="提交" color="primary" :loading="submitting" @click="submit" />
      </div>
    </template>
  </UModal>
</template>
