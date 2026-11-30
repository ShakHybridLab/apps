'use strict';
// node tools/test_map_fps.js : « le compteur saute » (le propriétaire, 29 nov. 2026). D'après cluster-render (README, « Upload budget ») le lien
// vers le cluster est commun à toutes les applis et trop d'envois font lâcher les scènes par le cluster. Le fond du thème demande donc que les
// vidéos des autres applis (la carte du téléphone) soient écrites au plus N fois par seconde (others_fps), et les chiffres de la vitesse ne
// sont plus redessinés 25 fois par seconde.
const assert = require('assert'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
let bad = 0;
const check = (name, fn) => { try { fn(); } catch (e) { bad++; console.log('FAIL ' + name + ': ' + (e && e.stack || e)); } };
const hud = fs.readFileSync(path.join(root, 'shared', 'hud.js'), 'utf8'), cli = fs.readFileSync(path.join(root, 'shared', 'cluster_render_client.js'), 'utf8');
check('le client envoie others_fps avec la couche et par set, et retient si le service le connaît', () => {
    assert(/const SET_KEYS = \[[^\]]*'others_fps'\]/.test(cli));
    assert(/this\.othersFps = ev\.others_fps === 1;/.test(cli));
});
check('seulement sur le cluster, pour un service qui le connaît, d\'après le réglage ; 15 au moins', () => {
    const k = hud.indexOf('    _othersFps(c) {'), fn = new Function('MAP_FPS', 'return {' + hud.slice(k, hud.indexOf('\n    }\n', k) + 6) + '}')({ 15: 15, 20: 20, 30: 30 });
    const mk = (target, val, has) => ({ target, ctx: { settings: { item: () => has } }, setting: () => val, _othersFps: fn._othersFps });
    assert.strictEqual(mk('panel', '15', true)._othersFps({ othersFps: true }), 15);
    assert.strictEqual(mk('panel', '20', true)._othersFps({ othersFps: true }), 20);
    assert.strictEqual(mk('panel', 'off', true)._othersFps({ othersFps: true }), 0);
    assert.strictEqual(mk('panel', '15', true)._othersFps({ othersFps: false }), 0, 'un service plus ancien : rien demandé');
    assert.strictEqual(mk('hud', '15', true)._othersFps({ othersFps: true }), 0, 'le HUD ne demande rien');
    assert.strictEqual(mk('panel', '15', false)._othersFps({ othersFps: true }), 0, 'une appli sans le réglage');
    assert(/const hold = BACKDROP_TYPES\[w\.type\] && !w\.follow \? this\._othersFps\(c\) : null;/.test(hud), 'le fond principal, pas ses morceaux');
});
check('le réglage : 15 par défaut, dans ShakTheme seulement', () => {
    const a = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'app.json'), 'utf8')).settings.find((s) => s.key === 'mapFps');
    assert(a && a.default === '15' && a.options.map((o) => o[0]).join() === '15,20,30,off');
    assert(!JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shakhud', 'app.json'), 'utf8')).settings.some((s) => s.key === 'mapFps'));
});
check('les chiffres de la vitesse : 10 fois par seconde au plus', () => {
    const m = hud.match(/const SPEED_TEXT_MS = (\d+);/);
    assert(m && Number(m[1]) >= 100 && Number(m[1]) <= 150, m && m[1]);
});
console.log(bad ? bad + ' échec(s)' : 'carte limitée : tout passe');
process.exit(bad ? 1 : 0);
