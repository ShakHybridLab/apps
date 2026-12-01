'use strict';
// node tools/test_transitions.js : les transitions (le propriétaire, 26 nov. 2026 : « quand Waze s'affiche ou que j'appuie sur BC, que ça ne se
// déplace pas sec : une animation très propre, très fluide, dans tous les thèmes » ; « le démarrage du thème est sec »).
// Ce qui change s'efface, le thème est refait, le nouveau apparaît ; la fenêtre de la carte s'ouvre depuis son milieu ; le cadran de Circuit glisse.
// Jamais un fond plein écran ne s'efface pendant un changement : le compteur de BMW se verrait dessous.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trans-'));
fs.mkdirSync(path.join(tmp, 'shared'));
fs.readdirSync(path.join(root, 'shared')).filter((f) => f.endsWith('.js')).forEach((f) => fs.copyFileSync(path.join(root, 'shared', f), path.join(tmp, 'shared', f)));
fs.symlinkSync(path.join(root, 'kit', 'runtime'), path.join(tmp, 'shared', 'kit'));
const H = require(path.join(tmp, 'shared', 'hud.js'));
let bad = 0;
const check = (name, fn) => { try { fn(); } catch (e) { bad++; console.log('FAIL ' + name + ': ' + (e && e.stack || e)); } };
const mk = () => {
    const h = Object.create(H.prototype);
    h.alpha = new Map(); h.fades = new Map(); h.glides = new Map(); h.fadeless = new Set(); h.geoAnim = null; h.size = [1920, 720];
    h._scale = () => 1; h._offset = () => ({ x: 0, y: 0 }); h._stripSy = () => 1;
    h.log = { info() {}, warn() {} };
    return h;
};
const client = () => { const c = { sets: [], set(ref, o) { c.sets.push([ref, o.opacity]); }, has() { return true; } }; return c; };

