import { Kafka } from 'kafkajs';
const k = new Kafka({ clientId: 'asuna-lag', brokers: ['127.0.0.1:9092'] });
const a = await k.admin().connect().then(()=>k.admin());
// results 各分区 offset + hb-remote-result-dev 消费位点
const off = await a.fetchTopicOffsets('magpie.results');
console.log('results:', JSON.stringify(off));
try {
  const pos = await a.fetchOffsets({ groupId: 'hb-remote-result-dev', topic: 'magpie.results' });
  console.log('hb-remote-result-dev位点:', JSON.stringify(pos));
} catch(e){ console.log('fetchOffsets err:', String(e).slice(0,100)); }
await a.disconnect();
