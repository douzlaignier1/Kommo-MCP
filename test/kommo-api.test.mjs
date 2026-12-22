import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  KommoAPI,
  parseRetryAfter,
  cooldownFrom429,
  processCooldownRemainingMs,
  resetProcessCooldownForTests,
  readSharedCooldown,
  writeSharedCooldown,
} from '../dist/kommo-api.js';

test('rejects unsafe retry and timeout configuration', () => {
  const baseConfig = { baseUrl: 'https://example.kommo.com', accessToken: 'token' };
  assert.throws(() => new KommoAPI({ ...baseConfig, timeoutMs: 0 }), /positive integer/);
  assert.throws(() => new KommoAPI({ ...baseConfig, maxRetries: -1 }), /between 0 and 10/);
  assert.doesNotThrow(() => new KommoAPI({ ...baseConfig, maxRetries: 0 }));
});

async function withServer(context, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

test('Salesbot requests follow the documented v4 payloads', async (context) => {
  const calls = [];
  const baseUrl = await withServer(context, async (request, response) => {
    calls.push({ method: request.method, url: request.url, body: await requestBody(request) });
    response.writeHead(202).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  assert.deepEqual(await api.runSalesbot(7, 42, 'leads'), { accepted: true });
  assert.deepEqual(await api.stopSalesbot(7, 42, 'leads'), { accepted: true });
  assert.deepEqual(calls, [
    {
      method: 'POST',
      url: '/api/v4/bots/run',
      body: [{ bot_id: 7, entity_id: 42, entity_type: 'leads' }],
    },
    {
      method: 'POST',
      url: '/api/v4/bots/7/stop',
      body: { entity_id: 42, entity_type: 'leads' },
    },
  ]);
});

function tempCooldownDir(context) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kommo-freio-'));
  context.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'freio');
}

test('a 429 is never retried and suspends every client of the process (limit is per IP)', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  let attempts = 0;
  const baseUrl = await withServer(context, (_request, response) => {
    attempts += 1;
    response.writeHead(429, { 'Retry-After': '30' }).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 3 });
  const otherAccount = new KommoAPI({
    baseUrl: `${baseUrl}/`,
    accessToken: 'test2',
    maxRetries: 3,
  });

  await assert.rejects(
    () => api.getAccount(),
    (error) => error.response?.status === 429,
  );
  assert.equal(attempts, 1);
  const remaining = processCooldownRemainingMs();
  assert.ok(remaining > 25_000 && remaining <= 30_000, `cooldown ${remaining}`);
  await assert.rejects(() => otherAccount.getAccount(), /suspensas até/);
  assert.equal(attempts, 1);
  assert.equal(parseRetryAfter('2'), 2000);
});

test('429 cooldown honors the longest informed wait, never shortened, else 300 s', () => {
  assert.equal(cooldownFrom429({}, { retry_after: 120 }), 120_000);
  assert.equal(cooldownFrom429({ 'retry-after': '10' }, { retry_after: 120 }), 120_000);
  assert.equal(cooldownFrom429({ 'retry-after': '7200' }, { retry_after: 60 }), 7_200_000);
  assert.equal(cooldownFrom429({}, { retry_after: 86_400 }), 86_400_000);
  assert.equal(cooldownFrom429({}, '<html>Too Many Requests</html>'), 300_000);
  assert.equal(cooldownFrom429({ 'retry-after': '0' }, undefined), 1_000);
});

test('a suspension longer than one hour is kept in full', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  const dir = tempCooldownDir(context);
  const baseUrl = await withServer(context, (_request, response) => {
    response.writeHead(429, { 'Content-Type': 'application/json' }).end('{"retry_after":7200}');
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'a', sharedCooldownDir: dir });
  await assert.rejects(() => api.getAccount());
  const remaining = processCooldownRemainingMs();
  assert.ok(remaining > 7_195_000 && remaining <= 7_200_000, `cooldown ${remaining}`);
  assert.ok(readSharedCooldown(dir) - Date.now() > 7_195_000);
});

