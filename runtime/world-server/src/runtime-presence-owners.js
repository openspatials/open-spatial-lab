'use strict';

/*
 * Who may change an entry of a world's list of people. Everybody can read the ids on the list, so an id alone proves
 * nothing: the one who registers an id gets a secret with the answer, and every later change of that entry needs it.
 * An id stays its owner's for a while after the entry is gone, so a page that was away comes back as itself. The worlds
 * of one launch share one table (src/orchestrator.js): an id read in one of them cannot be taken in another.
 */

const crypto = require('crypto');
const { presenceString } = require('./runtime-presence-projection');

const KEPT_MS = 10 * 60 * 1000;
const KEPT = 4096;
const SECRET = /^[A-Za-z0-9_-]{32,128}$/;
const digest = secret => crypto.createHash('sha256').update(secret).digest();
/** The id of a body, read as the list itself reads it. */
const idOf = body => presenceString(body && body.player_id, '', 120);

function createPresenceOwners({ now = () => performance.now() } = {})
{
    const owners = new Map(); // player id -> { hash, until }, the longest unused first

    function owner(id)
    {
        const held = owners.get(id);
        return held && held.until > now() ? held : null;
    }
    function keep(id, hash)
    {
        owners.delete(id);
        owners.set(id, { hash, until : now() + KEPT_MS });
        while (owners.size > KEPT) owners.delete(owners.keys().next().value);
    }
    /** Whether `secret` is the one given for `id`. */
    function owns(id, secret)
    {
        const held = owner(id);
        if (!held || typeof secret !== 'string' || !crypto.timingSafeEqual(held.hash, digest(secret))) return false;
        keep(id, held.hash);
        return true;
    }
    return {
        owns,
        has : id => owner(id) !== null,
        /**
         * The secret of `id` for the one who asks with `secret`: their own, or a new one when nobody has the id (a secret
         * given by an earlier run of this world is taken over). Null when the id is another's.
         */
        claim(id, secret)
        {
            if (owner(id)) return owns(id, secret) ? secret : null;
            const own = typeof secret === 'string' && SECRET.test(secret) ? secret : crypto.randomBytes(24).toString('base64url');
            keep(id, digest(own));
            return own;
        },
    };
}

module.exports = { createPresenceOwners, idOf };
