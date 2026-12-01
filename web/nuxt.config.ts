// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: ['@nuxt/ui'],

  devtools: { enabled: false },

  css: ['~/assets/css/main.css'],

  compatibilityDate: '2026-06-30',

  // 图标全部走本地 @iconify-json/lucide，禁在线 fallback（内网/离线环境）
  icon: {
    serverBundle: {
      collections: ['lucide']
    },
    clientBundle: {
      scan: true,
      sizeLimitKb: 512
    }
  },

  // 同源代理：/api/** → collector server（dev/prod 一致，前端无 CORS）
  routeRules: {
    '/api/**': { proxy: `${process.env.COLLECTOR_API_URL ?? 'http://127.0.0.1:7421'}/**` }
  }
})
