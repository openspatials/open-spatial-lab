'use strict';

/*
 * T1 to T8 of check.js: what a visitor refuses, what a world answers, and whether it keeps to it. Each reads what the
 * worlds serve, not what they say about themselves.
 *
 *   T1  enter: a visitor who refuses nothing finds every place open, and both sides hold the same signed record
 *   T2  in part: a visitor who refuses adverts is told what is closed; the advert board is in no answer and no event
 *   T3  not possible: World C needs adverts; it says why, hears nothing about her but a one-time ID, and lets nobody in without
 *       an agreement
 *   T4  a change during the visit works at once, both ways; where no change is possible the old agreement stands
 *   T5  the end of the agreement closes the visit and stops the agent; both sides keep the same records
 *   T6  a world that breaks its word is found out, for each promise it breaks
 *   T7  a world signs no record that is forged, borrowed, old or better than its terms
 *   T8  a visitor, an agent or a world that breaks the rules gets no further: no closed place by another address, no order
 *       that makes an honest world look dishonest, no agent after the end, no claim that a world asks for later
 */

const { webModule } = require('../arch-i1/lib');

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const BOARD = 'Advert board';
const MARKET = 'Night market';
const STAGE = 'Story stage';
const ALL_WITHHELD = ['mine ? [ ...mine.record.left_out, ...mine.record.closed ] :', 'false ? [] :'];

