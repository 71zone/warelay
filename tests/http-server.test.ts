import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadState, opaqueReferences } from './support/core-fixtures.js';
import { activityMessage, asError, asState, commandState, sessionInfo, sessionOf, withServer, type Harness } from './support/http-harness.js';

const ada = '14155550101@s.whatsapp.net';

async function assertNothingChanged(harness: Harness): Promise<void> {
  assert.equal(harness.calls.assistantStart, 0);
  assert.equal(harness.calls.channelStart, 0);
  const routes = asState((await harness.api(await harness.signIn(), 'GET', '/api/state')).json).contacts.filter(contact => contact.hasRoute);
  assert.deepEqual(routes, []);
}


test('every private read, stream and mutation requires a signed-in session', async () => {
  await withServer(async harness => {
    for (const path of ['/api/state', '/api/projects']) assert.equal((await harness.request('GET', path)).status, 401, path);
    assert.equal((await harness.events(null)).status, 401);
    const bogus = { cookie: 'warelay_session=not-a-real-session', csrf: 'x' };
    assert.equal((await harness.api(bogus, 'GET', '/api/state')).status, 401);
    for (const path of ['/api/logout', '/api/channel/connect', '/api/browser/check', '/api/forwarding/resume', '/api/forwarding/pause']) {
      assert.equal((await harness.api(bogus, 'POST', path)).status, 401, path);
    }
    assert.equal((await harness.api(bogus, 'POST', '/api/contacts', { input: '+14155550199' })).status, 401);
    assert.equal((await harness.request('GET', '/api/state', { headers: { cookie: `warelay_session=${harness.token}` } })).status, 401);
    assert.equal((await harness.request('GET', '/api/state', { headers: { authorization: `Bearer ${harness.token}`, 'x-owner-token': harness.token } })).status, 401);
    await assertNothingChanged(harness);
  });
});

test('unexpected Host headers are rejected while loopback names work on any port', async () => {
  await withServer(async harness => {
    assert.equal((await harness.request('GET', '/', { headers: { host: 'attacker.example' } })).status, 421);
    assert.equal((await harness.request('GET', '/', { headers: { host: `attacker.example:${harness.port}` } })).status, 421);
    assert.equal((await harness.request('GET', '/api/session', { headers: { host: '10.0.0.5:8788' } })).status, 421);
    assert.equal((await harness.request('GET', '/', { headers: { host: 'localhost:9999' } })).status, 200);
    assert.equal((await harness.request('GET', '/', { headers: { host: '[::1]:8788' } })).status, 200);
    assert.equal((await harness.request('GET', '/', { headers: { host: '127.0.0.1:8788' } })).status, 200);
    const rebound = await harness.request('POST', '/api/login', { headers: { host: 'attacker.example', origin: 'http://attacker.example', 'content-type': 'application/json' }, body: JSON.stringify({ token: harness.token }) });
    assert.equal(rebound.status, 421);
    assert.equal(rebound.headers['set-cookie'], undefined);
  });
});

test('login issues an HttpOnly SameSite=Strict session and never leaks the owner token', async () => {
  await withServer(async harness => {
    const reply = await harness.login();
    assert.equal(reply.status, 200);
    const cookie = String(reply.headers['set-cookie']?.[0]);
    assert.match(cookie, /^warelay_session=[A-Za-z0-9_-]{43,};/);
    assert.match(cookie, /; Path=\//);
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Strict/);
    assert.match(cookie, /; Max-Age=\d+/);
    assert.doesNotMatch(cookie, /Secure/);
    assert.ok(!reply.text.includes(harness.token));
    assert.ok(!cookie.includes(harness.token));
    const session = sessionOf(reply);
    assert.match(session.csrf, /^[A-Za-z0-9_-]{43,}$/);
    const check = await harness.api(session, 'GET', '/api/session');
    assert.equal(sessionInfo(check).authenticated, true);
    assert.equal(sessionInfo(check).csrfToken, session.csrf);

    const wrong = await harness.login('x'.repeat(43));
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers['set-cookie'], undefined);
    assert.equal((await harness.login(`${harness.token}x`)).status, 401);
    assert.equal((await harness.login('')).status, 400);
  });
});

