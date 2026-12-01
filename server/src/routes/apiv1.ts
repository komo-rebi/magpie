import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * 标准对外 API v1（系统对接专用，2026-11-05）
 *
 * 设计原则：
 *  - 命名空间 /api/v1/*，契约稳定；内部路由重构不影响对接方
 *  - 统一响应 envelope：{ ok: true, data } / { ok: false, error: { code, message } }
 *  - 鉴权沿用全局 X-Api-Token 机制（settings 配置 apiToken 后强制；未配则开放，服务绑 127.0.0.1）
 *  - 实现为内部路由的进程内代理（app.inject）：业务逻辑单点维护，v1 只做契约外壳
 *
 * 模块：账号管理 /api/v1/accounts、采集任务 /api/v1/tasks、系统 /api/v1/health|stats
 */
export function registerApiV1Routes(app: FastifyInstance): void {
  /** 进程内代理内部端点 → 统一 envelope 输出 */
  async function proxy(
    reply: FastifyReply,
    opts: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; payload?: unknown },
  ): Promise<unknown> {
    const res = await app.inject({
      method: opts.method,
      url: opts.url,
      ...(opts.payload !== undefined ? { payload: JSON.stringify(opts.payload), headers: { 'content-type': 'application/json' } } : {}),
    });
    let body: unknown = null;
    try {
      body = res.json();
    } catch {
      body = res.body;
    }
    reply.code(res.statusCode);
    if (res.statusCode >= 400) {
      const b = (body ?? {}) as Record<string, unknown>;
      const code = typeof b.error === 'string' ? b.error : 'ERROR';
      const message = typeof b.detail === 'string' ? b.detail : typeof b.error === 'string' ? b.error : 'request failed';
      return { ok: false, error: { code, message } };
    }
    return { ok: true, data: body };
  }

  // ---- 账号管理 ----

  /** 账号列表 */
  app.get('/api/v1/accounts', async (_req, reply) => proxy(reply, { method: 'GET', url: '/accounts' }));

  /** 单账号详情（内部无单查端点，列表过滤实现） */
  app.get('/api/v1/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const res = await app.inject({ method: 'GET', url: '/accounts' });
    const body = res.json() as { accounts?: Array<Record<string, unknown>> };
    const acc = (body.accounts ?? []).find((a) => a.id === id);
    if (!acc) {
      return reply.code(404).send({ ok: false, error: { code: 'NOT_FOUND', message: `账号不存在: ${id}` } });
    }
    return { ok: true, data: acc };
  });

  /** 创建账号 */
  app.post('/api/v1/accounts', async (req, reply) =>
    proxy(reply, { method: 'POST', url: '/accounts', payload: req.body }),
  );

  /** 更新账号 */
  app.patch('/api/v1/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    return proxy(reply, { method: 'PUT', url: `/accounts/${id}`, payload: req.body });
  });

  /** 删除账号 */
  app.delete('/api/v1/accounts/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    return proxy(reply, { method: 'DELETE', url: `/accounts/${id}` });
  });

  /** 触发登录（返回 jobId，轮询 login-jobs/:jobId 获取结果） */
  app.post('/api/v1/accounts/:id/login', async (req, reply) => {
    const { id } = req.params as { id: string };
    return proxy(reply, { method: 'POST', url: `/accounts/${id}/login` });
  });

  /** 登录任务状态 */
  app.get('/api/v1/accounts/login-jobs/:jobId', async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    return proxy(reply, { method: 'GET', url: `/accounts/login/${jobId}` });
  });

  /** 登录态存活检测 */
  app.post('/api/v1/accounts/:id/check', async (req, reply) => {
    const { id } = req.params as { id: string };
    return proxy(reply, { method: 'POST', url: `/accounts/${id}/check` });
  });

  /** 导入 cookies 快照（登录态注入） */
  app.post('/api/v1/accounts/:id/cookies', async (req, reply) => {
    const { id } = req.params as { id: string };
    return proxy(reply, { method: 'POST', url: `/accounts/${id}/cookies`, payload: req.body });
  });

  /** 批量登录态检测 */
  app.post('/api/v1/accounts/check-all', async (req, reply) =>
    proxy(reply, { method: 'POST', url: '/accounts/check-all' }));

  /** 批量登录 */
  app.post('/api/v1/accounts/login-all', async (req, reply) => {
    const q = req.query as { platform?: string };
    return proxy(reply, { method: 'POST', url: `/accounts/login-all${q.platform ? `?platform=${encodeURIComponent(q.platform)}` : ''}` });
  });

  /** 账号导出（include=secrets 返回明文凭据+cookies 快照，响应头 x-export-secrets 标记） */
  app.get('/api/v1/accounts/export', async (req, reply) => {
    const q = req.query as { include?: string };
    const res = await app.inject({ method: 'GET', url: `/accounts/export${q.include ? `?include=${encodeURIComponent(q.include)}` : ''}` });
    reply.code(res.statusCode);
    if (res.headers['x-export-secrets']) reply.header('x-export-secrets', 'true');
    const body = res.json();
    if (res.statusCode >= 400) return { ok: false, error: { code: 'ERROR', message: String(body) } };
    return { ok: true, data: body };
  });

  /** 账号导入（mode=upsert 覆盖更新；支持 cookies/oauthNeeds 跨机迁移） */
  app.post('/api/v1/accounts/import', async (req, reply) =>
    proxy(reply, { method: 'POST', url: '/accounts/import', payload: req.body }));

  // ---- 采集任务 ----

  /** 下发单个采集任务 */
  app.post('/api/v1/tasks', async (req, reply) => proxy(reply, { method: 'POST', url: '/tasks', payload: req.body }));

  /** 批量下发（单批 ≤50） */
  app.post('/api/v1/tasks/batch', async (req, reply) =>
    proxy(reply, { method: 'POST', url: '/tasks/batch', payload: req.body }),
  );

  /** 任务列表（query 原样透传：platform/status/limit 等由内部路由解释） */
  app.get('/api/v1/tasks', async (req, reply) => {
    const qs = new URLSearchParams(req.query as Record<string, string>).toString();
    return proxy(reply, { method: 'GET', url: `/tasks${qs ? `?${qs}` : ''}` });
  });

  /** 任务详情 */
  app.get('/api/v1/tasks/:taskId', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    return proxy(reply, { method: 'GET', url: `/tasks/${taskId}` });
  });

  /** 采集结果（结构化数据） */
  app.get('/api/v1/tasks/:taskId/result', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    return proxy(reply, { method: 'GET', url: `/tasks/${taskId}/result` });
  });

  /** 产物清单（截图/媒体文件） */
  app.get('/api/v1/tasks/:taskId/artifacts', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    return proxy(reply, { method: 'GET', url: `/tasks/${taskId}/artifacts` });
  });

  /** 取消任务（pending 直接取消；running 发 abort 信号） */
  app.post('/api/v1/tasks/:taskId/cancel', async (req, reply) => {
    const { taskId } = req.params as { taskId: string };
    return proxy(reply, { method: 'POST', url: `/tasks/${taskId}/cancel` });
  });

  // ---- 系统 ----

  /** 健康检查（免鉴权白名单见 app.ts） */
  app.get('/api/v1/health', async (_req, reply) => proxy(reply, { method: 'GET', url: '/healthz' }));

  /** 采集统计概览 */
  app.get('/api/v1/stats', async (_req, reply) => proxy(reply, { method: 'GET', url: '/stats/overview' }));
}
