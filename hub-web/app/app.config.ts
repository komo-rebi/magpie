export default defineAppConfig({
  ui: {
    // 全站卡片强制走白卡（见 main.css .surface-card 注释：--ui-bg 在本控制台被用作页面灰底）
    card: {
      slots: {
        root: 'surface-card'
      }
    },
    colors: {
      // violet：亮色=紫罗兰（fleet-panel），暗色被 main.css 色阶覆写为薄荷绿（Gateway Console）
      primary: 'violet',
      neutral: 'slate'
    }
  }
})
