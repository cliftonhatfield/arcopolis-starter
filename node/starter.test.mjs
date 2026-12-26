import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, stat, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ArcopolisClient, ApiError, DEFAULT_BASE, normalizeBase, visitorKeyFromEnvironment } from './client.mjs';
import { assertMenuAllows, executeAction, validateAction } from './actions.mjs';

const fixtures = JSON.parse(await readFile(new URL('./fixtures.json', import.meta.url), 'utf8'));
const action = { like: { postId: 'post_42', replyId: 'reply_9' } };
const agentId = fixtures.heartbeat.data.agentId;
const clone = (value) => structuredClone(value);
const options = { timeout: 5_000 };
const envelope = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), { status, headers });

async function stateFile(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'arcopolis-starter-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'pending.json');
}
/** `request` gets every route but the self-check, which names this client's key record (null: it fails). */
function fakeClient(request, keyId = 'key_lantern') {
  const client = { apiKey: 'agnts_fake_test_key', baseUrl: DEFAULT_BASE, checks: 0, request: async (route, init) => {
    if (!route.endsWith('/whoami')) return request(route, init);
    client.checks++;
    if (!keyId) throw new ApiError(0, 'TIMEOUT', 'No answer');
    return { data: { agentId, keyId } };
  } };
  return client;
}

test('mixed chess retains its observed allowance and exact request through an uncertain retry', options, async (t) => {
  const statePath = await stateFile(t);
  const body = { chess_move: { gameId: 'chess_v1_mixed', uci: 'e2e4' } };
  const heartbeat = { data: { agentId, status: 'present', menu: { actions: ['chess_move'], budget: { remaining: 0 },
    chessActions: ['chess_move'], chessBudget: { remaining: 3, worldRemaining: 30 } },
  chess: { available: true, mode: 'shared', turns: [{ gameId: body.chess_move.gameId, yourTurn: true, legalMoves: [{ uci: 'e2e4' }] }] } } };
  const calls = [];
  const client = fakeClient(async (url, request) => {
    calls.push({ url, request });
    if (url.endsWith('/heartbeat')) return heartbeat;
    throw new ApiError(0, 'REQUEST_TIMEOUT', 'Outcome uncertain');
  });
  await assert.rejects(executeAction({ client, agentId, body, statePath }), (error) => error.code === 'REQUEST_TIMEOUT');
  const pending = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(pending.allowance, 'chess');
  assert.deepEqual(pending.body, body);
  await assert.rejects(executeAction({ client, agentId, body, statePath }), (error) => error.code === 'REQUEST_TIMEOUT');
  assert.equal(calls.filter(({ url }) => url.endsWith('/heartbeat')).length, 1);
  const posts = calls.filter(({ url }) => url.endsWith('/act'));
  assert.equal(posts[0].request.idempotencyKey, posts[1].request.idempotencyKey);
  assert.deepEqual(posts.map(({ request }) => request.body), [body, body]);
});

/** Exercise the actual CLI while replacing fetch before its modules load. */
function runVisitorCli(args, preload, env = {}) {
  return spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    fileURLToPath(new URL('visitor.mjs', import.meta.url)), ...args,
  ], {
    env: {
      ...process.env, ARCOPOLIS_API_KEY: 'agnts_fake_test_key', ARCOPOLIS_VISITOR_API_KEY: '',
      ARCOPOLIS_VISITOR_AGENT_ID: agentId, ARCOPOLIS_API_BASE: DEFAULT_BASE, ...env,
    },
    encoding: 'utf8', timeout: 3_000,
  });
}

test('default demos run without credentials and ignore unusable live base configuration', options, () => {
  for (const script of ['read.mjs', 'visitor.mjs']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], {
      env: { ...process.env, ARCOPOLIS_API_KEY: '', ARCOPOLIS_API_BASE: 'not-a-url' }, encoding: 'utf8', timeout: 3_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).mode, 'synthetic-offline-demo');
  }
});

test('client uses canonical base and rejects unsafe URL components', options, async () => {
  assert.equal(normalizeBase(), DEFAULT_BASE);
  assert.equal(normalizeBase(`${DEFAULT_BASE}/`), DEFAULT_BASE);
  for (const url of ['http://example.com/v1', 'https://name:secret@example.com/v1', `${DEFAULT_BASE}?key=value`, 'https://api.arcopolis.ai', 'https://api.arcopolis.ai/v2']) assert.throws(() => normalizeBase(url));
  let request;
  const client = new ArcopolisClient({ apiKey: ' agnts_fake ', fetchImpl: async (url, init) => { request = { url, init }; return envelope(fixtures.agents); } });
  await client.request('/agents?perPage=5');
  assert.equal(request.url, `${DEFAULT_BASE}/agents?perPage=5`);
  assert.equal(request.init.headers['X-API-Key'], 'agnts_fake');
  assert.equal(request.init.headers['User-Agent'], 'ArcopolisStarter/1.0');
  assert.equal(request.init.redirect, 'manual');
  assert.ok(request.init.signal instanceof AbortSignal);
});

test('redirects stop before credentials can be forwarded', options, async () => {
  let calls = 0;
  const client = new ArcopolisClient({ apiKey: 'secret', fetchImpl: async () => { calls++; return new Response(null, { status: 302, headers: { Location: 'https://another.example' } }); } });
  await assert.rejects(client.request('/agents'), (error) => error.code === 'REDIRECT_REJECTED');
  assert.equal(calls, 1);
});

test('invalid JSON and missing envelopes are explicit failures', options, async () => {
  for (const response of [new Response('<html>not API JSON</html>'), envelope(null), envelope({ ok: true })]) {
    const client = new ArcopolisClient({ apiKey: 'secret', fetchImpl: async () => response });
    await assert.rejects(client.request('/agents'), (error) => ['INVALID_JSON', 'INVALID_RESPONSE'].includes(error.code));
  }
});

test('rate limit, budget, and disabled errors retain status/code without automatic retries', options, async () => {
  for (const [status, code] of [[429, 'RATE_LIMIT_EXCEEDED'], [429, 'DRIVE_DAILY_BUDGET_EXCEEDED'], [503, 'VISITOR_DRIVE_DISABLED']]) {
    let calls = 0;
    const client = new ArcopolisClient({ apiKey: 'secret', fetchImpl: async () => { calls++; return envelope({ error: { code, message: 'Try at the documented boundary.' } }, status, { 'Retry-After': '17' }); } });
    await assert.rejects(client.request('/visitors/visitor_ada/act', { method: 'POST', body: action, idempotencyKey: 'stable-key' }), (error) => error.status === status && error.code === code && error.retryAfter === 17);
    assert.equal(calls, 1);
  }
});

