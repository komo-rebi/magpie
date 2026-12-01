<script setup lang="ts">
/**
 * 插件脚本投放弹层（阶段2 tmwvwiuxm）：
 * 选节点 → 上传 .mjs（base64）→ 显示 hash 与目标节点当前激活版本对比（一致绿 / 不一致「待投放」）→ 投放 → 进度与回执。
 * 数据源：hub /api/scripts/plugin/*（上传/投放/回执）+ plugin.state（节点当前 registry）。
 */
import type { CollectorScript } from '~/types'

const props = defineProps<{ script: CollectorScript | null }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ (e: 'deployed'): void }>()
const { api } = useApi()

const toast = useToast()

/* ---------- 节点选择 ---------- */
interface HubNode { node_id: string; status: string; last_seen_at?: number }
const nodes = ref<HubNode[]>([])
const nodeId = ref('')
const nodesLoading = ref(false)
async function loadNodes() {
  nodesLoading.value = true
  try {
    const res = await api<{ nodes?: HubNode[] }>('/hub-api/nodes')
    nodes.value = (res.nodes ?? []).filter((n) => n.status === 'online')
    if (nodes.value.length && !nodes.value.some((n) => n.node_id === nodeId.value)) nodeId.value = nodes.value[0]!.node_id
  } catch { nodes.value = [] } finally { nodesLoading.value = false }
}

/* ---------- 本地文件 ---------- */
const file = ref<File | null>(null)
const fileText = ref('')
const fileError = ref('')
async function onFileChange(f: File | null) {
  file.value = f
  fileText.value = ''
  fileError.value = ''
  uploaded.value = null
  nodeState.value = null
  deployResult.value = null
  if (!f) return
  if (!f.name.endsWith('.mjs')) { fileError.value = '只接受 .mjs 文件'; return }
  const text = await f.text()
  if (Buffer.from(text, 'utf-8').length > 200 * 1024) { fileError.value = '文件 >200KB，拒绝上传'; return }
  fileText.value = text
}

/* ---------- 上传 + 节点对比 ---------- */
interface UploadResp { scriptKey: string; hash: string; bytes: number; version: string }
interface NodePluginState { loaderEnabled: boolean; scripts: Record<string, { file: string; contentHash: string | null; fileHash: string | null; hashMatch: boolean; enabled: boolean }> }
const uploading = ref(false)
const uploaded = ref<UploadResp | null>(null)
const nodeState = ref<NodePluginState | null>(null)
const nodeStateError = ref('')
const entry = computed(() => (nodeState.value && props.script ? nodeState.value.scripts[`${props.script.platform}/${props.script.action}`] ?? null : null))
const hashSame = computed(() => !!(uploaded.value && entry.value?.contentHash && entry.value.contentHash === uploaded.value.hash))