test('a 429 in one process suspends the other processes that share the cooldown dir', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  const dir = tempCooldownDir(context);
  let hitsA = 0;
  let hitsB = 0;
  const baseA = await withServer(context, (_request, response) => {
    hitsA += 1;
    response
      .writeHead(429, { 'Content-Type': 'application/json' })
      .end('{"retry_after":60,"title":"Too Many Requests"}');
  });
  const baseB = await withServer(context, (_request, response) => {
    hitsB += 1;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":2}');
  });
  const contaA = new KommoAPI({ baseUrl: baseA, accessToken: 'a', sharedCooldownDir: dir });
  await assert.rejects(
    () => contaA.getAccount(),
    (error) => error.response?.status === 429,
  );
  assert.equal(hitsA, 1);

  const arquivos = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  assert.equal(arquivos.length, 1);
  const gravado = JSON.parse(fs.readFileSync(path.join(dir, arquivos[0]), 'utf8'));
  assert.equal(gravado.status, 429);
  assert.ok(gravado.until - Date.now() > 55_000 && gravado.until - Date.now() <= 60_000);
  assert.equal(gravado.origin, new URL(baseA).host);

  // outro processo: sem memória do 429, só a pasta
  resetProcessCooldownForTests();
  const contaB = new KommoAPI({ baseUrl: baseB, accessToken: 'b', sharedCooldownDir: dir });
  await assert.rejects(() => contaB.getAccount(), /suspensas até/);
  assert.equal(hitsB, 0);

  // passado o prazo, volta sozinho
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n));
  writeSharedCooldown(dir, Date.now() - 1, 'x');
  assert.equal((await contaB.getAccount()).id, 2);
  assert.equal(hitsB, 1);
});

test('simultaneous suspensions are never lost, in any write order', (context) => {
  const dir = tempCooldownDir(context);
  assert.equal(readSharedCooldown(dir), 0); // pasta ausente = sem freio
  const longo = Date.now() + 600_000;
  const curto = Date.now() + 5_000;
  writeSharedCooldown(dir, longo, 'a.kommo.com');
  writeSharedCooldown(dir, curto, 'b.kommo.com'); // escrito depois, prazo menor
  assert.equal(readSharedCooldown(dir), Math.round(longo));
  // 20 gravações "simultâneas" com prazos embaralhados: vale sempre o maior
  const prazos = Array.from({ length: 20 }, (_, i) => Date.now() + 1_000 * ((i * 7) % 20));
  for (const p of prazos) writeSharedCooldown(dir, p, 'c.kommo.com');
  assert.equal(readSharedCooldown(dir), Math.round(longo));
  // lixo na pasta não conta
  fs.writeFileSync(path.join(dir, 'isto-nao-e-freio.txt'), 'x');
  fs.writeFileSync(path.join(dir, '.temporario.tmp'), '{"until":99999999999999}');
  assert.equal(readSharedCooldown(dir), Math.round(longo));
  assert.equal(readSharedCooldown(undefined), 0);
});

test('expired suspensions are cleaned up and stop blocking', (context) => {
  const dir = tempCooldownDir(context);
  writeSharedCooldown(dir, Date.now() - 120_000, 'a.kommo.com');
  assert.ok(readSharedCooldown(dir) < Date.now());
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0);
});

test('an unreadable cooldown dir blocks calls (fail closed)', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'kommo-freio-'));
  context.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
  const naoPasta = path.join(raiz, 'arquivo');
  fs.writeFileSync(naoPasta, 'não sou pasta'); // readdir falha com ENOTDIR
  let hits = 0;
  const baseUrl = await withServer(context, (_request, response) => {
    hits += 1;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":4}');
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'a', sharedCooldownDir: naoPasta });
  await assert.rejects(() => api.getAccount(), /suspensas até/);
  assert.equal(hits, 0);
});

test('without a shared dir the client works as before', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  const previous = process.env.KOMMO_SHARED_COOLDOWN_DIR;
  delete process.env.KOMMO_SHARED_COOLDOWN_DIR;
  context.after(() => {
    if (previous !== undefined) process.env.KOMMO_SHARED_COOLDOWN_DIR = previous;
  });
  const baseUrl = await withServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":3}');
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });
  assert.equal((await api.getAccount()).id, 3);
});

