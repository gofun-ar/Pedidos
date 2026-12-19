// ---- Motor de reglas (mismo archivo que usa el panel: ctl/engine.js)
// Motor de reglas — Control de barras (Easygoband). Sin dependencias.
// analyze(rawOrders, rawRefunds, opsMap, cfg) -> {alerts, ops, stations, kpis}
(function (root) {
  const DEF = {
    silenceMin: 30,          // minutos sin ventas de un operador mientras su barra sigue vendiendo
    silenceMinOthers: 15,    // ventas del resto de SU barra en ese hueco para que cuente
    silenceExpMedia: 15, silenceExpAlta: 30, // pedidos que la barra 'debería' haber hecho en el hueco, según su ritmo de la hora previa
    dupWindowSec: 15,        // misma pulsera + mismo pedido + misma barra (doble cobro / doble pasada)
    dupOpMax: 3,             // duplicados del mismo operador para escalar
    dupSolvedWindowSec: 600, // par idéntico con reembolso dentro de este lapso = duplicado solucionado
    bucketMin: 30, roleShare: 0.8,
    mixMinUnits: 120,        // unidades mínimas del operador para evaluar mix (con menos, el mix es ruido de principio de noche)
    priceIdxThr: 0.80, priceIdxHigh: 0.70, // precio medio por unidad del operador / esperado en su barra y franja
    liftThr: 2.0, liftMinUnits: 15,
    rhythmThr: 0.5, rhythmMinHours: 1, rhythmMinOps: 3,
    invLiftThr: 3, invMinUnits: 10,
    sharedCardSt: 'bolet',   // estaciones donde se usa una misma tarjeta para registrar ventas (boletería): sin alertas de pulsera
    refundFixMin: 10,        // reembolso seguido de un nuevo cobro a la misma pulsera en la misma barra = corrección
    refundLateMin: 10, refundOpMax: 15, refundSellerMax: 4, // reembolsos hechos por un supervisor / ventas reembolsadas de un mismo bartender
    pinWindowSec: 120,
    regularMinOrders: 8, regularShare: 0.9,
    tableSt: 'mesa|despacho', // mesas y despacho: una mesa compra toda la noche a su mozo y trae invitaciones; sin 'pulsera recurrente' ni 'invitaciones concentradas'
    gapBreakMin: 20,
  };
  const SEV = { alta: 3, media: 2, baja: 1, ok: 0 };
  const isCard = n => /tarjeta|pulsera|cashless/i.test(n || '');

  function norm(o) {
    const pays = o.order_payments || [];
    const lines = (o.order_lines || []).filter(l => !l.parent_order_line_id && !isCard(l.name)).map(l => ({
      id: l.item_id, n: l.name, q: l.quantity || 1, p: l.price || 0,
      // invitation.quantity viene en $ de token (no unidades): si hay invitación, toda la línea es invitada
      inv: (l.order_line_invitations || []).length ? (l.quantity || 1) : 0,
      invVal: (l.order_line_invitations || []).reduce((a, i) => a + (i.quantity || 0), 0),
      invName: (l.order_line_invitations || [])[0]?.invitation_name || null,
    }));
    return {
      id: o.id, ref: o.reference, seq: o.sequence, t: Date.parse(o.created_at),
      st: o.station?.name || '?', stId: o.station?.id, op: o.operator_id, dev: o.device_id,
      uid: pays[0]?.user_id || null, ext: pays.map(p => p.external_id),
      amt: pays.reduce((a, p) => a + (p.amount || 0), 0), lines,
      units: lines.reduce((a, l) => a + l.q, 0),
      sig: lines.map(l => l.id + 'x' + l.q).sort().join('|'),
    };
  }
  const median = a => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const hhmm = t => new Date(t - 3 * 3600e3).toISOString().slice(11, 16);
  const money = v => '$' + Math.round(v).toLocaleString('es-AR');

  function analyze(rawOrders, rawRefunds, opsMap, cfg) {
    cfg = Object.assign({}, DEF, cfg || {});
    const opName = id => { const v = opsMap && opsMap[id]; return (typeof v === 'string' ? v : v && v.n) || (id ? id.slice(0, 8) : '—'); };
    const orders = rawOrders.map(norm).filter(o => o.units > 0 || o.amt > 0).sort((a, b) => a.t - b.t);
    const byExt = new Map(); orders.forEach(o => o.ext.forEach(e => byExt.set(e, o)));
    const alerts = [];
    const add = (sev, rule, o, msg, ev, extra) => alerts.push(Object.assign({ sev, rule, t: o.t, st: o.st, op: o.op, opName: opName(o.op), msg, ev: ev || [] }, extra || {}));

    // ---- agregados por barra y operador
    const S = {}, O = {};
    for (const o of orders) {
      const s = S[o.st] || (S[o.st] = { st: o.st, n: 0, amt: 0, units: 0, rev: 0, inv: 0, prod: {}, ops: new Set(), ts: [] });
      const k = o.st + '|' + o.op;
      const p = O[k] || (O[k] = { key: k, st: o.st, op: o.op, opName: opName(o.op), n: 0, amt: 0, units: 0, rev: 0, inv: 0, prod: {}, ts: [], devs: new Set(), alerts: 0, score: 0, refunds: 0, refundAmt: 0, refundsFix: 0 });
      s.n++; p.n++; s.amt += o.amt; p.amt += o.amt; s.ops.add(o.op); s.ts.push(o.t); p.ts.push(o.t); p.devs.add(o.dev);
      for (const l of o.lines) {
        const paidQ = Math.max(0, l.q - l.inv);
        s.units += l.q; p.units += l.q; s.inv += l.inv; p.inv += l.inv;
        s.rev += paidQ * l.p; p.rev += paidQ * l.p;
        s.prod[l.n] = (s.prod[l.n] || 0) + l.q; p.prod[l.n] = (p.prod[l.n] || 0) + l.q;
      }
    }

    // ---- 1. (sin reglas de precio: los bartenders no pueden cambiar precios ni hacer descuentos)

    // Acepta dos formatos: backoffice Gofun (/backoffice/events/{id}/order-refunds: order_id, operator_id, created_at)
    // y Toolkit v2 (/transactions tipo ORDER_REFUND: original_transaction_id, operator, moment, amount en centavos).
    const byId = new Map(orders.map(o => [o.id, o]));
    const refunds = (rawRefunds || []).map(r => {
      if (r.order_id !== undefined || r.operator_id !== undefined) {
        const orig = byId.get(r.order_id) || null;
        const amt = r.amount != null ? r.amount : (r.order_payments || r.payments || []).reduce((a, p) => a + (p.amount || 0), 0) || (orig ? orig.amt : 0);
        return { id: r.id, t: Date.parse(r.created_at), amt, op: r.operator_id, uid: r.user_id || null, orig };
      }
      if (r.type === 'ORDER_REFUND') return { id: r.id, t: Date.parse(r.moment), amt: (r.amount || 0) / 100, op: r.operator, uid: r.user_id, orig: byExt.get(r.original_transaction_id) || null };
      return null;
    }).filter(r => r && r.amt > 0).sort((a, b) => a.t - b.t); // los reembolsos por $0 no tienen impacto: se ignoran
    const isShared = st => !!cfg.sharedCardSt && new RegExp(cfg.sharedCardSt, 'i').test(st || '');
    const isTable = st => !!cfg.tableSt && new RegExp(cfg.tableSt, 'i').test(st || '');
    const refundedIds = new Set(refunds.filter(r => r.orig).map(r => r.orig.id)), refundedIdsAll = refundedIds;

    // ---- 2. duplicados (si alguno de los dos pedidos tiene reembolso, queda como solucionado)
    const lastBy = new Map(), dupBy = {};
    for (const o of orders) {
      if (!o.uid || !o.amt || isShared(o.st)) continue; // en boletería se usa una misma tarjeta para registrar ventas
      const k = o.uid + '|' + o.op + '|' + o.st + '|' + o.sig + '|' + o.amt; // duplicado = mismo operador + misma pulsera
      const prev = lastBy.get(k);
      const gapS = prev ? (o.t - prev.t) / 1000 : Infinity;
      const solved = !!prev && (refundedIds.has(o.id) || refundedIds.has(prev.id));
      // fuera de la ventana corta solo se muestra si ya fue corregido con reembolso (doble cobro detectado tarde)
      if (prev && (gapS <= cfg.dupWindowSec || (solved && gapS <= cfg.dupSolvedWindowSec))) {
        add(solved ? 'ok' : 'alta', 'Posible duplicado', o, `Misma pulsera, mismo pedido (${money(o.amt)}) dos veces en ${Math.round((o.t - prev.t) / 1000)}s · #${prev.ref} y #${o.ref}${solved ? ' · SOLUCIONADO: uno de los dos fue reembolsado' : ''}`, [prev.id, o.id], { solved });
        if (!solved) (dupBy[o.op] = dupBy[o.op] || []).push(o);
      }
      lastBy.set(k, o);
    }
    for (const op in dupBy) if (dupBy[op].length >= cfg.dupOpMax) { const os = dupBy[op], l = os[os.length - 1]; add('alta', 'Duplicados repetidos', l, `${os.length} cobros duplicados en la noche por ${money(os.reduce((a, o) => a + o.amt, 0))}`, os.map(o => o.id)); }

    // ---- 3. silencios por operador, contra el resto de su barra
    // Solo huecos cerrados: si el operador no vuelve a vender es porque terminó su turno (no es alerta).
    // Hueco = X min sin ventas mientras el resto de su barra siguió vendiendo y, a su ritmo de la hora previa, debería haber hecho ~N pedidos.
    const expected = (ts, i, gapMin) => { let c = 0; for (let j = i; j >= 0 && ts[i] - ts[j] <= 3600e3; j--) c++; return c * gapMin / 60; };
    const stTs = {}; for (const o of orders) (stTs[o.st] = stTs[o.st] || []).push(o);
    const peersBetween = (st, op, a, b) => { let c = 0; for (const o of stTs[st] || []) { if (o.t <= a) continue; if (o.t >= b) break; if (o.op !== op) c++; } return c; };
    for (const k in O) {
      const p = O[k], ts = p.ts; if (ts.length < 20) continue;
      for (let i = 1; i < ts.length; i++) {
        const gap = (ts[i] - ts[i - 1]) / 60000; if (gap < cfg.silenceMin) continue;
        const peers = peersBetween(p.st, p.op, ts[i - 1], ts[i]), exp = expected(ts, i - 1, gap);
        if (peers >= cfg.silenceMinOthers && exp >= cfg.silenceExpMedia)
          add(exp >= cfg.silenceExpAlta ? 'alta' : 'media', 'Operador en silencio', { t: ts[i - 1], st: p.st, op: p.op }, `Sin ventas ${Math.round(gap)} min (${hhmm(ts[i - 1])}–${hhmm(ts[i])}) y después volvió a vender; a su ritmo previo debería haber hecho ~${Math.round(exp)} pedidos. El resto de ${p.st} vendió ${peers}`, [], { tEnd: ts[i] });
      }
    }

    // ---- 4. horas activas y ritmo
    const activeH = ts => { let h = 0; for (let i = 1; i < ts.length; i++) { const g = ts[i] - ts[i - 1]; if (g < cfg.gapBreakMin * 60000) h += g; } return h / 3600e3; };
    for (const k in O) { const p = O[k]; p.hours = activeH(p.ts); p.rate = p.hours > 0 ? p.n / p.hours : 0; p.avgTicket = p.n ? p.amt / p.n : 0; p.priceIdx = p.units ? p.rev / Math.max(1, p.units - p.inv) : 0; }
    for (const st in S) {
      const s = S[st]; const peers = Object.values(O).filter(p => p.st === st && p.hours >= cfg.rhythmMinHours);
      s.medRate = median(peers.map(p => p.rate)); s.priceIdx = s.units ? s.rev / Math.max(1, s.units - s.inv) : 0;
      s.medTicket = median(Object.values(O).filter(p => p.st === st && p.n >= 10).map(p => p.avgTicket));
      if (peers.length >= cfg.rhythmMinOps) for (const p of peers) if (p.rate < s.medRate * cfg.rhythmThr)
        add('baja', 'Ritmo bajo', { t: p.ts[p.ts.length - 1], st, op: p.op }, `${p.n} pedidos en ${p.hours.toFixed(1)} h activas (${p.rate.toFixed(0)}/h) vs mediana de la barra ${s.medRate.toFixed(0)}/h`, []);
    }

    // ---- 5. mix de productos vs su barra, en la misma franja horaria
    // Esperado = precio por unidad del resto de la barra en cada franja, ponderado por las unidades del operador en esa franja.
    const B = cfg.bucketMin * 60000, SB = {}, OB = {};
    for (const o of orders) {
      const b = Math.floor(o.t / B), ks = o.st + '|' + b, ko = o.st + '|' + o.op + '|' + b;
      const s = SB[ks] || (SB[ks] = { rev: 0, u: 0 }), p = OB[ko] || (OB[ko] = { rev: 0, u: 0, st: o.st, op: o.op, b });
      for (const l of o.lines) if (!l.inv) { s.rev += l.q * l.p; s.u += l.q; p.rev += l.q * l.p; p.u += l.q; }
    }
    const expRev = {}, expU = {};
    for (const ko in OB) { const x = OB[ko], s = SB[x.st + '|' + x.b], ru = s.u - x.u; if (ru < 10 || !x.u) continue; const k = x.st + '|' + x.op; expRev[k] = (expRev[k] || 0) + x.u * (s.rev - x.rev) / ru; expU[k] = (expU[k] || 0) + x.u; }
    for (const k in O) {
      const p = O[k], s = S[p.st];
      if (p.units < cfg.mixMinUnits || s.ops.size < 2 || !expU[k]) continue;
      const topShare = Math.max(...Object.values(p.prod)) / p.units;
      if (topShare >= cfg.roleShare) { p.role = Object.entries(p.prod).sort((a, b) => b[1] - a[1])[0][0]; continue; } // rol especial (solo fraperas, solo tarjetas…)
      const exp = expRev[k] / expU[k]; p.expIdx = exp; p.priceRel = exp ? p.priceIdx / exp : 1;
    }
    // desvío sostenido: además del acumulado, la última hora del operador (2 franjas de 30 min) tiene que estar por debajo del umbral
    const opB = {}; for (const ko in OB) { const x = OB[ko]; if (!x.u) continue; (opB[x.st + '|' + x.op] = opB[x.st + '|' + x.op] || []).push(x); }
    const sustained = k => { const arr = (opB[k] || []).sort((a, b) => a.b - b.b); if (!arr.length) return false; const bL = arr[arr.length - 1].b;
      let r = 0, u = 0, er = 0, eu = 0, nb = 0;
      for (const x of arr) { if (x.b <= bL - 2) continue; const s = SB[x.st + '|' + x.b], ru = s.u - x.u; r += x.rev; u += x.u; nb++; if (ru >= 10) { er += x.u * (s.rev - x.rev) / ru; eu += x.u; } }
      if (nb < 2 || u < cfg.mixMinUnits / 3 || !eu || !er) return false;
      return (r / u) / (er / eu) < cfg.priceIdxThr; };
    for (const k in O) {
      const p = O[k], s = S[p.st];
      if (p.priceRel != null && p.priceRel < cfg.priceIdxThr && sustained(k)) add('media', 'Mix barato', { t: p.ts[p.ts.length - 1], st: p.st, op: p.op }, `Precio medio por unidad ${money(p.priceIdx)} vs ${money(p.expIdx)} esperado en ${p.st} para las mismas franjas horarias (${Math.round(p.priceRel * 100)}%); el desvío se mantiene en la última hora`, []);
      if (p.units < cfg.mixMinUnits || s.ops.size < 2 || p.role) continue;
      const restU = s.units - p.units; if (restU < cfg.mixMinUnits) continue;
      for (const prod in p.prod) {
        const u = p.prod[prod]; if (u < cfg.liftMinUnits) continue;
        const share = u / p.units, rest = ((s.prod[prod] || 0) - u) / restU;
        const lift = rest > 0 ? share / rest : Infinity;
        if (lift >= cfg.liftThr && share >= 0.1) add('baja', 'Producto sobre-representado', { t: p.ts[p.ts.length - 1], st: p.st, op: p.op }, `${prod}: ${Math.round(share * 100)}% de sus unidades vs ${Math.round(rest * 100)}% en el resto de ${p.st} (×${isFinite(lift) ? lift.toFixed(1) : '∞'})`, []);
      }
    }

    // ---- 6. invitaciones concentradas
    for (const k in O) {
      const p = O[k], s = S[p.st]; if (p.inv < cfg.invMinUnits || isTable(p.st)) continue;
      const restInvShare = (s.inv - p.inv) / Math.max(1, s.units - p.units);
      const share = p.inv / p.units; const lift = restInvShare > 0 ? share / restInvShare : Infinity;
      if (lift >= cfg.invLiftThr) add('baja', 'Invitaciones concentradas', { t: p.ts[p.ts.length - 1], st: p.st, op: p.op }, `${p.inv} unidades con invitación (${Math.round(share * 100)}% de sus unidades) vs ${(restInvShare * 100).toFixed(1)}% en el resto de ${p.st}`, []);
    }

    // ---- 7. reembolsos
    const refBy = {}, uidIdx = {};
    for (const o of orders) if (o.uid) (uidIdx[o.uid] = uidIdx[o.uid] || []).push(o);
    for (const r of refunds) {
      const o = r.orig; const st = o ? o.st : '?';
      (refBy[r.op] = refBy[r.op] || []).push(r);
      if (o) { const p = O[o.st + '|' + o.op]; if (p) { p.refunds++; p.refundAmt += r.amt; } }
      const late = o ? (r.t - o.t) / 60000 : null;
      // reembolsar con el mismo operador no es alerta (se restringe por configuración).
      // Alerta si se reembolsa más de 10 min después de la venta o si no se vuelve a cobrar a la misma pulsera.
      // Si se vuelve a cobrar (misma pulsera, misma barra, hasta 10 min después del reembolso) = corrección (solucionado).
      let sev = 'baja', why = [];
      const fixCands = o && o.uid ? (uidIdx[o.uid] || []).filter(x => x.id !== o.id && x.st === o.st && x.t > o.t && x.t <= r.t + cfg.refundFixMin * 60000 && !refundedIdsAll.has(x.id)) : [];
      // preferir el cobro posterior al reembolso y del mismo bartender
      const fix = fixCands.sort((x, y) => ((y.t >= r.t) - (x.t >= r.t)) || ((y.op === o.op) - (x.op === o.op)) || (x.t - y.t))[0];
      if (fix) {
        sev = 'ok'; r.fix = true; const pp = O[o.st + '|' + o.op]; if (pp) pp.refundsFix = (pp.refundsFix || 0) + 1;
        why.push(`CORRECCIÓN: se volvió a cobrar #${fix.ref} (${fix.lines.map(l => l.q + '× ' + l.n).join(', ')}, ${money(fix.amt)})${late != null && late > cfg.refundLateMin ? ` · reembolso a los ${Math.round(late)} min de la venta` : ''}`);
      } else if (o) {
        sev = 'media';
        if (late != null && late > cfg.refundLateMin) why.push(`${Math.round(late)} min después de la venta`);
        if (cfg.now == null || cfg.now - r.t > cfg.refundFixMin * 60000) why.push('no se volvió a cobrar a la pulsera');
        else why.push('todavía sin nuevo cobro a la pulsera');
      }
      add(sev, r.fix ? 'Reembolso por corrección' : 'Reembolso', { t: r.t, st, op: r.op }, `${money(r.amt)} reembolsado por ${opName(r.op)}${o ? ` · pedido #${o.ref} de ${opName(o.op)} (${o.lines.map(l => l.q + '× ' + l.n).join(', ')})` : ''}${why.length ? ' · ' + why.join(', ') : ''}`, o ? [o.id] : [], { refund: r.amt });
    }
    for (const op in refBy) if (refBy[op].length > cfg.refundOpMax) { const rs = refBy[op]; add('baja', 'Muchos reembolsos hechos', { t: rs[rs.length - 1].t, st: rs[rs.length - 1].orig?.st || '?', op }, `Hizo ${rs.length} reembolsos por ${money(rs.reduce((a, r) => a + r.amt, 0))}`, []); }
    // ventas reembolsadas por bartender (todas sus barras)
    const bySeller = {};
    for (const r of refunds) if (r.orig && !r.fix) (bySeller[r.orig.op] = bySeller[r.orig.op] || []).push(r); // las correcciones no cuentan
    for (const op in bySeller) if (bySeller[op].length >= cfg.refundSellerMax) { const rs = bySeller[op], o = rs[rs.length - 1].orig; add('media', 'Ventas reembolsadas', o, `${rs.length} ventas suyas fueron reembolsadas por ${money(rs.reduce((a, r) => a + r.amt, 0))}`, rs.map(r => r.orig.id)); }

    // ---- 8. PIN compartido: mismo operador en dos dispositivos a la vez
    const byOp = {};
    for (const o of orders) (byOp[o.op] = byOp[o.op] || []).push(o);
    for (const op in byOp) {
      const os = byOp[op]; let flagged = 0;
      for (let i = 1; i < os.length && flagged < 3; i++) if (os[i].dev !== os[i - 1].dev && os[i].t - os[i - 1].t < cfg.pinWindowSec * 1000 && os[i].st !== os[i - 1].st) {
        add('media', 'Operador en 2 lugares', os[i], `Vendió en ${os[i - 1].st} (${hhmm(os[i - 1].t)}) y en ${os[i].st} (${hhmm(os[i].t)}) con ${Math.round((os[i].t - os[i - 1].t) / 1000)}s de diferencia, desde dispositivos distintos — ¿PIN compartido?`, [os[i - 1].id, os[i].id]); flagged++;
      }
    }

    // ---- 9. pulsera recurrente con un mismo operador
    const byUid = {};
    for (const o of orders) if (o.uid && !isShared(o.st) && !isTable(o.st)) (byUid[o.uid] = byUid[o.uid] || []).push(o);
    for (const uid in byUid) {
      const os = byUid[uid]; if (os.length < cfg.regularMinOrders) continue;
      const c = {}; os.forEach(o => c[o.op] = (c[o.op] || 0) + 1);
      const [top, n] = Object.entries(c).sort((a, b) => b[1] - a[1])[0];
      if (n / os.length >= cfg.regularShare) { const last = os[os.length - 1]; add('media', 'Pulsera recurrente', { t: last.t, st: last.st, op: top }, `Una misma pulsera (${uid.slice(0, 8)}) compró ${n} de ${os.length} veces a este operador, por ${money(os.reduce((a, o) => a + o.amt, 0))}`, os.map(o => o.id).slice(0, 20), { uid }); }
    }

    // ---- puntaje por operador
    for (const a of alerts) { const p = O[a.st + '|' + a.op] || Object.values(O).find(x => x.op === a.op); if (p) { p.alerts++; p.score += SEV[a.sev]; } }
    const ops = Object.values(O).map(p => Object.assign({}, p, { ts: undefined, devs: p.devs.size, prod: undefined, top: Object.entries(p.prod).sort((a, b) => b[1] - a[1]).slice(0, 3) })).sort((a, b) => b.score - a.score || b.amt - a.amt);
    const stations = Object.values(S).map(s => ({ st: s.st, n: s.n, amt: s.amt, units: s.units, inv: s.inv, ops: s.ops.size, medRate: s.medRate, medTicket: s.medTicket, priceIdx: s.priceIdx, last: s.ts[s.ts.length - 1], first: s.ts[0] })).sort((a, b) => b.amt - a.amt);
    alerts.sort((a, b) => SEV[b.sev] - SEV[a.sev] || b.t - a.t);
    const kpis = { orders: orders.length, amt: orders.reduce((a, o) => a + o.amt, 0), refunds: refunds.length, refundAmt: refunds.reduce((a, r) => a + r.amt, 0), ops: ops.length, alta: alerts.filter(a => a.sev === 'alta').length, media: alerts.filter(a => a.sev === 'media').length, baja: alerts.filter(a => a.sev === 'baja').length, solved: alerts.filter(a => a.sev === 'ok').length, first: orders[0]?.t, last: orders[orders.length - 1]?.t };
    return { alerts, ops, stations, kpis, cfg };
  }
  root.ControlEngine = { analyze, DEF, norm };
})(typeof window !== 'undefined' ? window : globalThis);

const ControlEngine = globalThis.ControlEngine;
