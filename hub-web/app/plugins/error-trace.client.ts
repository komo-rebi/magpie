export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.hook('vue:error', (err, instance, info) => {
    try {
      const name = (instance as { $?: { type?: { __name?: string } } })?.$?.type?.__name ?? 'unknown'
      const el = document.createElement('pre')
      el.id = 'error-trace'
      el.textContent = `[${info}] component=${name}\n${(err as Error).stack?.slice(0, 900)}`
      document.body.appendChild(el)
    } catch { /* ignore */ }
  })
})
