import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import pg from 'pg';

// Run from server/ with WALL_TEST_POSTGRES pointing to local Postgres with
// CREATEDB privileges. Never use the application's configured DATABASE_URL.
const postgres = process.env.WALL_TEST_POSTGRES;
const hash = value => createHash('sha256').update(value).digest('hex');

test('Main Admin creation, retries, NFC discovery and purchase isolation', { skip: !postgres }, async t => {
  const url = new URL(postgres);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname) && !url.search);
  const root = new pg.Client({ connectionString: postgres });
  await root.connect();
  const database = 'wall_test_' + randomUUID().replaceAll('-', '');
  await root.query('create database ' + database);
  url.pathname = '/' + database;
  const db = new pg.Client({ connectionString: url.href });
  let server;
  t.after(async () => {
    if (server?.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await db.end();
    await root.query('drop database ' + database);
    await root.end();
  });
  await db.connect();
  const env = { PATH: process.env.PATH, DATABASE_URL: url.href, PORT: '19387', INITIAL_ADMIN_PASSWORD: randomUUID() };
  execFileSync('npm', ['run', 'migrate'], { env });
  execFileSync(process.execPath, ['scripts/prepare-runtime.js'], { env });
  server = spawn(process.execPath, ['src/index.js'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const [ready] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  assert.match(ready.toString(), /listening on 19387/);
  const base = 'http://127.0.0.1:' + env.PORT;
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];
  const cookies = { owner: randomUUID(), moderator: randomUUID() };
  for (const role of ['owner', 'moderator']) {
    await db.query(`with account as (
      insert into admin_users(username, password_hash, role) values ($1, 'unused', $1) returning id
    ) insert into admin_sessions(admin_user_id, token_hash, expires_at)
      select id, $2, now() + interval '1 hour' from account`, [role, hash(cookies[role])]);
  }

  // A pre-existing purchased Wall in the disposable database.
  const purchased = await one("insert into walls(slug, display_name) values ('PAID','Purchased') returning id");
  const customer = await one("insert into customer_accounts(email) values ('test@example.org') returning id");
  const order = await one(`insert into commerce_orders(customer_id, purchaser_email, status, amount_total)
    values ($1,'test@example.org','paid',2500) returning id`, [customer.id]);
  await db.query('insert into wall_ownerships(customer_id,wall_id,order_id) values ($1,$2,$3)',
    [customer.id, purchased.id, order.id]);
  const oldToken = randomUUID();
  await db.query('insert into wall_tags(wall_id,token_hash) values ($1,$2)', [purchased.id, hash(oldToken)]);
  await db.query('insert into commerce_order_items(order_id,ordinal,wall_id,nfc_write_value) values ($1,1,$2,$3)',
    [order.id, purchased.id, 'https://nfc.saidhere.app/t/' + oldToken]);

  const admin = (path = '', role = 'owner', form) => fetch(base + '/admin/walls' + path, {
    headers: { cookie: 'the_wall_admin=' + cookies[role] }, redirect: 'manual',
    ...(form && { method: 'POST', body: new URLSearchParams(form) }),
  });
  const overview = async () => (await admin('/overview-data')).json();
  const links = async () => (await (await admin('/order-links')).json()).links;
  const before = await overview();
  const paid = (await links()).find(row => row.wall_id === purchased.id);
  assert.equal(paid.order_id, order.id);
  const html = await (await admin()).text();
  assert.match(html, /\+ Create Wall/);
  assert.doesNotMatch(html, /name="location_hint"/);
  assert.doesNotMatch(await (await admin('', 'moderator')).text(), /\/walls\/create/);
  const field = key => html.match(new RegExp('name="' + key + '" value="([^"]+)"'))[1];
  const form = { display_name: 'Test Wall', request_id: field('request_id'), _csrf: field('_csrf') };
  const create = (values = form) => admin('/create', 'owner', values);
  assert.equal((await admin('/create', 'moderator', { ...form, _csrf: hash('admin-csrf:' + cookies.moderator) })).status, 403);
  assert.equal((await create({ ...form, _csrf: '' })).status, 403);
  assert.equal((await create({ ...form, display_name: ' ' })).status, 400);
  // Fail the last write and verify that even the Wall and credential roll back.
  await db.query("alter table admin_audit_log add constraint fail_create check (action <> 'wall.create')");
  assert.equal((await create()).status, 500);
  assert.deepEqual(await overview(), before);
  await db.query('alter table admin_audit_log drop constraint fail_create');
  const responses = await Promise.all([create(), create(), create()]);
  const path = responses[0].headers.get('location');
  assert.match(path, /^\/admin\/walls\/[a-f0-9-]{36}$/);
  for (const response of [...responses, await create()]) {
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), path);
  }
  const id = path.split('/').pop();
  assert.match(await (await admin()).text(), /Test Wall/);
  const meta = (await links()).find(row => row.wall_id === id);
  assert.equal(meta.order_id, null);
  assert.match(meta.current_nfc_tag, /^https:\/\/nfc\.saidhere\.app\/t\/[\w-]{48}$/);
  assert.deepEqual((await links()).find(row => row.wall_id === id), meta);
  assert.deepEqual((await links()).find(row => row.wall_id === purchased.id), paid);
  assert.deepEqual(await overview(), { ...before, total_walls: before.total_walls + 1, active_walls: before.active_walls + 1 });
  assert.deepEqual(await one(`select (select count(*)::int from commerce_orders) orders,
    (select count(*)::int from customer_accounts) customers, (select count(*)::int from wall_ownerships) owners,
    (select count(*)::int from commerce_order_items) items,
    (select count(*)::int from admin_audit_log where action='wall.create' and wall_id=$1) audits`, [id]),
  { orders: 1, customers: 1, owners: 1, items: 1, audits: 1 });
  const token = meta.current_nfc_tag.split('/').pop();
  assert.deepEqual(await one(`select setup_required, location_hint, token_hash from walls w
    join wall_tags t on t.wall_id=w.id where w.id=$1 and w.active and t.active`, [id]),
  { setup_required: false, location_hint: '', token_hash: hash(token) });
  for (const action of ['clear', 'delete', 'edit', 'status', 'replace-nfc']) {
    assert.equal((await admin('/' + id + '/' + action, 'owner', form)).status, 403);
  }

  const session = await (await fetch(base + '/api/session', { method: 'POST' })).json();
  const api = (route, data) => fetch(base + '/api' + route, {
    headers: { authorization: 'Bearer ' + session.token, 'content-type': 'application/json' },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
  });
  const location = () => api('/walls/' + id + '/location',
    { latitude: -33, longitude: 151, accuracy_metres: 10, suburb: 'Test suburb' });
  const post = () => api('/walls/' + id + '/posts', { body: 'Hello there' });
  assert.equal((await location()).status, 403);
  assert.equal((await post()).status, 404);
  assert.equal((await (await api('/tags/open', { token })).json()).id, id);
  assert.equal((await location()).status, 201);
  assert.equal((await (await api('/discovery-locations')).json())[0].suburb, 'Test suburb');
  assert.equal((await post()).status, 201);
  const detail = await (await admin('/' + id)).text();
  assert.ok(detail.includes(id));
  assert.match(detail, /Hello there/);
  await db.query('insert into admin_wall_assignments(admin_user_id,wall_id) select id,$1 from admin_users where role=\'moderator\'', [id]);
  const assigned = await (await admin('/order-links', 'moderator')).json();
  assert.equal(assigned.links[0].current_nfc_tag, null);
  const analytics = await (await admin('/analytics-data?ids=' + id)).json();
  assert.equal(analytics.points[0].count, 1);
  assert.equal((await (await api('/tags/open', { token: oldToken })).json()).id, purchased.id);
});
