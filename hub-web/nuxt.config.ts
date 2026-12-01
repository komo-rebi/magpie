// 采集调度中心 Web 控制台（SaaS 风格）
// 同源代理：/hub-api/** → hub :7430/api/**（dev/prod 一致，前端无 CORS；
// 本机开发默认指向 124 生产 hub，124 部署时 HUB_API_URL=http://127.0.0.1:7430）
const HUB_API = process.env.HUB_API_URL ?? 'http://127.0.0.1:7430'

export default defineNuxtConfig({
  modules: ['@nuxt/ui'],
  devtools: { enabled: false },
  // 锁定亮色（fleet-panel 配色语言只有亮色系；暗色模式下边框对比度低看不清卡片框，2026-11-25 用户反馈）
  colorMode: { preference: 'light', fallback: 'light' },
  css: ['~/assets/css/main.css'],
  compatibilityDate: '2026-06-30',

  // 资源目录换名：默认 /_nuxt/ 下 JS 分块文件名跨构建不变（如 SHnTSIuV.js），
  // 浏览器拿旧缓存 JS 后内部又引用旧 CSS → 改样式不生效（2026-11-25 踩坑）
  app: {
    buildAssetsDir: '/_magpie/'
  },

  // 图标全走本地 @iconify-json/lucide（内网/离线环境，禁在线 fallback）
  icon: {
    serverBundle: { collections: ['lucide'] },
    clientBundle: { scan: true, sizeLimitKb: 512 }
  },

  routeRules: {
    // 内部工具优先「改完立刻可见」：资源禁强缓存 + 每次加载回源校验
    '/_magpie/**': { headers: { 'cache-control': 'no-cache, must-revalidate' } }
  }
})
