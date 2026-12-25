'use strict';

/*
 * What stands in the room of a place, by the kind of place. These are made-up things in a plain room, not a copy of the
 * real place. Each has a name, a state and one action, as runtime/world-server/src/world-contents.js reads them.
 */

/** A thing with two states: [name, color, action that leaves it] for each. */
const thing = (label, shape, size_m, position, [first, second]) => ({
  object_id: label.toLowerCase().replace(/[^a-z0-9]+/g, '-'), label, shape, size_m, position, state: 'first',
  states: {
    first: { name: first[0], color: first[1], action: { name: first[2], to: 'second' } },
    second: { name: second[0], color: second[1], action: { name: second[2], to: 'first' } },
  },
});
const OFF = ['Off', '#9aa1b0', 'Turn on'];
const on = (color) => ['On', color, 'Turn off'];

const KITS = {
  museum: [
    thing('Desk lamp', 'sphere', 0.5, [-2.2, 1.0, -1.8], [OFF, on('#ffd84a')]),
    thing('Display case', 'box', 1.0, [0, 0.5, -4.2], [['Closed', '#8096c4', 'Open'], ['Open', '#9fd4ff', 'Close']]),
    thing('Audio guide', 'box', 0.5, [2.2, 0.25, -1.8], [['Silent', '#8b98b3', 'Play'], ['Playing', '#38c7a4', 'Stop']]),
  ],
  landmark: [
    thing('Floodlight', 'sphere', 0.6, [-2.2, 0.3, -1.8], [OFF, on('#ffe28a')]),
    thing('Telescope', 'box', 0.7, [0.4, 0.35, -4.2], [['Covered', '#98a2b5', 'Uncover'], ['Ready', '#7fb8ff', 'Cover']]),
    thing('Souvenir stand', 'box', 0.9, [2.2, 0.45, -1.8], [['Shut', '#c4784f', 'Open'], ['Open', '#ff9a5a', 'Shut']]),
  ],
  park: [
    thing('Fountain', 'sphere', 0.9, [0, 0.45, -3.8], [['Still', '#5f97c9', 'Start'], ['Running', '#4fe0ff', 'Stop']]),
    thing('Path light', 'sphere', 0.4, [-2.2, 1.2, -1.8], [OFF, on('#ffe28a')]),
    thing('Flower bed', 'box', 0.8, [2.2, 0.4, -1.8], [['Dry', '#b8a566', 'Water'], ['Watered', '#3fae4a', 'Let it dry']]),
  ],
  stadium: [
    thing('Floodlights', 'sphere', 0.7, [-2.2, 1.4, -1.8], [OFF, on('#f4f8ff')]),
    thing('Scoreboard', 'box', 1.1, [0.2, 0.55, -4.4], [['Blank', '#8390a6', 'Show the score'], ['Showing 0 - 0', '#7ae582', 'Clear']]),
    thing('Turnstile', 'box', 0.6, [2.2, 0.3, -1.8], [['Locked', '#cc5c5c', 'Unlock'], ['Unlocked', '#5fd08a', 'Lock']]),
  ],
  stage: [
    thing('Stage light', 'sphere', 0.6, [-2.2, 1.4, -1.8], [OFF, on('#ffb3e6')]),
    thing('Curtain', 'box', 1.2, [0, 0.6, -4.4], [['Closed', '#b8405f', 'Open'], ['Open', '#ff6b8a', 'Close']]),
    thing('Piano', 'box', 0.9, [2.2, 0.45, -1.8], [['Silent', '#85859c', 'Play'], ['Playing', '#b79cff', 'Stop']]),
  ],
  zoo: [
    thing('Feeding bell', 'sphere', 0.5, [-2.2, 1.0, -1.8], [['Quiet', '#c4ac6a', 'Ring'], ['Ringing', '#ffe07a', 'Silence']]),
    thing('Pond', 'sphere', 1.0, [0.2, 0.1, -3.8], [['Still', '#5f97c9', 'Fill'], ['Full', '#4fc3ff', 'Drain']]),
    thing('Map board', 'box', 0.9, [2.2, 0.45, -1.8], [['Dark', '#8b98b3', 'Light up'], ['Lit', '#8fe388', 'Turn off']]),
  ],
  observatory: [
    thing('Telescope', 'box', 0.9, [0, 0.45, -4.0], [['Covered', '#8b98b3', 'Uncover'], ['Ready', '#7fb8ff', 'Cover']]),
    thing('Dome', 'sphere', 1.1, [-2.2, 0.55, -1.8], [['Closed', '#a1a8b8', 'Open'], ['Open', '#c4d7ff', 'Close']]),
    thing('Star map', 'box', 0.7, [2.2, 0.35, -1.8], [['Dark', '#7d86c0', 'Light up'], ['Lit', '#b79cff', 'Turn off']]),
  ],
};

module.exports = { KITS };