test('login requires a JSON POST from the same origin, a small body and known fields', async () => {
  await withServer(async harness => {
    const body = JSON.stringify({ token: harness.token });
    const post = (headers: Record<string, string | undefined>, payload = body) => harness.request('POST', '/api/login', { headers: { 'content-type': 'application/json', origin: harness.origin, ...headers }, body: payload });
    assert.equal((await post({ origin: undefined })).status, 403);
    assert.equal((await post({ origin: 'http://attacker.example' })).status, 403);
    assert.equal((await post({ origin: 'null' })).status, 403);
    assert.equal((await post({ origin: `http://localhost:${harness.port}` })).status, 403);
    assert.equal((await post({ 'content-type': 'text/plain' })).status, 415);
    assert.equal((await post({ 'content-type': 'application/x-www-form-urlencoded' }, `token=${harness.token}`)).status, 415);
    assert.equal((await post({}, '{not json')).status, 400);
    assert.equal((await post({}, JSON.stringify({ token: harness.token, extra: true }))).status, 400);
    assert.equal((await post({}, JSON.stringify([harness.token]))).status, 400);
    assert.equal((await post({}, JSON.stringify({ token: 'x'.repeat(5000) }))).status, 413);
    const streamed = await harness.request('POST', '/api/login', { headers: { 'content-type': 'application/json', origin: harness.origin }, chunks: [Buffer.alloc(3000, 'a'), Buffer.alloc(3000, 'a')] });
    assert.equal(streamed.status, 413);
    assert.equal((await harness.request('GET', '/api/login')).status, 405);
    assert.equal((await post({})).status, 200);
  });
});

test('repeated failed sign-ins are rate limited, even for the right token, until the window passes', async () => {
  await withServer(async harness => {
    for (let attempt = 0; attempt < 3; attempt++) assert.equal((await harness.login('y'.repeat(43))).status, 401);
    const blocked = await harness.login();
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['retry-after']) >= 1);
    assert.equal(blocked.headers['set-cookie'], undefined);
    assert.equal(asError(blocked).error, 'too_many_attempts');
  }, { limits: { loginMaxFailures: 3, loginWindowMs: 60_000 } });
});


test('cross-origin reads and streams are refused even with a valid session', async () => {
  await withServer(async harness => {
    const session = await harness.signIn();
    const foreign = { origin: 'http://attacker.example' };
    assert.equal((await harness.api(session, 'GET', '/api/state', undefined, foreign)).status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/session', undefined, foreign)).status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/projects', undefined, foreign)).status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/state', undefined, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/state', undefined, { 'sec-fetch-site': 'same-site' })).status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/state', undefined, { 'sec-fetch-site': 'same-origin' })).status, 200);
    assert.equal((await harness.api(session, 'GET', '/api/state', undefined, { origin: harness.origin })).status, 200);
    assert.equal((await harness.events(session, foreign)).status, 403);
    const reply = await harness.api(session, 'GET', '/api/state', undefined, foreign);
    assert.equal(reply.headers['access-control-allow-origin'], undefined);
    assert.equal((await harness.request('OPTIONS', '/api/state', { headers: { origin: 'http://attacker.example', 'access-control-request-method': 'GET' } })).status, 403);
  });
});

