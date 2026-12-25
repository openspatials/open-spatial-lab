'use strict';

/*
 * What a world keeps about visitors who come back, and whom it has banned. A Lab proposal: neither the Web of Worlds
 * drafts nor the Universal Manifest name a lasting visit, a one-time visit or a ban.
 *
 * It recognizes a key, not a person. A visitor who deletes the key, or uses another browser, is new to it.
 *
 * No ID is ever kept. An ID is turned into a mark: HMAC-SHA-256 under a secret only this world has. The same ID gives the
 * same mark here and another mark at every other world, so a stolen list cannot be matched with another world's.
 *
 *   known visitors   mark, first and last day seen, and on how many days; dropped after LIVES.known_days without a visit
 *   visits           the visit's name in this world's log, when it began, and the mark when the visitor chose to be known
 *                    (null for a one-time visit); dropped after LIVES.visit_days. A moderator bans by the visit's name.
 *   bans             mark, reason, who decided, and an end date, at most LIVES.ban_days away; a new ban of the same mark
 *                    replaces the old one
 *
 * One address cannot use the lists up: it can add LIVES.new_each_day known visitors and begin LIVES.lasting_each_day
 * lasting visits in a day. Many addresses together can. When the list of known visitors is full, whoever was away for
 * AWAY_DAYS and came on the fewest days makes room. A visitor who finds no room is told so (`began` returns false).
 * A visit's record is what a moderator bans by, so a visitor's own later visits never push it out: one ID can begin
 * LIVES.same_each_day lasting visits in a day (`mayBegin`). When there are too many visits, one-time ones go first, because
 * nobody can ban by those once they are over, and then the oldest. Addresses are counted in memory only.
 *
 * With `dir`, the lists are in {dir}/visitors.json and the secret in {dir}/secret, both readable by this user only. Give
 * each world its own folder: a shared secret would give two worlds the same marks. Without `dir`, all of it ends with the
 * process. When one of the two files is missing or cannot be read, the world does not start, because a world that lost its
 * bans must not open. A new folder gets both files at once.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const LIVES = Object.freeze({ known_days : 90, visit_days : 30, ban_days : 365, new_each_day : 200, lasting_each_day : 1000, same_each_day : 50 });
const AWAY_DAYS = 7;
/** At most this many of each. */
const MOST = Object.freeze({ known : 20000, visits : 50000, bans : 20000 });

