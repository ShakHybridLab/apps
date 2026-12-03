'use strict';
// La carte hébergée par le thème, fenêtre fermée : Maps on Cluster dit « idle, hidden by the app it is shown in ». Elle doit compter comme
// disponible, sinon le thème n'ouvre jamais sa fenêtre et la carte ne vient jamais (0.24.6, vu sur la voiture le 3 déc. 2026).
const assert = require('assert');
const Waze = require('../shared/waze');

let t = 1000000, changes = 0;
const w = new Waze({ status: '/nonexistent/status.json', now: () => t }, null, () => { changes++; });
w.want(true);
const held = { state: 'idle', reason: 'hidden by the app it is shown in', target: 'panel', raw: '', detail: '', keys: 'state' };
assert.strictEqual(Waze.held(held), true);
assert.strictEqual(Waze.ready(held), true);
assert.strictEqual(Waze.ready({ state: 'showing' }), true);
assert.strictEqual(Waze.ready({ state: 'idle', reason: '' }), false, 'un idle ordinaire (pas de carte du téléphone) ne compte pas');
assert.strictEqual(Waze.ready({ state: 'idle', reason: 'Waiting for the phone\'s map' }), false);
assert.strictEqual(Waze.ready({ state: 'frozen', reason: 'hidden by the app it is shown in' }), false);
assert.strictEqual(Waze.ready(null), false);

w._update(held);
assert.strictEqual(w.up, true, 'carte tenue par son hôte : disponible');
assert.strictEqual(w.info().up, true);
assert.strictEqual(w.info().ok, true);

// un idle ordinaire ensuite : la carte tombe après le délai de tenue
t += 1000; w._update({ state: 'idle', reason: '', keys: 'state' });
t += Waze.DOWN_HOLD_MS + 1000; w._update({ state: 'idle', reason: '', keys: 'state' });
assert.strictEqual(w.up, false);

// pas voulue : jamais disponible
w.want(false); w._update(held);
assert.strictEqual(w.up, false);
console.log('test_map_held OK');
