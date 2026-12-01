/**
 * kafkajs Snappy 解码补丁（2026-11-09 联调，采集侧修复）
 * ==============================================
 * 背景：hb 侧 KafkaTemplate 全局 producer compression=snappy（upstream-common-mq
 * KafkaAutoConfiguration，hb 仓库只读不改），发往 <prefix>.commands 的命令全部
 * Snappy 压缩。kafkajs 2.x 未实现 Snappy codec（Codecs[Types.Snappy] 直接 throw
 * KafkaJSNotImplemented），导致命令消费者 fetch 即崩溃退组、命令无人消费。
 *
 * 方案：monkey-patch kafkajs 的 compression 模块（CJS require 缓存共享，patch
 * 立即对全进程生效），Snappy 槽位换成纯 JS 实现 snappyjs（无原生依赖，Windows 免编译）。
 * Kafka 的 Snappy 消息体为 raw format，snappyjs.compress/uncompress 直接兼容。
 *
 * 注意：本文件必须在 kafka.ts（任何 kafkajs 消费者启动）之前 import。
 */
import { createRequire } from 'node:module';
import * as snappyjs from 'snappyjs';

const requireCjs = createRequire(import.meta.url);
// kafkajs package.json 无 exports 限制，src 子路径可直接 require（realpath 与包内部一致，共享缓存）
const compression = requireCjs('kafkajs/src/protocol/message/compression/index.js') as {
  Types: Record<string, number>;
  Codecs: Record<number, (() => unknown) | undefined>;
};

compression.Codecs[compression.Types.Snappy as number] = () => ({
  // Kafka 的 Snappy 采用 Java Snappy 的 xerial 帧格式：\x82SNAPPY\x00 + version + 分块（每块 4B LE 长度 + raw snappy 块），
  // 非裸 raw format —— 解压前先按帧拆块。裸 format 兼容保留（直连 snappy 生态的 producer）。
  decompress: (buf: Buffer) => {
    const isXerial = buf.length > 16 && buf[0] === 0x82 && buf.subarray(0, 8).toString('latin1') === '\x82SNAPPY\x00';
    if (!isXerial) return Buffer.from(snappyjs.uncompress(buf));
    const chunks: Buffer[] = [];
    let pos = 16; // 8B magic + 4B version + 4B compat
    while (pos + 4 <= buf.length) {
      const len = buf.readUInt32LE(pos);
      pos += 4;
      chunks.push(Buffer.from(snappyjs.uncompress(buf.subarray(pos, pos + len))));
      pos += len;
    }
    return Buffer.concat(chunks);
  },
  // 只补解压方向：hb→节点（commands）是 snappy，节点→hb 的 producer 不压缩，无需 snappy 压缩；
  // 若未来要压，xerial 封装需含 CRC32C 首块，届时再补
  compress: (): Buffer => {
    throw new Error('snappy compress not provided (kafka-snappy-patch): decompress-only patch');
  },
});

export {};
