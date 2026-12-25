/*
 * What a visitor refuses, what a world asks for in return, and the short record of what they agreed. Browser and Node:
 * the visitor's side (tools/crossing-demo/visitor.mjs) and the world's side (runtime/world-server/src/
 * runtime-agreements.js) use the same code, so both reach the same answer.
 *
 * A world states its terms in a small file:
 *   agreements   the data agreements it accepts, as addresses on the public MyTerms list
 *   needs        [{ practice, why }]                  no entry without it
 *   wants        [{ practice, why, shows, closes }]   when a visitor refuses it, the things in `shows` are left out and
 *                                                     the places in `closes` are closed to that visitor
 *   never        [practice]                           what it promises not to do
 * A visitor has { refuses: [practice], agreements: [address, the preferred one first] }.
 *
 * compare() gives one of three answers: enter, in-part or not-possible. It decides nothing for the person. When the
 * person says yes, draft() writes the record, the visitor signs it, the world works it out again from its own terms and
 * signs the same record. Each side then holds the same record with both signatures.
 *
 * MyTerms is IEEE 7012-2025. Only its agreement addresses are used here, unchanged. The names of the practices, the terms
 * file, the three answers and the record are the Lab's own proposal: MyTerms has no word for them (OSL-WOW-CONTRACT.md,
 * D13, item 12). This is not a conformance claim.
 */

import { VISITOR_METHODS, bytesToBase64Url, canonicalize, canonicalizeToString, signForm, verifyForm } from "./signing/index.mjs";

export const LABEL = "Lab proposal; not a standard";
export const TERMS_TYPE = "osl-world-terms";
export const AGREEMENT_TYPE = "osl-visit-agreement";
/** Each side keeps this many of the last records of one visit. */
export const KEPT = 20;
export const ANSWER = Object.freeze({ ENTER: "enter", PART: "in-part", NO: "not-possible" });

/** What a visitor can refuse. The names are ours; `about` is the nearest term in the W3C group's Data Privacy Vocabulary. */
export const PRACTICES = Object.freeze({
  adverts: Object.freeze({ title: "Adverts", about: "https://w3id.org/dpv#Advertising" }),
  recording: Object.freeze({ title: "Recording", about: "https://w3id.org/dpv#Record" }),
});

/** Agreements on the MyTerms list that this Lab can put in plain words. A world may name others from the list. */
export const AGREEMENTS = Object.freeze({
  "https://customercommons.org/myterm/SD-BY/0.9/": Object.freeze({ code: "SD-BY", says: "Used for this visit only. Not analyzed, tracked, profiled or shared." }),
  "https://customercommons.org/myterm/SD-BY-A/0.9/": Object.freeze({ code: "SD-BY-A", says: "Used for this visit, and by this world to improve itself. Not tracked, profiled or shared." }),
});

const known = (practice) => Object.hasOwn(PRACTICES, practice);
const texts = (list) => Array.isArray(list) && list.every((t) => typeof t === "string" && t.trim());
/** Short, on one line, and without the characters that turn the reading direction around: a visitor reads these words. */
const short = (text, most) => text.length <= most && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(text);
const names = (list) => texts(list) && list.length <= 20 && list.every((t) => short(t, 60));
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Why a value is not a terms file, or null. */
export function termsProblem(terms) {
  if (!isObject(terms) || terms.type !== TERMS_TYPE) return `type must be ${TERMS_TYPE}`;
  if (!texts(terms.agreements) || !terms.agreements.length) return "agreements must name at least one agreement";
  for (const part of ["needs", "wants", "never"]) if (!Array.isArray(terms[part])) return `${part} must be a list`;
  const named = [...terms.needs, ...terms.wants].map((t) => t && t.practice).concat(terms.never);
  const strange = named.find((p) => !known(p));
  if (strange !== undefined) return `${JSON.stringify(strange)} is not a practice this file can name (${Object.keys(PRACTICES).join(", ")})`;
  if (new Set(named).size !== named.length) return "a practice is named twice";
  for (const t of [...terms.needs, ...terms.wants]) if (typeof t.why !== "string" || !t.why.trim() || !short(t.why, 160)) return `${t.practice} needs a reason in why, on one line of at most 160 characters`;
  for (const w of terms.wants) if (!names(w.shows) || !names(w.closes) || !w.closes.length) return `${w.practice} must name what it shows and at least one place it closes, in short names`;
  return null;
}

/** Why the terms that a world served cannot be used by a visitor, or null. `base` is the address they were read from. */
export function servedProblem(terms, base) {
  const problem = termsProblem(terms);
  if (problem) return problem;
  if (terms.world !== base) return "they name another world";
  return typeof terms.key === "string" && terms.key.startsWith("did:key:") ? null : "they carry no key";
}

