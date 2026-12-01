'use strict';
// node tools/test_modern_service.js : ce que le moteur fait d'un cluster-render récent (0.24.6, lu dans sa source, github.com/robertnisipeanu/
// idrive-apps) : 64 couches par appli depuis sa 0.4.2 (8 avant), l'opacité ne fond que les images (un effet a son propre facteur u_fade), le
// premier envoi d'une feuille est sa boîte entière (feuilles serrées), une vue et l'ancienne se croisent, la carte est placée par le service
// (« hosting from layers »). Tout cela seulement quand le service dit qu'il le prend ; sinon le chemin d'avant.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-'));
fs.mkdirSync(path.join(tmp, 'shared'));
fs.readdirSync(path.join(root, 'shared')).filter((f) => f.endsWith('.js')).forEach((f) => fs.copyFileSync(path.join(root, 'shared', f), path.join(tmp, 'shared', f)));
fs.symlinkSync(path.join(root, 'kit', 'runtime'), path.join(tmp, 'shared', 'kit'));
const H = require(path.join(tmp, 'shared', 'hud.js')), shaders = require(path.join(tmp, 'shared', 'shaders.js'));
const { ClusterRender } = require(path.join(tmp, 'shared', 'cluster_render_client.js'));
let bad = 0;
const check = (name, fn) => { try { fn(); } catch (e) { bad++; console.log('FAIL ' + name + ': ' + (e && e.stack || e)); } };
const src = fs.readFileSync(path.join(root, 'shared', 'hud.js'), 'utf8');