function createKnownVisitors({ dir = null, now = Date.now, most = MOST } = {})
{
    const file = dir && path.join(dir, 'visitors.json');
    const secret = dir ? keptSecret(dir) : crypto.randomBytes(32);
    const known = new Map();
    let visits = [];
    let bans = [];
    let nextBan = 1;
    let changed = false;
    let today = { day : '', added : new Map(), lasting : new Map() };

    if (file && fs.existsSync(file))
    {
        const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const { mark, first, last, days } of kept.known) known.set(mark, { first, last, days });
        visits = kept.visits;
        bans = kept.bans;
        nextBan = kept.next_ban;
    }

    const day = (at) => new Date(at).toISOString().slice(0, 10);
    const markOf = (id) => crypto.createHmac('sha256', secret).update(String(id)).digest('base64url');
    const isKnown = (seen) => Boolean(seen) && Date.parse(seen.last) + LIVES.known_days * DAY_MS >= now();
    const holds = (ban) => Date.parse(ban.until) > now();
    const shown = ({ mark, ...ban }) => ban;

    /** The first day this world saw `mark`, or null when it does not know it. */
    function knownSince(mark)
    {
        const seen = known.get(mark);
        return isKnown(seen) ? seen.first : null;
    }

    /** How often this address did `what` today. */
    function countOf(what, caller)
    {
        if (today.day !== day(now())) today = { day : day(now()), added : new Map(), lasting : new Map() };
        return today[what].get(caller) || 0;
    }
    const count = (what, caller) => { if (caller !== null) today[what].set(caller, countOf(what, caller) + 1); };

    /** Whether the list takes one more, asked for from this address. */
    function hasRoom(caller)
    {
        if (countOf('added', caller) >= LIVES.new_each_day) return false;
        if (known.size >= most.known)
        {
            const [ away ] = [ ...known ].filter(([ , seen ]) => Date.parse(seen.last) + AWAY_DAYS * DAY_MS < now()).sort(([ , a ], [ , b ]) => a.days - b.days || a.last.localeCompare(b.last));
            if (!away) return false;
            known.delete(away[0]);
        }
        count('added', caller);
        return true;
    }

    /** Whether one more lasting visit may begin today, for this ID and from this address. */
    function mayBegin(mark, caller = null)
    {
        return countOf('lasting', caller) < LIVES.lasting_each_day && visits.filter((v) => v.mark === mark && v.at.slice(0, 10) === day(now())).length < LIVES.same_each_day;
    }

    /** A visit begins. `mark` is null for a one-time visit. Returns whether this world will know the visitor again: not when its list is full. */
    function began(visit, mark, caller = null)
    {
        visits.push({ visit, at : new Date(now()).toISOString(), mark });
        if (mark) count('lasting', caller);
        if (visits.length > most.visits) visits.splice(Math.max(0, visits.findIndex((v) => v.mark === null)), 1);
        const seen = mark && known.get(mark);
        if (isKnown(seen)) { if (seen.last !== day(now())) seen.days += 1; seen.last = day(now()); }
        else if (mark && (seen || hasRoom(caller))) known.set(mark, { first : day(now()), last : day(now()), days : 1 });
        changed = true;
        return Boolean(mark) && isKnown(known.get(mark));
    }

    /** Drop `mark` from the known visitors. Its bans, and the records of its visits, stay until they end. */
    function forget(mark)
    {
        const had = known.delete(mark);
        if (had) save();
        return had;
    }

    function ban({ mark, reason, by, days })
    {
        if (!(days > 0)) throw new Error('a ban says how many days it lasts');
        const until = new Date(now() + Math.min(days, LIVES.ban_days) * DAY_MS).toISOString();
        bans = bans.filter((b) => b.mark !== mark && holds(b));
        if (bans.length >= most.bans) throw new Error('this world holds no more bans');
        const made = { number : nextBan++, mark, reason, by, from : new Date(now()).toISOString(), until };
        bans.push(made);
        save();
        return shown(made);
    }

    /** The ban that holds for `mark` now, or null. */
    function banOf(mark)
    {
        const found = bans.find((b) => b.mark === mark && holds(b));
        return found ? shown(found) : null;
    }

    function lift(number)
    {
        const before = bans.length;
        bans = bans.filter((b) => b.number !== number);
        if (bans.length < before) save();
        return bans.length < before;
    }

    /** Drop what has ended, and write what changed. */
    function sweep()
    {
        for (const [mark, seen] of known) if (!isKnown(seen)) { known.delete(mark); changed = true; }
        const oldest = now() - LIVES.visit_days * DAY_MS;
        const [allVisits, allBans] = [visits.length, bans.length];
        visits = visits.filter((v) => Date.parse(v.at) >= oldest);
        bans = bans.filter(holds);
        if (changed || visits.length < allVisits || bans.length < allBans) save();
    }

    const kept = () => ({ known : [...known].map(([mark, seen]) => ({ mark, ...seen })), visits, bans, next_ban : nextBan });

    function save()
    {
        changed = false;
        if (!file) return;
        fs.writeFileSync(file + '.new', JSON.stringify(kept()), { mode : 0o600 });
        fs.renameSync(file + '.new', file);
    }

    if (file && !fs.existsSync(file)) save();

    return {
        markOf, knownSince, mayBegin, began, forget, ban, banOf, lift, sweep, save, kept,
        /** The mark of a visit this world still has a record of: null for a one-time visit, undefined for none. */
        markOfVisit : (visit) => (visits.find((v) => v.visit === visit) || {}).mark,
        /** What a moderator sees: no mark, only whether the visitor can be banned after the visit. */
        visits : () => visits.map(({ mark, ...visit }) => ({ ...visit, lasting : mark !== null })),
        bans : () => bans.filter(holds).map(shown),
    };
}

function keptSecret(dir)
{
    fs.mkdirSync(dir, { recursive : true, mode : 0o700 });
    const file = path.join(dir, 'secret');
    if (!fs.existsSync(file) && fs.existsSync(path.join(dir, 'visitors.json'))) throw new Error(file + ' is missing, so the bans in visitors.json cannot work: put it back, or remove visitors.json to start with no bans');
    if (fs.existsSync(file) && !fs.existsSync(path.join(dir, 'visitors.json'))) throw new Error(path.join(dir, 'visitors.json') + ' is missing, and the bans with it: put it back, or remove ' + file + ' to start with no bans');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { mode : 0o600, flag : 'wx' });
    const secret = fs.readFileSync(file);
    if (secret.length !== 32) throw new Error(file + ' is not this world\'s secret: it must hold 32 bytes');
    return secret;
}

module.exports = { createKnownVisitors, LIVES };