test('mutations need the CSRF token and a same-origin Origin header, and GET never mutates', async () => {
  await withServer(async harness => {
    const session = await harness.signIn();
    const input = { input: '+1 415 555 0199' };
    const attempts: Array<[string, Record<string, string | undefined>]> = [
      ['no CSRF token', { 'x-csrf-token': undefined }],
      ['wrong CSRF token', { 'x-csrf-token': 'z'.repeat(43) }],
      ['foreign origin', { origin: 'http://attacker.example' }],
      ['missing origin', { origin: undefined }],
      ['cross-site fetch metadata', { 'sec-fetch-site': 'cross-site' }],
    ];
    for (const [label, headers] of attempts) {
      const reply = await harness.request('POST', '/api/contacts', {
        headers: { cookie: session.cookie, 'content-type': 'application/json', origin: harness.origin, 'x-csrf-token': session.csrf, ...headers },
        body: JSON.stringify(input),
      });
      assert.equal(reply.status, 403, label);
    }
    assert.equal((await harness.api(session, 'POST', '/api/contacts', input, { 'content-type': 'text/plain' })).status, 415);
    for (const path of ['/api/contacts', '/api/contacts/enabled', '/api/contacts/project', '/api/contacts/ttl', '/api/forwarding/resume', '/api/forwarding/pause', '/api/channel/connect', '/api/browser/check', '/api/logout', '/api/login']) {
      const reply = await harness.api(session, 'GET', path);
      assert.equal(reply.status, 405, path);
      assert.equal(reply.headers.allow, 'POST');
    }
    assert.equal((await harness.api(session, 'GET', '/api/nope')).status, 404);
    assert.equal((await harness.api(session, 'POST', '/api/nope')).status, 404);
    await assertNothingChanged(harness);
    assert.equal((await harness.api(session, 'POST', '/api/contacts', input)).status, 200);
  });
});


test('adding a contact enables it, starts forwarding through the guarded path and persists across a restart', async () => {
  await withServer(async harness => {
    const session = await harness.signIn();
    const rejected = await harness.api(session, 'POST', '/api/contacts', { input: 'not a number' });
    assert.equal(rejected.status, 422);
    assert.match(asError(rejected).message, /international number/);
    assert.equal(harness.calls.assistantStart, 0);

    const added = await harness.api(session, 'POST', '/api/contacts', { input: '+1 (415) 555-0199' });
    assert.equal(added.status, 200);
    const state = commandState(added);
    const route = state.contacts.find(contact => contact.id === '14155550199@s.whatsapp.net');
    assert.deepEqual([route?.name, route?.enabled, route?.hasRoute, route?.provider, state.armed, state.enabledCount, state.assistantStatus], ['+14155550199', true, true, 'chatgpt', true, 1, 'connected']);
    assert.equal(harness.calls.assistantStart, 1);
    assert.equal(harness.calls.channelStart, 1);
    assert.deepEqual(harness.calls.sent, []);

    const saved = await harness.persisted();
    assert.equal(saved.version, 4);
    assert.equal(saved.running, true);
    assert.deepEqual(saved.routes.map(item => [item.contactId, item.enabled, item.conversations.at(0)?.refs.chatgpt ?? null]), [['14155550199@s.whatsapp.net', true, null]]);
    const reloaded = await loadState(join(harness.directory, 'data'), undefined, opaqueReferences);
    assert.equal(reloaded.route('14155550199@s.whatsapp.net')?.enabled, true);

    const again = await harness.api(session, 'POST', '/api/contacts', { input: '+14155550199' });
    assert.equal(again.status, 200);
    assert.equal(harness.calls.assistantStart, 1);
  });
});

test('enable and pause are idempotent desired states; global pause keeps routes and survives reload', async () => {
  await withServer(async harness => {
    const session = await harness.signIn();
    const paused = await harness.api(session, 'POST', '/api/contacts/enabled', { contactId: ada, enabled: false });
    assert.equal(paused.status, 200);
    assert.equal(harness.calls.assistantStart, 0);
    assert.equal((await harness.persisted().catch(() => ({ routes: [] }))).routes.length, 0);

    for (let repeat = 0; repeat < 2; repeat++) {
      const enabled = await harness.api(session, 'POST', '/api/contacts/enabled', { contactId: ada, enabled: true });
      assert.equal(enabled.status, 200);
      assert.equal(commandState(enabled).contacts.find(contact => contact.id === ada)?.enabled, true);
    }
    assert.equal(harness.calls.assistantStart, 1);

    const globalPause = await harness.api(session, 'POST', '/api/forwarding/pause');
    assert.equal(commandState(globalPause).armed, false);
    let saved = await harness.persisted();
    assert.equal(saved.running, false);
    assert.equal(saved.routes[0]?.enabled, true);

    const resumed = await harness.api(session, 'POST', '/api/forwarding/resume');
    assert.equal(commandState(resumed).armed, true);

    for (let repeat = 0; repeat < 2; repeat++) {
      assert.equal((await harness.api(session, 'POST', '/api/contacts/enabled', { contactId: ada, enabled: false })).status, 200);
    }
    saved = await harness.persisted();
    assert.equal(saved.routes[0]?.enabled, false);
    const activity = asState((await harness.api(session, 'GET', '/api/state')).json).activity ?? [];
    assert.ok(activity.some(entry => /already paused/.test(entry.message)));
    assert.deepEqual(harness.calls.sent, []);
  });
});