test('GET requests still retry transient 503 without touching the 429 cooldown', async (context) => {
  context.after(() => resetProcessCooldownForTests());
  let attempts = 0;
  const baseUrl = await withServer(context, (_request, response) => {
    attempts += 1;
    if (attempts === 1) {
      response.writeHead(503, { 'Retry-After': '0' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":1,"name":"Conta"}');
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 1 });

  assert.equal((await api.getAccount()).id, 1);
  assert.equal(attempts, 2);
  assert.equal(processCooldownRemainingMs(), 0);
});

test('coordinates concurrent requests below the configured process rate', async (context) => {
  const receivedAt = [];
  const baseUrl = await withServer(context, (_request, response) => {
    receivedAt.push(Date.now());
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":1,"name":"Conta"}');
  });
  const firstApi = new KommoAPI({
    baseUrl,
    accessToken: 'test',
    maxRetries: 0,
    requestsPerSecond: 5,
  });
  const secondApi = new KommoAPI({
    baseUrl,
    accessToken: 'test',
    maxRetries: 0,
    requestsPerSecond: 5,
  });

  await Promise.all([firstApi.getAccount(), secondApi.getAccount()]);

  assert.equal(receivedAt.length, 2);
  assert.ok(receivedAt[1] - receivedAt[0] >= 180);
});

test('pagination failures are propagated instead of returning partial totals', async (context) => {
  const baseUrl = await withServer(context, (request, response) => {
    const page = new URL(request.url, baseUrl).searchParams.get('page');
    if (page === '1') {
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end('{"_embedded":{"leads":[{"id":1}]},"_links":{"next":{"href":"next"}}}');
      return;
    }
    response.writeHead(503).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  await assert.rejects(
    () => api.getAllLeads(),
    (error) => error.response?.status === 503,
  );
});

test('sales reports are calculated from documented leads, pipelines and users endpoints', async (context) => {
  const paths = [];
  const baseUrl = await withServer(context, (request, response) => {
    const url = new URL(request.url, baseUrl);
    paths.push(url.pathname);
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/v4/account') {
      response.end(JSON.stringify({ id: 1, name: 'Conta', timezone: 'UTC' }));
      return;
    }
    if (url.pathname === '/api/v4/leads') {
      response.end(
        JSON.stringify({
          _embedded: {
            leads: [
              {
                id: 1,
                name: 'Ganho',
                price: 100,
                status_id: 142,
                pipeline_id: 3,
                responsible_user_id: 5,
                created_at: 1767225600,
                updated_at: 1767225600,
                created_by: 5,
                closed_at: 1767225600,
              },
              {
                id: 2,
                name: 'Perdido',
                price: 50,
                status_id: 143,
                pipeline_id: 3,
                responsible_user_id: 5,
                created_at: 1767225600,
                updated_at: 1767225600,
                created_by: 5,
                closed_at: 1767225600,
              },
            ],
          },
        }),
      );
      return;
    }
    if (url.pathname === '/api/v4/leads/pipelines') {
      response.end(JSON.stringify({ _embedded: { pipelines: [{ id: 3, name: 'Vendas' }] } }));
      return;
    }
    if (url.pathname === '/api/v4/users') {
      response.end(JSON.stringify({ _embedded: { users: [{ id: 5, name: 'Ana' }] } }));
      return;
    }
    response.writeHead(404).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  const report = await api.getSalesReport('2026-01-01', '2026-01-31');
  assert.equal(report.leads.won, 1);
  assert.equal(report.leads.lost, 1);
  assert.equal(report.revenue.total, 100);
  assert.equal(report.revenue.conversion_rate, 50);
  assert.ok(paths.every((path) => !path.includes('reports') && !path.includes('dashboard')));
});

test('sales reports use account timezone boundaries and reject impossible dates', async (context) => {
  const baseUrl = await withServer(context, (request, response) => {
    const url = new URL(request.url, baseUrl);
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/v4/account') {
      response.end(JSON.stringify({ id: 1, name: 'Conta', timezone: 'America/Sao_Paulo' }));
      return;
    }
    if (url.pathname === '/api/v4/leads') {
      const lead = (id, createdAt) => ({
        id,
        name: `Lead ${id}`,
        price: 100,
        status_id: 142,
        pipeline_id: 3,
        responsible_user_id: 5,
        created_at: createdAt,
        updated_at: createdAt,
        created_by: 5,
        closed_at: createdAt,
      });
      response.end(
        JSON.stringify({
          _embedded: {
            leads: [
              lead(1, Date.parse('2026-01-01T02:59:59Z') / 1000),
              lead(2, Date.parse('2026-01-01T03:00:00Z') / 1000),
            ],
          },
        }),
      );
      return;
    }
    if (url.pathname === '/api/v4/leads/pipelines') {
      response.end(JSON.stringify({ _embedded: { pipelines: [{ id: 3, name: 'Vendas' }] } }));
      return;
    }
    if (url.pathname === '/api/v4/users') {
      response.end(JSON.stringify({ _embedded: { users: [{ id: 5, name: 'Ana' }] } }));
      return;
    }
    response.writeHead(404).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  const report = await api.getSalesReport('2026-01-01', '2026-01-01');
  assert.equal(report.leads.total, 1);
  assert.equal(report.leads.won, 1);
  await assert.rejects(
    () => api.getSalesReport('2026-02-31', '2026-03-01'),
    /datas reais no formato YYYY-MM-DD/,
  );
});

test('listLeads orders by newest first and applies documented filters', async (context) => {
  const urls = [];
  const baseUrl = await withServer(context, (request, response) => {
    urls.push(request.url);
    if (request.url.startsWith('/api/v4/account')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 1, name: 'x', subdomain: 'x', timezone: 'UTC' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ _embedded: { leads: [] } }));
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  await api.listLeads({ limit: 5 });
  const defaultQuery = decodeURIComponent(urls.at(-1));
  assert.match(defaultQuery, /order\[created_at\]=desc/);
  assert.match(defaultQuery, /limit=5/);

  await api.listLeads({ orderBy: 'updated_at', orderDirection: 'asc' });
  assert.match(decodeURIComponent(urls.at(-1)), /order\[updated_at\]=asc/);

  await api.listLeads({ createdFrom: '2026-09-01', createdTo: '2026-09-01' });
  const dateQuery = decodeURIComponent(urls.at(-1));
  const from = Date.UTC(2026, 8, 1) / 1000;
  assert.match(dateQuery, new RegExp(`filter\\[created_at\\]\\[from\\]=${from}`));
  // O "to" cobre o dia inteiro: ultimo segundo antes da meia-noite seguinte.
  assert.match(dateQuery, new RegExp(`filter\\[created_at\\]\\[to\\]=${from + 86399}`));

  await api.listLeads({ pipelineId: 10, statusId: 20 });
  const statusQuery = decodeURIComponent(urls.at(-1));
  assert.match(statusQuery, /filter\[statuses\]\[0\]\[pipeline_id\]=10/);
  assert.match(statusQuery, /filter\[statuses\]\[0\]\[status_id\]=20/);

  await assert.rejects(() => api.listLeads({ statusId: 20 }), /exige pipeline_id/);
});

test('tag changes preserve the tags the entity already has', async (context) => {
  const patches = [];
  const baseUrl = await withServer(context, async (request, response) => {
    if (request.method === 'PATCH') {
      patches.push((await requestBody(request))._embedded.tags);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ _embedded: { tags: [] } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 1,
        _embedded: {
          tags: [
            { id: 10, name: 'aluno' },
            { id: 20, name: 'whatsapp' },
          ],
        },
      }),
    );
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });

  // Adicionar mantem as duas existentes e acrescenta a nova.
  await api.addEntityTags('leads', 1, ['novidade']);
  assert.deepEqual(patches.at(-1), [{ id: 10 }, { id: 20 }, { name: 'novidade' }]);

  // Uma tag que a entidade ja tem nao pode ser duplicada.
  await api.addEntityTags('leads', 1, ['Aluno']);
  assert.deepEqual(patches.at(-1), [{ id: 10 }, { id: 20 }]);

  // Remover por nome preserva as demais.
  await api.removeEntityTags('leads', 1, ['whatsapp']);
  assert.deepEqual(patches.at(-1), [{ id: 10 }]);

  // Remover por id funciona igual.
  await api.removeEntityTags('leads', 1, [{ id: 10 }]);
  assert.deepEqual(patches.at(-1), [{ id: 20 }]);

  await assert.rejects(() => api.addEntityTags('leads', 1, []), /ao menos uma tag/);
});

test('listLeads returns an empty list when Kommo answers 204', async (context) => {
  const baseUrl = await withServer(context, (_request, response) => {
    response.writeHead(204).end();
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });
  assert.deepEqual(await api.listLeads({ query: 'inexistente' }), { _embedded: { leads: [] } });
});

test('getBots paginates, keeps the active flag and accepts 204', async (context) => {
  const pages = [];
  const page1 = Array.from({ length: 50 }, (_, i) => ({
    id: i + 1,
    name: `Bot ${i + 1}`,
    type_functionality: 'regular',
    settings: { active: i % 2 === 0 },
  }));
  const baseUrl = await withServer(context, (request, response) => {
    const page = new URL(request.url, 'http://x').searchParams.get('page');
    pages.push(page);
    const items = page === '1' ? page1 : [{ id: 51, name: 'Sem estado' }];
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ _embedded: { items } }));
  });
  const api = new KommoAPI({ baseUrl, accessToken: 'test', maxRetries: 0 });
  const result = await api.getBots();
  assert.deepEqual(pages, ['1', '2']);
  assert.equal(result.total, 51);
  assert.equal(result.complete, true);
  assert.equal(result.bots[0].active, true);
  assert.equal(result.bots[1].active, false);
  assert.equal(result.bots[50].active, null);

  const emptyUrl = await withServer(context, (_request, response) => {
    response.writeHead(204).end();
  });
  const empty = new KommoAPI({ baseUrl: emptyUrl, accessToken: 'test', maxRetries: 0 });
  assert.deepEqual(await empty.getBots(), { total: 0, complete: true, bots: [] });
});
