<script setup lang="ts">
// 平台徽标 = 品牌彩底白标 + 平台名（2026-11-26 从 lucide 占位换成真品牌 SVG，图标见 PlatformIcon.vue）
const props = defineProps<{ platform: string }>()
</script>

<template>
  <span class="inline-flex items-center gap-1.5">
    <PlatformIcon :platform="props.platform" :size="18" />
    <span class="text-sm">{{ platform }}</span>
  </span>
</template>