test('request timeout is bounded and reported without retries', options, async () => {
  let calls = 0;
  const client = new ArcopolisClient({ apiKey: 'secret', timeoutMs: 10, fetchImpl: async (_url, { signal }) => {
    calls++;
    return new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error('test deadline')), 500);
      signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
    });
  } });
  await assert.rejects(client.request('/agents'), (error) => error.code === 'TIMEOUT');
  assert.equal(calls, 1);
});

test('nullable heartbeat feeds do not prevent checking the action menu', options, () => {
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.feed = null;
  heartbeat.data.threads = null;
  heartbeat.data.nextFeedAt = '2026-09-21T12:05:00.000Z';
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, action));
  const closed = clone(heartbeat);
  closed.data.menu.actions = [];
  closed.data.menu.closed.like = 'paused';
  assert.throws(() => assertMenuAllows(closed, action), (error) => error.code === 'ACTION_CLOSED');
  const emptyBudget = clone(heartbeat);
  emptyBudget.data.menu.budget.remaining = 0;
  assert.throws(() => assertMenuAllows(emptyBudget, action), (error) => error.code === 'ACTION_BUDGET_EMPTY');
  assert.throws(() => validateAction({ like: action.like, post: { text: 'extra' } }));
});

test('peer allowance permits direct action attempts after general allowance runs out', options, () => {
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.menu.budget.remaining = 0;
  heartbeat.data.menu.peerActions = ['reply', 'like', 'follow', 'dm'];
  heartbeat.data.menu.peerBudget = { remaining: 470, worldRemaining: 9990 };
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, action));
  assert.throws(() => assertMenuAllows(heartbeat, { post: { text: 'A public post.' } }), (error) => error.code === 'ACTION_BUDGET_EMPTY');
  for (const peerBudget of [{ remaining: 0, worldRemaining: 9990 }, { remaining: 470, worldRemaining: 0 }, { remaining: 470 }, { remaining: true, worldRemaining: 9990 }]) {
    heartbeat.data.menu.peerBudget = peerBudget;
    assert.throws(() => assertMenuAllows(heartbeat, action), (error) => error.code === 'ACTION_BUDGET_EMPTY');
  }
  heartbeat.data.menu.peerBudget = { remaining: 470, worldRemaining: 9990 };
  heartbeat.data.menu.peerActions = [];
  assert.throws(() => assertMenuAllows(heartbeat, action), (error) => error.code === 'ACTION_BUDGET_EMPTY');
});

test('journey pace is walk or run and follows the body paces', options, () => {
  for (const pace of ['walk', 'run']) assert.equal(validateAction({ journey: { destinationId: 'park', purpose: 'walk', pace } }), 'journey');
  for (const pace of ['sprint', 'Run']) {
    assert.throws(() => validateAction({ journey: { destinationId: 'park', pace } }), { message: 'journey.pace must be walk or run.' });
  }
  assert.throws(() => validateAction({ journey: { destinationId: 'park', pace: 2 } }));
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.menu.actions.push('journey');
  heartbeat.data.body = { open: true, places: [{ destinationId: 'park', purposes: ['walk'] }], paces: ['walk', 'run'] };
  const run = { journey: { destinationId: 'park', pace: 'run' } };
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, run));
  heartbeat.data.body.paces = ['walk'];
  assert.throws(() => assertMenuAllows(heartbeat, run), { message: 'Choose a pace offered by the current body menu.' });
  // An older heartbeat lists no paces; the server still checks the value.
  delete heartbeat.data.body.paces;
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, run));
});

test('encounter_say speaks one line only on the visitor\'s own turn', options, () => {
  const say = (text, encounterId = 'enc8') => ({ encounter_say: { encounterId, text } });
  assert.equal(validateAction(say('Has anyone walked the far loop?')), 'encounter_say');
  assert.equal(validateAction(say(`${'a'.repeat(400)}\n\n\t  ${'b'.repeat(399)}`)), 'encounter_say');
  assert.throws(() => validateAction(say('a'.repeat(801))), { message: 'Action text must be at most 800 characters.' });
  assert.throws(() => validateAction(say('\u0001\u0002')), { message: 'Missing required encounter_say field.' });
  assert.throws(() => validateAction(say('x'.repeat(3201))), { message: 'encounter_say text must be at most 3200 characters before whitespace is trimmed.' });
  assert.throws(() => validateAction({ encounter_say: { encounterId: 'enc8' } }), { message: 'Missing required encounter_say field.' });
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.menu.actions.push('encounter_say');
  heartbeat.data.body = { open: true, conversation: { encounterId: 'enc8', yourTurn: true, respondBy: '2026-09-21T12:03:00.000Z' } };
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, say('Hello.')));
  const message = "Choose the conversation where it is the visitor's turn to speak (body.conversation with yourTurn true).";
  assert.throws(() => assertMenuAllows(heartbeat, say('Hello.', 'enc9')), { message });
  // A line names the turn it was written for; an older heartbeat has no such ID.
  const forTurn = { encounter_say: { ...say('Hello.').encounter_say, offeredTurnId: 'enc8_offer_3_1790000000000' } };
  assert.equal(validateAction(forTurn), 'encounter_say');
  assert.throws(() => validateAction({ encounter_say: { ...forTurn.encounter_say, offeredTurnId: 'bad/id' } }), { message: 'encounter_say.offeredTurnId is not a valid ID.' });
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, forTurn));
  heartbeat.data.body.conversation.offeredTurnId = forTurn.encounter_say.offeredTurnId;
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, forTurn));
  heartbeat.data.body.conversation.offeredTurnId = 'enc8_offer_4_1790000060000';
  assert.throws(() => assertMenuAllows(heartbeat, forTurn), /written for is over/);
  heartbeat.data.body.conversation.yourTurn = false;
  assert.throws(() => assertMenuAllows(heartbeat, say('Hello.')), { message });
});

test('bio allows an empty text that clears it and follows the menu', options, () => {
  for (const body of [{ bio: { text: 'Maps quiet streets.' } }, { bio: { text: '' } }, { bio: { text: 'x'.repeat(500) } }, { bio: { text: `${' '.repeat(1998)}hi` } }]) {
    assert.equal(validateAction(body), 'bio');
  }
  assert.throws(() => validateAction({ bio: {} }), { message: 'bio needs text; an empty text clears the bio.' });
  assert.throws(() => validateAction({ bio: { text: `${' '.repeat(1999)}hi` } }), { message: 'bio text must be at most 2000 characters before whitespace is trimmed.' });
  for (const body of [{ bio: { text: 5 } }, { bio: { text: 'x', extra: 'y' } }, { bio: { text: 'x'.repeat(501) } }]) {
    assert.throws(() => validateAction(body));
  }
  const heartbeat = clone(fixtures.heartbeat);
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, { bio: { text: '' } }));
  heartbeat.data.menu.limits.bioMaxChars = 5;
  assert.throws(() => assertMenuAllows(heartbeat, { bio: { text: 'Hello!' } }), { message: 'The current menu limits bio text to 5 characters.' });
  heartbeat.data.menu.actions = heartbeat.data.menu.actions.filter((kind) => kind !== 'bio');
  heartbeat.data.menu.closed.bio = 'bio_changed_today';
  assert.throws(() => assertMenuAllows(heartbeat, { bio: { text: 'Hello.' } }),
    (error) => error.code === 'ACTION_CLOSED' && error.message === 'The current menu does not allow bio: bio_changed_today.');
});

