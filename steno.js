/*
 * TH TurnScore Pro - steno-herkenning (suggesties)
 *
 * Op vloer (FX) en rek (HB) zoekt de app na een korte schrijfpauze uit welke penstreken bij
 * elkaar horen (één symbool) en zet daaronder een voorstel voor waarde en groep, bijv. "B3".
 * De score wordt NIET automatisch ingevuld: het is alleen een suggestie.
 *
 * - Met de pen schrijf je gewoon door; met je vinger (of muis) tik je op een voorstel.
 * - In het menu bevestig of verbeter je het voorstel, of kies je "geen element".
 * - Elke bevestiging wordt een eigen voorbeeld; de herkenning leert zo jouw handschrift.
 *   Eigen voorbeelden staan alleen op dit apparaat (en in de backup).
 *
 * Herkenning: libs/steno-recognizer.js ($P-puntenwolk) met eigen voorbeelden en de
 * FIG-symbolen (steno/vloer.json, steno/rek.json) als terugval.
 */
(function () {
    'use strict';

    const DATA_URL = { FX: 'steno/vloer.json', HB: 'steno/rek.json' };
    const STORE_KEY = '__steno_voorbeelden__';
    const FIG_WEIGHT = 2;          // FIG-symbolen tellen minder zwaar dan je eigen voorbeelden
    const PAUSE_MS = 650;          // zo lang niet schrijven = symbool klaar
    const MAX_PER_LABEL = 40;      // per toestel en waarde maximaal zoveel eigen voorbeelden (nieuwste blijven)
    const MAX_GEEN = 200;
    const MAX_H = 30;
    const OPTS = { prefilter: 60 };   // bij veel voorbeelden eerst grof vergelijken (veel sneller, even goed)
    const GROUPS = ['I', 'II', 'III', 'IV'];
    const VALUES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'TA', 'TB'];

    const R = () => window.StenoRecognizer;
    let enabled = true;
    try { enabled = localStorage.getItem('ts_steno') !== 'off'; } catch (e) { /* standaard aan */ }

    const fig = {};                // toestel -> { info: Map(el -> element), tpl } of een Promise tijdens laden
    let examples = [];             // eigen voorbeelden: { app, lab, s: [[x,y,x,y,...], ...], ts, key }
    let examplesLoaded = null;
    const exTpl = {};              // toestel -> voorbereide eigen sjablonen (cache)
    let hTpl = null;               // losse 'h'-streken (aanloop/rondat), om weg te laten
    let saveExamplesTimer = null;

    let marks = [];                // markeringen op de huidige pagina
    let generation = 0;            // verhoogd bij paginawissel: lopende herkenning stopt dan
    let timer = null;
    let busy = false, again = false;
    let layer = null, menu = null, menuMark = null;
    const hiddenCache = new WeakMap();

    // ---------- labels ----------
    function labOf(value, group) {
        const gi = GROUPS.indexOf(group);
        return value + (gi >= 0 ? String(gi + 1) : '');
    }
    function parseLab(lab) {
        const m = /^(TA|TB|[A-J])([1-5])?$/.exec(lab || '');
        return m ? { value: m[1], group: m[2] ? GROUPS[Number(m[2]) - 1] : null } : null;
    }
    function displayLab(lab) {
        const p = parseLab(lab);
        if (!p) return lab;
        const v = p.value === 'TA' ? 'tA' : p.value === 'TB' ? 'tB' : p.value;
        return v + (p.group ? String(GROUPS.indexOf(p.group) + 1) : '');
    }

    // ---------- geometrie ----------
    function bboxPts(pts) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        pts.forEach(p => { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; });
        return [x0, y0, x1, y1];
    }
    const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
    function boxDist(a, b) {
        const dx = Math.max(0, Math.max(a[0], b[0]) - Math.min(a[2], b[2]));
        const dy = Math.max(0, Math.max(a[1], b[1]) - Math.min(a[3], b[3]));
        return Math.hypot(dx, dy);
    }
    function overlapFrac(a, b) {
        const ix = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), iy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
        if (ix <= 0 || iy <= 0) return 0;
        const area = r => Math.max(1, r[2] - r[0]) * Math.max(1, r[3] - r[1]);
        return ix * iy / Math.min(area(a), area(b));
    }
    function touches(pa, pb) {
        for (let i = 0; i < pa.length; i += 2) for (let j = 0; j < pb.length; j += 2) {
            if (Math.abs(pa[i].x - pb[j].x) <= 2.5 && Math.abs(pa[i].y - pb[j].y) <= 2.5) return true;
        }
        return false;
    }
    const size = b => Math.max(b[2] - b[0], b[3] - b[1]);

    // ---------- data ----------
    function currentApp() {
        const el = document.getElementById('apparatus-select');
        return el ? el.value : null;
    }
    function ensureFig(app) {
        if (!DATA_URL[app]) return Promise.resolve(null);
        if (fig[app] && !(fig[app] instanceof Promise)) return Promise.resolve(fig[app]);
        if (!fig[app]) {
            fig[app] = fetch(DATA_URL[app]).then(r => r.json()).then(d => {
                fig[app] = { info: new Map(d.elements.map(e => [e.id, e])), tpl: R().prepareTemplates(d.symbols) };
                return fig[app];
            }).catch(err => { fig[app] = null; throw err; });
        }
        return fig[app];
    }
    function loadExamples() {
        if (!examplesLoaded) {
            examplesLoaded = (typeof loadFromDB === 'function' ? loadFromDB(STORE_KEY) : Promise.resolve(null))
                .then(d => { examples = d && Array.isArray(d.examples) ? d.examples.filter(validExample) : []; invalidateTemplates(); updateStatus(); })
                .catch(() => { examples = []; });
        }
        return examplesLoaded;
    }
    function validExample(x) {
        return x && typeof x.app === 'string' && typeof x.lab === 'string' && Array.isArray(x.s) && x.s.length > 0 && x.s.every(s => Array.isArray(s) && s.length >= 2);
    }
    let tplVersion = 0;
    function invalidateTemplates() { tplVersion++; Object.keys(exTpl).forEach(k => delete exTpl[k]); hTpl = null; }
    const toPts = flat => { const out = []; for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: flat[i], y: flat[i + 1] }); return out; };
    const prepOne = x => R().prepareTemplates([{ id: 'eigen', el: x.lab, mine: true, key: x.key, strokes: x.s.map(toPts) }])[0];
    function templatesFor(app) {
        if (!exTpl[app]) exTpl[app] = examples.filter(x => x.app === app && x.lab !== 'h').map(prepOne);
        return exTpl[app];
    }
    // Voorbeelden in stukjes voorbereiden, zodat het scherm niet vastloopt (op een tablet kan dit seconden duren).
    async function warm(app) {
        while (!exTpl[app]) {
            const v = tplVersion, list = examples.filter(x => x.app === app && x.lab !== 'h'), out = [];
            for (let i = 0; i < list.length; i += 20) {
                list.slice(i, i + 20).forEach(x => out.push(prepOne(x)));
                await new Promise(r => setTimeout(r, 0));
                if (v !== tplVersion) break;
            }
            if (v === tplVersion && !exTpl[app]) exTpl[app] = out;
        }
    }
    function hTemplates() {
        if (!hTpl) hTpl = R().prepareTemplates(examples.filter(x => x.lab === 'h').map((x, i) => ({ id: 'h' + i, el: 'h', strokes: x.s.map(toPts) })));
        return hTpl;
    }
    function persistExamples() {
        if (saveExamplesTimer) clearTimeout(saveExamplesTimer);
        saveExamplesTimer = setTimeout(() => {
            saveExamplesTimer = null;
            if (typeof saveToDB === 'function') saveToDB(STORE_KEY, { format: 1, examples }).catch(() => {});
        }, 800);
    }
    function prune() {
        // per toestel + waarde alleen de nieuwste voorbeelden houden (herkenning blijft snel)
        const groups = new Map();
        examples.forEach(x => { const k = x.app + '|' + x.lab; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
        const keep = new Set();
        groups.forEach((list, k) => {
            const lab = k.split('|')[1];
            const max = lab === 'geen' ? MAX_GEEN : lab === 'h' ? MAX_H : MAX_PER_LABEL;
            list.sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, max).forEach(x => keep.add(x));
        });
        examples = examples.filter(x => keep.has(x));
    }
    const flatten = st => st.map(s => { const f = []; s.forEach(p => f.push(Math.round(p.x), Math.round(p.y))); return f; });
    function learn(app, lab, st, key) {
        if (!st.length) return;
        examples = examples.filter(x => !(key && x.key === key));
        const x = { app, lab, s: flatten(st), ts: Date.now(), key };
        examples.push(x);
        const before = examples.length;
        prune();
        if (examples.length !== before || lab === 'h') invalidateTemplates();
        else if (exTpl[app]) {
            // alleen dit voorbeeld toevoegen (opnieuw alles voorbereiden kost op een tablet seconden)
            exTpl[app] = exTpl[app].filter(tp => !(key && tp.key === key));
            exTpl[app].push(prepOne(x));
        }
        persistExamples(); updateStatus();
    }
    function unlearn(key) {
        const before = examples.length;
        examples = examples.filter(x => x.key !== key);
        if (examples.length !== before) {
            Object.keys(exTpl).forEach(a => { exTpl[a] = exTpl[a].filter(tp => tp.key !== key); });
            persistExamples(); updateStatus();
        }
    }

    // ---------- welke streken staan er (nog) op het schrijfvlak ----------
    function hiddenFraction(s, erases) {
        // deel van de punten dat later met de gum is weggeveegd
        const later = erases.filter(e => (e.t0 || 0) >= (s.t0 || 0));
        if (!later.length) return 0;
        const key = later.length + ':' + later[later.length - 1].points.length;
        const c = hiddenCache.get(s);
        if (c && c.key === key) return c.v;
        let hidden = 0;
        const r0 = (s.size || 2) / 2;
        // afstand tot de gumlijn (niet alleen tot de punten: bij snel gummen liggen die ver uit elkaar)
        const segDist = (p, a, b) => {
            const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
            const u = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
            return Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy));
        };
        const covered = (p, e) => {
            const r = (e.size || 20) / 2 + r0, q = e.points;
            if (q.length === 1) return Math.hypot(q[0].x - p.x, q[0].y - p.y) <= r;
            for (let i = 1; i < q.length; i++) {
                if (Math.min(q[i - 1].x, q[i].x) - r > p.x || Math.max(q[i - 1].x, q[i].x) + r < p.x) continue;
                if (Math.min(q[i - 1].y, q[i].y) - r > p.y || Math.max(q[i - 1].y, q[i].y) + r < p.y) continue;
                if (segDist(p, q[i - 1], q[i]) <= r) return true;
            }
            return false;
        };
        s.points.forEach(p => { if (later.some(e => covered(p, e))) hidden++; });
        const v = hidden / s.points.length;
        hiddenCache.set(s, { key, v });
        return v;
    }
    function liveStrokes() {
        const list = (typeof strokes !== 'undefined' && strokes.writeCanvas) || [];
        const erases = list.filter(s => s && s.type === 'erase' && s.points && s.points.length);
        const map = new Map();
        list.forEach(s => {
            if (!s || s.type !== 'draw' || !s.t0 || !s.points || !s.points.length) return;
            if (erases.length && hiddenFraction(s, erases) > 0.6) return;
            map.set(s.t0, s);
        });
        return map;
    }
    const markPts = (m, live) => m.k.map(t0 => live.get(t0)).filter(Boolean).map(s => s.points.map(p => ({ x: p.x, y: p.y })));

    // ---------- voorbereiden en herkennen ----------
    function clean(app, st) {
        let out = st.slice();
        // 'h' (aanloop/rondat) links vooraan bij vloer weglaten
        if (app === 'FX' && out.length > 1 && hTemplates().length) {
            const bbs = out.map(bboxPts);
            const i = bbs.reduce((best, b, j) => (b[0] < bbs[best][0] ? j : best), 0);
            const b = bbs[i], h = b[3] - b[1], w = b[2] - b[0];
            const restX0 = Math.min(...bbs.filter((_, j) => j !== i).map(r => r[0]));
            if (h >= 22 && h <= 65 && h / Math.max(w, 1) >= 1.3 && b[2] <= restX0 + 8) {
                const r = R().recognize([out[i]], hTemplates(), 1);
                if (r.length && r[0].distance < 2.2) out = out.filter((_, j) => j !== i);
            }
        }
        // kleine losse cijfertjes boven het symbool (strafpunten) weglaten
        if (out.length > 1) {
            const bbs = out.map(bboxPts);
            const diag = bbs.map(b => Math.hypot(b[2] - b[0], b[3] - b[1]));
            const mi = diag.indexOf(Math.max(...diag)), mb = bbs[mi];
            out = out.filter((s, i) => {
                if (i === mi) return true;
                const b = bbs[i];
                const small = size(b) < 24, above = (b[1] + b[3]) / 2 < mb[1] + 0.3 * (mb[3] - mb[1]);
                return !(small && above && !out.some((o, j) => j !== i && touches(s, o)));
            });
        }
        return out;
    }
    function recognizeLabels(app, st) {
        const best = new Map();
        const add = (lab, d, src) => { const p = best.get(lab); if (!p || d < p.d) best.set(lab, { lab, d, src }); };
        const mine = templatesFor(app);
        if (mine.length) R().recognize(st, mine, 12, OPTS).forEach(r => add(r.el, r.distance, 'eigen'));
        const f = fig[app];
        if (f && f.tpl) R().recognize(st, f.tpl, 12, OPTS).forEach(r => {
            const e = f.info.get(r.el);
            if (e) add(labOf(e.value, e.group), r.distance * FIG_WEIGHT, r.el);
        });
        return [...best.values()].sort((a, b) => a.d - b.d);
    }
    function classify(m, live) {
        const raw = markPts(m, live);
        const b = raw.length ? bboxPts(raw.flat()) : m.b;
        m.b = b;
        if (!raw.length) { m.lab = 'geen'; m.alts = []; return; }
        if (size(b) < 14) { m.lab = 'geen'; m.alts = []; m.auto = 'klein'; return; }
        // strafcijfer(s) vlak boven een ander symbool: klein, of een rijtje kleine cijfers naast elkaar ("1 3")
        const digitRow = raw.length >= 2 && raw.every(s => size(bboxPts(s)) < 24) && (b[2] - b[0]) >= 0.9 * (b[3] - b[1]);
        if (size(b) < 26 || digitRow) {
            const cx = (b[0] + b[2]) / 2;
            const host = marks.find(o => o !== m && o.lab !== 'geen' && cx >= o.b[0] - 10 && cx <= o.b[2] + 10 && b[3] <= o.b[1] + 6 && o.b[1] - b[3] < 50);
            if (host) { m.lab = 'geen'; m.alts = []; m.auto = 'strafcijfer'; return; }
        }
        // zelf geschreven waarde vlak onder een symbool (bijv. "B3"): geen element
        if (size(b) <= 55) {
            const cx = (b[0] + b[2]) / 2;
            const above = marks.find(o => o !== m && o.lab !== 'geen' && o.app === m.app && m.k[0] > o.t1 &&
                cx >= o.b[0] - 15 && cx <= o.b[2] + 15 && b[1] >= o.b[3] - 5 && b[1] - o.b[3] < 70);
            if (above) { m.lab = 'geen'; m.alts = []; m.auto = 'waarde'; return; }
        }
        const res = recognizeLabels(m.app, clean(m.app, raw));
        m.alts = res.slice(0, 8).map(r => [r.lab, Math.round(r.d * 1000) / 1000, r.src]);
        m.lab = res.length ? res[0].lab : 'geen';
        delete m.auto;
    }

    // ---------- markeringen bijwerken na schrijven / gummen ----------
    function joinable(tok, s, bb) {
        const gap = s.t0 - tok.t1;
        if (gap < 500 && boxDist(tok.b, bb) < 22) return true;
        if (gap < 2500 && (overlapFrac(tok.b, bb) > 0.5 || tok.pts.some(p => touches(p, s.points)))) return true;
        return false;
    }
    async function process() {
        timer = null;
        if (busy) { again = true; return; }
        const app = currentApp();
        if (!enabled || !DATA_URL[app]) { render(); return; }
        busy = true;
        const gen = generation;
        try {
            await loadExamples();
            await ensureFig(app);
            await warm(app);
            if (gen !== generation) return;
            const live = liveStrokes();
            let changed = false;
            // 1) weggegumde of verwijderde streken
            for (const m of marks.slice()) {
                const k = m.k.filter(t0 => live.has(t0));
                if (k.length === m.k.length) continue;
                changed = true;
                if (!k.length) { marks.splice(marks.indexOf(m), 1); continue; }
                m.k = k;
                if (!m.ok) classify(m, live); else m.b = bboxPts(markPts(m, live).flat());
            }
            // 2) nieuwe streken groeperen tot symbolen
            const used = new Set(marks.flatMap(m => m.k));
            const pending = [...live.values()].filter(s => !used.has(s.t0)).sort((a, b) => a.t0 - b.t0);
            const toks = [];
            const touched = new Set();
            for (const s of pending) {
                const bb = bboxPts(s.points), t1 = s.t1 || s.t0;
                const cur = toks[toks.length - 1];
                if (cur && joinable(cur, s, bb)) { cur.k.push(s.t0); cur.pts.push(s.points); cur.b = union(cur.b, bb); cur.t1 = t1; continue; }
                // later toegevoegd streepje/lusje aan een recent symbool
                const recent = marks.find(m => !m.ok && m.app === app && s.t0 > m.t1 && s.t0 - m.t1 < 2500 &&
                    (overlapFrac(m.b, bb) > 0.5 || markPts(m, live).some(p => touches(p, s.points))));
                if (recent) { recent.k.push(s.t0); recent.t1 = t1; recent.b = union(recent.b, bb); touched.add(recent); continue; }
                toks.push({ k: [s.t0], pts: [s.points], b: bb, t1 });
            }
            for (const m of touched) { classify(m, live); changed = true; }
            for (const tok of toks) {
                const m = { k: tok.k, t1: tok.t1, b: tok.b, app, lab: 'geen', ok: false, alts: [] };
                marks.push(m);
                classify(m, live);
                changed = true;
                if (toks.length > 3) {           // veel tegelijk (bijv. oude pagina): af en toe het scherm laten bijwerken
                    render();
                    await new Promise(r => setTimeout(r, 0));
                    if (gen !== generation) return;
                }
            }
            render();
            if (changed && typeof saveCurrent === 'function') saveCurrent();
        } catch (err) {
            console.warn('Steno-herkenning:', err);
        } finally {
            busy = false;
            if (again) { again = false; schedule(50); }
        }
    }
    function schedule(ms) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(process, ms == null ? PAUSE_MS : ms);
    }

    // ---------- tonen ----------
    function ensureLayer() {
        if (layer && layer.isConnected) return layer;
        const canvas = document.getElementById('writeCanvas');
        if (!canvas) return null;
        layer = document.createElement('div');
        layer.id = 'steno-layer';
        layer.setAttribute('aria-hidden', 'true');
        canvas.parentNode.insertBefore(layer, canvas.nextSibling);
        return layer;
    }
    function render() {
        const l = ensureLayer();
        if (!l) return;
        const canvas = document.getElementById('writeCanvas');
        l.style.left = canvas.offsetLeft + 'px';
        l.style.top = canvas.offsetTop + 'px';
        l.style.width = canvas.offsetWidth + 'px';
        l.style.height = canvas.offsetHeight + 'px';
        const app = currentApp();
        l.hidden = !enabled || !DATA_URL[app];
        l.textContent = '';
        if (l.hidden) return;
        const H = canvas.offsetHeight;
        marks.forEach((m, i) => {
            if (m.lab === 'geen' || m.app !== app) return;
            const chip = document.createElement('div');
            chip.className = 'steno-chip' + (m.ok ? ' ok' : '');
            chip.textContent = displayLab(m.lab);
            chip.dataset.i = i;
            chip.style.left = Math.max(0, m.b[0]) + 'px';
            chip.style.top = (m.b[3] + 20 > H ? Math.max(0, m.b[1] - 20) : m.b[3] + 3) + 'px';
            l.appendChild(chip);
        });
    }

    // ---------- tikken met de vinger ----------
    function hitMark(pos, chipsOnly) {
        if (!layer || layer.hidden) return -1;
        const app = currentApp();
        let found = -1;
        layer.querySelectorAll('.steno-chip').forEach(c => {
            const x0 = c.offsetLeft - 8, y0 = c.offsetTop - 8, x1 = c.offsetLeft + c.offsetWidth + 8, y1 = c.offsetTop + c.offsetHeight + 8;
            if (found < 0 && pos.x >= x0 && pos.x <= x1 && pos.y >= y0 && pos.y <= y1) found = Number(c.dataset.i);
        });
        if (found >= 0 || chipsOnly) return found;
        for (let i = marks.length - 1; i >= 0; i--) {
            const b = marks[i].b;
            if (marks[i].app === app && pos.x >= b[0] - 4 && pos.x <= b[2] + 4 && pos.y >= b[1] - 4 && pos.y <= b[3] + 4) return i;
        }
        return -1;
    }
    // Aangeroepen vanuit pointerdown op het schrijfvlak. true = afgehandeld (niet tekenen).
    function handlePointer(e, pos) {
        const wasOpen = !!(menu && !menu.hidden);
        if (wasOpen) closeMenu();
        if (e.pointerType === 'pen') {
            // verder schrijven: nog niet herkennen tot de volgende pauze
            if (timer) { clearTimeout(timer); timer = null; }
            return false;
        }
        if (!enabled) return false;
        // Schrijf je met je vinger (handpalm-blokkering uit), dan opent alleen een tik op het voorstel zelf het menu.
        const fingerDraws = typeof onlyPenMode !== 'undefined' && !onlyPenMode;
        const i = hitMark(pos, fingerDraws);
        if (i < 0) return wasOpen;          // tik naast het menu sluit alleen het menu
        openMenu(i, e.clientX, e.clientY);
        return true;
    }

    // ---------- menu ----------
    function closeMenu() { if (menu) menu.hidden = true; menuMark = null; }
    function figDesc(src, app) {
        const f = fig[app];
        if (!f || !f.info || src === 'eigen') return t('steno_src_mine');
        const e = f.info.get(src);
        return e ? `${src} · ${e.desc || ''}` : src;
    }
    function openMenu(i, cx, cy) {
        const m = marks[i];
        if (!m) return;
        if (!menu) {
            menu = document.createElement('div');
            menu.id = 'steno-menu';
            menu.setAttribute('role', 'dialog');
            menu.addEventListener('pointerdown', ev => ev.stopPropagation());
            document.body.appendChild(menu);
        }
        menuMark = m;
        const alts = (m.alts || []).filter(a => a[0] !== 'geen').slice(0, 5);
        if (m.lab !== 'geen' && !alts.some(a => a[0] === m.lab)) alts.unshift([m.lab, 0, 'eigen']);
        const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        menu.innerHTML = `
            <div class="steno-menu-head"><strong>${esc(t('steno_menu_title'))}</strong><button type="button" class="steno-x" data-act="close" aria-label="${esc(t('steno_close'))}">×</button></div>
            <div class="steno-alts">${alts.map(a => `<button type="button" class="steno-alt${a[0] === m.lab ? ' current' : ''}" data-lab="${esc(a[0])}"><b>${esc(displayLab(a[0]))}</b><small>${esc(figDesc(a[2], m.app))}</small></button>`).join('')}</div>
            <div class="steno-pick">
              <div class="steno-pick-label">${esc(t('steno_other'))}</div>
              <div class="steno-row" data-row="v">${VALUES.map(v => `<button type="button" data-v="${v}">${v === 'TA' ? 'tA' : v === 'TB' ? 'tB' : v}</button>`).join('')}</div>
              <div class="steno-row" data-row="g">${GROUPS.map((g, gi) => `<button type="button" data-g="${g}">${gi + 1}</button>`).join('')}<button type="button" data-g="">–</button></div>
              <button type="button" class="steno-apply" data-act="apply" disabled>${esc(t('steno_apply'))}</button>
            </div>
            <div class="steno-actions">
              <button type="button" data-act="none">${esc(t('steno_none'))}</button>
              ${m.k.length > 1 ? `<button type="button" data-act="split">${esc(t('steno_split'))}</button>` : ''}
            </div>`;
        let pickV = null, pickG = null;
        const upd = () => {
            menu.querySelectorAll('[data-v]').forEach(b => b.classList.toggle('sel', b.dataset.v === pickV));
            menu.querySelectorAll('[data-g]').forEach(b => b.classList.toggle('sel', pickG !== null && b.dataset.g === pickG));
            const ap = menu.querySelector('[data-act="apply"]');
            ap.disabled = !pickV || pickG === null;
            ap.textContent = pickV && pickG !== null ? `${t('steno_apply')} ${displayLab(labOf(pickV, pickG || null))}` : t('steno_apply');
        };
        menu.onclick = ev => {
            const b = ev.target.closest('button');
            if (!b) return;
            if (b.dataset.lab) return choose(m, b.dataset.lab);
            if (b.dataset.v) { pickV = b.dataset.v; return upd(); }
            if (b.dataset.g !== undefined) { pickG = b.dataset.g; return upd(); }
            const act = b.dataset.act;
            if (act === 'close') closeMenu();
            else if (act === 'apply' && pickV && pickG !== null) choose(m, labOf(pickV, pickG || null));
            else if (act === 'none') choose(m, 'geen');
            else if (act === 'split') split(m);
        };
        menu.hidden = false;
        const w = Math.min(300, window.innerWidth - 16);
        menu.style.width = w + 'px';
        const h = menu.offsetHeight;
        menu.style.left = Math.max(8, Math.min(cx - w / 2, window.innerWidth - w - 8)) + 'px';
        menu.style.top = (cy + 16 + h < window.innerHeight ? cy + 16 : Math.max(8, cy - h - 16)) + 'px';
    }
    function markKey(m) { return 'm' + m.k[0]; }
    function choose(m, lab) {
        const live = liveStrokes();
        const raw = markPts(m, live);
        m.lab = lab; m.ok = true; delete m.auto;
        // geen element: hele symbool als voorbeeld; anders zoals de herkenner het ziet (zonder h en strafcijfers)
        learn(m.app, lab, lab === 'geen' ? raw : clean(m.app, raw), markKey(m));
        closeMenu(); render();
        if (typeof saveCurrent === 'function') saveCurrent();
    }
    function split(m) {
        const live = liveStrokes();
        const items = m.k.map(t0 => live.get(t0)).filter(Boolean).map(s => ({ t0: s.t0, t1: s.t1 || s.t0, b: bboxPts(s.points) }))
            .sort((a, b) => (a.b[0] + a.b[2]) - (b.b[0] + b.b[2]));
        if (items.length < 2) return closeMenu();
        // knip op het grootste horizontale gat
        let best = 1, bestGap = -Infinity, right = items[0].b[2];
        for (let i = 1; i < items.length; i++) {
            const gap = items[i].b[0] - right;
            if (gap > bestGap) { bestGap = gap; best = i; }
            right = Math.max(right, items[i].b[2]);
        }
        unlearn(markKey(m));
        const parts = [items.slice(0, best), items.slice(best)];
        const idx = marks.indexOf(m);
        const made = parts.map(p => ({ k: p.map(x => x.t0).sort((a, b) => a - b), t1: Math.max(...p.map(x => x.t1)), b: p.map(x => x.b).reduce(union), app: m.app, lab: 'geen', ok: false, alts: [] }));
        marks.splice(idx, 1, ...made);
        made.forEach(x => classify(x, live));
        closeMenu(); render();
        if (typeof saveCurrent === 'function') saveCurrent();
    }

    // ---------- koppeling met de app ----------
    function setMarks(list) {
        generation++;
        if (timer) { clearTimeout(timer); timer = null; }
        closeMenu();
        marks = Array.isArray(list) ? list.filter(m => m && Array.isArray(m.k) && Array.isArray(m.b)).map(m => ({ ...m, k: m.k.slice(), b: m.b.slice() })) : [];
        render();
        if (enabled) schedule(200);   // oude pagina's zonder markeringen alsnog herkennen
    }
    function getMarks() {
        return marks.map(m => ({ k: m.k, t1: m.t1, b: m.b.map(v => Math.round(v)), app: m.app, lab: m.lab, ok: !!m.ok, alts: m.alts || [] }));
    }
    function afterStroke() { if (enabled) schedule(); }
    function onApparatusChange() {
        // niet-bevestigde voorstellen opnieuw bepalen voor het nieuwe toestel
        const app = currentApp();
        marks = marks.filter(m => m.ok);
        if (enabled && DATA_URL[app]) schedule(50); else render();
    }
    function setEnabled(on) {
        enabled = !!on;
        try { localStorage.setItem('ts_steno', enabled ? 'on' : 'off'); } catch (e) { /* niet erg */ }
        const btn = document.getElementById('stenoBtn');
        if (btn) btn.classList.toggle('active', enabled);
        if (!enabled) closeMenu();
        render(); updateStatus();
        if (enabled) schedule(50);
    }
    function toggle() { setEnabled(!enabled); }
    function updateStatus() {
        const el = document.getElementById('steno-status');
        if (el) {
            const n = app => examples.filter(x => x.app === app && x.lab !== 'geen' && x.lab !== 'h').length;
            el.textContent = `${enabled ? t('steno_on') : t('steno_off')} · ${t('steno_count', { fx: n('FX'), hb: n('HB') })}`;
        }
        const tb = document.getElementById('steno-toggle-dash');
        if (tb) tb.textContent = enabled ? t('steno_turn_off') : t('steno_turn_on');
        const btn = document.getElementById('stenoBtn');
        if (btn) btn.classList.toggle('active', enabled);
    }
    async function exportExamples() { await loadExamples(); return examples.slice(); }
    async function importExamples(list) {
        await loadExamples();
        if (!Array.isArray(list)) return 0;
        const seen = new Set(examples.map(x => x.app + '|' + x.lab + '|' + JSON.stringify(x.s)));
        let added = 0;
        list.filter(validExample).forEach(x => {
            const k = x.app + '|' + x.lab + '|' + JSON.stringify(x.s);
            if (seen.has(k)) return;
            seen.add(k);
            examples.push({ app: x.app, lab: x.lab, s: x.s, ts: x.ts || 0, key: x.key || undefined });
            added++;
        });
        prune(); invalidateTemplates(); updateStatus();
        if (typeof saveToDB === 'function') await saveToDB(STORE_KEY, { format: 1, examples });
        return added;
    }

    window.Steno = {
        handlePointer, afterStroke, setMarks, getMarks, onApparatusChange, toggle, setEnabled, updateStatus,
        exportExamples, importExamples, render,
        isEnabled: () => enabled,
        _debug: { marks: () => marks, examples: () => examples, process, displayLab, idle: () => !busy && !timer }
    };
    window.addEventListener('resize', () => render());
    // tik ergens anders (zijbalk, knoppen) sluit het menu
    document.addEventListener('pointerdown', ev => {
        if (menu && !menu.hidden && !menu.contains(ev.target) && ev.target.id !== 'writeCanvas') closeMenu();
    });
    document.addEventListener('DOMContentLoaded', () => { updateStatus(); loadExamples(); });
    if (document.readyState !== 'loading') { updateStatus(); loadExamples(); }
})();
