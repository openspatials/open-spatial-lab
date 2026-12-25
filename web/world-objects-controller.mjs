/*
 * The objects half of the "What is here" panel: the world's own list (GET {base}wow/contents, the address an agent
 * reads), one button per object. Its accessible name is the object's name, its state and its action; pressing it does
 * the action. Up, Down, Home and End step through the objects, as Tab does. Every word comes from the list.
 */

import { bearerFor } from "./wow-inclusion.mjs";

const REFRESH_MS = 2000;
const CONTENTS = "wow/contents";
const STEPS = { ArrowDown: 1, ArrowUp: -1 };
const LIST_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "]);

/** Reads a world's list and does its actions. `token` is as in bearerFor: the visitor's token for a world that asks for one. */
export function createWorldContentsClient({ fetch: fetchImpl, token = null }) {
  async function ask(base, path, init = {}) {
    const url = new URL(path, base).href;
    const response = await fetchImpl(url, { cache: "no-store", ...init, headers: { Accept: "application/json", ...init.headers, ...bearerFor(token, url) } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  return {
    read: (base) => ask(base, CONTENTS),
    act: (base, action) => ask(base, action.href, { method: action.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: action.name }) }),
  };
}

export function objectWords(object) {
  return {
    name: object.name || "Unnamed object",
    state: object.state || "No state given",
    action: object.action ? object.action.name : "No action",
  };
}

export function createWorldObjectsController({ lookup, documentTarget, getBase, client, isPlayer, onActed = () => {}, logger = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const rows = new Map();
  let base = null;
  let timer = null;
  let isOpen = false;
  let sequence = 0;
  let focusFirst = false;
  let shown = [];

  const list = () => lookup("world-objects-list");
  const buttons = () => [...rows.values()].map((row) => row.button);

  function announce(message) {
    const status = lookup("world-objects-status");
    if (status && status.textContent !== message) status.textContent = message;
  }

  function createRow(id) {
    const item = documentTarget.createElement("li");
    const button = documentTarget.createElement("button");
    const parts = Object.fromEntries(["name", "state", "action"].map((part) => {
      const element = documentTarget.createElement(part === "name" ? "strong" : "span");
      element.className = `world-object-${part}`;
      return [part, element];
    }));
    button.type = "button";
    button.className = "world-object";
    button.dataset.objectId = String(id);
    button.append(parts.name, parts.state, parts.action);
    button.addEventListener("click", () => { void act(id); });
    item.append(button);
    return { item, button, parts, object: null };
  }

  function draw(objects) {
    const container = list();
    const keep = new Set(objects.map((object) => object.id));
    for (const [id, row] of rows) if (!keep.has(id)) { row.item.remove(); rows.delete(id); }
    for (const object of objects) {
      if (!rows.has(object.id)) rows.set(object.id, createRow(object.id));
      const row = rows.get(object.id);
      const words = objectWords(object);
      row.object = object;
      for (const part of Object.keys(row.parts)) if (row.parts[part].textContent !== words[part]) row.parts[part].textContent = words[part];
      row.button.setAttribute("aria-label", `${words.name}. ${words.state}. ${words.action}.`);
      row.button.setAttribute("aria-disabled", String(!object.action));
      if (!row.item.parentNode) container.append(row.item);
    }
    shown = objects;
    lookup("world-objects").hidden = objects.length === 0;
    if (focusFirst && objects.length) {
      focusFirst = false;
      rows.get(objects[0].id).button.focus();
    }
  }

  async function refresh() {
    const asked = ++sequence;
    try {
      const { status, body } = await client.read(base);
      if (asked !== sequence || !isOpen) return;
      if (status === 200 && body) draw(body.objects);
      else announce(status === 401 || status === 403 ? "This world does not let you read what is in it." : "This world gives no list of what is in it.");
    } catch (error) {
      if (asked === sequence && isOpen) announce("This world did not answer.");
      logger(`world objects: ${error.message}`);
    }
  }

  function schedule() {
    clearTimer(timer);
    timer = isOpen ? setTimer(() => { void refresh().then(schedule); }, REFRESH_MS) : null;
  }

  async function act(id) {
    const row = rows.get(id);
    if (!row) return;
    const { object } = row;
    const name = objectWords(object).name;
    if (!object.action) { announce(`${name} has no action.`); return; }
    const at = base;
    try {
      const { status, body } = await client.act(at, object.action);
      if (at !== base) return;
      if (body && body.object) {
        sequence += 1;
        draw(shown.map((entry) => (entry.id === id ? body.object : entry)));
      }
      const state = body && body.object ? objectWords(body.object).state : null;
      if (status === 200) announce(`${name}: ${state}.`);
      else if (status === 401 || status === 403) announce(`This world does not let you do that. ${name} is unchanged.`);
      else if (state) announce(`${name} had already changed: ${state}.`);
      else announce(`${name} is unchanged.`);
      if (status === 200) onActed(body.object);
    } catch (error) {
      announce(`This world did not answer. ${name} is unchanged.`);
      logger(`world objects: ${error.message}`);
    }
  }

  function onKeydown(event) {
    const all = buttons();
    const at = all.indexOf(event.target);
    if (at === -1) return;
    const to = event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : event.key in STEPS ? at + STEPS[event.key] : null;
    if (to !== null) {
      event.preventDefault();
      all[(to + all.length) % all.length].focus();
    }
  }

  /** Space is also the avatar's jump, which cancels a button's press: on an object, the list's keys stay in the list. */
  function keepKey(event) {
    if (LIST_KEYS.has(event.key)) event.stopPropagation();
  }

  function clear() {
    sequence += 1;
    for (const row of rows.values()) row.item.remove();
    rows.clear();
    shown = [];
    lookup("world-objects").hidden = true;
    announce("");
  }

  /** The panel opened or closed. `takeFocus`: it has nothing else to put the focus on. */
  function setOpen(open, { takeFocus = false } = {}) {
    isOpen = open && isPlayer;
    focusFirst = isOpen && takeFocus;
    if (isOpen) {
      base = getBase();
      void refresh();
    } else clear();
    schedule();
  }

  /** The visitor may have crossed into another world. */
  function update() {
    if (!isOpen || getBase() === base) return;
    clear();
    base = getBase();
    void refresh();
  }

  function mount() {
    list().addEventListener("keydown", onKeydown);
    for (const type of ["keydown", "keyup"]) list().addEventListener(type, keepKey);
  }

  function dispose() {
    setOpen(false);
    list().removeEventListener("keydown", onKeydown);
    for (const type of ["keydown", "keyup"]) list().removeEventListener(type, keepKey);
  }

  return { mount, dispose, setOpen, update, snapshot: () => shown.map((object) => ({ ...object })) };
}
