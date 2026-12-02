import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityMessage, asState, withServer, type Harness } from './support/http-harness.js';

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

