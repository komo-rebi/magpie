// 采集脚本插件样例：x/post（单号 tmwvvmf7a POC，docs/design/plugin-extractors.md）
// 与内置 extractors/x.ts 的 xPost 同逻辑，验证「插件通道产出 = 内置通道产出」。
// 契约：export create(deps) → DeterministicExtractor；平台能力只经 deps 注入。
// contentHash 登记：data/scripts/registry.json（sha256 hex64，与 hub collector_script_versions 同算法）。
import { join, resolve } from 'node:path';

export function create({ renderAndEval, normalizeCount }) {
  const X_POST_JS = `(async () => {
  const article = document.querySelector('article[data-testid="tweet"]') ?? document;
  const text = article.querySelector('[data-testid="tweetText"]')?.innerText?.trim() ?? null;
  const userLink = article.querySelector('div[data-testid="User-Name"] a')?.getAttribute('href') ?? null;
  const userNameBlock = (article.querySelector('div[data-testid="User-Name"]')?.innerText ?? '').split('\\n');
  const stat = (tid) => article.querySelector('[data-testid="' + tid + '"]')?.parentElement?.innerText?.trim() ?? null;
  const time = article.querySelector('time')?.getAttribute('datetime') ?? null;
  const imgs = [];
  try {
    // X 图片懒加载不稳定（2026-11-11：同帖 16:38 提到图 17:12 提不到），轮询等图最多 ~4s
    for (let i = 0; i < 6; i++) {
      const found = [...document.querySelectorAll('img[src*="pbs.twimg.com/media"]')].map((i) => i.src.split('?')[0] + '?format=jpg&name=large'); // 无 format 参数必 404
      if (found.length) { imgs.push(...found); break; }
      await new Promise((r) => setTimeout(r, 700));
    }
  } catch {}
  return { text, userNameBlock, userLink, reply: stat('reply'), retweet: stat('retweet'), like: stat('like'), views: stat('views'), time, imgs: [...new Set(imgs)], url: location.href };
})()`;

  return {
    platform: 'x',
    action: 'post',
    kind: 'cdp',
    async extract(ctx) {
      const { result: r, pageUrl } = await renderAndEval(ctx.targetUrl, X_POST_JS, {
        waitMs: 0,
        waitSelector: 'article[data-testid="tweet"]',
        signal: ctx.signal,
        logger: ctx.logger,
        screenshotPath: join(resolve(ctx.workDir), 'task.png'),
      });
      const d = r;
      const text = d.text;
      if (!text) throw new ExtractFailure('SCRIPT_FAILED', '推文主体未找到（删除/受限/加载失败）');
      const block = d.userNameBlock ?? [];
      const handle = d.userLink?.split('/')[1] ?? null;
      const postId = /status\/(\d+)/.exec(pageUrl)?.[1] ?? /status\/(\d+)/.exec(ctx.targetUrl)?.[1] ?? null;
      return {
        ok: true,
        source: 'cdp-dom',
        data: {
          platformPostId: postId,
          url: handle && postId ? `https://x.com/${handle}/status/${postId}` : pageUrl,
          text,
          author: {
            name: block[0] ?? null,
            username: handle,
            url: handle ? `https://x.com/${handle}` : null,
          },
          metrics: {
            likeCount: normalizeCount(d.like),
            commentCount: normalizeCount(d.reply),
            shareCount: null,
            repostCount: normalizeCount(d.retweet),
            viewCount: normalizeCount(d.views),
          },
          publishedAt: d.time ? new Date(String(d.time)).getTime() || null : null,
          collectedAt: Date.now(),
          media: { images: d.imgs?.length ? d.imgs : null, videos: null, links: null },
          extra: { postType: d.imgs?.length ? 'photo' : /\/video\//.test(String(d.url ?? ctx.targetUrl)) ? 'video' : 'text', needsVideoDownload: true, note: 'X 视频为 MSE 流，视频文件经引擎下载通道（cookie 注入）' },
        },
      };
    },
  };
}