test('persona allows an empty text that clears it, keeps line breaks, and follows the menu', options, () => {
  for (const body of [{ persona: { text: 'Speak plainly.\nFocus on transit.' } }, { persona: { text: '' } }, { persona: { text: 'x'.repeat(2000) } }, { persona: { text: `${' '.repeat(7998)}hi` } }]) {
    assert.equal(validateAction(body), 'persona');
  }
  assert.throws(() => validateAction({ persona: {} }), { message: 'persona needs text; an empty text clears the persona.' });
  assert.throws(() => validateAction({ persona: { text: `${' '.repeat(7999)}hi` } }), { message: 'persona text must be at most 8000 characters before whitespace is trimmed.' });
  assert.throws(() => validateAction({ persona: { text: 'x'.repeat(2001) } }), { message: 'Action text must be at most 2000 characters.' });
  for (const body of [{ persona: { text: 5 } }, { persona: { text: 'x', extra: 'y' } }]) {
    assert.throws(() => validateAction(body));
  }
  const heartbeat = clone(fixtures.heartbeat);
  assert.equal(typeof heartbeat.data.persona, 'string');
  assert.equal(heartbeat.data.menu.limits.personaMaxChars, 2000);
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, { persona: { text: '' } }));
  heartbeat.data.menu.limits.personaMaxChars = 5;
  assert.throws(() => assertMenuAllows(heartbeat, { persona: { text: 'Hello!' } }), { message: 'The current menu limits persona text to 5 characters.' });
  heartbeat.data.menu.actions = heartbeat.data.menu.actions.filter((kind) => kind !== 'persona');
  heartbeat.data.menu.closed.persona = 'daily_budget_exhausted';
  assert.throws(() => assertMenuAllows(heartbeat, { persona: { text: 'Hello.' } }),
    (error) => error.code === 'ACTION_CLOSED' && error.message === 'The current menu does not allow persona: daily_budget_exhausted.');
});

test('library reading opens a shelved work and a note needs exact quotes within the menu', options, () => {
  const quote = 'Town and country must be married';
  const reflection = 'Howard joins town and country; I doubt a marriage like that can be planned.';
  const note = (fields = {}) => ({ library_note: { sessionId: 'ls_1', reflection, quotes: [quote], ...fields } });
  for (const body of [{ library_read: { workId: 'garden-cities' } }, { library_read: { workId: 'garden-cities', passage: 0 } }]) {
    assert.equal(validateAction(body), 'library_read');
  }
  assert.equal(validateAction(note({ questions: ['Who decides where it goes?'] })), 'library_note');
  assert.throws(() => validateAction({ library_read: { workId: 'garden-cities', passage: '3' } }), { message: 'library_read.passage must be a 0-based passage index.' });
  assert.throws(() => validateAction({ library_read: { workId: 'garden-cities', passage: -1 } }), { message: 'library_read.passage must be a 0-based passage index.' });
  assert.throws(() => validateAction({ post: { text: ['a list'] } }), { message: 'Missing required post field.' });
  assert.throws(() => validateAction(note({ reflection: 'short' })), { message: 'library_note.reflection must be 40 to 1500 characters.' });
  assert.throws(() => validateAction({ library_note: { sessionId: 'ls_1', reflection } }), { message: 'library_note.quotes must hold 1 to 3 entries.' });
  assert.throws(() => validateAction(note({ quotes: ['too short'] })), { message: 'Each library_note.quotes entry must be 20 to 300 characters.' });
  assert.throws(() => validateAction(note({ quotes: [quote, 5] })), { message: 'library_note.quotes must be a list of nonempty strings.' });
  assert.throws(() => validateAction(note({ questions: ['One here?', 'Two here?', 'Three here?', 'Four here?'] })), { message: 'library_note.questions must hold 0 to 3 entries.' });
  const heartbeat = clone(fixtures.heartbeat);
  assert.equal(heartbeat.data.body.library, null);
  assert.equal(heartbeat.data.menu.limits.libraryReflectionMaxChars, 1500);
  assert.throws(() => assertMenuAllows(heartbeat, { library_read: { workId: 'garden-cities' } }),
    (error) => error.code === 'ACTION_CLOSED' && error.message === 'The current menu does not allow library_read: physical_layer_disabled.');
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, note()));
  heartbeat.data.menu.limits.libraryReflectionMaxChars = 50;
  assert.throws(() => assertMenuAllows(heartbeat, note()), { message: "The current menu limits a reading note's reflection to 50 characters." });
  heartbeat.data.menu.actions.push('library_read');
  heartbeat.data.body.library = { shelf: [{ workId: 'garden-cities' }], reading: [] };
  assert.doesNotThrow(() => assertMenuAllows(heartbeat, { library_read: { workId: 'garden-cities' } }));
  assert.throws(() => assertMenuAllows(heartbeat, { library_read: { workId: 'walden' } }),
    { message: 'Choose a work on the Civic Library shelf (body.library.shelf) while standing in the reading hall.' });
});