check('un fondu va d\'une opacité à l\'autre en douceur, et s\'arrête juste à la cible', () => {
    const h = mk(), c = client();
    h._fadeTo('0:5', c, 5, 0, 100, 0);
    const t0 = h.fades.get('0:5').t0;
    h._fadeStep(t0 + 50);
    const mid = h.alpha.get('0:5');
    assert(mid > 0.2 && mid < 0.8, 'à mi-chemin : ' + mid);
    h._fadeStep(t0 + 100);
    assert.strictEqual(h.alpha.get('0:5'), 0); assert(!h.fades.size, 'terminé');
    assert(c.sets.every(([r, o]) => r === 5 && o >= 0 && o <= 1));
});
check('un fondu qui attend (delay) garde son opacité de départ jusque-là', () => {
    const h = mk(), c = client();
    h.alpha.set('1:2', 0);
    h._fadeTo('1:2', c, 2, 1, 100, 300);
    h._fadeStep(Date.now() + 100);
    assert.strictEqual(h.alpha.get('1:2'), 0);
});
check('une couche refusée ou retirée en cours de fondu : le fondu s\'arrête sans rien envoyer', () => {
    const h = mk(), c = client();
    c.has = () => false;
    h._fadeTo('0:9', c, 9, 0, 100, 0);
    h._fadeStep(Date.now() + 50);
    assert(!h.fades.size && !c.sets.length);
});
check('nouvelles couches : à 0 au premier affichage (toutes, fond compris : il apparaît sur le compteur de BMW) ; pendant un changement, seulement les petites', () => {
    const h = mk();
    h.showFade = true; assert.strictEqual(h._newAlpha(true), 0); assert.strictEqual(h._newAlpha(false), 0);
    h.showFade = false; h.fadeNew = true; assert.strictEqual(h._newAlpha(true), undefined, 'un fond ne disparaît jamais pendant un changement'); assert.strictEqual(h._newAlpha(false), 0);
    h.fadeNew = false; assert.strictEqual(h._newAlpha(false), undefined, 'hors transition : opaque');
});
check('_rebuildSoft : n\'efface que les couches qui suivent ce changement, jamais un fond ; refait le thème après FADE_OUT_MS', (done) => {
    const h = mk(), c = client();
    let rebuilt = 0;
    h.started = true; h.client = { ready: true }; h.activeName = 'circuit'; h._layoutName = () => 'circuit';
    h.ctx = { settings: { item: () => null, get: () => undefined } };
    h._rebuild = () => { rebuilt++; };
    h._guard = (w, fn) => fn();
    h.live = new Map([
        ['0:1', { c, ref: 1, full: true, dyn: '' }],                     // le fond
        ['0:2', { c, ref: 2, full: false, dyn: '!mapUp !mapUp' }],        // les textes sans carte
        ['0:3', { c, ref: 3, full: false, dyn: 'viewSel=gauges' }],       // une vue
        ['0:4', { c, ref: 4, full: true, dyn: 'mapUp' }],                 // un grand fond qui suit la carte : jamais effacé
    ]);
    h._rebuildSoft('map');
    assert.deepStrictEqual(Array.from(h.fades.keys()), ['0:2']);
    assert.strictEqual(rebuilt, 0, 'pas encore : les textes s\'effacent d\'abord');
    h._rebuildSoft('map');
    assert.strictEqual(h.fades.size, 1, 'un seul en route');
    clearTimeout(h.softT); h.softT = null;
});
check('_rebuildSoft : un autre thème, rien à l\'écran, ou pas encore démarré : reconstruction directe', () => {
    const h = mk(); let rebuilt = 0;
    h._rebuild = () => { rebuilt++; };
    h.started = true; h.client = { ready: true }; h.activeName = 'm'; h._layoutName = () => 'sport'; h.live = new Map([['0:1', {}]]);
    h.ctx = { settings: { item: () => null } };
    h._rebuildSoft('map'); assert.strictEqual(rebuilt, 1);
    h._layoutName = () => 'm'; h.live = new Map(); h._rebuildSoft('map'); assert.strictEqual(rebuilt, 2);
});
check('la fenêtre de la carte s\'ouvre depuis son milieu, se referme dans son milieu ; sans animation : celle du thème tel qu\'il est construit', () => {
    const h = mk();
    h._mapStalled = () => false;
    const w = { x: 0, y: 0, hole: [580, 80, 720, 520], holeWhen: 'mapUp', holeInset: 0 };
    h.mapShown = true;
    assert.deepStrictEqual(h._hole(w), [580, 80, 720, 520]);
    h.geoAnim = { t0: Date.now(), dur: 400, open: true };
    assert.deepStrictEqual(h._hole(w), [0, 0, 0, 0], 'fermée au départ');
    h.geoAnim.t0 = Date.now() - 50;
    const a = h._hole(w);
    assert(a[2] > 0 && a[2] < 120 && Math.abs(a[0] + a[2] / 2 - 940) < 1 && Math.abs(a[1] + a[3] / 2 - 340) < 1, 'petite, au milieu : ' + a);
    h.geoAnim.t0 = Date.now() - 200;
    const b = h._hole(w);
    assert(b[2] > 200 && b[2] < 720, 'à mi-chemin : ' + b);
    h.geoAnim = { t0: Date.now() - 1000, dur: 400, open: true };
    assert.deepStrictEqual(h._hole(w), [580, 80, 720, 520]); assert.strictEqual(h.geoAnim, null);
    h.mapShown = false; h.geoAnim = { t0: Date.now(), dur: 250, open: false };
    assert(h._hole(w)[2] > 600, 'la fermeture part de la fenêtre entière');
    h.geoAnim = null; assert.deepStrictEqual(h._hole(w), [0, 0, 0, 0]);
});
check('le cadran de Circuit glisse du milieu à droite (et revient), à la taille de la photo puis 0,82', () => {
    const h = mk();
    const base = { center: [962, 365], alt: { when: 'mapUp', set: { center: [1630, 396], dscale: 0.82, mapMode: 1, box: [300, 284] } } };
    const w = Object.assign({}, base, base.alt.set, { altOf: base });
    assert.deepStrictEqual(h._circuitGeo(w, Date.now()), [1630, 396, 0.82, 1, 300, 284]);
    h.geoAnim = { t0: Date.now() - 200, dur: 400, open: true };
    const g = h._circuitGeo(w, Date.now());
    assert(g[0] > 1100 && g[0] < 1500 && g[2] < 1 && g[2] > 0.82 && g[3] > 0.2 && g[3] < 0.8, 'à mi-chemin : ' + g);
    assert.strictEqual(h._circuitGeo({ center: [1, 1] }, Date.now()), null, 'un fond sans deux faces');
});
check('le démarrage : le balayage de l\'aiguille part plus tôt, le thème apparaît en fondu', () => {
    const src = fs.readFileSync(path.join(root, 'shared', 'hud.js'), 'utf8');
    const m = src.match(/const SWEEP_WAIT_MS = (\d+);/);
    // (26 Nov 2026, soir : trop rapide pour le propriétaire ; le balayage part une fois le fondu d'apparition fini, et dure 2,8 s)
    const sh = src.match(/const SHOW_MS = (\d+) \* TRANS_SLOW;/), sw = src.match(/const SWEEP_MS = (\d+);/);
    assert(m && sh && Number(m[1]) >= Number(sh[1]) && Number(m[1]) <= Number(sh[1]) + 200, 'attente du balayage : ' + (m && m[1]));
    assert(sw && Number(sw[1]) >= 2400, 'durée du balayage : ' + (sw && sw[1]));
    assert(/this\.showFade = name !== 'off' && \(!wasName \|\| wasName === 'off'\) && this\.started === true;/.test(src));
});
check('tous les thèmes : avec la carte, les textes glissent de leur ancienne place à la nouvelle (le propriétaire, 26 nov. 2026 : « que ça le fasse sur tous les thèmes »)', () => {
    const want = { sport: 30, mblade: 60, navi: 45, evo: 3, circuit: 55 };
    for (const t of Object.keys(want)) {
        const L = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'hud', 'layouts', t + '.json'), 'utf8'));
        const h = mk(); h.layoutById = new Map(L.widgets.map((w) => [w.id, w]));
        const n = L.widgets.filter((w) => /(^|&)mapUp(&|$)/.test(w.toggle || '') && h._glideOf([w])).length;
        assert(n >= want[t], t + ' : ' + n + ' textes qui glissent');
    }
    // la vitesse de Circuit : de sa place au milieu à gauche (x plus petit), dans le bon sens
    const L = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'hud', 'layouts', 'circuit.json'), 'utf8'));
    const h = mk(); h.layoutById = new Map(L.widgets.map((w) => [w.id, w]));
    const by = h.layoutById, d = h._glideOf([by.get('mspeed')]), back = h._glideOf([by.get('speed')]);
    assert(d && back && d[0] === -back[0] && d[1] === -back[1], 'aller et retour : ' + d + ' / ' + back);
    assert.strictEqual(h._glideOf([by.get('mspeed'), { id: 'fixe', type: 'text', x: 0, y: 0, w: 10, h: 10 }]), null, 'une feuille avec un texte qui ne bouge pas reste en place');
});
check('un texte qui glisse reste sur l\'écran tout du long, et suit l\'ouverture de la fenêtre', () => {
    const h = mk();
    assert.deepStrictEqual(h._glideFit([-500, 0], { x: 1700, y: 100, w: 200, h: 40 }), [-20, 0], 'retenu au bord droit');
    assert.strictEqual(h._glideFit([3, 2], { x: 10, y: 10, w: 10, h: 10 }), null, 'un pas de rien : pas de glissement');
    const sets = [], c = { set(ref, o) { sets.push(o); }, has() { return true; } };
    h.glides = new Map();
    const t0 = Date.now();
    h._glide('0:1', c, 1, 500, 50, 100, 50, t0, 800);
    h._glideStep(t0);
    assert.strictEqual(sets[0].x, 500, 'au départ : à son ancienne place');
    h._glideStep(t0 + 400);
    assert(sets[1].x < 500 && sets[1].x > 100, 'à mi-chemin : ' + sets[1].x);
    h._glideStep(t0 + 800);
    assert.strictEqual(sets[sets.length - 1].x, 100); assert(!h.glides.size, 'arrivé');
});
check('un texte qui glisse suit la place du thème (bande du bas de BMW laissée libre : tout est resserré en hauteur)', () => {
    const h = mk(), sets = [], c = { set(ref, o) { sets.push(o); }, has() { return true; } };
    h.glides = new Map(); h._offset = () => ({ x: 0, y: 0 }); h._stripSy = () => 0.5;
    const t0 = Date.now();
    h._glide('0:1', c, 1, 500, 100, 100, 100, t0, 800);
    h._glideStep(t0 + 800);
    assert.deepStrictEqual(sets[sets.length - 1], { x: 100, y: 50 });
    h._avoid = { x: 1406, y: 342, w: 191, h: 77 };
    assert.strictEqual(h._glideFit([-600, 0], { x: 1000, y: 300, w: 100, h: 100 }), null, 'pas à travers la case du rapport de BMW');
    assert.deepStrictEqual(h._glideFit([-600, 0], { x: 1000, y: 500, w: 100, h: 100 }), [-600, 0], 'en dessous : il glisse');
    h._avoid = null;
    h._scale = () => 1.2;
    assert.strictEqual(h._glideFit([300, 0], { x: 100, y: 100, w: 50, h: 50 }), null, 'thème agrandi : un fondu, pas de glissement');
});
check('une ouverture retournée en route repart d\'où la fenêtre en est, sans saut', () => {
    const h = mk(), t0 = Date.now();
    h.geoAnim = { t0, dur: 800, open: true, from: 0, to: 1 };
    const half = h._mapK(t0 + 400);
    assert(half > 0.4 && half < 0.6, 'à mi-chemin : ' + half);
    h.geoAnim = { t0: t0 + 400, dur: 300, open: false, from: h.mapKNow, to: 0 };
    assert.strictEqual(h._mapK(t0 + 400), half, 'la fermeture part de la même ouverture');
    assert(h._mapK(t0 + 550) < half);
    assert.strictEqual(h._mapK(t0 + 700), 0); assert.strictEqual(h.geoAnim, null);
    assert.strictEqual(h._mapK(t0 + 800), null, 'rien en cours : le thème dit');
});
check('une couche partie en glissant puis gardée (la carte revenue avant la reconstruction) revient à sa place', () => {
    const h = mk(), sets = [], c = { set(ref, o) { sets.push(o); }, has() { return true; } };
    const t0 = Date.now();
    h._glide('0:7', c, 7, 300, 100, 100, 100, t0, 100); h.glides.get('0:7').out = true;
    h._glideStep(t0 + 200);
    assert(h.glides.has('0:7'), 'partie : encore sur la liste');
    assert.deepStrictEqual(sets[sets.length - 1], { x: 100, y: 100 });
    const g = h.glides.get('0:7');
    h._glide('0:7', c, 7, g.cx, g.cy, 300, 100, t0 + 200, 100);        // ce que fait _rebuild pour une couche gardée
    h._glideStep(t0 + 400);
    assert.deepStrictEqual(sets[sets.length - 1], { x: 300, y: 100 }); assert(!h.glides.size);
});
console.log(bad ? bad + ' échec(s)' : 'transitions : tout passe');
process.exit(bad ? 1 : 0);
