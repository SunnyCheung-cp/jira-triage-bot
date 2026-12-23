import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { hasFts5, openDb, SCHEMA_VERSION, schemaVersion } from '../src/dashboard/db.js';
import { startDashboard } from '../src/dashboard/server.js';

const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'dash-')), 'sub', 'dashboard.db');

function call(port: number, o: { method?: string; path?: string; host?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path ?? '/api/health', headers: { host: o.host ?? `127.0.0.1:${port}` } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => done({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', fail);
    req.end();
  });
}

describe('dashboard db', () => {
  it('建目录、写 schema_version；再次打开不报错', () => {
    const file = tmpDb();
    openDb(file).close();
    const db = openDb(file);
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    db.close();
  });

  it('FTS5 可用，trigram 分词能搜到中文和英文子串', { skip: !hasFts5(openDb(':memory:')) && 'FTS5 不可用（需要 Node 24）' }, () => {
    const db = openDb(':memory:');
    db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize = 'trigram')");
    db.prepare('INSERT INTO t (body) VALUES (?)').run('支付页倒计时在最后24小时显示天数 countdown bug');
    const hit = (q: string) => (db.prepare('SELECT count(*) AS n FROM t WHERE t MATCH ?').get(q) as { n: number }).n;
    assert.equal(hit('"倒计时"'), 1);
    assert.equal(hit('"countdown"'), 1);
    db.close();
  });
});

describe('dashboard server', () => {
  it('只监听 127.0.0.1；/api/health 返回版本', async () => {
    const d = await startDashboard({ port: 0, dbFile: tmpDb() });
    assert.ok(d);
    try {
      assert.equal((d.server.address() as { address: string }).address, '127.0.0.1');
      const r = await call(d.port);
      assert.equal(r.status, 200);
      const body = JSON.parse(r.body) as { ok: boolean; schemaVersion: number; fts5: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.schemaVersion, SCHEMA_VERSION);
    } finally {
      await d.close();
    }
  });

  it('只读：POST / PUT / DELETE 都是 405', async () => {
    const d = await startDashboard({ port: 0, dbFile: tmpDb() });
    assert.ok(d);
    try {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await call(d.port, { method })).status, 405, method);
    } finally {
      await d.close();
    }
  });

  it('Host 不是本机（DNS rebinding）返回 421；localhost 可以；未知路径 404', async () => {
    const d = await startDashboard({ port: 0, dbFile: tmpDb() });
    assert.ok(d);
    try {
      assert.equal((await call(d.port, { host: `evil.example:${d.port}` })).status, 421);
      assert.equal((await call(d.port, { host: '127.0.0.1:1' })).status, 421);
      assert.equal((await call(d.port, { host: `localhost:${d.port}` })).status, 200);
      assert.equal((await call(d.port, { path: '/nope' })).status, 404);
    } finally {
      await d.close();
    }
  });

  it('端口被占用：返回 undefined，不抛错', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as { port: number }).port;
    try {
      assert.equal(await startDashboard({ port, dbFile: tmpDb() }), undefined);
    } finally {
      blocker.close();
    }
  });
});
