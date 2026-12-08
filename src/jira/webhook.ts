import { createServer, type IncomingMessage, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { logger } from '../logger.js';

/**
 * 预留的 Jira Webhook 接收端（TRIGGER_MODE=webhook 时才启动）。
 * Jira Automation "Send web request" 发：
 *   POST /jira/webhook   Header: X-Triage-Secret: <secret>
 *   Body: {"issueKey":"{{issue.key}}","updated":"{{issue.updated}}","initiator":"{{initiator.accountId}}"}
 * 收到后只把任务号交给 watcher，详情和"是否有效变化"仍由 watcher 统一判断。
 */

export const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const MAX_BODY_BYTES = 64 * 1024;

export interface WebhookOptions {
  port: number;
  secret: string;
  onIssue: (issueKey: string) => void;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startWebhookServer(opts: WebhookOptions): Server {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(body);
    };

    if (req.method === 'GET' && req.url === '/healthz') return send(200, 'ok');
    if (req.method !== 'POST' || req.url !== '/jira/webhook') return send(404, 'not found');

    const secret = req.headers['x-triage-secret'];
    if (typeof secret !== 'string' || !safeEqual(secret, opts.secret)) {
      logger.warn({ ip: req.socket.remoteAddress }, 'webhook 密钥不正确，已拒绝');
      return send(401, 'unauthorized');
    }

    let issueKey: unknown;
    try {
      issueKey = (JSON.parse(await readBody(req)) as { issueKey?: unknown }).issueKey;
    } catch {
      return send(400, 'invalid json');
    }
    if (typeof issueKey !== 'string' || !ISSUE_KEY_RE.test(issueKey)) return send(400, 'invalid issueKey');

    opts.onIssue(issueKey);
    send(202, 'accepted');
  });

  server.listen(opts.port, () => logger.info({ port: opts.port }, 'Jira webhook 已监听 /jira/webhook'));
  return server;
}
