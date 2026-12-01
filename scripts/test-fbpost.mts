import { facebookPost } from '../server/src/extractors/facebook.js';
const ctx = {
  taskId: 'test-direct',
  targetUrl: 'https://www.facebook.com/groups/291053670994201/posts/28228305410175652/',
  workDir: 'D:/tmp/fbpost-test',
  signal: new AbortController().signal,
};
try {
  const r = await facebookPost.extract(ctx as any);
  const d = r.data as any;
  console.log('platformPostId:', d.platformPostId);
  console.log('author:', JSON.stringify(d.author));
  console.log('title:', d.title);
  console.log('text:', JSON.stringify((d.text || '').slice(0, 300)));
  console.log('metrics:', JSON.stringify(d.metrics));
  console.log('images:', (d.media?.images || []).length);
} catch (e: any) {
  console.log('FAILED:', e.message?.slice(0, 200));
}