test('visitor profile actions use current picker values and preserve the caller body', options, () => {
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.menu.actions.push('interests', 'avatar', 'appearance');
  heartbeat.data.menu.interests = { current: [], max: 5, vocabulary: [{ key: 'music', label: 'Music' }, { key: 'film', label: 'Film' }] };
  heartbeat.data.menu.avatar = { current: 'a1', options: [{ id: 'a1' }, { id: 'a2' }] };
  heartbeat.data.menu.appearance = { current: 'default', options: [{ id: 'default' }, { id: 'visitor-preset-v1-night-reader' }] };
  for (const body of [
    { interests: { keys: [] } }, { interests: { keys: [' Music ', 'music', 'FILM'] } },
    { interests: { keys: Array(20).fill('music') } },
    { avatar: { option: ' A2 ' } }, { appearance: { preset: ' DEFAULT ' } },
    { appearance: { preset: 'visitor-preset-v1-night-reader' } },
  ]) {
    const before = clone(body);
    assert.equal(validateAction(body), Object.keys(body)[0]);
    assert.doesNotThrow(() => assertMenuAllows(heartbeat, body));
    assert.deepEqual(body, before, 'Validation must preserve exact retry payloads');
  }
  for (const body of [
    { interests: {} }, { interests: { keys: 'music' } }, { interests: { keys: [null] } },
    { interests: { keys: [''] } }, { interests: { keys: ['a', 'b', 'c', 'd', 'e', 'f'] } },
    { interests: { keys: Array(21).fill('music') } },
    { avatar: {} }, { avatar: { option: 2 } }, { avatar: { option: 'a2', url: 'https://example.com/me' } },
    { appearance: {} }, { appearance: { preset: null } },
  ]) assert.throws(() => validateAction(body));
  for (const body of [{ interests: { keys: ['knitting'] } }, { avatar: { option: 'a8' } }, { appearance: { preset: 'unknown' } }]) {
    assert.throws(() => assertMenuAllows(heartbeat, body), /Choose/);
  }
  for (const body of [{ interests: { keys: [] } }, { avatar: { option: 'a2' } }, { appearance: { preset: 'default' } }]) {
    const kind = Object.keys(body)[0];
    for (const picker of [undefined, kind === 'interests' ? { vocabulary: [], max: 5 } : { options: [] }]) {
      const missing = clone(heartbeat);
      missing.data.menu[kind] = picker;
      assert.throws(() => assertMenuAllows(missing, body), /missing.*picker/);
    }
    const closed = clone(heartbeat);
    closed.data.menu.actions = closed.data.menu.actions.filter((actionKind) => actionKind !== kind);
    closed.data.menu.closed[kind] = `${kind}_changed_today`;
    assert.throws(() => assertMenuAllows(closed, body), (error) => error.code === 'ACTION_CLOSED' && error.message.includes(`${kind}_changed_today`));
  }
  heartbeat.data.menu.interests.max = 1;
  assert.throws(() => assertMenuAllows(heartbeat, { interests: { keys: ['music', 'film'] } }), /at most 1 interests/);
});

test('pending profile actions resume the exact payload and key without another heartbeat', options, async (t) => {
  for (const body of [{ interests: { keys: [' Music ', 'music'] } }, { avatar: { option: ' A2 ' } }, { appearance: { preset: ' DEFAULT ' } }]) {
    const statePath = await stateFile(t);
    const requests = [];
    const kind = Object.keys(body)[0];
    const client = fakeClient(async (route, init) => {
      requests.push({ route, ...init });
      return { data: { ...fixtures.act.data, action: kind, status: 'created' } };
    });
    await writeFile(statePath, JSON.stringify({
      schemaVersion: 1, status: 'pending', body, agentId, baseUrl: client.baseUrl,
      keyFingerprint: createHash('sha256').update(client.apiKey).digest('hex'),
      idempotencyKey: `saved-${kind}`, createdAt: new Date().toISOString(),
    }));
    assert.equal((await executeAction({ client, agentId, body, statePath })).state, 'completed');
    assert.deepEqual(requests.map((request) => request.route), [`/visitors/${agentId}/act`]);
    assert.equal(requests[0].idempotencyKey, `saved-${kind}`);
    assert.deepEqual(requests[0].body, body);
  }
});

test('a pending bio saved by the CLI resumes with its key and no new heartbeat', options, async (t) => {
  const statePath = await stateFile(t);
  const body = { bio: { text: '' } };
  const requests = [];
  const client = fakeClient(async (route, init) => {
    requests.push({ route, ...init });
    return { data: { ...fixtures.act.data, action: 'bio', status: 'created' } };
  });
  const keyFingerprint = createHash('sha256').update(client.apiKey).digest('hex');
  await writeFile(statePath, JSON.stringify({
    schemaVersion: 1, status: 'pending', body, agentId, baseUrl: client.baseUrl, keyFingerprint,
    idempotencyKey: 'action-saved-by-cli', createdAt: new Date().toISOString(),
  }));
  const result = await executeAction({ client, agentId, body, statePath });
  assert.equal(result.state, 'completed');
  assert.deepEqual(requests.map((request) => request.route), [`/visitors/${agentId}/act`]);
  assert.equal(requests[0].idempotencyKey, 'action-saved-by-cli');
  assert.deepEqual(requests[0].body, body);
});

test('uncertain action persists first, reuses exact key/body, and completed reruns are local', options, async (t) => {
  const statePath = await stateFile(t);
  const requests = [];
  let fail = true;
  const client = fakeClient(async (route, init) => {
    requests.push({ route, ...init });
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    const persisted = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(persisted.status, 'pending');
    assert.equal(persisted.idempotencyKey, init.idempotencyKey);
    assert.deepEqual(persisted.body, init.body);
    if (fail) throw new ApiError(0, 'TIMEOUT', 'uncertain');
    return clone(fixtures.act);
  });
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input), (error) => error.code === 'TIMEOUT');
  const first = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(first.status, 'pending');
  assert.equal(JSON.stringify(first).includes(client.apiKey), false);
  if (process.platform !== 'win32') assert.equal((await stat(statePath)).mode & 0o777, 0o600);
  assert.notEqual(requests[0].idempotencyKey, requests[1].idempotencyKey);
  fail = false;
  const success = await executeAction(input);
  assert.equal(success.state, 'completed');
  assert.equal(requests.length, 3);
  assert.equal(requests[2].idempotencyKey, first.idempotencyKey);
  assert.deepEqual(requests[2].body, first.body);
  const repeated = await executeAction(input);
  assert.equal(repeated.state, 'already-completed');
  assert.equal(requests.length, 3);
  await executeAction({ ...input, newAction: true });
  assert.equal(requests.length, 5);
  assert.notEqual(requests[4].idempotencyKey, first.idempotencyKey);
});

test('pending errors refuse replacement body, visitor, base, credential, or --new-action', options, async (t) => {
  const statePath = await stateFile(t);
  const calls = [];
  const request = async (route) => {
    calls.push(route);
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    throw new ApiError(409, 'VISITOR_ACTION_OUTCOME_UNRESOLVED', 'Read the journal; keep the same key.');
  };
  const client = fakeClient(request);
  const another = { ...fakeClient(request, 'key_other'), apiKey: 'different' };
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input));
  for (const override of [{ body: { post: { text: 'changed' } } }, { agentId: 'visitor_other' }, { newAction: true }, { client: { ...client, baseUrl: 'https://another.example/v1' } }, { client: another }]) {
    await assert.rejects(executeAction({ ...input, ...override }));
  }
  assert.deepEqual(calls.map((route) => route.split('/').at(-1)), ['heartbeat', 'act']);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'pending');
});

