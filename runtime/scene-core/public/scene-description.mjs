// The application's name for the Web of Worlds graph reading (import/wow/graph.mjs), re-exported, and the application's
// renderer-free projection of the canonical world and the authored graph (describeScene).
import { normalizeGraph, parseOslLight } from "./import/wow/graph.mjs";
export { flattenCanonicalNode, flattenEmbeddedChildren, hasEmbeddedChildren, normalizeGraph, parseOslLight } from "./import/wow/graph.mjs";

/** Renderer-free projection of the existing canonical world and authored graph. */
export const CANONICAL_LIGHTS = Object.freeze([
  Object.freeze({ kind: "ambient", color: 0xffffff, intensity: 0.75, name: "canonical-world-ambient" }),
  Object.freeze({ kind: "directional", color: 0xffffff, intensity: 0.9, position: [4, 8, 6], name: "canonical-world-key" }),
]);
export const AUTHORED_STAGE_LIGHTS = Object.freeze([
  Object.freeze({ kind: "ambient", color: 0xffffff, intensity: 0.6 }),
  Object.freeze({ kind: "directional", color: 0xffffff, intensity: 0.85, position: [5, 9, 6] }),
  Object.freeze({ kind: "directional", color: 0x88aaff, intensity: 0.4, position: [-6, 5, -7] }),
]);

export function describeScene({ world = null, graph = null, avatar = null, phase = null } = {}) {
  const { nodes: normalized } = normalizeGraph(graph);
  const nodes = [...normalized.entries()].map(([id, node]) => ({ ...node, id }));
  const authoredLights = nodes.some(node => /^osl-light:/i.test(String(node?.spatialAssetURI || "")));
  return {
    world, graph, avatar, phase, rooms: world?.rooms || [], objects: world?.objects || [],
    destinations: world?.portals || (world?.portal ? [world.portal] : []),
    nodes: nodes.map(node => ({ id: node.id, label: String(node.label ?? node.id), light: parseOslLight(node.spatialAssetURI) })),
    lighting: {
      source: graph ? authoredLights ? "authored-nodes" : "authored-stage" : "canonical-world",
      lights: graph ? authoredLights ? [] : AUTHORED_STAGE_LIGHTS : CANONICAL_LIGHTS,
      environment: null,
    },
  };
}
