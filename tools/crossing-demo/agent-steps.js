'use strict';

/*
 * The steps every demo agent takes: a token of its own at a world, the crossing from world A by its portal, and a token
 * in exchange for a visitor's note (RFC 8693). `ids` holds the agent's ID at each world, `secrets` its secret there, `start`
 * world A's address.
 */

const TOKEN = 'urn:ietf:params:oauth:token-type:access_token';

async function agentSteps({ ids, secrets, start }) {
  const { baseOf, enterWorld } = await import('../../web/wow-handshake.mjs');
  const wallet = (name) => ({ pilot: 'agent', claims: { display_name: name, avatar: { uri: 'https://agent.example/avatar.glb', label: 'Errand agent' }, preferences: { language: 'en' } } });

  async function askToken(base, fields, basic) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (basic) headers.Authorization = 'Basic ' + Buffer.from(encodeURIComponent(ids[base]) + ':' + encodeURIComponent(secrets[base])).toString('base64');
    const r = await fetch(new URL('oauth/token', base), { method: 'POST', headers, body: new URLSearchParams({ ...fields, resource: base }) });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error('the world gave no token: ' + (json.error_description || json.error || r.status)), { status: 403 });
    return json.access_token;
  }
  const ownToken = (base) => askToken(base, { grant_type: 'client_credentials' }, true);
  const tokenFor = async (base, note) => askToken(base, { grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: String(note), subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', actor_token: await ownToken(base), actor_token_type: TOKEN });

  /** One request to a world; `at` is { base, token }. The answer is the world's own status and reason. */
  async function ask(at, method, path, body, more = {}) {
    const r = await fetch(new URL(path, at.base), { method, headers: { Accept: 'application/wow+json', Authorization: 'Bearer ' + at.token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...more }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const json = await r.json().catch(() => null);
    return { status: r.status, headers: r.headers, json, reason: r.ok ? null : (json && (json.error_description || json.error)) || 'it gave no reason (' + r.status + ')' };
  }

  /** Enter a world by its handshake; returns the world's answer. */
  async function enter(base, token, name, called) {
    const entry = await enterWorld(base, { wallet: wallet(name), token });
    if (entry.refused || !entry.answer.user) throw new Error(called + ' did not let the agent in: ' + (entry.refused || entry.answer.reason));
    return entry.answer;
  }

  /** Pass through world A as itself. Returns the world its portal leads to. */
  async function cross() {
    const here = { base: start, token: await ownToken(start) };
    const { user } = await enter(here.base, here.token, 'Errand agent', 'world A');
    const portal = await ask(here, 'GET', 'wow/portal/1');
    if (portal.status !== 200) throw new Error('world A showed no portal: ' + portal.reason);
    await ask(here, 'DELETE', user);
    const base = baseOf(portal.json.destination);
    if (!secrets[base]) throw Object.assign(new Error('the agent has no name at ' + base), { status: 403 });
    return base;
  }

  return { ownToken, tokenFor, ask, enter, cross };
}

module.exports = { agentSteps };