check('chaque shader a son facteur de fondu (u_fade), sauf le fond de M Blade (à la limite de taille) ; un seul main', () => {
    let n = 0;
    Object.keys(shaders).forEach((k) => {
        if (typeof shaders[k] !== 'string') return;
        n++;
        assert.strictEqual((shaders[k].match(/void\s+main\s*\(\s*\)/g) || []).length, 1, k + ' : un main');
        if (k === 'mblade') { assert(!shaders.fades(k), 'le fond de M Blade reste tel quel'); return; }
        assert(shaders.fades(k) && /void main_\(\)/.test(shaders[k]) && /gl_FragColor\.a \*= u_fade;/.test(shaders[k]), k);
        assert(/u_fade/.test(shaders.accented(k, 'red')), k + ' en rouge');
    });
    assert(n >= 30);
});
check('un fondu passe par u_fade pour un effet et par opacity pour une image ; un effet sans facteur ne reçoit rien', () => {
    const h = Object.create(H.prototype); h.fadeless = new Set(['0:3']);
    const sent = [], c = { kindOf: (ref) => (ref === 1 ? 'image' : 'effect'), set: (r, o) => sent.push(['set', r, o.opacity]), uniform: (r, n, v) => sent.push(['uni', r, n, v[0]]) };
    h._alphaSend('0:1', c, 1, 0.5); h._alphaSend('0:2', c, 2, 0.5); h._alphaSend('0:3', c, 3, 0.5);
    assert.deepStrictEqual(sent, [['set', 1, 0.5], ['uni', 2, 'u_fade', 0.5]]);
    assert(/c\.uniform\(ref, 'u_fade', \[a0 === 0 \? 0 : 1\]\)/.test(src), 'le facteur est posé à la création');
});
check('service récent seulement s\'il le dit (others_fps), sur le cluster ; sinon 8 couches par connexion comme avant', () => {
    const mk = (target, flag) => { const h = Object.create(H.prototype); h.target = target; h.client = { othersFps: flag }; return h; };
    assert.strictEqual(mk('panel', true)._modern(), true); assert.strictEqual(mk('panel', true)._budget(), 48);
    assert.strictEqual(mk('panel', false)._modern(), false); assert.strictEqual(mk('panel', undefined)._budget(), 8);
    assert.strictEqual(mk('hud', true)._modern(), false, 'le HUD garde ses feuilles');
    assert.strictEqual(mk('hud', true)._dozens(), true, 'mais ses alertes se croisent aussi');
});
check('feuilles serrées : moins de la moitié des pixels envoyés dans chaque thème, 48 couches au plus ; l\'ancien service garde ses feuilles', () => {
    for (const n of ['sport', 'm', 'mblade', 'navi', 'evo', 'circuit']) {
        const L = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'hud', 'layouts', n + '.json'), 'utf8'));
        const ws = L.widgets.filter((w) => !w.toggle || /^!mapUp(&viewSel=none)?$|^viewSel=none$/.test(w.toggle));
        const plan = (modern) => { const h = Object.create(H.prototype); h.target = 'panel'; h.client = { othersFps: modern }; h._avoid = null; h.mapLayout = false; return h._plan(ws, 345600, Infinity); };
        const area = (p) => p.filter((e) => e.kind === 'sheet').reduce((a, s) => a + s.w * s.h, 0);
        const old = plan(false), tight = plan(true);
        assert(area(tight) <= area(old) * 0.65, n + ' : ' + area(tight) + ' px contre ' + area(old));
        assert(tight.length <= 48 && tight.length > old.length, n + ' : ' + tight.length + ' couches');
        // les mêmes textes, chacun une fois, et jamais deux textes qui se recouvrent dans le mauvais ordre
        const ids = (p) => p.reduce((a, e) => a.concat(e.kind === 'sheet' ? e.members.map((m) => m.id) : [e.w.id]), []).sort().join();
        assert.strictEqual(ids(tight), ids(old), n);
        tight.filter((e) => e.kind === 'sheet').forEach((s) => s.members.forEach((m) => assert(m.x >= s.x && m.y >= s.y && m.x + m.w <= s.x + s.w && m.y + m.h <= s.y + s.h, n + ' ' + m.id + ' dans sa feuille')));
    }
});
check('croisement : sur un service récent une vue ou une alerte est refaite tout de suite, l\'ancien s\'efface par-dessus puis est retiré', () => {
    const h = Object.create(H.prototype);
    Object.assign(h, { started: true, client: { ready: true, othersFps: true }, target: 'panel', activeName: 'sport', softT: null, alpha: new Map(), fades: new Map(), glides: new Map(), fadeless: new Set(), live: new Map([['0:1', {}]]) });
    h._layoutName = () => 'sport';
    let made = 0, crossed = null; h._rebuild = (now) => { made++; crossed = h.crossing === true && h.fadeNew === true && now === true; };
    h._rebuildSoft('view');
    assert(made === 1 && crossed === true && h.crossing === false && h.fadeNew === false && !h.softT, 'refait à l\'appui, sans attendre');
    made = 0; h.mapShown = false; h.setting = () => false; h._rebuildSoft('map');
    assert.strictEqual(made, 1, 'la carte garde son déroulé (rien à effacer ici : tout de suite)');
    // ce qui s'en va pendant un croisement : fondu puis retrait ; un fond plein écran ou une couche déjà invisible : tout de suite
    const dropped = [], c = { drop: (r) => dropped.push(r), has: () => true, kindOf: () => 'image', set() {} };
    h.oldLayers = new Map([['0:5', { c, ref: 5, full: false }], ['0:6', { c, ref: 6, full: true }], ['0:7', { c, ref: 7, full: false }]]);
    h.alpha.set('0:7', 0); h.crossing = true; h._dropOld(); h.crossing = false;
    assert.deepStrictEqual(dropped.sort(), [6, 7]); assert(h.fades.get('0:5').drop === true);
    h._fadeStep(Date.now() + 5000);
    assert.deepStrictEqual(dropped.sort(), [5, 6, 7]); assert(!h.fades.size && !h.alpha.has('0:5'));
    // un autre thème arrive : ce qui s'effaçait encore part tout de suite
    h.oldLayers = new Map([['0:8', { c, ref: 8, full: false }]]); h.crossing = true; h._dropOld(); h.crossing = false;
    h._dropDying(); assert(dropped.indexOf(8) >= 0 && !h.fades.size);
});
check('la carte hébergée : la partie du milieu à la forme de la fenêtre ; dans la case du cluster, pixel pour pixel ; jamais hors de l\'image', () => {
    assert.deepStrictEqual(H.hostRect({ x: 80, y: 167, w: 561, h: 422 }, true), { x: 80, y: 167, w: 561, h: 422, src_x: 225, src_y: 0, src_w: 638, src_h: 480 });
    assert.deepStrictEqual(H.hostRect({ x: 600, y: 140, w: 720, h: 440 }, false), { x: 600, y: 140, w: 720, h: 440, src_x: 184, src_y: 20, src_w: 720, src_h: 440 });
    assert.strictEqual(H.hostRect({ x: 0, y: 0, w: 50, h: 50 }, true), null);
    for (const n of ['sport', 'm', 'mblade', 'navi', 'evo', 'circuit']) {
        const L = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'hud', 'layouts', n + '.json'), 'utf8'));
        const b = L.widgets.find((w) => w.holeWhen === 'mapUp' && Array.isArray(w.hole));
        const r = H.hostRect({ x: b.hole[0], y: b.hole[1], w: b.hole[2], h: b.hole[3] }, b.mapPlace === true);
        assert(r && r.src_x >= 0 && r.src_y >= 0 && r.src_x + r.src_w <= 1088 && r.src_y + r.src_h <= 480 && r.src_w >= 64 && r.src_h >= 32, n + ' ' + JSON.stringify(r));
        assert(Math.abs(r.src_w / r.src_h - r.w / r.h) < 0.02, n + ' : même forme');
    }
});
check('le client : host seulement vers un service qui le prend, une fois par changement, renvoyé après une reconnexion, oublié s\'il est refusé', () => {
    const c = new ClusterRender({ app: 't', path: '/nonexistent' }), out = [];
    c._send = (m) => out.push(m);
    const h = { target: 'map', x: 80, y: 167, w: 561, h: 422, src_x: 225, src_y: 0, src_w: 638, src_h: 480, shown: false, hide: true };
    assert.strictEqual(c.host('panel', h), false); assert.strictEqual(out.length, 0, 'un service qui ne le dit pas : rien envoyé');
    c._event({ ev: 'hello', backend: 'id7', targets: 'map:1088x480,panel:1920x720', host_layers: 1, host_hide: 1, others_fps: 1 });
    assert(out.length === 1 && out[0].op === 'host' && out[0].into === 'panel' && out[0].shown === 0 && out[0].hide === 1, 'envoyé au hello');
    assert.deepStrictEqual(c.mapSize, [1088, 480]); assert(c.othersFps && c.hostLayers && c.hostHide);
    c.host('panel', h); assert.strictEqual(out.length, 1, 'le même : pas renvoyé');
    c.host('panel', Object.assign({}, h, { shown: true, hide: false })); assert(out.length === 2 && out[1].shown === 1 && out[1].hide === undefined);
    c._event({ ev: 'error', op: 'host', into: 'panel', target: 'map', reason: 'x' }); assert.strictEqual(c.hosts.size, 0);
    c.host('panel', h); c.unhost('panel', 'map'); assert.strictEqual(out[out.length - 1].op, 'unhost'); c.unhost('panel', 'map'); assert.strictEqual(out.length, 4);
    const got = []; c.on('hosting', (t, into, st, why) => got.push([t, into, st, why])); c._event({ ev: 'hosting', target: 'map', into: 'panel', state: 'live', reason: '' });
    assert.deepStrictEqual(got, [['map', 'panel', 'live', '']]);
});
check('le réglage mapHost existe dans ShakTheme (coché), pas dans ShakHUD', () => {
    const a = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'app.json'), 'utf8')).settings.find((s) => s.key === 'mapHost');
    assert(a && a.default === true && a.type === 'bool');
    assert(!JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shakhud', 'app.json'), 'utf8')).settings.some((s) => s.key === 'mapHost'));
});
console.log(bad ? bad + ' échec(s)' : 'service récent : tout passe');
process.exit(bad ? 1 : 0);
