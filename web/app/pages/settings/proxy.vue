<script setup lang="ts">
useSeoMeta({ title: '代理设置' })
</script>

<template>
  <UDashboardPanel id="proxy">
    <template #header>
      <UDashboardNavbar title="代理设置">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <div class="flex flex-col gap-4 max-w-2xl">
        <UAlert
          icon="i-lucide-construction"
          color="warning"
          variant="subtle"
          title="暂未启用"
          description="V1 单机直连（采集走本机网络）。代理池/出口 IP 池为 V1.1+ 范围，接口预留中。"
        />

        <UCard>
          <template #header>
            <span class="font-semibold text-highlighted text-sm">出口代理（规划）</span>
          </template>
          <form class="flex flex-col gap-4 opacity-50" disabled>
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="协议">
                <USelect :items="['http', 'https', 'socks5']" model-value="http" class="w-full" disabled />
              </UFormField>
              <UFormField label="端口">
                <UInput model-value="" placeholder="8080" class="w-full" disabled />
              </UFormField>
            </div>
            <UFormField label="地址">
              <UInput model-value="" placeholder="proxy.example.com" class="w-full" disabled />
            </UFormField>
            <div class="grid grid-cols-2 gap-4">
              <UFormField label="用户名">
                <UInput model-value="" class="w-full" disabled />
              </UFormField>
              <UFormField label="密码">
                <UInput model-value="" type="password" class="w-full" disabled />
              </UFormField>
            </div>
            <div class="flex justify-end">
              <UButton label="保存" disabled />
            </div>
          </form>
        </UCard>
      </div>
    </template>
  </UDashboardPanel>
</template>
