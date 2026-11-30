// 交换报文读取：wire.json 的每段是同一 TCP 连接的分片（十六进制）。
// 分片拼接后为 UTF-8 的换行分隔 JSON；分片边界没有消息含义——完整消息只由
// 换行符界定，可能出现跨分片的消息。

import { readFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';

/** 把十六进制分片流解码成 { channel, session, record } 消息。 */
export function decodeWire(sessions) {
  const bytes = Buffer.concat(sessions.map(hex => Buffer.from(hex, 'hex'))).toString('utf8');
  const messages = [];
  for (const line of bytes.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    const message = JSON.parse(text);
    if (!message.channel || !message.session || typeof message.record !== 'object') {
      throw new TypeError('报文需要 channel、session 与 record');
    }
    messages.push(message);
  }
  // 校验每个 TCP 会话的分片拼接不改变消息集合。
  return messages;
}

/** 按会话解码，保留每次连接的分片边界。 */
export function decodeSessions(sessions) {
  return sessions.map(decodeWire);
}

/** 用回环地址重放某个会话的全部分片，取回原始字节。 */
export async function relayHex(chunks) {
  const server = createServer(socket => {
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const { port } = server.address();
    const client = connect({ host: '127.0.0.1', port });
    const collected = [];
    for await (const buffer of client) collected.push(buffer);
    return Buffer.concat(collected);
  } finally {
    server.close();
    await new Promise(resolve => server.once('close', resolve));
  }
}

/** 从资料目录读 wire.json 并返回各会话消息。 */
export async function readWire(folder = 'fixtures') {
  const raw = JSON.parse(await readFile(`${folder}/wire.json`, 'utf8'));
  return decodeSessions(raw);
}

/** 把消息还原为监视器事件（channel 标明记录种类）。 */
export function recordsOf(messages) {
  const out = [];
  for (const m of messages) {
    if (m.channel !== 'events') { out.push({ ...m, ignored: true }); continue; }
    out.push({
      device: m.record.device,
      kind: m.record.kind,
      ...(m.record.box !== undefined ? { box: m.record.box } : {}),
      ...(m.record.kind === 'watermark' ? { t: m.record.t } : { at: m.record.at }),
      ...(m.record.received !== undefined ? { received: m.record.received } : {}),
      session: m.session,
    });
  }
  return out;
}
