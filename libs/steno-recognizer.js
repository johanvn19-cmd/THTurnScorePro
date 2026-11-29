/*
 * Steno-herkenner (puntenwolk, gebaseerd op het $P-algoritme van Vatavu, Anthony & Wobbrock, 2012).
 * Vergelijkt een handgeschreven symbool (lijst van penstreken) met voorbeeldsymbolen.
 * Volgorde en richting van de streken maken niet uit; stand en verhouding wel.
 */
(function (root) {
    const N = 64;

    function pathLength(strokes) {
        let d = 0;
        strokes.forEach(s => { for (let i = 1; i < s.length; i++) d += Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y); });
        return d;
    }
    // Verdeel alle streken samen in n punten op gelijke afstand (alleen binnen een streek interpoleren).
    function resample(strokes, n) {
        strokes = strokes.filter(s => s.length > 0);
        const total = pathLength(strokes);
        if (total === 0) {
            const p = strokes[0][0];
            return Array.from({ length: n }, () => ({ x: p.x, y: p.y }));
        }
        const I = total / (n - 1);
        const out = [{ x: strokes[0][0].x, y: strokes[0][0].y }];
        let D = 0;
        for (const s of strokes) {
            if (out.length > 1 || s !== strokes[0]) {
                // sprong naar een nieuwe streek telt niet als afstand
            }
            let prev = { x: s[0].x, y: s[0].y };
            for (let i = 1; i < s.length; i++) {
                const cur = { x: s[i].x, y: s[i].y };
                let d = Math.hypot(cur.x - prev.x, cur.y - prev.y);
                while (D + d >= I && d > 0) {
                    const t = (I - D) / d;
                    const q = { x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) };
                    out.push(q);
                    prev = q; d = Math.hypot(cur.x - prev.x, cur.y - prev.y); D = 0;
                }
                D += d; prev = cur;
            }
        }
        const last = strokes[strokes.length - 1];
        while (out.length < n) out.push({ x: last[last.length - 1].x, y: last[last.length - 1].y });
        return out.slice(0, n);
    }
    function normalize(points) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        points.forEach(p => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); });
        const size = Math.max(maxX - minX, maxY - minY) || 1;
        const scaled = points.map(p => ({ x: (p.x - minX) / size, y: (p.y - minY) / size }));
        const cx = scaled.reduce((a, p) => a + p.x, 0) / scaled.length;
        const cy = scaled.reduce((a, p) => a + p.y, 0) / scaled.length;
        return scaled.map(p => ({ x: p.x - cx, y: p.y - cy }));
    }
    function cloudDistance(a, b, start) {
        const n = a.length, matched = new Uint8Array(n);
        let sum = 0, i = start;
        do {
            let best = Infinity, index = -1;
            for (let j = 0; j < n; j++) {
                if (matched[j]) continue;
                const dx = a[i].x - b[j].x, dy = a[i].y - b[j].y;
                const d = dx * dx + dy * dy;
                if (d < best) { best = d; index = j; }
            }
            matched[index] = 1;
            const weight = 1 - ((i - start + n) % n) / n;
            sum += weight * Math.sqrt(best);
            i = (i + 1) % n;
        } while (i !== start);
        return sum;
    }
    function greedyCloudMatch(a, b) {
        const n = a.length, step = Math.floor(Math.pow(n, 0.5));
        let min = Infinity;
        for (let i = 0; i < n; i += step) {
            min = Math.min(min, cloudDistance(a, b, i), cloudDistance(b, a, i));
        }
        return min;
    }

    // --- Schroeven tellen (FIG-notatie): elke liggende lus in de 'veer' = 1/1 schroef, een losse schuine streep erdoor = 1/2 minder ---
    function bbox(strokes) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        strokes.forEach(s => s.forEach(p => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }));
        return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
    }
    function densify(stroke, step) {
        const out = [stroke[0]];
        for (let i = 1; i < stroke.length; i++) {
            const a = stroke[i - 1], b = stroke[i], d = Math.hypot(b.x - a.x, b.y - a.y), k = Math.max(1, Math.ceil(d / step));
            for (let j = 1; j <= k; j++) out.push({ x: a.x + (b.x - a.x) * j / k, y: a.y + (b.y - a.y) * j / k });
        }
        return out;
    }
    function segIntersect(p1, p2, p3, p4) {
        const d = (p2.x - p1.x) * (p4.y - p3.y) - (p2.y - p1.y) * (p4.x - p3.x);
        if (Math.abs(d) < 1e-12) return null;
        const t = ((p3.x - p1.x) * (p4.y - p3.y) - (p3.y - p1.y) * (p4.x - p3.x)) / d;
        const u = ((p3.x - p1.x) * (p2.y - p1.y) - (p3.y - p1.y) * (p2.x - p1.x)) / d;
        return (t >= 0 && t <= 1 && u >= 0 && u <= 1) ? { t, u } : null;
    }
    function strokeLength(s) { let d = 0; for (let i = 1; i < s.length; i++) d += Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y); return d; }
    // ---- Onderdelen van een saltosymbool (FIG-steno), uit penstreken in schrijfvolgorde ----
    // saltos = aantal saltolussen, dir = F(voorwaarts)/B(achterwaarts), pos = T/P/S (gehurkt/gehoekt/gestrekt),
    // twist = schroeflussen na het hoogste punt min 1/2 bij een losse schuine streep, over = rondje 'over de stok'.
    function features(strokes) {
        strokes = strokes.filter(s => s.length > 1);
        const box = bbox(strokes), size = Math.max(box.w, box.h) || 1, diag = Math.hypot(box.w, box.h) || 1;
        let dense = strokes.map(s => densify(s, size / 150));
        const lens = dense.map(strokeLength), longest = lens.indexOf(Math.max(...lens));
        const f = { saltos: 0, dir: null, pos: 'T', twistLoops: 0, slash: false, over: false };
        // kleine losse gesloten streek onderaan = 'over de stok' (rondje)
        const skip = new Set();
        dense.forEach((s, k) => { if (k === longest) return; const b = bbox([s]); const closed = Math.hypot(s[0].x - s[s.length - 1].x, s[0].y - s[s.length - 1].y) < 0.35 * Math.max(b.w, b.h, 1); if (closed && Math.max(b.w, b.h) < 0.25 * size && (b.minY + b.maxY) / 2 > box.minY + 0.55 * box.h) { f.over = true; skip.add(k); } });
        // schuine streep: losse rechte streek die rechts een andere streek kruist
        dense.forEach((s, k) => {
            if (k === longest || skip.has(k) || f.slash) return;
            const a = s[0], b = s[s.length - 1], L = lens[k];
            if (Math.hypot(b.x - a.x, b.y - a.y) / (L || 1) < 0.8 || L < 0.1 * diag || L > 0.75 * diag) return;
            const l = a.x <= b.x ? a : b, r = a.x <= b.x ? b : a, ang = Math.atan2(l.y - r.y, r.x - l.x) * 180 / Math.PI;
            if (ang < 8 || ang > 80 || (a.x + b.x) / 2 < box.minX + 0.35 * box.w) return;
            for (let m = 0; m < dense.length && !f.slash; m++) { if (m === k) continue; const o = dense[m]; for (let i = 1; i < s.length && !f.slash; i++) for (let j = 1; j < o.length; j++) { const h = segIntersect(s[i - 1], s[i], o[j - 1], o[j]); if (h) { const q = (i - 1 + h.t) / (s.length - 1); if (q > 0.08 && q < 0.92) { f.slash = true; skip.add(k); break; } } } }
        });
        // hoofdlijn: overige streken achter elkaar (schrijfvolgorde), met streek-grenzen
        const main = []; const strokeOf = [];
        dense.forEach((s, k) => { if (skip.has(k)) return; s.forEach(p => { main.push(p); strokeOf.push(k); }); });
        if (main.length < 3) return f;
        let topI = 0; main.forEach((p, i) => { if (p.y < main[topI].y) topI = i; });
        const topY = main[topI].y;
        // minimale lussen (zelfkruisingen binnen dezelfde streek)
        const found = [];
        for (let i = 1; i < main.length; i++) for (let j = i + 2; j < main.length; j++) {
            if (strokeOf[i] !== strokeOf[j] || strokeOf[i - 1] !== strokeOf[i] || strokeOf[j - 1] !== strokeOf[j]) continue;
            const h = segIntersect(main[i - 1], main[i], main[j - 1], main[j]); if (h) found.push({ i, j, x: main[i - 1].x + h.t * (main[i].x - main[i - 1].x), y: main[i - 1].y + h.t * (main[i].y - main[i - 1].y) });
        }
        found.sort((a, b) => (a.j - a.i) - (b.j - b.i));
        const loops = [];
        for (const fo of found) {
            if (loops.some(t => t.i >= fo.i && t.j <= fo.j)) continue;
            const part = main.slice(fo.i, fo.j + 1); if (strokeLength(part) < 0.06 * size) continue;
            const cx = part.reduce((a, p) => a + p.x, 0) / part.length, cy = part.reduce((a, p) => a + p.y, 0) / part.length;
            loops.push({ ...fo, cx, cy });
        }
        loops.sort((a, b) => a.i - b.i);
        // lus die het hoogste punt bevat en daar ook begint = het 'kapje' bovenaan de veer: telt nergens mee
        const isCap = l => l.i <= topI && topI <= l.j && main[l.i].y - topY < 0.25 * box.h;
        const isSpring = l => l.i > topI;
        const springLoops = loops.filter(isSpring), saltoLoops = loops.filter(l => !isSpring(l) && !isCap(l));
        f.saltos = saltoLoops.length; f.twistLoops = springLoops.length;
        if (saltoLoops.length) f.dir = saltoLoops[0].cy > saltoLoops[0].y ? 'F' : 'B';   // lus onder de kruising = voorwaarts
        // tussen laatste saltolus en het hoogste punt / de veer: lange rechte lijn = gestrekt; scherpe v = gehoekt
        const lastSalto = saltoLoops.length ? saltoLoops[saltoLoops.length - 1].j : 0;
        const endI = springLoops.length ? springLoops[0].i : (topI > lastSalto ? topI : main.length - 1);
        const run = main.slice(lastSalto, Math.max(lastSalto + 1, endI) + 1);
        if (run.length > 2) {
            // langste vrijwel rechte stuk
            let best = 0;
            for (let a = 0; a < run.length; a += 3) for (let b = run.length - 1; b > a; b -= 3) {
                const chord = Math.hypot(run[b].x - run[a].x, run[b].y - run[a].y); if (chord <= best) break;
                if (chord / (strokeLength(run.slice(a, b + 1)) || 1) > 0.9 && run[b].y < run[a].y) { best = chord; break; }
            }
            if (best > 0.35 * diag) f.pos = 'S';
            // scherpe knik naar beneden (v): hoek < 75 graden met armen >= 8% van de grootte
            if (f.pos !== 'S') {
                const arm = 0.08 * size;
                for (let i = 1; i < run.length - 1; i++) {
                    let a = i - 1; while (a > 0 && Math.hypot(run[i].x - run[a].x, run[i].y - run[a].y) < arm) a--;
                    let b = i + 1; while (b < run.length - 1 && Math.hypot(run[b].x - run[i].x, run[b].y - run[i].y) < arm) b++;
                    const v1 = { x: run[a].x - run[i].x, y: run[a].y - run[i].y }, v2 = { x: run[b].x - run[i].x, y: run[b].y - run[i].y };
                    const n1 = Math.hypot(v1.x, v1.y), n2 = Math.hypot(v2.x, v2.y); if (n1 < arm * 0.9 || n2 < arm * 0.9) continue;
                    const ang = Math.acos(Math.max(-1, Math.min(1, (v1.x * v2.x + v1.y * v2.y) / (n1 * n2)))) * 180 / Math.PI;
                    if (ang < 75 && run[i].y > run[a].y && run[i].y > run[b].y) { f.pos = 'P'; break; }
                }
            }
        }
        f.twist = f.twistLoops > 0 ? f.twistLoops - (f.slash ? 0.5 : 0) : (f.slash ? 0.5 : 0);
        return f;
    }
    function parseDesc(d) { const m = /^([FB])(\d)([TPS]):([\d.]+)(o?)$/.exec(d); return m ? { dir: m[1], saltos: +m[2], pos: m[3], twist: +m[4], over: m[5] === 'o' } : null; }
    function analyzeTwist(strokes) { const f = features(strokes); return { loops: f.twistLoops, slash: f.slash, twist: f.twist }; }
    // Gewichten (afgesteld op echte voorbeelden): hoe zwaar een afwijkend onderdeel telt.
    const W = { dir: 3, saltos: 2, twist: 2, pos: 0.5, over: 1, notSalto: 2, nonSalto: 4, beta: 0.8, betaMine: 4 };
    function structMismatch(f, desc) {
        const saltoLike = f.saltos >= 1;
        if (desc && saltoLike) return W.dir * (f.dir !== desc.dir) + W.saltos * Math.abs(f.saltos - desc.saltos) + W.twist * Math.abs(f.twist - desc.twist) + W.pos * (f.pos !== desc.pos) + W.over * (f.over !== desc.over);
        if (desc && !saltoLike) return W.notSalto;
        if (!desc && saltoLike) return W.nonSalto;
        return 0;
    }
    // Linkerdeel van het symbool (waar de salto staat): alle punten links van een fractie van de breedte.
    function leftPart(strokes, frac) {
        const box = bbox(strokes.filter(s => s.length)), limit = box.minX + frac * box.w, out = [];
        strokes.forEach(s => {
            let cur = [];
            densify(s, Math.max(box.w, box.h) / 150).forEach(p => {
                if (p.x <= limit) cur.push(p); else if (cur.length) { if (cur.length > 1) out.push(cur); cur = []; }
            });
            if (cur.length > 1) out.push(cur);
        });
        return out;
    }
    let LEFT_FRAC = 0.4, LEFT_WEIGHT = 0.8;
    // Rechtzetten van schuin handschrift: k > 0 schuift de bovenkant naar links.
    function shearStrokes(strokes, k) {
        if (!k) return strokes;
        let cy = 0, n = 0; strokes.forEach(s => s.forEach(p => { cy += p.y; n++; })); cy /= n || 1;
        return strokes.map(s => s.map(p => ({ x: p.x + k * (p.y - cy), y: p.y })));
    }
    // strokes: [[{x,y}, ...], ...]
    function toCloud(strokes) { return normalize(resample(strokes, N)); }
    // Grove puntenwolk (weinig punten) voor een snelle voorselectie bij veel voorbeelden.
    const NC = 20;
    function toCoarse(strokes) { return normalize(resample(strokes, NC)); }
    function aspect(strokes) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        strokes.forEach(s => s.forEach(p => { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }));
        return { w: maxX - minX, h: maxY - minY };
    }
    // Voorbeeldsymbolen voorbereiden: [{id, el, lines:[[[x,y],...]]}] -> met puntenwolk
    function prepareTemplates(list) {
        return list.map(t => {
            const strokes = (t.strokes || t.lines.map(l => l.map(([x, y]) => ({ x, y }))));
            const left = leftPart(strokes, LEFT_FRAC);
            let desc = t.s ? parseDesc(t.s) : null;
            if (t.mine) { const f = features(strokes); desc = f.saltos >= 1 ? { dir: f.dir, saltos: f.saltos, pos: f.pos, twist: f.twist, over: f.over } : null; }
            return { ...t, desc, cloud: toCloud(strokes), coarse: toCoarse(strokes), leftCloud: left.length ? toCloud(left) : null };
        });
    }
    // Geeft de beste kandidaten per element terug, gesorteerd (kleinste afstand eerst).
    // Herkennen: vormvergelijking ($P, plus het saltodeel links apart), daarna bijsturen op de onderdelen
    // van het symbool (aantal salto's, richting, houding, schroeven, 'over de stok').
    function recognize(strokes, templates, maxResults = 5, options = {}) {
        const leftW = options.leftWeight ?? LEFT_WEIGHT;
        const shears = options.shears || [0];
        const variants = shears.map(k => {
            const st = shearStrokes(strokes, k), left = leftW > 0 ? leftPart(st, LEFT_FRAC) : [];
            return { cloud: toCloud(st), leftCloud: left.length ? toCloud(left) : null };
        });
        const f = options.structure === false ? null : features(strokes);
        // Voorselectie: bij veel voorbeelden eerst grof vergelijken en alleen de beste K precies.
        const K = options.prefilter || 0;
        if (K > 0 && templates.length > K) {
            const coarse = shears.map(k => toCoarse(shearStrokes(strokes, k)));
            const scored = templates.map(t => {
                let d = Infinity;
                if (t.coarse) coarse.forEach(c => { d = Math.min(d, greedyCloudMatch(c, t.coarse)); });
                if (f && d < Infinity) d *= 1 + (t.mine ? (options.betaMine ?? W.betaMine) : W.beta) * structMismatch(f, t.desc);
                return [d, t];
            }).sort((a, b) => a[0] - b[0]);
            templates = scored.slice(0, K).map(x => x[1]);
        }
        const bestPerEl = new Map();
        for (const t of templates) {
            let d = Infinity;
            for (const v of variants) {
                let dv = greedyCloudMatch(v.cloud, t.cloud);
                if (v.leftCloud && t.leftCloud) dv += leftW * greedyCloudMatch(v.leftCloud, t.leftCloud);
                if (dv < d) d = dv;
            }
            if (f) d *= 1 + (t.mine ? (options.betaMine ?? W.betaMine) : W.beta) * structMismatch(f, t.desc);
            const prev = bestPerEl.get(t.el);
            if (!prev || d < prev.distance) bestPerEl.set(t.el, { el: t.el, template: t.id, distance: d });
        }
        return [...bestPerEl.values()].sort((a, b) => a.distance - b.distance).slice(0, maxResults);
    }
    const api = { N, resample, normalize, toCloud, greedyCloudMatch, prepareTemplates, recognize, aspect, analyzeTwist, features, parseDesc, setLeft(frac, weight) { LEFT_FRAC = frac; LEFT_WEIGHT = weight; } };
    if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.StenoRecognizer = api;
})(typeof self !== 'undefined' ? self : this);
