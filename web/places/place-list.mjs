/*
 * The place list: what the directory concludes from what each host says. Pure: no network and no clock of its own.
 *
 * A host answers {host}/places.json with a record for each place. A record is one of
 *   { ...place, world, enter }              the host runs a world for the place; `enter` is where a visitor starts
 *   { ...place, withdrawn: { on, why } }    the host closed it
 *   { ...place, moved: { on, to } }         the host says that another host now runs it
 *
 * The directory believes a host only about itself. The place ID and its position are checked against public place data;
 * "it moved there" counts only when the other host lists the place too, and this directory saw the place at the first host
 * before. The name, town and position on the page come from the public place data. A host's own words appear only where
 * the page says whose words they are.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOLERANCE_METRES = 50;
const MOST_PLACES = 100;
const LONGEST_TEXT = 200;
/** Entries of one host that do not hold and are shown all the same. More would only fill the list. */
const MOST_UNCONFIRMED = 5;
/** What a place can be, best first: the place takes the best state of its claims. */
export const STATES = Object.freeze(["open", "offline", "moved", "withdrawn", "unconfirmed"]);

const isText = (value) => typeof value === "string" && value.trim() !== "" && value.length <= LONGEST_TEXT;

/** A host's words on one line, short, without the characters that turn the reading direction around. */
const plain = (value, most) => (isText(value) ? value.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, most) || null : null);
const originOf = (value) => { const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null; return url && /^https?:$/.test(url.protocol) ? `${url.origin}/` : null; };