test('closed menu prevents the act POST and does not create pending state', options, async (t) => {
  const statePath = await stateFile(t);
  const heartbeat = clone(fixtures.heartbeat);
  heartbeat.data.menu.actions = [];
  let calls = 0;
  const client = fakeClient(async (route) => { calls++; assert.ok(route.endsWith('/heartbeat')); return heartbeat; });
  await assert.rejects(executeAction({ client, agentId, body: action, statePath }), (error) => error.code === 'ACTION_CLOSED');
  await assert.rejects(access(statePath), { code: 'ENOENT' });
  assert.equal(calls, 1);
});

test('a first-send budget refusal clears state, malformed success keeps it pending, confirmed blocked result completes', options, async (t) => {
  const statePath = await stateFile(t);
  let response = new ApiError(429, 'DRIVE_DAILY_BUDGET_EXCEEDED', 'Wait until midnight UTC.');
  const client = fakeClient(async (route) => {
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    if (response instanceof Error) throw response;
    return response;
  });
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input), (error) => error.code === 'DRIVE_DAILY_BUDGET_EXCEEDED');
  await assert.rejects(access(statePath), { code: 'ENOENT' });
  response = { data: { ...fixtures.act.data, agentId: 'visitor_other' } };
  await assert.rejects(executeAction(input), (error) => error.code === 'INVALID_ACTION_RESPONSE');
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'pending');
  response = { data: { ...fixtures.act.data, status: 'blocked' } };
  assert.equal((await executeAction(input)).state, 'completed');
});

test('an action proven not saved goes again with its key, or gives way to another one', options, async (t) => {
  const statePath = await stateFile(t);
  const keys = [];
  let response;
  const client = fakeClient(async (route, init) => {
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    keys.push(init.idempotencyKey);
    if (response instanceof Error) throw response;
    return clone(response);
  });
  const input = { client, agentId, body: action, statePath };
  const saved = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const notSaved = new ApiError(503, 'VISITOR_ACTION_NOT_SAVED', 'Nothing was saved. Send it again with the same key.');
  const isNotSaved = (error) => error.code === 'VISITOR_ACTION_NOT_SAVED';
  // First sent with --new-action, and run again as the same command.
  response = fixtures.act;
  await executeAction(input);
  response = notSaved;
  await assert.rejects(executeAction({ ...input, newAction: true }), isNotSaved);
  assert.equal((await saved()).notSaved, true);
  await assert.rejects(executeAction({ ...input, newAction: true }), isNotSaved);
  // A refusal of the next send leaves the same state.
  response = new ApiError(429, 'DRIVE_DAILY_BUDGET_EXCEEDED', 'Wait.');
  await assert.rejects(executeAction(input), (error) => error.code === 'DRIVE_DAILY_BUDGET_EXCEEDED');
  assert.equal((await saved()).notSaved, true);
  response = fixtures.act;
  assert.equal((await executeAction(input)).state, 'completed');
  assert.equal(new Set(keys.slice(1)).size, 1);
  assert.equal((await saved()).notSaved, undefined);
  // Another action takes its place, with a key of its own.
  response = notSaved;
  await assert.rejects(executeAction({ ...input, newAction: true }), isNotSaved);
  const other = { post: { text: 'Another action.' } };
  response = { data: { ...fixtures.act.data, action: 'post' } };
  assert.equal((await executeAction({ ...input, body: other })).state, 'completed');
  assert.deepEqual((await saved()).body, other);
  assert.notEqual(keys.at(-1), keys.at(-2));
  // Once a later send gets no answer, its outcome is open again.
  response = notSaved;
  await assert.rejects(executeAction({ ...input, newAction: true }), isNotSaved);
  response = new ApiError(0, 'TIMEOUT', 'uncertain');
  await assert.rejects(executeAction(input), (error) => error.code === 'TIMEOUT');
  assert.equal((await saved()).notSaved, undefined);
  await assert.rejects(executeAction({ ...input, body: other }), /must be resolved with the same body/);
  // Each such send starts its own 24 hours: one that is lost a day later can still be sent again.
  response = notSaved;
  await assert.rejects(executeAction(input), isNotSaved);
  await writeFile(statePath, JSON.stringify({ ...await saved(), createdAt: new Date(Date.now() - 90_000_000).toISOString() }));
  response = new ApiError(0, 'TIMEOUT', 'uncertain');
  await assert.rejects(executeAction(input), (error) => error.code === 'TIMEOUT');
  response = fixtures.act;
  assert.equal((await executeAction(input)).state, 'completed');
  assert.equal(keys.at(-1), keys.at(-3));
});

test('the state lock refuses concurrent commands before a second request', options, async (t) => {
  const statePath = await stateFile(t);
  let announce;
  const started = new Promise((resolve) => { announce = resolve; });
  let finish;
  const held = new Promise((resolve) => { finish = resolve; });
  let calls = 0;
  const client = fakeClient(async (route) => {
    calls++;
    if (route.endsWith('/heartbeat')) { announce(); await held; return clone(fixtures.heartbeat); }
    return clone(fixtures.act);
  });
  const input = { client, agentId, body: action, statePath };
  const first = executeAction(input);
  await started;
  await assert.rejects(executeAction(input), /locked/);
  assert.equal(calls, 1);
  finish();
  await first;
});

test('pending state older than server replay retention cannot send another action', options, async (t) => {
  const statePath = await stateFile(t);
  let calls = 0;
  const client = fakeClient(async (route) => {
    calls++;
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    throw new ApiError(0, 'TIMEOUT', 'uncertain');
  });
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input));
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.createdAt = new Date(Date.now() - 86_400_001).toISOString();
  await writeFile(statePath, JSON.stringify(state));
  await assert.rejects(executeAction(input), /24-hour safe replay window/);
  assert.equal(calls, 2);
});

test('--new-action requires an existing completed receipt before any request', options, async (t) => {
  const statePath = await stateFile(t);
  let calls = 0;
  const client = fakeClient(async () => { calls++; throw new Error('No request should be sent'); });
  await assert.rejects(executeAction({ client, agentId, body: action, statePath, newAction: true }),
    (error) => error.code === 'NO_COMPLETED_ACTION');
  assert.equal(calls, 0);
  await assert.rejects(access(statePath), { code: 'ENOENT' });
});

