import { useSession, type H3Event } from 'h3'

/**
 * 控制台会话（Nitro sealed-cookie session，无需服务端存储）。
 * 凭据/密钥全部走环境变量：
 *   HUB_WEB_USER   登录用户名（默认 admin）
 *   HUB_WEB_PASS   登录密码（未设置 = 认证关闭，控制台直开——内网开发模式）
 *   HUB_WEB_SECRET cookie 签名密钥（生产必须设置随机值）
 */
export const SESSION_PASSWORD = process.env.HUB_WEB_SECRET ?? 'magpie-hub-web-dev-secret-please-change'

export function useHubSession(event: H3Event) {
  return useSession(event, {
    password: SESSION_PASSWORD,
    name: 'mhub',
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      // 内网 http 部署，secure 仅在 https 时启用
      secure: false,
      maxAge: 60 * 60 * 24 * 7
    }
  })
}

export function checkCredentials(username: string, password: string): boolean {
  const user = process.env.HUB_WEB_USER ?? 'admin'
  const pass = process.env.HUB_WEB_PASS
  return !!pass && username === user && password === pass
}

export const authEnabled = () => !!process.env.HUB_WEB_PASS
