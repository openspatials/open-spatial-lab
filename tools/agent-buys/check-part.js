'use strict';

/* The bank or the agent of the demo with a planted fault, for check.js: AGENT_BUYS_FAULTS holds exact edits by file. */

const path = require('path');
const { loadMutant } = require('../arch-i1/lib');

const file = process.env.AGENT_BUYS_PART;
const { main } = loadMutant(path.join('tools', 'agent-buys', file), JSON.parse(process.env.AGENT_BUYS_FAULTS || '{}')[file.replace('.js', '')] || []);
main().catch((error) => { console.error(error); process.exit(1); });
