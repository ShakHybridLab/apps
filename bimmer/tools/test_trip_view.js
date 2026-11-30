'use strict';
// node tools/test_trip_view.js : la vue « Trajet » (viewSel=conso, 0.24.5) : l'ordinateur de bord de BMW depuis le dernier plein, lu sur la voiture
// du propriétaire avec ShakConso et comparé à l'écran de BMW à la même minute (29 nov. 2026 : 197 = 19,7 km/h, 37 = 3,7 l/100 km,
// 47 h 56 min, 897 km, 191 = 19,1 kWh/100 km).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trip-'));
fs.mkdirSync(path.join(tmp, 'shared'));
fs.readdirSync(path.join(root, 'shared')).filter((f) => f.endsWith('.js')).forEach((f) => fs.copyFileSync(path.join(root, 'shared', f), path.join(tmp, 'shared', f)));
fs.symlinkSync(path.join(root, 'kit', 'runtime'), path.join(tmp, 'shared', 'kit'));
const H = require(path.join(tmp, 'shared', 'hud.js'));
let bad = 0;
const check = (name, fn) => { try { fn(); } catch (e) { bad++; console.log('FAIL ' + name + ': ' + (e && e.stack || e)); } };
const src = fs.readFileSync(path.join(root, 'shared', 'hud.js'), 'utf8');
// les trois lecteurs, tels qu'écrits dans hud.js, appliqués aux valeurs de la photo
const reader = (field) => { const k = src.indexOf('                ' + field + ': (v) => {'); const e = src.indexOf('\n                },', k); return new Function('isNum', 'return function (v) {' + src.slice(src.indexOf('{', k) + 1, e) + '}')((v) => typeof v === 'number' && isFinite(v)); };
check('les valeurs de la photo du 29 nov. donnent celles de l\'écran de BMW', () => {
    const h = { bc: { cons: null, speed: null, elec: null, km: null, min: null } };
    reader('statusBordcomputerAverage').call(h, { speedAverage1BC1: 197, consumptionAverage1BC1: 37, speedAverage2BC2: 197, consumptionAverage2BC2: 37 });
    reader('statusBordcomputerTravelData').call(h, { rideDurationHours: 47, rideDurationMinutes: 56, wayPassed: 897 });
    reader('statusConsumptionAverageElectricVehicle').call(h, { consumptionAverageElectricVehicleBC1: 191, consumptionAverageElectricVehicleBC2: 191 });
    assert.deepStrictEqual(h.bc, { cons: 3.7, speed: 19.7, elec: 19.1, km: 897, min: 47 * 60 + 56 });
    reader('statusBordcomputerAverage').call(h, { speedAverage1BC1: 65535, consumptionAverage1BC1: 65535 });
    reader('statusBordcomputerTravelData').call(h, null);
    assert.deepStrictEqual([h.bc.cons, h.bc.speed, h.bc.km, h.bc.min], [null, null, null, null], 'une valeur « aucune » ou un message vide : rien');
});
check('les textes : une décimale comme BMW, la durée en « 47 h 56 », des miles avec les unités US', () => {
    const h = Object.create(H.prototype);
    h.bc = { cons: 3.7, speed: 19.7, elec: 19.1, km: 897, min: 2876 }; h.car = { data: () => ({}) };
    let units = 'metric'; h.setting = (k) => (k === 'units' ? units : null);
    const t = (s) => h._resolve('{{' + s + '}}');
    assert.deepStrictEqual(['bcCons', 'bcElec', 'bcSpeed', 'bcSpeed0', 'bcKm', 'bcTime'].map(t), ['3.7', '19.1', '19.7', '20', '897', '47 h 56']);
    h.bc.min = 45; assert.strictEqual(t('bcTime'), '45 min');
    h.bc.min = 60 * 3 + 5; assert.strictEqual(t('bcTime'), '3 h 05');
    units = 'us'; assert.deepStrictEqual(['bcSpeed', 'bcKm', 'bcCons'].map(t), ['12.2', '557', '3.7']);
    h.bc = { cons: null, speed: null, elec: null, km: null, min: null };
    assert.deepStrictEqual(['bcCons', 'bcKm', 'bcTime'].map(t), ['--', '--', '--']);
    assert.strictEqual(h._raw('bcCons'), null);
});
check('la vue existe dans les six thèmes, après Électrique sur la touche BC ; les signaux sont déclarés et acceptés par la voiture', () => {
    for (const n of ['sport', 'm', 'mblade', 'navi', 'evo', 'circuit']) {
        const L = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'hud', 'layouts', n + '.json'), 'utf8'));
        const v = H.viewsOf(L.widgets);
        assert(v.indexOf('conso') === v.length - 1 && v.indexOf('electric') >= 0, n + ' : ' + v);
        const txt = L.widgets.filter((w) => /viewSel=conso/.test(w.toggle || '') && w.type === 'text').map((w) => w.text).join(' ');
        ['bcCons', 'bcElec', 'bcSpeed', 'bcKm'].forEach((k) => assert(txt.indexOf('{{' + k) >= 0, n + ' : ' + k));
    }
    const app = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shaktheme', 'app.json'), 'utf8')), ok = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'car_accepted_signals.json'), 'utf8')).signals;
    const K = 'de.bmw.infotainment.KombiIF';
    ['statusBordcomputerAverage', 'statusBordcomputerTravelData', 'statusConsumptionAverageElectricVehicle'].forEach((f) => { assert.strictEqual(app.signals[K][f], 's'); assert.strictEqual(ok[K][f], 's'); });
    assert(app.settings.find((s) => s.key === 'viewSel').options.some((o) => o[0] === 'conso' && o[1] === 'Trajet'));
    const hudApp = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'shakhud', 'app.json'), 'utf8'));
    assert(!hudApp.signals[K].statusBordcomputerAverage, 'ShakHUD ne les demande pas');
    assert(/\['statusBordcomputerAverage', 'statusBordcomputerTravelData', 'statusConsumptionAverageElectricVehicle'\]\.forEach\(\(f\) => \{ if \(!\(decl\[KOMBI\] && decl\[KOMBI\]\[f\]\)\) delete extra\[KOMBI\]\[f\]; \}\);/.test(src), 'une appli qui ne les déclare pas ne les demande pas');
});
console.log(bad ? bad + ' échec(s)' : 'vue trajet : tout passe');
process.exit(bad ? 1 : 0);
