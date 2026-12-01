try {
  const r = await fetch('http://127.0.0.1:9000/magpie-media/crawler/_probe/test.txt', { signal: AbortSignal.timeout(6000) });
  console.log('fetch:', r.status);
} catch (e) {
  console.log('ERR:', String(e).slice(0, 120), '| cause:', String(e?.cause).slice(0, 100));
}
