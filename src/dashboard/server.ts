import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { logger } from '../logger.js';
import { hasFts5, openDb, schemaVersion } from './db.js';

const HOST = '127.0.0.1';

export interface DashboardOptions {
  port: number;
  dbFile: string;
}

export interface Dashboard {
  server: Server;
  db: DatabaseSync;
  port: number;
  close(): Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

/** 只认 127.0.0.1 / localhost 加本端口，防 DNS rebinding（别的网页把域名解析到 127.0.0.1 来读接口） */
function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  return host === `${HOST}:${port}` || host === `localhost:${port}`;
}

export function createHandler(db: DatabaseSync, getPort: () => number) {
  const fts5 = hasFts5(db);
  return (req: IncomingMessage, res: ServerResponse): void => {
    if (!hostAllowed(req, getPort())) return json(res, 421, { error: 'host not allowed' });
    // D1 只读：任何写方法都拒绝
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return json(res, 405, { error: 'method not allowed' });
    }
    const path = new URL(req.url ?? '/', `http://${HOST}`).pathname;
    if (path === '/api/health') return json(res, 200, { ok: true, schemaVersion: schemaVersion(db), fts5, node: process.version });
    json(res, 404, { error: 'not found' });
  };
}

/** 端口被占用等启动失败时只打日志、返回 undefined，bot 照常运行 */
export function startDashboard(o: DashboardOptions): Promise<Dashboard | undefined> {
  let db: DatabaseSync;
  try {
    db = openDb(o.dbFile);
  } catch (err) {
    logger.warn({ err, file: o.dbFile }, 'dashboard 数据库打不开，dashboard 未启动');
    return Promise.resolve(undefined);
  }
  let port = o.port;
  const server = createServer(createHandler(db, () => port));
  return new Promise((resolveStart) => {
    server.once('error', (err) => {
      logger.warn({ err, port: o.port }, 'dashboard 端口启动失败，dashboard 未启动');
      db.close();
      resolveStart(undefined);
    });
    server.listen(o.port, HOST, () => {
      port = (server.address() as AddressInfo).port;
      logger.info({ url: `http://${HOST}:${port}` }, 'dashboard 已启动');
      resolveStart({
        server,
        db,
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              db.close();
              done();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
}