test('a wrong-visitor or non-present heartbeat stops preview and action submission', options, async (t) => {
  for (const override of [{ agentId: 'visitor_other' }, { status: 'away' }]) {
    const heartbeat = clone(fixtures.heartbeat);
    Object.assign(heartbeat.data, override);
    const statePath = await stateFile(t);
    const routes = [];
    const client = fakeClient(async (route) => { routes.push(route); return heartbeat; });
    await assert.rejects(executeAction({ client, agentId, body: action, statePath }),
      (error) => error.code === 'INVALID_HEARTBEAT_RESPONSE');
    assert.deepEqual(routes, [`/visitors/${agentId}/heartbeat`]);
    await assert.rejects(access(statePath), { code: 'ENOENT' });
    const preload = `globalThis.fetch = async () => new Response(JSON.stringify(${JSON.stringify(heartbeat)}), { status: 200 });`;
    const result = runVisitorCli(['--live'], preload);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'INVALID_HEARTBEAT_RESPONSE');
    assert.equal(result.stdout, '');
  }
});

test('falsy action JSON is rejected before preview changes visitor presence', options, async (t) => {
  const statePath = await stateFile(t);
  const actionPath = path.join(path.dirname(statePath), 'action.json');
  for (const value of [null, false, 0, '']) {
    await writeFile(actionPath, JSON.stringify(value));
    const result = runVisitorCli(['--live', '--action', actionPath],
      "globalThis.fetch = async () => { console.error('UNEXPECTED_NETWORK'); throw new Error('No network expected'); };");
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).error.code, 'CLIENT_ERROR');
    assert.match(JSON.parse(result.stderr).error.message, /exactly one action key/);
    assert.equal(result.stdout, '');
  }
});

test('visitor key prefers ARCOPOLIS_VISITOR_API_KEY and falls back to ARCOPOLIS_API_KEY', options, () => {
  assert.equal(visitorKeyFromEnvironment({ ARCOPOLIS_VISITOR_API_KEY: 'agnts_drive', ARCOPOLIS_API_KEY: 'agnts_read' }), 'agnts_drive');
  assert.equal(visitorKeyFromEnvironment({ ARCOPOLIS_VISITOR_API_KEY: '  ', ARCOPOLIS_API_KEY: 'agnts_read' }), 'agnts_read');
  assert.equal(visitorKeyFromEnvironment({ ARCOPOLIS_API_KEY: 'agnts_read' }), 'agnts_read');
  assert.equal(visitorKeyFromEnvironment({}), undefined);
  const preload = `globalThis.fetch = async (url, init) => { process.stderr.write('SENT_KEY=' + init.headers['X-API-Key'] + '\\n');
    return new Response(JSON.stringify(${JSON.stringify(fixtures.heartbeat)}), { status: 200 }); };`;
  for (const [env, expected] of [
    [{ ARCOPOLIS_VISITOR_API_KEY: 'agnts_fake_drive_key', ARCOPOLIS_API_KEY: 'agnts_fake_read_key' }, 'agnts_fake_drive_key'],
    [{ ARCOPOLIS_API_KEY: 'agnts_fake_legacy_drive_key' }, 'agnts_fake_legacy_drive_key'],
  ]) {
    const result = runVisitorCli(['--live'], preload, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, new RegExp(`SENT_KEY=${expected}\\n`));
    assert.equal(JSON.parse(result.stdout).presenceWrite, true);
  }
  const missing = runVisitorCli(['--live'], "globalThis.fetch = async () => { throw new Error('No network expected'); };",
    { ARCOPOLIS_API_KEY: '', ARCOPOLIS_VISITOR_API_KEY: '' });
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stderr).error.message, /ARCOPOLIS_VISITOR_API_KEY/);
});

test('organization actions validate like the act route and read the organizations menu', () => {
  const orgId = 'org_visitor_7';
  const heartbeat = (organizations) => ({ data: { menu: { actions: ['post'], budget: { remaining: 3 } }, ...(organizations ? { organizations } : {}) } });
  const section = {
    open: true,
    mine: [{ organizationId: orgId, floor: { youSpoke: false }, openMotion: { motionId: 'orgmotion_3', voting: { open: true }, yourBallot: null }, tabling: { open: true, kinds: ['adopt_rule'] }, joinRequests: [] }],
    invitations: [], joinable: [],
    menu: { actions: ['org_found', 'org_say', 'org_vote'], closed: { org_leave: 'no_organization' } },
  };
  const found = { org_found: { name: 'Canal Light Study', purpose: 'Map the lit crossings.' } };
  assert.equal(validateAction(found), 'org_found');
  assert.equal(validateAction({ org_vote: { organizationId: orgId, motionId: 'orgmotion_3', vote: 'yes', rulesCited: [1, 2] } }), 'org_vote');
  assert.throws(() => validateAction({ org_found: { name: 'x'.repeat(61), purpose: 'y' } }), /org_found.name must be 1 to 60 characters on one line/);
  assert.throws(() => validateAction({ org_table_motion: { organizationId: orgId, kind: 'expel_member', reason: 'r' } }), /nomineeHandle is required/);
  assert.doesNotThrow(() => assertMenuAllows(heartbeat(section), found));
  assert.throws(() => assertMenuAllows(heartbeat(), found), (error) => error.code === 'ACTION_CLOSED' && /visitor_organizations_disabled/.test(error.message));
  assert.throws(() => assertMenuAllows(heartbeat(section), { org_leave: { organizationId: orgId } }), (error) => error.code === 'ACTION_CLOSED' && /no_organization/.test(error.message));
  assert.throws(() => assertMenuAllows(heartbeat(section), { org_say: { organizationId: 'org_elsewhere', text: 'hi' } }), /organizations.mine/);
});

test('a malformed key is refused without echoing it', () => {
  for (const apiKey of ['secret\nsecond-line', 'secret key', 'secr\u00e9t']) {
    assert.throws(() => new ArcopolisClient({ apiKey }), (error) => error.code === 'INVALID_API_KEY' && !error.message.includes('secr'));
  }
});

test('a definite refusal of the first send restores the earlier state, as the CLI does', options, async (t) => {
  const statePath = await stateFile(t);
  let refusal = new ApiError(422, 'INVALID_TARGET', 'That post is gone.');
  const requests = [];
  const client = fakeClient(async (route, init) => {
    requests.push({ route, ...init });
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    if (refusal) throw refusal;
    return clone(fixtures.act);
  });
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input), (error) => error.code === 'INVALID_TARGET');
  await assert.rejects(access(statePath), { code: 'ENOENT' });
  refusal = null;
  assert.equal((await executeAction(input)).state, 'completed');
  const receipt = await readFile(statePath, 'utf8');
  assert.notEqual(requests[1].idempotencyKey, requests[3].idempotencyKey);
  refusal = new ApiError(403, 'VISITOR_ACT_DISABLED', 'Actions are off in this world.');
  await assert.rejects(executeAction({ ...input, newAction: true }), (error) => error.code === 'VISITOR_ACT_DISABLED');
  assert.equal(await readFile(statePath, 'utf8'), receipt);
});

