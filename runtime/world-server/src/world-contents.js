'use strict';

/*
 * What is in a world, for people and agents: one list, read from the world's own scene graph at each request.
 *
 *   GET  {base}wow/contents              { ok, world, revision, objects, portals }
 *   POST {base}wow/contents/{node}/act   { "action": "<the action's name, as the list gave it>" }
 *
 * An object is a node of graph 1 that declares its states: its label is its name, properties.state is the key of
 * its state, and webofworlds_extension.states gives each state's name, its colour, and the one action it offers
 * ({ name, to }, `to` being the state it leads to). A node that declares no states is not listed. Whatever a node
 * does not declare is null: nothing here is worked out from a shape, a colour or an id.
 *
 * An action is a write on its node. A world with permissions on asks for that grant (world-auth-policy.js, needOf),
 * from a person or an agent alike. It can only take an object along a step its scene declares, so it is not a
 * placement write (local-only.js). An action the object no longer offers answers 409 with the object as it is now.
 */

const GRAPH = '1';
const CONTENTS_PATH = '/wow/contents';
const FLAT = Object.freeze({ form : 'flat' });
const ACT_PATH = /^\/wow\/contents\/(\d+)\/act$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const text = (value) => (typeof value === 'string' && value.trim() ? value : null);

/** What is wrong with a list of authored objects, one sentence each. */
function objectProblems(objects)
{
    if (!Array.isArray(objects)) return [ 'objects is not a list' ];
    const problems = [];
    const ids = new Set();
    objects.forEach((obj, index) => {
        const o = obj && typeof obj === 'object' ? obj : {};
        const label = 'object ' + (o.object_id || '#' + (index + 1));
        const states = o.states && typeof o.states === 'object' ? o.states : {};
        if (!text(o.object_id) || ids.has(o.object_id)) problems.push(label + ' needs an object_id of its own');
        ids.add(o.object_id);
        if (!text(o.label)) problems.push(label + ' has no label');
        if (!Array.isArray(o.position) || o.position.length !== 3 || !o.position.every(Number.isFinite)) problems.push(label + ' needs a position of three numbers');
        if (!Object.hasOwn(states, o.state)) problems.push(label + ' starts in a state it does not declare');
        for (const [ key, state ] of Object.entries(states))
        {
            if (!text(state && state.name)) problems.push(label + ' state ' + key + ' has no name');
            if (!HEX.test(state && state.color)) problems.push(label + ' state ' + key + ' needs a color, as #rrggbb');
            if (state && state.action && !(text(state.action.name) && Object.hasOwn(states, state.action.to)))
                problems.push(label + ' state ' + key + ' has an action with no name, or one that leads to no declared state');
        }
    });
    return problems;
}

/** An authored object with the colour of the state it starts in. */
function objectInState(obj)
{
    return obj.states ? Object.assign({}, obj, { color : obj.states[obj.state].color }) : obj;
}

function statesOf(node)
{
    const ext = node && node.webofworlds_extension;
    return ext && ext.states && typeof ext.states === 'object' && !Array.isArray(ext.states) ? ext.states : null;
}

function stateOf(node)
{
    const key = node.properties && node.properties.state;
    const states = statesOf(node);
    return typeof key === 'string' && Object.hasOwn(states, key) ? states[key] : null;
}

function describe(node)
{
    const state = stateOf(node);
    const action = state && state.action && text(state.action.name) && Object.hasOwn(statesOf(node), state.action.to) ? state.action : null;
    return {
        id : node.id,
        node : 'wow/spatial/' + GRAPH + '/node/' + node.id,
        name : text(node.label),
        state : state ? text(state.name) : null,
        action : action ? { name : action.name, method : 'POST', href : 'wow/contents/' + node.id + '/act' } : null,
    };
}

/** The id of the node an action's address names, or null for any other address. */
function actedNode(path)
{
    const match = ACT_PATH.exec(String(path || ''));
    return match ? Number(match[1]) : null;
}

function createWorldContents(runtime, { title, refusesRead })
{
    const readNode = (id) => runtime.getSpatialNode(GRAPH, id, FLAT);
    const graphNodes = () => runtime.listSpatialNodes().filter((entry) => String(entry.graphId) === GRAPH).map((entry) => entry.node);

    /** The drawn object takes the colour of its node's state, whoever wrote the state. */
    function drawState(node)
    {
        const state = statesOf(node) && stateOf(node);
        if (state && HEX.test(state.color) && Array.isArray(node.names)) runtime.colorSceneObject(node.names[0], state.color);
    }
    graphNodes().forEach(drawState);
    const stop = runtime.subscribeEvents((evt) => {
        if (evt && evt.type === 'node_updated' && evt.node) drawState(evt.node);
    });

    function portalOf(id)
    {
        const portal = runtime.getWowPortal(id);
        return { id, name : text(portal && portal.label), destination : (portal && portal.destination) || null };
    }

    function list()
    {
        const portalCount = runtime.getWowWorld().portals.portal_count;
        return {
            ok : true,
            world : { name : title, location_id : runtime.LOCATION_ID },
            revision : runtime.currentRevision().revision,
            objects : graphNodes().filter((node) => statesOf(node) && !refusesRead(Number(GRAPH), node.id)).map(describe),
            portals : Array.from({ length : portalCount }, (_, index) => portalOf(index + 1)),
        };
    }

    /** { status, body } for the action `name` on node `id`. */
    function act(id, name)
    {
        const node = readNode(id);
        if (!node || !statesOf(node)) return { status : 404, body : { ok : false, error : 'object_not_found' } };
        if (refusesRead(Number(GRAPH), node.id)) return { status : 403, body : { ok : false, error : 'node_read_refused' } };
        const object = describe(node);
        if (!object.action || object.action.name !== name)
            return { status : 409, body : { ok : false, error : 'action_not_offered', object } };
        const to = stateOf(node).action.to;
        const written = runtime.updateSpatialNode(GRAPH, node.id, {
            properties : Object.assign({}, node.properties, { state : to }),
            appearanceURI : 'osl-color:' + statesOf(node)[to].color.replace('#', ''),
        }, FLAT);
        if (!written.ok) return { status : written.status, body : { ok : false, error : written.error } };
        return { status : 200, body : { ok : true, object : describe(readNode(node.id)) } };
    }

    return { list, act, stop };
}

module.exports = { createWorldContents, objectProblems, objectInState, actedNode, CONTENTS_PATH };