test('logout revokes the session, clears the cookie and ends its open event streams', async () => {
  await withServer(async harness => {
    const session = await harness.signIn();
    const other = await harness.signIn();
    const stream = await harness.events(session);
    const otherStream = await harness.events(other);
    await stream.waitFor(event => event.event === 'snapshot');
    await otherStream.waitFor(event => event.event === 'snapshot');

    const missingCsrf = await harness.request('POST', '/api/logout', { headers: { cookie: session.cookie, 'content-type': 'application/json', origin: harness.origin }, body: '{}' });
    assert.equal(missingCsrf.status, 403);
    assert.equal((await harness.api(session, 'GET', '/api/state')).status, 200);

    const out = await harness.api(session, 'POST', '/api/logout');
    assert.equal(out.status, 200);
    assert.match(String(out.headers['set-cookie']?.[0]), /^warelay_session=; .*Max-Age=0/);
    await stream.ended;
    assert.equal((await harness.api(session, 'GET', '/api/state')).status, 401);
    assert.equal((await harness.api(session, 'POST', '/api/forwarding/pause')).status, 401);
    assert.equal((await harness.events(session)).status, 401);
    assert.equal((await harness.api(other, 'GET', '/api/state')).status, 200);
    harness.application.log('other session still receives events');
    assert.match(activityMessage(await otherStream.waitFor(event => event.event === 'activity')), /still receives/);
    otherStream.close();
  });
});

test('serving behind a trusted HTTPS public origin uses a __Host- Secure cookie and that origin for CSRF', async () => {
  await withServer(async harness => {
    const publicOrigin = 'https://warelay.example.com';
    const asPublic = { host: 'warelay.example.com', origin: publicOrigin };
    const login = await harness.request('POST', '/api/login', { headers: { ...asPublic, 'content-type': 'application/json' }, body: JSON.stringify({ token: harness.token }) });
    assert.equal(login.status, 200);
    const cookie = String(login.headers['set-cookie']?.[0]);
    assert.match(cookie, /^__Host-warelay_session=[A-Za-z0-9_-]{43,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    const session = sessionOf(login);
    const publicApi = (method: string, path: string, body?: unknown) => harness.request(method, path, { headers: { ...asPublic, cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal((await publicApi('GET', '/api/state')).status, 200);
    assert.equal((await publicApi('POST', '/api/forwarding/pause', {})).status, 200);
    const wrongOrigin = await harness.request('POST', '/api/forwarding/pause', { headers: { host: 'warelay.example.com', origin: harness.origin, cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await harness.request('GET', '/', { headers: { host: 'other.example.com' } })).status, 421);
    // The plain cookie name is not accepted for the public origin, and the loopback path keeps its own plain cookie.
    assert.equal((await harness.request('GET', '/api/state', { headers: { ...asPublic, cookie: `warelay_session=${session.cookie.split('=')[1]}` } })).status, 401);
    const local = await harness.signIn();
    assert.equal((await harness.api(local, 'GET', '/api/state')).status, 200);
    assert.equal((await harness.api(local, 'GET', '/api/state', undefined, { host: 'warelay.example.com' })).status, 401);
  }, { publicOrigin: 'https://warelay.example.com' });
});

test('the served token file is the owner token and a stale token is rejected', async () => {
  await withServer(async harness => {
    const onDisk = (await readFile(join(harness.directory, 'server-token'), 'utf8')).trim();
    assert.equal(onDisk, harness.token);
    assert.equal((await harness.login(onDisk)).status, 200);
    assert.equal((await harness.login(onDisk.split('').reverse().join(''))).status, 401);
  });
});
