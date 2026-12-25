'use strict';

/*
 * The agreements a world with terms holds, one in force for each visitor (web/wow-terms.mjs has the terms, the
 * comparison and the record). The handshake settles one at the join; a visitor may replace it or end it later.
 *
 * settle() trusts nothing in a record it is sent. It works the record out again from its own terms and refuses one that
 * differs, one for terms it no longer has, one that is not fresh, one that does not follow the record in force, and one the
 * visitor did not sign. Then it signs the same record. A visitor with no agreement in force has refused everything.
 */

const path = require('path');
const { pathToFileURL } = require('url');

const WEB = path.join(__dirname, '..', '..', '..', 'web');
const MAX_AGE_MS = 2 * 60 * 1000;
const FUTURE_SKEW_MS = 30 * 1000;
/** A signature is kept as the visitor sent it, so nothing else may travel in it: each member has the one form signForm() gives it. */
const SIGNATURE_FORM = Object.freeze({
    algorithm : /^(ES384|Ed25519)$/, canonicalization : /^JCS-RFC8785$/, value : /^([\w-]{86}|[\w-]{128})$/, publicKeySpkiB64 : /^([A-Za-z0-9+/]{59}=|[A-Za-z0-9+/]{160})$/,
});
/** At most this many visitors' agreements. When they are too many, those that ended or are a day old go; one in use never does. */
const HOLDERS_KEPT = 2000, OLD_MS = 24 * 60 * 60 * 1000;
const isSignature = (value, did) => value !== null && typeof value === 'object' && Object.entries(value).every(([ name, member ]) => typeof member === 'string'
    && (name === 'keyRef' ? member === did + '#' + did.slice('did:key:'.length) : Object.hasOwn(SIGNATURE_FORM, name) && SIGNATURE_FORM[name].test(member)));
/** Exactly the form Date.toISOString() gives. Date.parse() alone also takes a sentence in brackets, which this world would then sign. */
const isTime = (text) => typeof text === 'string' && Number.isFinite(Date.parse(text)) && new Date(text).toISOString() === text;

/** `methods` are the signature methods this world accepts; it signs with the first (signing-methods.js). */
function createAgreements({ terms, base, now = () => Date.now(), methods = [ 'Ed25519' ] })
{
    const held = new Map();
    const over = new Set(); // holders whose visit ended with their agreement
    let ready = null;
    function load()
    {
        if (!ready) ready = (async () => {
            const lib = await import(pathToFileURL(path.join(WEB, 'wow-terms.mjs')).href);
            const signing = await import(pathToFileURL(path.join(WEB, 'signing', 'index.mjs')).href);
            const problem = lib.termsProblem(terms);
            if (problem) throw new Error('the terms of this world are not usable: ' + problem);
            const key = await signing.makeKey(methods[0]);
            return { lib, key, served : Object.assign({}, terms, { world : base, key : key.did }) };
        })();
        return ready;
    }

    const last = (holder) => { const kept = held.get(holder); return kept ? kept[kept.length - 1] : null; };
    /** The agreement in force for a visitor, or null. */
    function current(holder)
    {
        const kept = last(holder);
        return kept && kept.record.state === 'agreed' ? kept : null;
    }

    /** What the world leaves out for a visitor: the labels of things and closed places. */
    function withheldFrom(holder)
    {
        const mine = current(holder);
        return new Set(mine ? [ ...mine.record.left_out, ...mine.record.closed ] : terms.wants.flatMap((w) => [ ...w.shows, ...w.closes ]));
    }

    /**
     * Settle a signed record { record, visitor_signature }: a new agreement, one that replaces the one in force, or the end
     * of it. `holder` is who the world knows the visitor as; `visitor` is the key that signed the join, when there is one.
     * With `last`, an end is final: this holder can agree to nothing more, also not in a join that is on its way.
     * Returns { ok, reason, agreement }.
     */
    function settle(signed, whose)
    {
        return settled(signed, whose).catch(() => ({ ok : false, reason : 'the agreement cannot be read' }));
    }
    async function settled(signed, { holder, visitor, last : final = false })
    {
        const { lib, key, served } = await load();
        const no = (reason) => ({ ok : false, reason });
        const record = signed && signed.record;
        if (!record || typeof record !== 'object') return no('no agreement to this world\'s terms');
        const before = current(holder);
        if (record.visitor !== (before ? before.record.visitor : visitor)) return no('the agreement is not this visitor\'s own');
        if (record.terms !== await lib.digestOf(served)) return no('this world changed its terms; read them again');
        if (!isTime(record.at)) return no('the time of the agreement is not written as a time');
        const at = Date.parse(record.at);
        if (now() - at > MAX_AGE_MS || at - now() > FUTURE_SKEW_MS) return no('the agreement is not fresh');
        if (record.state === 'ended' && !before) return no('there is no agreement to end');
        const facts = { visitor : record.visitor, replaces : before ? await lib.digestOf(before.record) : null, at : record.at };
        const wishes = { refuses : Array.isArray(record.refuses) ? record.refuses : [], agreements : [ record.agreement ] };
        const mine = record.state === 'ended' ? await lib.ending(before.record, facts) : await lib.draft(served, wishes, facts);
        if (mine.answer === lib.ANSWER.NO) return no(lib.compare(served, wishes).why.join(' '));
        if (!lib.sameValue(mine, record)) return no('the agreement is not what this world\'s terms give');
        if (!isSignature(signed.visitor_signature, record.visitor)) return no('the signature carries more than a signature');
        if (!await lib.signedBy(record, signed.visitor_signature, record.visitor, methods)) return no('the visitor did not sign the agreement');
        const agreement = { record : mine, visitor_signature : signed.visitor_signature, world_signature : await lib.signRecord(mine, key) };
        if (over.has(holder)) return no('this visit has ended');
        if (current(holder) !== before) return no('another agreement was made at the same time');
        if (!held.has(holder) && held.size >= HOLDERS_KEPT)
        {
            for (const one of [ ...held.keys() ]) if (!current(one) || now() - Date.parse(last(one).record.at) > OLD_MS) held.delete(one); // not forget(): the mark of an ended visit stays as long as its pass
            if (held.size >= HOLDERS_KEPT) return no('this world holds as many agreements as it can; try again later');
        }
        held.set(holder, [ ...(held.get(holder) || []), agreement ].slice(-lib.KEPT));
        if (final && record.state === 'ended') over.add(holder);
        return { ok : true, reason : null, agreement };
    }

    function forget(holder)
    {
        over.delete(holder);
        return held.delete(holder);
    }

    return {
        served : async () => (await load()).served,
        settle,
        current,
        withheldFrom,
        records : (holder) => (held.get(holder) || []).slice(),
        forget,
        /** Nothing more is agreed with this holder. */
        close : (holder) => { over.add(holder); },
        count : () => held.size,
    };
}

module.exports = { createAgreements };
