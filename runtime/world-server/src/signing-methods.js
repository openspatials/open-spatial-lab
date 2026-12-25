'use strict';

/*
 * A world's list of signature methods (its setting `signing_methods`), read when the world starts. The methods
 * themselves, and the rule for choosing one, are in web/signing/methods.mjs.
 *
 * The first name signs this world's own tokens. Every name is accepted from a visitor or a trusted issuer. A world
 * without the setting signs and accepts Ed25519 only and states no list, as before. That is for the Lab's own forms: a
 * Universal Manifest join there may use each method its own specification has (Ed25519 or ES256).
 */

/** The shape of each method's public key in hex. */
const KEY_HEX = Object.freeze({ ES384 : /^04[0-9a-f]{192}$/i, Ed25519 : /^[0-9a-f]{64}$/i });

/** { list, stated }. A wrong setting stops the world from starting. */
function signingMethods(cfg)
{
    const set = cfg ? cfg.signing_methods : undefined;
    if (set === undefined) return { list : Object.freeze([ 'Ed25519' ]), stated : false };
    if (!Array.isArray(set) || !set.length || new Set(set).size !== set.length || !set.every((m) => Object.hasOwn(KEY_HEX, m)))
        throw new Error('the world setting signing_methods must list some of ' + Object.keys(KEY_HEX).join(', ') + ', each once, not ' + JSON.stringify(set));
    return { list : Object.freeze(set.slice()), stated : true };
}

module.exports = { signingMethods, KEY_HEX };