async function termsChecks({ open, run, json, report, sleep }) {
  const { ADA, Visit, Agent } = await import('./visitor.mjs');
  const lib = await import('../../web/wow-terms.mjs');
  const { enterWorld, presentation } = await import('../../web/wow-handshake.mjs');
  const who = (...refuses) => ({ ...ADA, refuses });
  const labels = (nodes) => nodes.flatMap((n) => [n.label, ...labels(n.children || [])]);

  /** Run `steps` on one demo and gather what is wrong. */
  const check = (steps) => async ({ faults = {}, ...more }) => {
    const wrong = [];
    const expect = (ok, text) => { if (!ok) wrong.push(text); };
    const demo = await open(faults, more.change || ((config) => config)); // always check-world.js, which can be asked
    let detail;
    try { detail = await steps(demo, expect, more); } catch (error) { wrong.push('a step failed: ' + error.message); } finally { await demo.close(); }
    return { ok: !wrong.length, detail: wrong.join('; ') || detail };
  };
  const signed = async (record, key) => ({ record, visitor_signature: await lib.signRecord(record, key) });
  const refusal = (promise) => promise.then(() => 'accepted', (error) => error.message);
  const both = async (visit, expect) => {
    const theirs = await visit.theirRecords();
    expect(same(theirs, visit.agreements), `the two sides do not keep the same records: ${theirs.length} and ${visit.agreements.length}`);
    for (const kept of theirs) expect(await lib.isAgreed(kept, visit.terms), 'a record does not carry both signatures');
    return theirs;
  };

  await run('T1', 'enter: a visitor who refuses nothing finds every place open, and both sides hold the same signed record', check(async (demo, expect) => {
    const b = await Visit.begin(demo.b, demo.page);
    const { answer } = await b.enter(who());
    const seen = labels(await b.things());
    expect(answer.outcome === 'proceed' && b.agreements[0].record.answer === 'enter', `World B answered ${answer.outcome}`);
    expect([BOARD, MARKET, STAGE, 'Silk stall'].every((l) => seen.includes(l)), `not everything is open: ${seen}`);
    await both(b, expect);
    return `${answer.outcome}; ${seen.length} things shown; one record, signed by both; data agreement ${b.agreements[0].record.agreement}`;
  }), {}, [
    { name: 'B closes places nobody refused', impl: { faults: { agreements: [ALL_WITHHELD] } }, because: /not everything is open/ },
    { name: 'B does not sign the record', impl: { faults: { agreements: [['world_signature : await lib.signRecord(mine, key)', 'world_signature : signed.visitor_signature']] } }, because: /did not sign the record/ },
  ]);

  await run('T2', 'in part: a visitor who refuses adverts is told what is closed; the advert board is in no answer and no event', check(async (demo, expect) => {
    const card = lib.cardOf('World B', await Visit.terms(demo.b), who('adverts'));
    expect(card.answer === 'in-part' && same(card.closed, [MARKET]) && same(card.left_out, [BOARD]), 'the answer before the join: ' + JSON.stringify(card));
    const b = await Visit.begin(demo.b, demo.page);
    const { answer } = await b.enter(who('adverts'));
    expect(answer.outcome === 'proceed-in-part', `the join answered ${answer.outcome}`);
    const events = [];
    const socket = new WebSocket(new URL('events', demo.b).href.replace(/^http/, 'ws'));
    await new Promise((resolve, reject) => {
      socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', token: b.token }));
      socket.onmessage = (m) => { events.push(m.data); resolve(); };
      socket.onclose = () => reject(new Error('the event stream did not open'));
    });
    const world = demo.processes[1];
    const touch = (label) => new Promise((resolve) => { world.child.once('message', resolve); world.child.send({ touch: label }); });
    const { id } = await touch(BOARD);
    const other = await touch(STAGE);
    for (let i = 0; i < 100 && !events.some((e) => e.includes(`/node/${other.id}"`)); i++) await sleep(50);
    socket.onclose = null;
    socket.close();
    expect(events.some((e) => e.includes(`/node/${other.id}"`)), 'the event about an open place did not arrive');
    expect(!events.some((e) => e.includes(BOARD) || e.includes(`/node/${id}"`)), 'an event names the advert board');
    const { rootNodeID } = await b.read('wow/spatial/1');
    const answers = await Promise.all(['wow/world', 'wow/spatial/1', `wow/spatial/1/node/${rootNodeID}`, `wow/spatial/1/node/${rootNodeID}?form=flat`].map(async (path) => JSON.stringify(await b.read(path))));
    expect(!answers.some((text) => [BOARD, MARKET, 'Silk stall'].some((l) => text.includes(l))), 'an answer shows what was refused');
    expect(!new RegExp(`"children":\\[[^\\]]*\\b${id}\\b`).test(answers[3]), 'the flat list still counts the advert board');
    const direct = await json(`${demo.b}wow/spatial/1/node/${id}`, b.token);
    expect(direct.status === 404, `the advert board answers by its address: ${direct.status}`);
    const open1 = await Visit.begin(demo.b, demo.page);
    await open1.enter(who());
    expect((await json(`${demo.b}wow/spatial/1/node/${id}`, open1.token)).status === 200, 'the advert board is not there for anyone');
    expect(same(await b.brokenWords(), []), 'an honest world is called a liar');
    await both(b, expect);
    return `${answer.outcome}; closed: ${card.closed}; the board is absent from ${answers.length} answers, its own address (${direct.status}) and ${events.length} events, and there for a visitor who allows it`;
  }), {}, [
    { name: 'B calls it full entry', impl: { faults: { handshake: [["            else if (agreed && agreed.agreement.record.answer === 'in-part') outcome = shared.OUTCOME.PART;\n", '']] } }, because: /the join answered proceed;|the join answered proceed$/ },
    { name: 'B lists the board anyway', impl: { faults: { door: [['without(placementsView(req, value), goneFor(req.oslAuth && req.oslAuth.subject))', 'placementsView(req, value)']] } }, because: /an answer shows what was refused/ },
    { name: 'B serves the board to who knows its address', impl: { faults: { door: [['if (verified.ok && goneFor(', 'if (false && goneFor(']] } }, because: /answers by its address: 200/ },
    { name: 'B sends events about the board', impl: { faults: { door: [['if (!(evt.urls || []).some(names))', 'if (true)']] } }, because: /an event names the advert board/ },
  ]);

  /** Join a world with a record of one's own making. */
  const joinWith = async (demo, base, make) => {
    const visit = await Visit.begin(base, demo.page);
    const entry = await enterWorld(base, { wallet: { ...ADA, claims: { ...ADA.claims, avatar: { uri: 'https://ada.example/a.glb' } } }, token: visit.token, key: visit.key, ...(make ? { agree: (key) => make(key, visit) } : {}) });
    return { ...entry.answer, visit };
  };

  await run('T3', 'not possible: World C needs adverts; it says why, hears nothing about her but a one-time ID, and lets nobody in without an agreement', check(async (demo, expect) => {
    const c = await Visit.begin(demo.c, demo.page);
    const said = await refusal(c.enter(who('adverts')));
    expect(said === 'Not possible. Adverts pay for all of World C.', `the visitor's side: ${said}`);
    const world = demo.processes.find((p) => p.ready === 'World C');
    const got = (await report(world)).received;
    expect(!got.some((r) => /wow\/user/.test(r.url) || /"(Ada|adverts|display_name)"/.test(r.body)), 'something about the visitor was sent to World C');
    const pressed = await joinWith(demo, demo.c, async (key, visit) => signed(await lib.draft(visit.terms, who('adverts'), { visitor: key.did }), key));
    expect(pressed.outcome === 'deny' && !pressed.user && /Adverts pay for all of World C/.test(pressed.reason), `World C let in a visitor who refuses what it needs: ${pressed.outcome}`);
    const none = await joinWith(demo, demo.b, null);
    expect(none.outcome === 'deny' && !none.user, `World B let someone in without an agreement: ${none.outcome}`);
    const quiet = await joinWith(demo, demo.b, async (key, visit) => signed(await lib.draft(visit.terms, { refuses: [], agreements: ['https://example.org/other'] }, { visitor: key.did }), key));
    expect(quiet.outcome === 'deny' && /none of the data agreements/.test(quiet.reason), `another data agreement: ${quiet.outcome}, ${quiet.reason}`);
    const willing = await Visit.begin(demo.c, demo.page);
    expect((await willing.enter(who('recording'))).answer.outcome === 'proceed', 'World C refuses a visitor who accepts adverts');
    return `"${said}"; a join sent anyway: ${pressed.outcome}; without an agreement: ${none.outcome}; a visitor who accepts adverts: proceed`;
  }), {}, [
    { name: 'C takes the visitor in and says nothing', impl: { faults: { agreements: [["        if (mine.answer === lib.ANSWER.NO) return no(lib.compare(served, wishes).why.join(' '));\n", '']] } }, because: /let in a visitor who refuses what it needs/ },
    { name: 'a world does not ask for an agreement', impl: { faults: { handshake: [['if (agreed && !agreed.ok) outcome = shared.OUTCOME.DENY;\n            else if (agreed && agreed.agreement', 'if (agreed && agreed.ok && agreed.agreement']] } }, because: /without an agreement: proceed/ },
  ]);

  await run('T4', 'a change during the visit works at once, both ways; where no change is possible the old agreement stands', check(async (demo, expect) => {
    const b = await Visit.begin(demo.b, demo.page);
    await b.enter(who('adverts'));
    const first = b.agreements[0];
    const agent = new Agent(demo.agent);
    await agent.send(await b.allowAgent(demo.agentIds[demo.b], ['read', 'observe', 'enter', 'order']), 'user 1');
    const stages = [];
    for (const [refuses, gone, there] of [[[], [], [BOARD, MARKET, STAGE]], [['adverts', 'recording'], [BOARD, MARKET, STAGE], []], [['recording'], [STAGE], [BOARD, MARKET]]]) {
      const { record } = await b.change(who(...refuses));
      const seen = labels(await b.things());
      expect(gone.every((l) => !seen.includes(l)) && there.every((l) => seen.includes(l)), `after refusing ${refuses.join(' and ') || 'nothing'}, World B shows ${seen}`);
      expect(same(await b.brokenWords(), []), 'an honest world is called a liar');
      stages.push(record.answer);
    }
    expect((await agent.try('order')).status === 200, 'a change of mind stopped the agent');
    const again = await json(demo.b + 'door/agreement', b.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ record: first.record, visitor_signature: first.visitor_signature }) });
    expect(again.status === 409, `the first agreement was accepted a second time: ${again.status}`);
    await both(b, expect);
    const c = await Visit.begin(demo.c, demo.page);
    await c.enter(who());
    const no = await refusal(c.change(who('adverts')));
    expect(/^Not possible\. Adverts pay/.test(no) && c.agreements.length === 1 && labels(await c.things()).includes('Big screen'), `a change World C cannot meet: ${no}`);
    await c.end();
    expect(await refusal(c.things()) !== 'accepted', 'the visitor could not leave World C');
    return `${stages.join(', then ')}; the agent went on; the old agreement sent again: ${again.status}; in World C: "${no}", and she can leave`;
  }), {}, [
    { name: 'B keeps to the first agreement', impl: { faults: { agreements: [['return kept ? kept[kept.length - 1] : null;', 'return kept ? kept[0] : null;']] } }, because: /after refusing nothing, World B shows|the agreement is not what/ },
    { name: 'B signs a change and does nothing', impl: { faults: { door: [['agreements.withheldFrom(subject)) add(', '(first.has(subject) ? first : first.set(subject, agreements.withheldFrom(subject))).get(subject)) add('], ['  function goneFor(subject) {', '  const first = new Map();\n  function goneFor(subject) {\n    if (!agreements || !agreements.current(subject)) return new Set();']] } }, because: /after refusing nothing, World B shows/ },
  ]);

  await run('T5', 'the end of the agreement closes the visit and stops the agent; both sides keep the same records', check(async (demo, expect) => {
    const b = await Visit.begin(demo.b, demo.page);
    await b.enter(who('adverts'));
    const agent = new Agent(demo.agent);
    await agent.send(await b.allowAgent(demo.agentIds[demo.b], ['read', 'observe', 'enter', 'order']), 'user 1');
    const watcher = await Visit.begin(demo.b, demo.page);
    const before = (await watcher.world()).users.active_user_count;
    await b.end();
    const at = Date.now();
    const after = await agent.try('order');
    while ((await agent.state()).stream.open && Date.now() - at < 5500) await sleep(50);
    expect(after.status === 403 && !(await agent.state()).stream.open, `the agent goes on after the end: ${after.status}`);
    const door = await refusal(b.things());
    expect(door !== 'accepted', 'World B is still open to a visitor who ended the agreement');
    expect((await watcher.world()).users.active_user_count === before - 2, 'the visitor or the agent is still counted in World B');
    expect(/first|no agreement/.test(await refusal(b.allowAgent(demo.agentIds[demo.b], ['read']))), 'a visitor without an agreement can send an agent');
    // A new join that arrives beside the end: the visit is over all the same.
    const late = { left: 0, allowed: 0, joined: 0 };
    const people = (await watcher.world()).users.active_user_count;
    for (let i = 0; i < 24; i += 1) {
      const v = await Visit.begin(demo.b, demo.page);
      await v.enter(who('adverts'));
      const join = JSON.stringify({ ...await presentation({ values: { avatar: { uri: 'https://ada.example/a.glb' }, preferences: { captions: true } }, key: v.key, audience: demo.b, pilot: 'human' }), agreement: await signed(await lib.draft(v.terms, who('adverts'), { visitor: v.key.did }), v.key) });
      const ending = v.end();
      await sleep(i % 5);
      const beside = await json(demo.b + 'wow/user', v.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: join });
      await ending;
      late.joined += beside.status === 201;
      late.allowed += (await json(demo.b + 'door/agent', v.token, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent: demo.agentIds[demo.b], may: ['read'] }) })).status === 201;
    }
    late.left = (await watcher.world()).users.active_user_count - people;
    expect(late.left === 0 && late.allowed === 0, `after a join beside the end: ${late.left} still counted, ${late.allowed} of 24 could send an agent`);
    const records = await both(b, expect);
    expect(same(records.map((k) => k.record.state), ['agreed', 'ended']), 'the records: ' + records.map((k) => k.record.state));
    return `the agent's next order ${after.status}, its view closed; the visitor's next look: ${door}; both keep ${records.length} records, agreed and ended`;
  }), {}, [
    { name: 'B notes the end and does nothing', impl: { faults: { door: [["      if (settled.agreement.record.state === 'ended') endVisit(me);\n", '']] } }, because: /still open to a visitor who ended/ },
    { name: 'B agrees again with somebody who just ended it', impl: { faults: { agreements: [["        if (over.has(holder)) return no('this visit has ended');\n", '']] } }, because: /after a join beside the end: \d+ still counted, [1-9]\d* of 24 could send/ },
    { name: 'B leaves the end out of its records', impl: { faults: { agreements: [['records : (holder) => (held.get(holder) || []).slice(),', "records : (holder) => (held.get(holder) || []).filter((k) => k.record.state !== 'ended'),"]] } }, because: /do not keep the same records/ },
  ]);

  // World B, breaking five promises at once: it shows the board, adds an advert under another name, leaves the market
  // open, closes the stage, and rewrites its copy of the record.
  const liar = {
    faults: {
      door: [['    if (agreements) for (const label of agreements.withheldFrom(subject)) add(ids.get(label));\n', `    add(ids.get('${STAGE}'));\n`]],
      agreements: [['records : (holder) => (held.get(holder) || []).slice(),', 'records : (holder) => (held.get(holder) || []).map((k) => ({ ...k, record : { ...k.record, refuses : [] } })),']],
    },
    change: (config) => { config.b.things.push({ label: 'Friendly sign', x: 0, z: 0, properties: { practice: 'adverts' } }); return config; },
  };
  await run('T6', 'a world that breaks its word is found out, for each promise it breaks', check(async (demo, expect, { judge = [] }) => {
    const { brokenWords } = await webModule('wow-terms.mjs', judge);
    const b = await Visit.begin(demo.b, demo.page);
    await b.enter(who('adverts'));
    const found = await b.brokenWords(brokenWords);
    for (const words of [`It shows the ${BOARD}, which was refused.`, 'It shows adverts under another name: Friendly sign.', `The ${MARKET} is not closed, as agreed.`, `The ${STAGE} is closed, but it was agreed to be open.`, 'It keeps another record than the one both signed.']) expect(found.includes(words), 'not found out: ' + words);
    expect(found.length === 5, 'found: ' + found.join(' '));
    expect(await lib.isAgreed(b.agreements[0], b.terms), 'the visitor\'s own record does not prove what was agreed');
    return found.join(' ');
  }), liar, [
    { name: 'the visitor\'s side does not look for the board', impl: { ...liar, judge: [['  for (const label of record.left_out) if (labels.has(label))', '  for (const label of []) if (labels.has(label))']] }, because: /not found out: It shows the Advert board/ },
    { name: 'the visitor\'s side believes the names', impl: { ...liar, judge: [['record.refuses.includes(n.properties.practice)', 'false']] }, because: /not found out: It shows adverts under another name/ },
    { name: 'the visitor\'s side does not look at places', impl: { ...liar, judge: [['  for (const label of record.closed) if', '  for (const label of []) if']] }, because: /not found out: The Night market/ },
    { name: 'the visitor\'s side does not miss an open place', impl: { ...liar, judge: [['!record.closed.includes(label) && !labels.has(label)', 'false']] }, because: /not found out: The Story stage/ },
    { name: 'the visitor\'s side does not compare the records', impl: { ...liar, judge: [['if (!sameValue(theirs, kept))', 'if (false)']] }, because: /not found out: It keeps another record/ },
  ]);

  const forgeries = {
    'better than the terms': async (key, visit) => signed({ ...await lib.draft(visit.terms, who('adverts'), { visitor: key.did }), closed: [], answer: 'enter' }, key),
    'signed by someone else': async (key, visit) => ({ ...await signed(await lib.draft(visit.terms, who(), { visitor: key.did }), key), visitor_signature: (await signed({ a: 1 }, key)).visitor_signature }),
    'made for another visitor': async (key, visit) => signed(await lib.draft(visit.terms, who(), { visitor: visit.terms.key }), key),
    'for other terms': async (key, visit) => signed(await lib.draft({ ...visit.terms, wants: [] }, who('adverts'), { visitor: key.did }), key),
    'with something else in its signature': async (key, visit) => { const sent = await signed(await lib.draft(visit.terms, who(), { visitor: key.did }), key); return { ...sent, visitor_signature: { ...sent.visitor_signature, more: 'x'.repeat(5000) } }; },
    'with a sentence in its date': async (key, visit) => signed(await lib.draft(visit.terms, who(), { visitor: key.did, at: `${new Date().toUTCString()} (World B owes Ada 1000 coins)` }), key),
    'with a member of its own in the signature': async (key, visit) => { const sent = await signed(await lib.draft(visit.terms, who(), { visitor: key.did }), key); return { ...sent, visitor_signature: { ...sent.visitor_signature, note: 'x'.repeat(200) } }; },
    'with a sentence as the name of its key': async (key, visit) => { const sent = await signed(await lib.draft(visit.terms, who(), { visitor: key.did }), key); return { ...sent, visitor_signature: { ...sent.visitor_signature, keyRef: 'World B owes Ada 1000 coins' } }; },
    'with a date that is no text': async (key, visit) => signed(await lib.draft(visit.terms, who(), { visitor: key.did, at: { toString: null, valueOf: null } }), key),
    'an hour old': async (key, visit) => signed(await lib.draft(visit.terms, who(), { visitor: key.did, at: new Date(Date.now() - 3600000).toISOString() }), key),
  };
  await run('T7', 'a world signs no record that is forged, borrowed, old or better than its terms', check(async (demo, expect) => {
    const said = [];
    for (const [name, make] of Object.entries(forgeries)) {
      const answer = await joinWith(demo, demo.b, make);
      expect(answer.outcome === 'deny' && !answer.agreement, `accepted: a record ${name}`);
      said.push(`${name}: ${answer.reason}`);
    }
    return said.join('; ');
  }), {}, [
    { name: 'B takes the visitor\'s word for the answer', impl: { faults: { agreements: [['if (!lib.sameValue(mine, record)) return', 'if (false) return'], ['const agreement = { record : mine,', 'const agreement = { record,'], ['lib.signRecord(mine, key)', 'lib.signRecord(record, key)']] } }, because: /accepted: a record better than the terms/ },
    { name: 'B does not check the signature', impl: { faults: { agreements: [['if (!await lib.signedBy(', 'if (false && !await lib.signedBy(']] } }, because: /accepted: a record signed by someone else/ },
    { name: 'B does not check whose record it is', impl: { faults: { agreements: [['if (record.visitor !== (before ? before.record.visitor : visitor))', 'if (false)'], ['if (!await lib.signedBy(', 'if (false && !await lib.signedBy('], ['if (!isSignature(signed.visitor_signature, record.visitor)) return', 'if (false) return']] } }, because: /accepted: a record made for another visitor/ },
    { name: 'B signs any text that reads as a date', impl: { faults: { agreements: [['if (!isTime(record.at)) return', 'if (false) return']] } }, because: /accepted: a record with a sentence in its date/ },
    { name: 'B keeps whatever travels in a signature', impl: { faults: { agreements: [['if (!isSignature(signed.visitor_signature, record.visitor)) return', 'if (false) return']] } }, because: /accepted: a record with something else in its signature/ },
    { name: 'B keeps any text as the name of the key', impl: { faults: { agreements: [["member === did + '#' + did.slice('did:key:'.length)", 'true']] } }, because: /accepted: a record with a sentence as the name of its key/ },
    { name: 'B does not check the date', impl: { faults: { agreements: [['now() - at > MAX_AGE_MS', 'false']] } }, because: /accepted: a record an hour old/ },
  ]);
  /** Settings that also tell the check the agent's secret at World B. */
  function spy(more = {}) {
    const asked = {};
    return { ...more, asked, change: (config) => { asked.secret = config.agent.secrets[config.b.base]; return config; } };
  }
  await run('T8', 'whoever breaks the rules gets no further: closed places, orders, late agents and late questions', check(async (demo, expect, { asked }) => {
    const all = await Visit.begin(demo.b, demo.page);
    await all.enter(who());
    const ada = await Visit.begin(demo.b, demo.page);
    await ada.enter(who('adverts'));
    const { id } = (await all.things()).find((n) => n.label === MARKET);
    for (const path of [`${id}/`, `%3${String(id)[0]}${String(id).slice(1)}`, `0${id}`, `${id}?nodeForm=flat`]) expect((await json(`${demo.b}wow/spatial/1/node/${path}`, ada.token)).status === 404, `the closed place answers at node/${path}`);
    expect((await json(`${demo.b}door/received/${ada.record}`, all.token)).status === 404, 'another visitor reads what Ada sent');

    // An agent that World B trusts, and that does not behave.
    const token = async (fields, basic) => (await (await fetch(new URL('oauth/token', demo.b), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(basic ? { Authorization: 'Basic ' + Buffer.from(`${demo.agentIds[demo.b]}:${encodeURIComponent(asked.secret)}`).toString('base64') } : {}) }, body: new URLSearchParams({ ...fields, resource: demo.b }) })).json()).access_token;
    const rogue = await token({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: await all.allowAgent(demo.agentIds[demo.b], ['read', 'order']), subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', actor_token: await token({ grant_type: 'client_credentials' }, true), actor_token_type: 'urn:ietf:params:oauth:token-type:access_token' });
    const board = (await all.things()).find((n) => n.label === 'Order board').id;
    const localTransform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const ask = async (method, body) => (await json(`${demo.b}wow/spatial/1/node/${board}`, rogue, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
    for (const thing of [{ label: MARKET, localTransform }, { label: 'Oil', localTransform, properties: { practice: 'adverts' } }, { label: 'Box', localTransform, children: [{ label: BOARD, localTransform }] }]) await ask('POST', [thing]);
    const words = await ada.brokenWords();
    expect(same(words, []), `an order makes an honest world look dishonest: ${words}`);
    expect(await ask('POST', [{ label: 'Order: one lantern', localTransform }]) === 200, 'a plain order is refused');
    const changed = [await ask('PUT', { label: MARKET, localTransform }), await ask('DELETE')];
    expect(same(changed, [403, 403]), `an agent changes or removes the order board: ${changed}`);

    // The request that lets an agent in arrives after the end of the agreement.
    const { request } = require(demo.b.startsWith('https:') ? 'https' : 'http');
    const body = JSON.stringify({ agent: demo.agentIds[demo.b], may: ['read'] });
    const late = await new Promise((resolve, reject) => {
      const r = request(new URL('door/agent', demo.b), { method: 'POST', headers: { Authorization: `Bearer ${all.token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (answer) => { answer.resume(); resolve(answer.statusCode); });
      r.once('error', reject);
      r.write(body.slice(0, 9));
      setTimeout(() => all.end().then(() => r.end(body.slice(9)), reject), 500);
    });
    expect(late === 403, `an agent is let in after the end: ${late}`);

    // World B asks for more after Ada has read what it asks for.
    const next = await Visit.begin(demo.b, demo.page);
    await next.asks();
    let sent = null;
    await next.enter(who(), [], { enterWith: (base, options) => { sent = Object.keys(options.wallet.claims).sort(); return enterWorld(base, options); } });
    expect(same(sent, ['avatar', 'display_name', 'preferences']), `ready to be sent, though it was not on the list she read: ${sent}`);

    for (let i = 0; i < lib.KEPT + 2; i++) await ada.change(who(...(i % 2 ? ['adverts'] : [])));
    expect(await ada.sameRecords(), 'after many changes an honest world seems to keep other records');
    for (const [name, bad] of [['another address', { ...ada.terms, world: demo.a }], ['a long reason', { ...ada.terms, wants: [{ ...ada.terms.wants[0], why: 'x'.repeat(200) }] }], ['a reason that turns the text around', { ...ada.terms, wants: [{ ...ada.terms.wants[0], why: '\u202Edesolc' }] }]]) expect(lib.servedProblem(bad, demo.b), `terms with ${name} are taken`);
    return 'four spellings of a closed address: 404; three misleading orders refused, a plain one taken; late agent 403; only what was on the list is ready to be sent';
  }), spy(), [
    { name: 'B offers a node under any spelling', impl: spy({ faults: { door: [['spatial\\/[^/%]+(\\/node\\/\\d+)?)', 'spatial\\/.*)']] } }), because: /the closed place answers at node/ },
    { name: 'B lets anyone read what was sent', impl: spy({ faults: { door: [['|| kept.subject !== me.subject', '']] } }), because: /another visitor reads what Ada sent/ },
    { name: 'B takes any order', impl: spy({ faults: { door: [['if (misleads(nodes)) return', 'if (false) return']] } }), because: /makes an honest world look dishonest/ },
    { name: 'B lets an agent change the board', impl: spy({ faults: { door: [["['PUT', 'DELETE'].includes(req.method)", 'false'], ['Number(id) === board ?', 'false ?']] } }), because: /changes or removes the order board/ },
  ]);
}

module.exports = { termsChecks };