function metresBetween(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

export const placeIdOf = (record) => {
  const places = record?.anchor?.places;
  return Array.isArray(places) ? places.find((p) => p?.scheme === "gers" && p?.role === "subject") : undefined;
};

/** `value` as an address on the host's own origin, or null. */
function onHost(value, hostUrl) {
  if (typeof value !== "string" || !URL.canParse(value, hostUrl)) return null;
  const url = new URL(value, hostUrl);
  return url.origin === new URL(hostUrl).origin ? url.href : null;
}

/** Why a record cannot be trusted, as a sentence, or null when it holds. */
export function recordFault(record, known, hostUrl) {
  if (!isText(record?.name)) return "It has no name.";
  const { id, seen } = placeIdOf(record) ?? {};
  if (typeof id !== "string" || !UUID.test(id)) return "Its place ID is not valid.";
  if (!Object.hasOwn(known.places, id)) return "Its place ID is not in our public place data.";
  const real = known.places[id];
  if (seen !== known.release) return "Its place ID is from another release of the place data.";
  const position = record.anchor.geoPose?.position;
  if (![position?.lat, position?.lon, position?.h].every(Number.isFinite)) return "It has no position.";
  if (record.name !== real.name || metresBetween(position, real) > TOLERANCE_METRES) return `Its place ID belongs to ${real.name}.`;
  if (record.licence?.data !== known.licence) return "It does not name the licence of the place data.";
  if (record.withdrawn || record.moved) return null;
  if (!onHost(record.world, hostUrl) || !onHost(record.enter, hostUrl)) return "Its world is not on its own host.";
  return null;
}

/** The claim that one record makes. */
function claimOf(record, host, known) {
  const fault = recordFault(record, known, host.url);
  const claim = { host: host.name, host_url: host.url, last_seen: host.last_seen };
  if (fault) return { ...claim, state: "unconfirmed", why: fault };
  if (record.withdrawn) return { ...claim, state: "withdrawn", on: plain(record.withdrawn.on, 40), why: plain(record.withdrawn.why, 160), record };
  if (record.moved) return { ...claim, state: "moved", on: plain(record.moved.on, 40), to: originOf(record.moved.to), record };
  const world = onHost(record.world, host.url);
  return { ...claim, state: "open", world, contents: new URL("wow/contents", world).href, asks: new URL("wow/world", world).href, enter: onHost(record.enter, host.url), record };
}

/** A place as the public place data has it. */
const knownPlace = (id, known) => { const { name, city, overtureName, lat, lon, h } = known.places[id]; return { id, name, city, map_name: overtureName, position: { lat, lon, h } }; };

/** The entries of one host's answer: [{ key, place, claim }]. Entries of one key are one place. */
export function readHost(answer, host, known) {
  if (!Array.isArray(answer?.places)) throw new Error("the answer has no list of places");
  const seen = new Set();
  let doubtful = 0;
  return answer.places.slice(0, MOST_PLACES).map((record, index) => {
    const id = placeIdOf(record)?.id;
    let claim = claimOf(record, host, known);
    if (claim.state !== "unconfirmed" && seen.has(id)) claim = { host: host.name, host_url: host.url, last_seen: host.last_seen, state: "unconfirmed", why: "This host lists the same place twice." };
    seen.add(id);
    const sure = claim.state !== "unconfirmed";
    return {
      // A record that does not hold never joins the place that it names.
      key: sure ? id : `${host.url}#${index + 1}`,
      place: sure ? knownPlace(id, known) : { id: plain(id, 60), name: plain(record?.name, 60) ?? "Unnamed", city: null, map_name: null, position: null },
      claim,
    };
  }).filter(({ claim }) => claim.state !== "unconfirmed" || ++doubtful <= MOST_UNCONFIRMED);
}

/** The entries of places that a host lists, but whose record did not arrive as the host signed it. */
export const changedEntries = (ids, host, known) => [...new Set(ids)].filter((id) => Object.hasOwn(known.places, id)).map((id) => ({
  key: id, place: knownPlace(id, known),
  claim: { host: host.name, host_url: host.url, last_seen: host.last_seen, state: "unconfirmed", why: "Its record was changed on the way: it is not as the host signed it." },
}));

/** Mark what this directory saw at the host before: only then can the host close the place or move it. */
export function recall(before, entries) {
  const ran = new Set(before.filter(({ claim }) => claim.ran || claim.state === "open" || claim.state === "offline").map(({ key }) => key));
  return entries.map((entry) => (ran.has(entry.key) ? { ...entry, claim: { ...entry.claim, ran: true } } : entry));
}

/** The entries of a host whose whole answer does not hold: what was open is not confirmed now, with the reason. */
export const asDoubtful = (entries, why) => entries.map((entry) => (entry.claim.state === "open"
  ? { ...entry, claim: { host: entry.claim.host, host_url: entry.claim.host_url, last_seen: entry.claim.last_seen, state: "unconfirmed", why } } : entry));

/** The entries to go on showing for a host that does not answer: what it last said, as offline. */
export const asOffline = (entries) => entries.map((entry) => (entry.claim.state === "open"
  ? { ...entry, claim: { host: entry.claim.host, host_url: entry.claim.host_url, last_seen: entry.claim.last_seen, state: "offline" } } : entry));

/** Places a host listed before and does not list now. */
export function dropped(before, after, on) {
  const kept = new Set(after.map(({ key }) => key));
  return before.filter(({ key, claim }) => !kept.has(key) && (claim.ran || claim.state !== "unconfirmed")).map((entry) => (entry.claim.unlisted ? entry : {
    ...entry,
    claim: { host: entry.claim.host, host_url: entry.claim.host_url, last_seen: entry.claim.last_seen, state: "withdrawn", ran: true, unlisted: true, on, why: "The host no longer lists it." },
  }));
}

/** The whole list from all hosts' entries. `hosts` are the hosts this directory reads. */
export function placeList(entries, hosts) {
  const places = new Map();
  for (const { key, place, claim } of entries) {
    if (!places.has(key)) places.set(key, { ...place, claims: [] });
    places.get(key).claims.push(claim);
  }
  for (const place of places.values()) {
    // A host that never ran the place here has nothing to close or move. Its word stands only where nobody else speaks.
    const heard = place.claims.filter((c) => c.ran || (c.state !== "moved" && c.state !== "withdrawn"));
    if (heard.length) place.claims = heard;
    const { claims } = place;
    for (const claim of claims.filter((c) => c.state === "moved")) {
      const target = hosts.find(({ url }) => URL.canParse(claim.to ?? "") && new URL(url).origin === new URL(claim.to).origin);
      claim.to_host = target ? target.name : null;
      claim.confirmed = Boolean(claim.ran && target && claims.some((c) => c.host_url === target.url && (c.state === "open" || c.state === "offline")));
    }
    claims.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || a.host.localeCompare(b.host, "en"));
  }
  return [...places].map(([key, place]) => ({
    key,
    ...place,
    state: place.claims[0].state,
    claimed_by: place.claims.filter((c) => c.state === "open" || c.state === "offline").map((c) => c.host),
    claims: place.claims,
  })).sort((a, b) => (a.state === "unconfirmed" && !a.position) - (b.state === "unconfirmed" && !b.position) || a.name.localeCompare(b.name, "en") || a.claims[0].host.localeCompare(b.claims[0].host, "en"));
}
