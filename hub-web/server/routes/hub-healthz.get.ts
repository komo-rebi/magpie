import { defineEventHandler, proxyRequest } from 'h3'

/** hub 健康检查代理（运行时读 HUB_API_URL，不受构建烤死） /hub-healthz → HUB/healthz
 *  免登录（2026-11-23）：无敏感数据（ok/kafka/计数器），且会话过期时徽章也要能显示真实状态 */
const HUB_BASE = process.env.HUB_API_URL ?? 'http://127.0.0.1:7430'

export default defineEventHandler((event) => proxyRequest(event, HUB_BASE + '/healthz'))