async function upload() {
  if (!props.script || !file.value || !fileText.value) return
  uploading.value = true
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(String(r.result))
      r.onerror = () => reject(new Error('读取失败'))
      r.readAsDataURL(file.value!)
    })
    const contentBase64 = dataUrl.split(',')[1] ?? ''
    uploaded.value = await api<UploadResp>('/hub-api/scripts/plugin/upload', {
      method: 'POST',
      body: { scriptKey: props.script.script_key, platform: props.script.platform, action: props.script.action, contentBase64, note: `控制台投放 ${new Date().toLocaleString('zh-CN')}` },
    })
    nodeStateError.value = ''
    try { nodeState.value = await api<NodePluginState>(`/hub-api/scripts/plugin/node-state/${encodeURIComponent(nodeId.value)}`) }
    catch (e) { nodeStateError.value = e instanceof Error ? e.message : '读取节点插件状态失败（节点离线或未升级）' }
    toast.add({ title: `已上传 ${uploaded.value.hash.slice(0, 12)}…`, color: 'success' })
  } catch (e) {
    toast.add({ title: '上传失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  } finally { uploading.value = false }
}

/* ---------- 投放 + 回执 ---------- */
interface DeployResp { ok: boolean; taskId: number; status: string; receipt?: Record<string, unknown>; error?: unknown }
const deploying = ref(false)
const deployResult = ref<DeployResp | null>(null)
async function deploy() {
  if (!props.script || !uploaded.value) return
  deploying.value = true
  try {
    deployResult.value = await api<DeployResp>(`/hub-api/scripts/${props.script.script_key}/plugin/deploy`, {
      method: 'POST',
      body: { nodeId: nodeId.value, activate: true },
    })
    if (deployResult.value.ok) {
      toast.add({ title: `投放完成（任务 #${deployResult.value.taskId}）`, color: 'success' })
      emit('deployed')
    } else {
      toast.add({ title: `投放失败（任务 #${deployResult.value.taskId}）`, description: JSON.stringify(deployResult.value.error).slice(0, 160), color: 'error' })
    }
  } catch (e) {
    toast.add({ title: '投放请求失败', description: e instanceof Error ? e.message : String(e), color: 'error' })
  } finally { deploying.value = false }
}

const canUpload = computed(() => !!(props.script && nodeId.value && fileText.value && !fileError.value))
const canDeploy = computed(() => !!(uploaded.value && nodeId.value && !deploying.value))

watch(open, (o) => {
  if (o) {
    uploaded.value = null; nodeState.value = null; deployResult.value = null
    file.value = null; fileText.value = ''; fileError.value = ''
    loadNodes()
  }
})
</script>

<template>
  <UModal v-model:open="open" title="下发插件" :description="script ? `${script.script_key}（${script.platform}/${script.action}）` : ''">
    <template #body>
      <div class="space-y-4">
        <!-- ① 选节点 -->
        <UFormField label="① 目标节点">
          <USelectMenu v-model="nodeId" :items="nodes.map(n => ({ label: `${n.node_id}（${n.status}）`, value: n.node_id }))" :loading="nodesLoading" placeholder="选在线节点" class="w-full" />
        </UFormField>

        <!-- ② 上传文件 -->
        <UFormField label="② 插件文件（.mjs）" :hint="fileError || '工厂形态 export create(deps)，与 examples/plugins 一致'">
          <UInput type="file" accept=".mjs" @change="onFileChange($event[0] as File)" class="w-full" />
        </UFormField>
        <p v-if="fileText" class="text-xs text-gray-500">已读取 {{ fileText.length }} 字符，等待上传核验。</p>

        <!-- ③ hash 对比 -->
        <div v-if="uploaded" class="rounded-lg border border-gray-200 dark:border-gray-700 p-3 space-y-2 text-sm">
          <div class="flex items-center gap-2">
            <span class="text-gray-500">台账 hash：</span>
            <code class="text-xs break-all">{{ uploaded.hash }}</code>
            <UBadge color="neutral" variant="subtle">{{ uploaded.bytes }} B · {{ uploaded.version }}</UBadge>
          </div>
          <div v-if="entry" class="flex items-center gap-2">
            <span class="text-gray-500">节点当前：</span>
            <template v-if="hashSame">
              <UBadge color="success" variant="subtle">一致 — 节点已是该版本（{{ entry.enabled ? '已激活' : '未激活' }}）</UBadge>
            </template>
            <template v-else>
              <UBadge color="warning" variant="subtle">待投放 — 节点 {{ entry.contentHash ? `为 ${entry.contentHash.slice(0, 12)}…` : '未登记该插件' }}</UBadge>
            </template>
          </div>
          <div v-else-if="nodeStateError" class="text-xs text-amber-600">{{ nodeStateError }}（仍可投放，节点会在回执中校验）</div>
          <div v-else class="text-xs text-gray-400">节点状态未读取。</div>
          <div v-if="nodeState && !nodeState.loaderEnabled" class="text-xs text-amber-600">⚠️ 节点 MAGPIE_PLUGIN_LOADER=0：可投放但不会激活（只落文件，registry 不置 active）。</div>
        </div>

        <!-- ④ 投放回执 -->
        <div v-if="deployResult" class="rounded-lg p-3 text-sm" :class="deployResult.ok ? 'bg-green-50 dark:bg-green-950/40' : 'bg-red-50 dark:bg-red-950/40'">
          <div class="font-medium mb-1">{{ deployResult.ok ? '✅ 投放成功' : '❌ 投放失败' }} · 任务 #{{ deployResult.taskId }} · 状态 {{ deployResult.status }}</div>
          <pre class="text-xs whitespace-pre-wrap max-h-40 overflow-auto">{{ JSON.stringify(deployResult.ok ? deployResult.receipt : deployResult.error, null, 2) }}</pre>
        </div>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="关闭" color="neutral" variant="ghost" @click="open = false" />
        <UButton label="上传并对比" color="neutral" :loading="uploading" :disabled="!canUpload" @click="upload" />
        <UButton label="投放到节点" :loading="deploying" :disabled="!canDeploy" @click="deploy" />
      </div>
    </template>
  </UModal>
</template>