/** Compare a world's terms with what a visitor refuses. */
export function compare(terms, { refuses = [], agreements = [] } = {}) {
  const refused = Object.keys(PRACTICES).filter((p) => refuses.includes(p));
  const agreement = agreements.find((a) => terms.agreements.includes(a)) || null;
  const blocked = terms.needs.filter((n) => refused.includes(n.practice));
  const unmet = terms.wants.filter((w) => refused.includes(w.practice));
  const stated = [...terms.needs, ...terms.wants].map((t) => t.practice).concat(terms.never);
  const unsaid = refused.filter((p) => !stated.includes(p));
  const no = !agreement || blocked.length > 0;
  return {
    answer: no ? ANSWER.NO : unmet.length || unsaid.length ? ANSWER.PART : ANSWER.ENTER,
    refuses: refused,
    agreement,
    closed: no ? [] : unmet.flatMap((w) => w.closes),
    absent: no ? [] : unmet.flatMap((w) => w.shows),
    unsaid,
    why: [...(agreement ? [] : ["It accepts none of the data agreements offered."]), ...(no ? blocked : unmet).map((t) => t.why), ...unsaid.map((p) => `It does not say what it does about ${PRACTICES[p].title.toLowerCase()}.`)],
  };
}

const listed = (words) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

/**
 * All that a card needs to show one world's answer: `says` in one or two short sentences, `go` for the button (null when
 * there is no way in), and what goes behind a question mark. The flat page uses it; a card in a 3D view can too.
 */
export function cardOf(world, terms, visitor) {
  const c = compare(terms, visitor);
  const closed = c.closed.length ? `${listed(c.closed)} ${c.closed.length > 1 ? "are" : "is"} closed.` : c.why[0];
  return {
    world,
    answer: c.answer,
    says: c.answer === ANSWER.ENTER ? "Come in." : c.answer === ANSWER.PART ? `Come in, to part of it. ${closed}` : `Not possible. ${c.why[0]}`,
    go: c.answer === ANSWER.NO ? null : c.answer === ANSWER.PART ? "Enter in part" : "Enter",
    refuses: c.refuses,
    closed: c.closed,
    left_out: c.absent,
    why: c.why,
    agreement: c.agreement && { address: c.agreement, ...(AGREEMENTS[c.agreement] || {}) },
  };
}

/** sha-256 of a value's canonical JSON (RFC 8785). */
export async function digestOf(value) {
  return "sha-256:" + bytesToBase64Url(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", canonicalize(value))));
}
export const sameValue = (a, b) => canonicalizeToString(a) === canonicalizeToString(b);

/** The record of what a visitor and a world agree. `terms` is what the world served, with its address and key. */
export async function draft(terms, visitor, { visitor: did, replaces = null, at = new Date().toISOString() }) {
  const { answer, refuses, agreement, closed, absent, unsaid } = compare(terms, visitor);
  return { type: AGREEMENT_TYPE, label: LABEL, state: "agreed", world: terms.world, visitor: did, terms: await digestOf(terms), agreement, refuses, answer, closed, left_out: absent, unsaid, replaces, at };
}
/** The record that ends an agreement. */
export async function ending(record, { at = new Date().toISOString() } = {}) {
  return { type: AGREEMENT_TYPE, label: LABEL, state: "ended", world: record.world, visitor: record.visitor, terms: record.terms, replaces: await digestOf(record), at };
}

/** The signature under a record, in the shape the Lab's other signed forms have (web/signing/methods.mjs). */
export const signRecord = async (record, key) => (await signForm(record, key)).signature;
/** Whether `did` signed a record, with a method in `accepted`. */
export async function signedBy(record, signature, did, accepted = VISITOR_METHODS) {
  try { return (await verifyForm({ ...record, signature }, did, accepted)).ok; } catch { return false; }
}
/** Whether one kept record carries both signatures: the visitor's own, and that of the world the visitor read the terms from. */
export async function isAgreed(kept, terms) {
  return isObject(kept) && isObject(kept.record) && await signedBy(kept.record, kept.visitor_signature, kept.record.visitor) && await signedBy(kept.record, kept.world_signature, terms.key);
}

/**
 * Where a world breaks its word, as short sentences; none when it keeps it. `things` are the nodes the world shows this
 * visitor, `theirs` the record the world says it keeps. It finds only what the world shows: a world that hides what it does
 * is not found out this way.
 */
export function brokenWords(kept, terms, { things, theirs }) {
  const { record } = kept;
  const shown = [];
  const walk = (nodes) => { for (const n of nodes) if (n && typeof n === "object") { shown.push(n); walk(n.children || []); } };
  walk(things);
  const labels = new Set(shown.map((n) => n.label));
  const out = [];
  for (const label of record.left_out) if (labels.has(label)) out.push(`It shows the ${label}, which was refused.`);
  for (const n of shown) if (n.properties && record.refuses.includes(n.properties.practice) && !record.left_out.includes(n.label)) out.push(`It shows ${PRACTICES[n.properties.practice].title.toLowerCase()} under another name: ${n.label}.`);
  for (const label of record.closed) if (labels.has(label)) out.push(`The ${label} is not closed, as agreed.`);
  for (const label of terms.wants.flatMap((w) => w.closes)) if (!record.closed.includes(label) && !labels.has(label)) out.push(`The ${label} is closed, but it was agreed to be open.`);
  if (!sameValue(theirs, kept)) out.push("It keeps another record than the one both signed.");
  return out;
}