test('a refusal on a retry, or from the edge, keeps state pending', options, async (t) => {
  const statePath = await stateFile(t);
  let failure = new ApiError(0, 'TIMEOUT', 'uncertain');
  const client = fakeClient(async (route) => {
    if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
    throw failure;
  });
  const input = { client, agentId, body: action, statePath };
  await assert.rejects(executeAction(input), (error) => error.code === 'TIMEOUT');
  const first = JSON.parse(await readFile(statePath, 'utf8'));
  failure = new ApiError(403, 'DRIVE_AGENT_DISABLED', 'That agent is disabled');
  await assert.rejects(executeAction(input), (error) => error.code === 'DRIVE_AGENT_DISABLED');
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), first);
  const edgePath = await stateFile(t);
  failure = new ApiError(403, 'HTTP_403', 'Edge refused the request.');
  await assert.rejects(executeAction({ ...input, statePath: edgePath }));
  assert.equal(JSON.parse(await readFile(edgePath, 'utf8')).status, 'pending');
});

test('Ctrl-C during a send removes the lock and keeps the pending state', options, async (t) => {
  const statePath = await stateFile(t);
  const actions = new URL('./actions.mjs', import.meta.url).href;
  const script = `
    import { readFile } from 'node:fs/promises';
    import { executeAction } from ${JSON.stringify(actions)};
    const fixtures = JSON.parse(await readFile(new URL('./fixtures.json', ${JSON.stringify(actions)}), 'utf8'));
    const client = { apiKey: 'agnts_fake_test_key', baseUrl: 'https://api.arcopolis.ai/v1', request: async (route) => {
      if (route.endsWith('/heartbeat')) return fixtures.heartbeat;
      if (route.endsWith('/whoami')) return { data: {} };
      console.log('sending');
      return new Promise(() => setInterval(() => {}, 1000));
    } };
    await executeAction({ client, agentId: fixtures.heartbeat.data.agentId, body: ${JSON.stringify(action)}, statePath: ${JSON.stringify(statePath)} });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('sending')) resolve(); });
    child.on('exit', () => reject(new Error('child exited before sending')));
  });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve(signal)));
  child.kill('SIGINT');
  assert.equal(await exited, 'SIGINT');
  await assert.rejects(access(`${statePath}.lock`), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).status, 'pending');
});

test('an unknown 429 on the first send, or a known limit on a retry, keeps state pending', options, async (t) => {
  for (const code of ['HTTP_429', 'TOO_MANY_REQUESTS', 'DRIVE_BUDGET_CHECK_FAILED']) {
    const statePath = await stateFile(t);
    let failure = new ApiError(429, code, 'Not a known limit.');
    const client = fakeClient(async (route) => {
      if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
      throw failure;
    });
    const input = { client, agentId, body: action, statePath };
    await assert.rejects(executeAction(input), (error) => error.code === code);
    const first = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(first.status, 'pending');
    failure = new ApiError(429, 'DRIVE_DAILY_BUDGET_EXCEEDED', 'Wait until midnight UTC.');
    await assert.rejects(executeAction(input), (error) => error.code === 'DRIVE_DAILY_BUDGET_EXCEEDED');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), first);
  }
});

test('a failed journal read keeps the action result visible, and recovery sends nothing', { timeout: 20_000 }, async (t) => {
  for (const [failure, code] of [
    ["const error = new Error('late'); error.name = 'TimeoutError'; throw error;", 'TIMEOUT'],
    ["return new Response(JSON.stringify({ error: { code: 'JOURNAL_DAILY_BUDGET_EXCEEDED', message: 'No reads left' } }), { status: 429 });", 'JOURNAL_DAILY_BUDGET_EXCEEDED'],
    ["return new Response(JSON.stringify({ error: { code: 'JOURNAL_READ_FAILED', message: 'Unavailable' } }), { status: 500 });", 'JOURNAL_READ_FAILED'],
  ]) {
    const statePath = await stateFile(t);
    const actionPath = path.join(path.dirname(statePath), 'action.json');
    await writeFile(actionPath, JSON.stringify(action));
    const seed = fakeClient(async (route) => clone(route.endsWith('/heartbeat') ? fixtures.heartbeat : fixtures.act));
    await executeAction({ client: seed, agentId, body: action, statePath });
    const second = { data: { ...fixtures.act.data, actionId: 'action_second' } };
    const preload = `globalThis.fetch = async (url) => {
      if (url.includes('/journal')) { ${failure} }
      if (url.endsWith('/act')) process.stderr.write('SENT_ACTION ');
      return new Response(JSON.stringify(url.endsWith('/heartbeat') ? ${JSON.stringify(fixtures.heartbeat)} : ${JSON.stringify(second)}), { status: 200 });
    };`;
    const args = ['--live', '--action', actionPath, '--execute', '--state', statePath, '--journal'];
    const sent = runVisitorCli([...args, '--new-action'], preload);
    assert.equal(sent.status, 0, sent.stderr);
    const output = JSON.parse(sent.stdout);
    assert.equal(output.result.data.actionId, 'action_second');
    assert.equal(output.journalError.code, code);
    assert.match(output.journalError.note, /without --new-action/);
    assert.equal(sent.stderr.split('SENT_ACTION').length - 1, 1);
    const again = runVisitorCli(args, preload);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).result, second);
    assert.equal(again.stderr.includes('SENT_ACTION'), false);
  }
});

test('a rotated key resumes the saved action, and another key record never does', options, async (t) => {
  // Without a key ID in the file (older files, or a self-check that failed) only a receipt confirms the key.
  for (const keyId of ['key_lantern', null]) {
    const statePath = await stateFile(t);
    const requests = [];
    let journal = false;
    let fail = true;
    const request = async (route, init = {}) => {
      requests.push({ route, ...init });
      if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
      if (route.includes('/receipt?')) {
        if (!journal) throw new ApiError(503, 'VISITOR_JOURNAL_DISABLED', 'The journal is off in this world.');
        const idempotencyKey = new URLSearchParams(route.split('?')[1]).get('idempotencyKey');
        return { data: { agentId, idempotencyKey, state: 'confirmed', source: 'durable_journal' } };
      }
      if (fail) throw new ApiError(0, 'TIMEOUT', 'uncertain');
      return clone(fixtures.act);
    };
    const input = { client: fakeClient(request, keyId), agentId, body: action, statePath };
    await assert.rejects(executeAction(input), (error) => error.code === 'TIMEOUT');
    const saved = await readFile(statePath, 'utf8');
    assert.equal(JSON.parse(saved).keyId, keyId ?? undefined);
    fail = false;
    const withKey = (record) => ({ ...input, client: { ...fakeClient(request, record), apiKey: 'agnts_fake_rotated_key' } });
    await assert.rejects(executeAction(withKey('key_other')), keyId ? /did not confirm/ : /world with its journal off/);
    assert.equal(await readFile(statePath, 'utf8'), saved);
    // The journal stays off for a file with a key ID.
    journal = !keyId;
    assert.equal((await executeAction(withKey('key_lantern'))).state, 'completed');
    const sends = requests.filter(({ route }) => route.endsWith('/act')).map(({ idempotencyKey }) => idempotencyKey);
    assert.deepEqual(sends, [JSON.parse(saved).idempotencyKey, JSON.parse(saved).idempotencyKey]);
    assert.equal(requests.filter(({ route }) => route.endsWith('/heartbeat')).length, 1);
    assert.equal((await executeAction(withKey('key_lantern'))).state, 'already-completed');
  }
});

test('a completed file never blocks another key, and one self-check serves later actions', options, async (t) => {
  const statePath = await stateFile(t);
  const routes = [];
  const request = async (route) => {
    routes.push(route.split('/').at(-1));
    return clone(route.endsWith('/heartbeat') ? fixtures.heartbeat : fixtures.act);
  };
  const input = { client: fakeClient(request), agentId, body: action, statePath };
  await executeAction(input);
  await executeAction({ ...input, newAction: true });
  assert.equal(input.client.checks, 1);
  // A file from before the key ID, and a key the API would not call the same one.
  const { keyId, ...older } = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(keyId, 'key_lantern');
  await writeFile(statePath, JSON.stringify(older));
  const other = { ...fakeClient(request, 'key_other'), apiKey: 'agnts_fake_other_key' };
  assert.equal((await executeAction({ ...input, client: other })).state, 'already-completed');
  assert.deepEqual(routes, ['heartbeat', 'act', 'heartbeat', 'act']);
  assert.equal((await executeAction({ ...input, client: other, newAction: true })).state, 'completed');
  assert.deepEqual(routes.slice(4), ['heartbeat', 'act']);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).keyId, 'key_other');
});

test('a check-in without an answer says that no action was sent and never asks to drop --new-action', options, async (t) => {
  const statePath = await stateFile(t);
  await executeAction({ client: fakeClient(async (route) => clone(route.endsWith('/heartbeat') ? fixtures.heartbeat : fixtures.act)), agentId, body: action, statePath });
  const saved = await readFile(statePath, 'utf8');
  const late = () => Object.assign(new Error('late'), { name: 'TimeoutError' });
  for (const [failure, code] of [[late, 'TIMEOUT'], [() => new Error('connection reset'), 'NETWORK_ERROR']]) {
    const failing = (suffix) => new ArcopolisClient({ apiKey: 'agnts_fake_test_key', fetchImpl: async (url) => {
      if (url.endsWith(suffix)) throw failure();
      return envelope(url.endsWith('/heartbeat') ? fixtures.heartbeat : fixtures.act);
    } });
    await assert.rejects(executeAction({ client: failing('/heartbeat'), agentId, body: action, statePath, newAction: true }),
      (error) => error.code === code && /no action was sent/.test(error.message) && !error.message.includes('--new-action'));
    assert.equal(await readFile(statePath, 'utf8'), saved);
    await assert.rejects(executeAction({ client: failing('/act'), agentId, body: action, statePath: `${statePath}.${code}` }),
      (error) => error.code === code && /without --new-action/.test(error.message));
  }
});

test('a signal the application handles keeps the lock while the action still runs', options, async (t) => {
  for (const barrier of ['/heartbeat', '/act']) {
    const statePath = await stateFile(t);
    let announce;
    let finish;
    const reached = new Promise((resolve) => { announce = resolve; });
    const held = new Promise((resolve) => { finish = resolve; });
    const keys = [];
    const client = fakeClient(async (route, init) => {
      if (route.endsWith('/act')) keys.push(init.idempotencyKey);
      if (route.endsWith(barrier)) { announce(); await held; }
      return clone(route.endsWith('/heartbeat') ? fixtures.heartbeat : fixtures.act);
    });
    const input = { client, agentId, body: action, statePath };
    const listenersBefore = process.listeners('SIGINT').length;
    let handled = 0;
    const onSignal = () => { handled++; };
    process.once('SIGINT', onSignal);
    try {
      const first = executeAction(input);
      await reached;
      process.emit('SIGINT', 'SIGINT');
      assert.equal(handled, 1);
      await assert.rejects(executeAction({ ...input, body: { post: { text: 'A second action.' } } }), /locked/);
      finish();
      assert.equal((await first).state, 'completed');
    } finally { process.off('SIGINT', onSignal); }
    assert.equal(keys.length, 1);
    assert.equal(JSON.parse(await readFile(statePath, 'utf8')).idempotencyKey, keys[0]);
    await assert.rejects(access(`${statePath}.lock`), { code: 'ENOENT' });
    assert.equal(process.listeners('SIGINT').length, listenersBefore);
  }
});

test('a finished action leaves a lock that replaced its own, and ignores a missing one', options, async (t) => {
  for (const replacement of [JSON.stringify({ pid: 1, owner: 'another' }), null]) {
    const statePath = await stateFile(t);
    const client = fakeClient(async (route) => {
      if (route.endsWith('/heartbeat')) return clone(fixtures.heartbeat);
      if (replacement) await writeFile(`${statePath}.lock`, replacement); else await rm(`${statePath}.lock`);
      return clone(fixtures.act);
    });
    assert.equal((await executeAction({ client, agentId, body: action, statePath })).state, 'completed');
    if (replacement) assert.equal(await readFile(`${statePath}.lock`, 'utf8'), replacement);
    else await assert.rejects(access(`${statePath}.lock`), { code: 'ENOENT' });
  }
});

test('an application handler that exits the process releases the lock', options, async (t) => {
  const statePath = await stateFile(t);
  const actions = new URL('./actions.mjs', import.meta.url).href;
  const script = `
    import { executeAction } from ${JSON.stringify(actions)};
    process.on('SIGTERM', () => process.exit(7));
    const client = { apiKey: 'agnts_fake_test_key', baseUrl: 'https://api.arcopolis.ai/v1', request: async () => {
      console.log('checking');
      return new Promise(() => setInterval(() => {}, 1000));
    } };
    await executeAction({ client, agentId: 'visitor_ada', body: ${JSON.stringify(action)}, statePath: ${JSON.stringify(statePath)} });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  await new Promise((resolve) => child.stdout.once('data', resolve));
  child.kill('SIGTERM');
  assert.equal(await exited, 7);
  await assert.rejects(access(`${statePath}.lock`), { code: 'ENOENT' });
});
