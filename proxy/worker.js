// Gofun · Intermediario de APIs Easygoband (Cloudflare Worker)
//
// Los paneles (Gestión de Pedidos, Control de Barras) llaman a este Worker en vez de a Easygoband.
// En el header x-api-key mandan un TOKEN DE PANEL (no la key real). El Worker valida el token
// del local y reenvía la consulta a Easygoband con la key real, que solo vive acá como secreto.
//
//   GET https://<worker>/<local>/ego/devices/orders?...   -> https://api-ego.easygoband.com/prod-v2/devices/orders?...
//   GET https://<worker>/<local>/tk/transactions?...      -> https://toolkit.easygoband.com/prod-v2/transactions?...
//
// Alertas de Telegram (tarea programada, cada 1 minuto): ver sección "ALERTAS" más abajo.
//
// Secretos / variables (Cloudflare → Worker → Settings → Variables and Secrets):
//   VENUES           (secreto) JSON: {"lamagica": {"key": "<key Easygoband>", "token": "<token del panel>"}, ...}
//   ALLOWED_ORIGINS  (texto)   orígenes permitidos separados por coma. Default: https://gofun-ar.github.io
//   TG_TOKEN         (secreto) token del bot de Telegram (BotFather)
//   TG_CHAT          (texto)   chat ID donde llegan las alertas (grupo: número negativo)
//   ALERTS           (texto, opcional) JSON por local: {"*":{"sev":"media","beat":60,"endMin":60,"excl":"Oficina"},"jet":{"chatLocal":"-100..."},"<local>":{"off":true}}  (beat: 0 apaga el aviso de inicio y de cierre; endMin: minutos sin ventas para el cierre)
//                    chat = grupo general (por defecto TG_CHAT); chatLocal = grupo propio del local, recibe lo mismo además del general
//   DB               (enlace D1) base gofun_control: guarda cursor, pedidos de la jornada, alertas enviadas, marcas de Controlado y el cierre de cada noche
//   VENUE_<LOCAL>    (secreto, opcional) un local por secreto: {"key": "...", "token": "..."}; se suma a VENUES sin tocarlo
//   ENC_KEY          (secreto, opcional) texto largo y secreto: cifra las keys de los locales que se dan de alta desde el historial (tabla D1 venues)
//   GOFUN_API_KEY    (secreto) apikey de la API backoffice de Gofun, con permiso de escritura. Sirve para TODOS los eventos: el código la usa solo en el evento 502 (catálogo automático de Samsara)
//   ADMIN_TOKEN      (secreto) clave para leer el historial de cierres (/todos/control/cierre); no la tienen los paneles de los locales
//
// Seguridad:
//   - Hacia Easygoband: solo GET y solo las rutas de lectura listadas en ALLOW: nadie puede crear pedidos, recargas ni reembolsos.
//     El único POST es /<local>/control/marks, que escribe en la base D1 propia (marcas de "Controlado"), nunca en Easygoband.
//   - La key de Easygoband nunca sale del Worker. Si un token se filtra, se cambia en VENUES y en el JSON
//     del repo, sin pedirle nada a Easygoband.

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


const UPSTREAM = {
  ego: 'https://api-ego.easygoband.com/prod-v2',
  tk: 'https://toolkit.easygoband.com/prod-v2',
};

// rutas de solo lectura permitidas, por API
const ALLOW = {
  ego: [/^\/devices\/orders$/, /^\/devices\/operators$/, /^\/devices\/configuration$/],
  tk: [/^\/transactions$/, /^\/user\/[A-Za-z0-9-]+$/],   // /user/{id}: nombre del tag (skills de mesas)
};

// Respuestas con lista de campos permitidos: sale solo lo que usan los paneles y los skills.
// Un campo nuevo de Easygoband no sale hasta agregarlo acá.
const pick = (o, keys) => { const r = {}; if (o && typeof o === 'object') for (const k of keys) if (k in o) r[k] = o[k]; return r; };
const pickAll = (a, keys) => (Array.isArray(a) ? a.map(x => pick(x, keys)) : []);
const cleanOperators = d => pickAll(Array.isArray(d) ? d : (d && (d.operators || d.data)), ['id', 'name', 'surname', 'profile_id', 'station_id']);
const cleanConfiguration = d => ({
  event: pick(d && d.event, ['id', 'name', 'currency_symbol', 'end_date', 'created_at']),
  catalogs: (d && d.catalogs) || [],
  stations: pickAll(d && d.stations, ['id', 'name', 'type', 'event_id', 'zone', 'catalog', 'payment_method_ids', 'hidden']),
  profiles: pickAll(d && d.profiles, ['id', 'name', 'event_id', 'hidden']),
  access_groups: pickAll(d && d.access_groups, ['id', 'name', 'event_id', 'hidden']),
  payment_methods: pickAll(d && d.payment_methods, ['id', 'name', 'type']),
});
const cleanUser = d => ({ user: pick(d && d.user, ['id', 'name', 'surname']) });   // los skills de Jet solo usan el nombre
const CLEAN = {
  ego: [[/^\/devices\/operators$/, cleanOperators], [/^\/devices\/configuration$/, cleanConfiguration]],
  tk: [[/^\/user\//, cleanUser]],
};

const DEFAULT_ORIGINS = 'https://gofun-ar.github.io';

function corsHeaders(origin, env) {
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
  const h = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'x-api-key, Accept, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  // "*" en ALLOWED_ORIGINS habilita cualquier origen (útil para probar desde un archivo local)
  if (origin && (allowed.includes('*') || allowed.includes(origin))) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(status, body, cors) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors } });
}

// comparación en tiempo constante para no filtrar el token por tiempos de respuesta
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const RETIRED = ['jones']; // locales que dejaron de usar el sistema: sin panel, sin alertas, sin cierre
function loadVenues(env) {
  try { const v = typeof env.VENUES === 'string' ? JSON.parse(env.VENUES) : (env.VENUES || {}); for (const k of Object.keys(env)) { if (!/^VENUE_[A-Z0-9]+$/.test(k)) continue; try { v[k.slice(6).toLowerCase()] = typeof env[k] === 'string' ? JSON.parse(env[k]) : env[k]; } catch {} } for (const r of RETIRED) delete v[r]; return v; }
  catch { return null; }
}

// =====================================================================================
// ALERTAS — tarea programada (Cron Trigger "* * * * *")
// Cada minuto, por local: baja los pedidos nuevos desde el último cursor, los guarda en D1,
// trae reembolsos (Toolkit), corre el mismo motor del panel y manda a Telegram las alertas nuevas.
// Jornada 8:00 a 8:00 (hora Argentina). Una alerta se manda una sola vez por jornada.
// =====================================================================================
// ---- locales dados de alta desde el historial (tabla D1 "venues")
// Los locales de VENUES / VENUE_<LOCAL> siempre mandan: si D1 falla o no hay ENC_KEY, todo sigue como antes.
const te = new TextEncoder(), td = new TextDecoder();
const toB64 = u8 => btoa(String.fromCharCode(...u8));
const fromB64 = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
async function aesKey(env) {
  if (!env.ENC_KEY) return null;
  return crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', te.encode(String(env.ENC_KEY))), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function sealKey(env, text) {
  const k = await aesKey(env); if (!k) throw new Error('Falta el secreto ENC_KEY en el Worker');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return toB64(iv) + '.' + toB64(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, te.encode(text))));
}
async function openKey(env, sealed) {
  const k = await aesKey(env); if (!k) return null;
  const [a, b] = String(sealed).split('.');
  return td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(a) }, k, fromB64(b)));
}
const VCACHE = { t: 0, rows: [] };
async function dbVenues(env) {
  if (!env.DB || !env.ENC_KEY) return [];
  const now = Date.now();
  if (now - VCACHE.t < 30000) return VCACHE.rows;
  try {
    await ensureSchema(env);
    const { results } = await env.DB.prepare('SELECT slug, name, key_enc, token, chat, stations, poll, start_seq FROM venues WHERE active = 1').all();
    const rows = [];
    for (const r of results || []) {
      try { rows.push({ slug: r.slug, name: r.name, key: await openKey(env, r.key_enc), token: r.token, chat: r.chat || '', stations: JSON.parse(r.stations || '[]'), poll: r.poll, startSeq: r.start_seq }); } catch { /* fila ilegible: se ignora */ }
    }
    VCACHE.t = now; VCACHE.rows = rows; return rows;
  } catch { VCACHE.t = now - 25000; return VCACHE.rows; } // si D1 falla se reintenta en ~5 s con lo último que había
}
async function getVenues(env) {
  const base = loadVenues(env); if (!base) return base;
  const v = Object.assign({}, base);
  for (const r of await dbVenues(env)) if (!v[r.slug] && r.key) v[r.slug] = { key: r.key, token: r.token, name: r.name, chat: r.chat, db: true, stations: r.stations, poll: r.poll, startSeq: r.startSeq };
  for (const x of RETIRED) delete v[x];
  return v;
}

const NAMES = { jet: 'Jet', lacity: 'La City', lamagica: 'La Mágica', rocabruja: 'Roca Bruja', tokyo: 'Tokyo' };
const SEVN = { alta: 3, media: 2, baja: 1, ok: 0 };
const PANEL_URL = 'https://gofun-ar.github.io/Pedidos/control.html?v=';
const UA = { 'User-Agent': 'gofun-control/1.0', 'Accept': 'application/json' };

const jornadaOf = now => { const d = new Date(now - 11 * 3600e3).toISOString().slice(0, 10); const from = Date.parse(d + 'T11:00:00Z'); return { d, from, to: from + 864e5 }; };
const hhmmAR = t => new Date(t - 3 * 3600e3).toISOString().slice(11, 16);
const moneyAR = v => '$' + Math.round(v).toLocaleString('es-AR');
const alertKey = a => [a.rule === 'Reembolso por corrección' ? 'Reembolso' : a.rule, a.st, a.op, a.live ? 'live' : '', a.ev[0] || (a.rule === 'Barra en silencio' ? a.t : '')].join('|');

function alertsConf(env, venue, v) {
  let all = {}; try { all = env.ALERTS ? (typeof env.ALERTS === 'string' ? JSON.parse(env.ALERTS) : env.ALERTS) : {}; } catch { all = {}; }
  const c = Object.assign({ sev: 'media', beat: 60, endMin: 60, excl: 'Oficina', chat: env.TG_CHAT || '', name: (v && v.name) || NAMES[venue] || venue, chatLocal: (v && v.chat) || '' }, all['*'] || {}, all[venue] || {});
  // destinos: el grupo general (chat) más el grupo del local (chatLocal); se aceptan varios separados por coma
  c.chat = [...new Set([c.chat, c.chatLocal].flatMap(x => Array.isArray(x) ? x : String(x || '').split(',')).map(x => String(x).trim()).filter(Boolean))];
  return c;
}

async function up(v, base, path) {
  const r = await fetch(UPSTREAM[base] + path, { headers: { 'x-api-key': v.key, ...UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} en ${base}${path.split('?')[0]}`);
  return r.json();
}
const firstAfter = async (v, seq) => (await up(v, 'ego', `/devices/orders?limit=1&offset=0&force_filter_by_device=false&sequence=${seq}`)).data?.[0];
async function findStartSeq(v, fromMs) {
  let lo = 0, hi = 2e9; const top = await firstAfter(v, 0); if (top) lo = top.sequence - 1;
  let probe = lo + 1e6;
  for (let i = 0; i < 12; i++) { const o = await firstAfter(v, probe); if (!o || Date.parse(o.created_at) >= fromMs) { hi = probe; break; } lo = probe; probe += 1e6 * (i + 1); }
  for (let i = 0; i < 40 && hi - lo > 50; i++) { const mid = Math.floor((lo + hi) / 2); const o = await firstAfter(v, mid); if (!o || Date.parse(o.created_at) >= fromMs) hi = mid; else lo = mid; }
  return lo;
}
// solo los campos que usa el motor (norm)
const compactOrder = o => ({
  id: o.id, reference: o.reference, sequence: o.sequence, created_at: o.created_at,
  station: o.station ? { id: o.station.id, name: o.station.name } : null, operator_id: o.operator_id, device_id: o.device_id,
  order_payments: (o.order_payments || []).map(p => ({ user_id: p.user_id, external_id: p.external_id, amount: p.amount })),
  order_lines: (o.order_lines || []).map(l => {
    const x = { name: l.name, item_id: l.item_id, quantity: l.quantity, price: l.price };
    if (l.parent_order_line_id) x.parent_order_line_id = l.parent_order_line_id;
    if ((l.order_line_invitations || []).length) x.order_line_invitations = l.order_line_invitations.map(i => ({ quantity: i.quantity, invitation_name: i.invitation_name }));
    return x;
  }),
});
const compactRefund = t => ({ id: t.id, type: t.type, moment: t.moment, amount: t.amount, operator: t.operator, user_id: t.user_id, original_transaction_id: t.original_transaction_id });

// baja pedidos desde el cursor `seq` hasta el final (o fin de jornada)
async function pullOrders(v, seq, win, excl, maxPages = 40) {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    const j = await up(v, 'ego', `/devices/orders?limit=1000&offset=0&force_filter_by_device=false&sequence=${seq}`);
    const d = j.data || []; if (!d.length) break;
    let past = false;
    for (const o of d) {
      const t = Date.parse(o.created_at);
      if (t >= win.to) { past = true; break; }
      seq = o.sequence;
      if (t >= win.from && !excl.includes((o.station?.name || '').toLowerCase())) out.push(compactOrder(o));
    }
    if (past || !j.meta?.has_next) break;
  }
  return { orders: out, seq };
}
async function pullRefunds(v, sinceMs, win) {
  const out = [];
  for (let off = 0, i = 0; i < 50; i++) {
    const j = await up(v, 'tk', `/transactions?limit=1000&offset=${off}&notified_since=${encodeURIComponent(new Date(sinceMs).toISOString())}`);
    const d = j.transactions || []; if (!d.length) break;
    for (const t of d) { const m = Date.parse(t.moment); if (t.type === 'ORDER_REFUND' && m >= win.from && m < win.to) out.push(compactRefund(t)); }
    off += d.length; if (d.length < 1000) break;
    if (Date.parse(d[d.length - 1].notified || d[d.length - 1].moment) > win.to + 2 * 3600e3) break; // vienen ordenadas por notificación
  }
  return out;
}
async function loadOps(v) {
  const arr = await up(v, 'ego', '/devices/operators');
  const list = Array.isArray(arr) ? arr : (arr.operators || []); const ops = {};
  for (const o of list) ops[o.id] = { n: [o.name, o.surname].filter(Boolean).join(' ') || null }; // nunca se guarda el PIN
  return ops;
}

async function tgSend(env, chat, text) {
  if (Array.isArray(chat)) { let ok = false; for (const c of chat) if (await tgSend(env, c, text)) ok = true; return ok; } // ok si llegó al menos a un grupo
  if (!env.TG_TOKEN || !chat) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }) });
    return r.ok;
  } catch { return false; }
}
const fmtAlert = a => `${a.sev === 'alta' ? '🔴' : a.sev === 'media' ? '🟠' : '🟡'} ${a.rule} · ${a.st}${a.op ? ' · ' + a.opName : ''}\n${a.msg}`;

// ---- D1
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS ctl_state (venue TEXT PRIMARY KEY, data TEXT)',
  'CREATE TABLE IF NOT EXISTS ctl_chunks (venue TEXT, jornada TEXT, kind TEXT, t INTEGER, data TEXT)',
  'CREATE INDEX IF NOT EXISTS ctl_chunks_v ON ctl_chunks (venue, jornada, kind)',
  'CREATE TABLE IF NOT EXISTS ctl_sent (venue TEXT, jornada TEXT, k TEXT, t INTEGER, PRIMARY KEY (venue, jornada, k))',
  'CREATE TABLE IF NOT EXISTS ctl_marks (venue TEXT, jornada TEXT, id TEXT, at INTEGER, hold INTEGER, t INTEGER, PRIMARY KEY (venue, jornada, id))',
  'CREATE INDEX IF NOT EXISTS ctl_marks_t ON ctl_marks (venue, jornada, t)',
  // estado servido / reembolsado de Gestión de Pedidos, compartido entre pantallas del mismo local
  'CREATE TABLE IF NOT EXISTS kds_state (venue TEXT, id TEXT, st TEXT, at INTEGER, seen INTEGER, auto INTEGER, t INTEGER, PRIMARY KEY (venue, id))',
  'CREATE INDEX IF NOT EXISTS kds_state_t ON kds_state (venue, t)',
  // locales dados de alta desde el historial (la key de Easygoband se guarda cifrada con ENC_KEY)
  'CREATE TABLE IF NOT EXISTS venues (slug TEXT PRIMARY KEY, name TEXT, key_enc TEXT, token TEXT, chat TEXT, stations TEXT, poll INTEGER, start_seq INTEGER, active INTEGER, created INTEGER)',
];
const ensureSchema = env => env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
async function getState(env, venue) { const r = await env.DB.prepare('SELECT data FROM ctl_state WHERE venue = ?').bind(venue).first(); return r ? JSON.parse(r.data) : {}; }
const putState = (env, venue, s) => env.DB.prepare('INSERT INTO ctl_state (venue, data) VALUES (?, ?) ON CONFLICT(venue) DO UPDATE SET data = excluded.data').bind(venue, JSON.stringify(s)).run();
async function addChunk(env, venue, j, kind, items, now) {
  // trozos de ≤600 elementos (cada fila de D1 admite hasta ~2 MB)
  const st = [];
  for (let i = 0; i < items.length; i += 600) st.push(env.DB.prepare('INSERT INTO ctl_chunks (venue, jornada, kind, t, data) VALUES (?, ?, ?, ?, ?)').bind(venue, j, kind, now, JSON.stringify(items.slice(i, i + 600))));
  if (st.length) await env.DB.batch(st);
}
async function readChunks(env, venue, j, kind) {
  const { results } = await env.DB.prepare('SELECT data FROM ctl_chunks WHERE venue = ? AND jornada = ? AND kind = ?').bind(venue, j, kind).all();
  const m = new Map(); for (const r of results) for (const x of JSON.parse(r.data)) m.set(x.id, x);
  return [...m.values()];
}

// ---- una corrida para un local
async function runVenue(env, venue, v, now) {
  const conf = alertsConf(env, venue, v);
  if (conf.off) return { venue, off: true };
  const win = jornadaOf(now);
  let s = await getState(env, venue);
  if (s.lock && s.lock > now) return { venue, skipped: 'en curso' };
  if (s.j !== win.d) { // jornada nueva: se guarda el cierre de la anterior, se borra lo anterior y se mantiene el cursor
    if (s.j && s.n) { try { s.cierre = { j: s.j, ...(await cierreFromChunks(env, venue, s, conf)) }; } catch (e) { s.cierre = { j: s.j, error: e.message }; } }
    await env.DB.batch([
      env.DB.prepare('DELETE FROM ctl_chunks WHERE venue = ? AND jornada <> ?').bind(venue, win.d),
      env.DB.prepare('DELETE FROM ctl_sent WHERE venue = ? AND jornada <> ?').bind(venue, win.d),
    ]);
    s = { j: win.d, cierre: s.cierre, seq: s.seq ?? null, n: 0, nRef: 0, last: 0, rfAt: 0, opsAt: 0, ops: {}, beat: 0, primed: false, sent: 0 };
  }
  s.lock = now + 4 * 60e3; s.run = now; await putState(env, venue, s);
  const res = { venue, j: win.d };
  try {
    const excl = String(conf.excl || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (s.seq == null) s.seq = await findStartSeq(v, win.from);
    const p = await pullOrders(v, s.seq, win, excl);
    s.seq = p.seq; res.nuevos = p.orders.length;
    if (p.orders.length) { await addChunk(env, venue, win.d, 'o', p.orders, now); s.n += p.orders.length; s.last = Math.max(s.last || 0, ...p.orders.map(o => Date.parse(o.created_at))); }
    if (!s.n) { res.idle = 'sin pedidos en la jornada'; return res; }
    if (!s.last || (now - s.last > 4 * 3600e3 && s.endLast === s.last)) { res.idle = 'local cerrado (sin ventas hace 4 h)'; return res; }

    if (now - (s.opsAt || 0) > 30 * 60e3) { try { s.ops = await loadOps(v); s.opsAt = now; } catch (e) { res.opsErr = e.message; } }
    const refunds = await readChunks(env, venue, win.d, 'r');
    try {
      const known = new Set(refunds.map(r => r.id));
      const rf = (await pullRefunds(v, Math.max(win.from, (s.rfAt || win.from) - 15 * 60e3), win)).filter(r => !known.has(r.id));
      if (rf.length) { await addChunk(env, venue, win.d, 'r', rf, now); refunds.push(...rf); }
      s.rfAt = now; s.refErr = '';
    } catch (e) { s.refErr = e.message; }

    const orders = await readChunks(env, venue, win.d, 'o');
    const out = ControlEngine.analyze(orders, refunds, s.ops || {}, Object.assign({}, conf.thr || {}, { now }));
    const k = out.kpis; res.kpis = { orders: k.orders, amt: k.amt, alta: k.alta, media: k.media, baja: k.baja, refunds: k.refunds };

    const min = SEVN[conf.sev] || 3;
    const { results } = await env.DB.prepare('SELECT k FROM ctl_sent WHERE venue = ? AND jornada = ?').bind(venue, win.d).all();
    const sent = new Set(results.map(r => r.k));
    // un reembolso espera 10 min antes de avisar: si en ese lapso se vuelve a cobrar a la pulsera es una corrección
    const holdRef = a => a.rule === 'Reembolso' && now - a.t < (ControlEngine.DEF.refundFixMin || 10) * 60e3;
    let fresh = out.alerts.filter(a => SEVN[a.sev] >= min && !sent.has(alertKey(a)) && !holdRef(a));
    // un silencio que ya se avisó EN CURSO no se vuelve a mandar cuando la barra retoma: se marca sin enviar
    const echo = fresh.filter(a => a.rule === 'Barra en silencio' && !a.live && sent.has(alertKey(Object.assign({}, a, { live: true }))));
    fresh = fresh.filter(a => !echo.includes(a));
    const markSent = list => list.length ? env.DB.batch(list.map(a => env.DB.prepare('INSERT OR IGNORE INTO ctl_sent (venue, jornada, k, t) VALUES (?, ?, ?, ?)').bind(venue, win.d, alertKey(a), now))) : null;
    const head = `${conf.name} — ${hhmmAR(now)}`;
    const link = `\n\nPanel: ${PANEL_URL}${venue}`;

    if (echo.length) await markSent(echo);
    if (!s.primed) {
      // primera vez que se analiza esta jornada: si la noche ya venía de antes (deploy o corte), no se manda todo el historial
      s.primed = true;
      if (now - k.first > 30 * 60e3 && fresh.length) {
        if (await tgSend(env, conf.chat, `ℹ️ ${head}\nMonitoreo automático iniciado con la noche en curso: ${k.orders} pedidos, ${fresh.length} alertas previas (alta ${k.alta} · media ${k.media}). Las nuevas llegan acá; las anteriores están en el panel.`)) { await markSent(fresh); s.sent += fresh.length; }
        s.beat = now; s.beatLink = win.d; res.enviadas = 0; res.previas = fresh.length; return res;
      }
    }
    // duplicado ya avisado que después se reembolsó, o reembolso avisado que después se volvió a cobrar: aviso de "solucionado" (una sola vez)
    const fixed = out.alerts.filter(a => a.sev === 'ok' && (a.rule === 'Posible duplicado' || a.rule === 'Reembolso por corrección') && sent.has(alertKey(a)) && !sent.has(alertKey(a) + '|ok'));
    if (fixed.length) {
      const txt = fixed.slice(0, 8).map(a => `✅ Solucionado · ${a.rule} · ${a.st}${a.op ? ' · ' + a.opName : ''}\n${a.msg}`).join('\n\n');
      if (await tgSend(env, conf.chat, `${conf.name} — ${hhmmAR(now)}\n\n${txt}`)) await env.DB.batch(fixed.map(a => env.DB.prepare('INSERT OR IGNORE INTO ctl_sent (venue, jornada, k, t) VALUES (?, ?, ?, ?)').bind(venue, win.d, alertKey(a) + '|ok', now)));
    }
    if (fresh.length) {
      const lines = fresh.sort((a, b) => SEVN[b.sev] - SEVN[a.sev] || a.t - b.t).slice(0, 8).map(fmtAlert);
      if (fresh.length > 8) lines.push(`…y ${fresh.length - 8} más en el panel`);
      if (await tgSend(env, conf.chat, `⚠️ ${head}\n\n${lines.join('\n\n')}`)) { await markSent(fresh); s.sent += fresh.length; res.enviadas = fresh.length; }
      else res.tgErr = 'no se pudo enviar a Telegram';
    }
    // avisos de estado (conf.beat en 0 los apaga): uno al iniciar la noche y uno al cierre
    if (+conf.beat) {
      const stats = `${k.orders} pedidos · ${moneyAR(k.amt)} · alertas ${k.alta}/${k.media}/${k.baja}${s.refErr ? ' · sin reembolsos: ' + s.refErr : ''}`;
      if (!s.beat) {
        if (await tgSend(env, conf.chat, `✅ ${head} · monitoreo activo · ${stats}${link}`)) { s.beat = now; s.beatLink = win.d; }
      }
      // cierre: pasaron endMin minutos (60) sin ventas en ninguna estación; si después vuelven las ventas, se vuelve a armar
      const endMs = (+conf.endMin || 60) * 60e3;
      if (s.last && now - s.last >= endMs && s.endLast !== s.last) {
        if (await tgSend(env, conf.chat, `🌙 ${head} · cierre de la noche · última venta ${hhmmAR(s.last)} · ${stats}${link}`)) { s.endLast = s.last; res.cierreAviso = true; }
      }
    }
    return res;
  } catch (e) {
    res.error = e.message; s.err = e.message; s.errAt = now; return res;
  } finally {
    s.lock = 0; s.res = res; await putState(env, venue, s);
  }
}

async function runAll(env, now = Date.now()) {
  const venues = (await getVenues(env)) || {};
  if (!env.DB) return [{ error: 'Falta el enlace D1 "DB"' }];
  await ensureSchema(env);
  const out = [];
  for (const [name, v] of Object.entries(venues)) {
    if (!v || !v.key) continue;
    try { out.push(await runVenue(env, name, v, now)); } catch (e) { out.push({ venue: name, error: e.message }); }
  }
  return out;
}

// prueba sin guardar nada: analiza una noche entera (date=AAAA-MM-DD) y devuelve el resumen
async function dryRun(v, date, excl = ['oficina']) {
  const win = jornadaOf(Date.parse(date + 'T15:00:00Z'));
  const seq = await findStartSeq(v, win.from);
  const { orders } = await pullOrders(v, seq, win, excl, 60);
  const refunds = await pullRefunds(v, win.from, win);
  const ops = await loadOps(v);
  const out = ControlEngine.analyze(orders, refunds, ops, {});
  const bySev = s => out.alerts.filter(a => a.sev === s);
  return { jornada: win.d, kpis: out.kpis, ejemplo: [...bySev('alta'), ...bySev('media')].slice(0, 6).map(fmtAlert) };
}

// =====================================================================================
// CIERRE — resumen de cada noche guardado en D1 para análisis posterior
// (evolución de cada operador semana a semana, comparar locales, cruzar con los faltantes de Wisk).
// Se arma solo al pasar las 8:00, con los pedidos que el servidor ya bajó durante la noche, y se puede
// reconstruir cualquier fecha desde Easygoband con /<local>/control/cierre/rebuild?date=AAAA-MM-DD.
// =====================================================================================
const semanaOf = d => { const t = Date.parse(d + 'T12:00:00Z'), wd = (new Date(t).getUTCDay() + 6) % 7; return new Date(t - wd * 864e5).toISOString().slice(0, 10); }; // lunes de esa semana
const CIE = {
  noche: ['venue', 'jornada', 'semana', 'pedidos', 'ventas', 'unidades', 'invitaciones', 'reembolsos', 'monto_reemb', 'operadores', 'barras', 'alta', 'media', 'baja', 'solucionadas', 'controlados', 'primera', 'ultima'],
  operadores: ['venue', 'jornada', 'semana', 'op_id', 'operador', 'barra', 'pedidos', 'ventas', 'unidades', 'ticket', 'horas', 'ped_hora', 'precio_vs_barra', 'invitaciones', 'reembolsos', 'monto_reemb', 'correcciones', 'alertas', 'alta', 'media', 'baja', 'puntaje', 'controlados'],
  barras: ['venue', 'jornada', 'semana', 'barra', 'pedidos', 'ventas', 'unidades', 'invitaciones', 'operadores', 'reembolsos', 'monto_reemb', 'alta', 'media', 'baja', 'controlados', 'primera', 'ultima'],
  alertas: ['venue', 'jornada', 'semana', 'hora', 'sev', 'regla', 'barra', 'op_id', 'operador', 'detalle', 'monto'],
};
const CIE_TABLE = { noche: 'cie_noche', operadores: 'cie_operador', barras: 'cie_barra', alertas: 'cie_alerta' };
const CIE_SCHEMA = Object.entries(CIE).flatMap(([k, cols]) => [`CREATE TABLE IF NOT EXISTS ${CIE_TABLE[k]} (${cols.join(', ')})`, `CREATE INDEX IF NOT EXISTS ${CIE_TABLE[k]}_vj ON ${CIE_TABLE[k]} (venue, jornada)`]);

function buildCierre(venue, j, orders, refunds, ops, marks, thr) {
  const out = ControlEngine.analyze(orders, refunds, ops || {}, Object.assign({}, thr || {}));
  const sem = semanaOf(j), r1 = v => Math.round((v || 0) * 10) / 10, r0 = v => Math.round(v || 0);
  const byId = new Map(orders.map(o => [o.id, o]));
  const ctlOk = new Set((marks || []).filter(m => m.at && !m.hold).map(m => m.id));
  const ctlBy = {}, ctlSt = {};
  for (const id of ctlOk) { const o = byId.get(id); if (!o) continue; const st = o.station?.name || '?'; ctlBy[st + '|' + o.operator_id] = (ctlBy[st + '|' + o.operator_id] || 0) + 1; ctlSt[st] = (ctlSt[st] || 0) + 1; }
  const sevBy = {}, sevSt = {};
  for (const a of out.alerts) { if (a.sev === 'ok') continue; const k = a.st + '|' + a.op; (sevBy[k] = sevBy[k] || { alta: 0, media: 0, baja: 0 })[a.sev]++; (sevSt[a.st] = sevSt[a.st] || { alta: 0, media: 0, baja: 0 })[a.sev]++; }
  const rfSt = {}; for (const p of out.ops) { const x = rfSt[p.st] = rfSt[p.st] || { n: 0, amt: 0 }; x.n += p.refunds || 0; x.amt += p.refundAmt || 0; }
  const z = { alta: 0, media: 0, baja: 0 };
  const operadores = out.ops.map(p => { const s = sevBy[p.st + '|' + p.op] || z; return [venue, j, sem, p.op || '', p.opName, p.st, p.n, r0(p.amt), p.units, r0(p.avgTicket), r1(p.hours), r1(p.rate), p.priceRel != null ? Math.round(p.priceRel * 100) : null, p.inv, p.refunds, r0(p.refundAmt), p.refundsFix || 0, p.alerts, s.alta, s.media, s.baja, p.score, ctlBy[p.st + '|' + p.op] || 0]; });
  const barras = out.stations.map(s => { const a = sevSt[s.st] || z, rf = rfSt[s.st] || { n: 0, amt: 0 }; return [venue, j, sem, s.st, s.n, r0(s.amt), s.units, s.inv, s.ops, rf.n, r0(rf.amt), a.alta, a.media, a.baja, ctlSt[s.st] || 0, hhmmAR(s.first), hhmmAR(s.last)]; });
  const alertas = out.alerts.map(a => [venue, j, sem, hhmmAR(a.t), a.sev, a.rule, a.st, a.op || '', a.op ? a.opName : '', a.msg, a.refund != null ? r0(a.refund) : null]);
  const k = out.kpis;
  const noche = [[venue, j, sem, k.orders, r0(k.amt), out.stations.reduce((x, s) => x + s.units, 0), out.stations.reduce((x, s) => x + s.inv, 0), k.refunds, r0(k.refundAmt), new Set(out.ops.map(p => p.op)).size, out.stations.length, k.alta, k.media, k.baja, k.solved, ctlOk.size, k.first ? hhmmAR(k.first) : null, k.last ? hhmmAR(k.last) : null]];
  return { noche, operadores, barras, alertas };
}

async function saveCierre(env, venue, j, rows) {
  await env.DB.batch(CIE_SCHEMA.map(s => env.DB.prepare(s)));
  const st = Object.keys(CIE).map(k => env.DB.prepare(`DELETE FROM ${CIE_TABLE[k]} WHERE venue = ? AND jornada = ?`).bind(venue, j));
  for (const k of Object.keys(CIE)) for (const r of rows[k]) st.push(env.DB.prepare(`INSERT INTO ${CIE_TABLE[k]} (${CIE[k].join(', ')}) VALUES (${CIE[k].map(() => '?').join(', ')})`).bind(...r.map(x => x === undefined ? null : x)));
  for (let i = 0; i < st.length; i += 400) await env.DB.batch(st.slice(i, i + 400));
  return { pedidos: rows.noche[0]?.[3] || 0, operadores: rows.operadores.length, barras: rows.barras.length, alertas: rows.alertas.length };
}
const marksOf = async (env, venue, j) => { try { const { results } = await env.DB.prepare('SELECT id, at, hold FROM ctl_marks WHERE venue = ? AND jornada = ?').bind(venue, j).all(); return results || []; } catch { return []; } };

// cierre de la jornada que terminó, con lo que el servidor ya guardó durante la noche
async function cierreFromChunks(env, venue, s, conf) {
  const orders = await readChunks(env, venue, s.j, 'o'); if (!orders.length) return { pedidos: 0 };
  const refunds = await readChunks(env, venue, s.j, 'r');
  return saveCierre(env, venue, s.j, buildCierre(venue, s.j, orders, refunds, s.ops || {}, await marksOf(env, venue, s.j), conf.thr));
}
// reconstruye una fecha desde Easygoband (para noches anteriores o si el servidor no corrió esa noche)
async function cierreRebuild(env, venue, v, date) {
  const conf = alertsConf(env, venue, v), win = jornadaOf(Date.parse(date + 'T15:00:00Z'));
  if (win.to > Date.now()) return { error: 'la jornada todavía no terminó' };
  const excl = String(conf.excl || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  const seq = await findStartSeq(v, win.from);
  const { orders } = await pullOrders(v, seq, win, excl, 80);
  if (!orders.length) { // noche sin ventas: se guarda igual (en cero) para no volver a buscarla
    await saveCierre(env, venue, win.d, { noche: [[venue, win.d, semanaOf(win.d), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, null]], operadores: [], barras: [], alertas: [] });
    return { jornada: win.d, pedidos: 0 };
  }
  const refunds = await pullRefunds(v, win.from, win);
  const ops = await loadOps(v);
  return Object.assign({ jornada: win.d }, await saveCierre(env, venue, win.d, buildCierre(venue, win.d, orders, refunds, ops, await marksOf(env, venue, win.d), conf.thr)));
}
// exportación: JSON (para el historial y Power Query) o CSV con ; y coma decimal (abre directo en Excel en español)
async function cierreExport(env, venue, url) {
  const tabla = (url.searchParams.get('tabla') || 'operadores').toLowerCase(); if (!CIE[tabla] && tabla !== 'wisk') return { error: 'tabla = noche | operadores | barras | alertas | wisk' };
  const cols = tabla === 'wisk' ? WISK_COLS : CIE[tabla], tbl = tabla === 'wisk' ? 'cie_wisk' : CIE_TABLE[tabla];
  const desde = url.searchParams.get('desde') || '2000-01-01', hasta = url.searchParams.get('hasta') || '2999-12-31';
  if (![desde, hasta].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) return { error: 'desde/hasta = AAAA-MM-DD' };
  await env.DB.batch([...CIE_SCHEMA, ...WISK_SCHEMA].map(s => env.DB.prepare(s)));
  const q = `SELECT ${cols.join(', ')} FROM ${tbl} WHERE jornada >= ? AND jornada <= ?${venue === 'todos' ? '' : ' AND venue = ?'} ORDER BY jornada, venue LIMIT 100000`;
  const p = env.DB.prepare(q); const { results } = await (venue === 'todos' ? p.bind(desde, hasta) : p.bind(desde, hasta, venue)).all();
  return { tabla, columnas: cols, filas: results || [] };
}
// ---- faltantes de Wisk por noche y barra (los carga la tarea diaria de Wisk con el token del local)
const WISK_COLS = ['venue', 'jornada', 'semana', 'barra', 'faltante', 'sobrante', 'neto', 'ventas', 'detalle', 'desde', 'hasta', 'noches'];
const WISK_SCHEMA = ['CREATE TABLE IF NOT EXISTS cie_wisk (' + WISK_COLS.join(', ') + ')', 'CREATE INDEX IF NOT EXISTS cie_wisk_vj ON cie_wisk (venue, jornada)'];
async function wiskSave(env, venue, rows) {
  await env.DB.batch(WISK_SCHEMA.map(s => env.DB.prepare(s)));
  const st = [], n = v => v == null || v === '' || !isFinite(+v) ? null : Math.round(+v);
  for (const r of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.jornada || '') || typeof r.barra !== 'string' || !r.barra || r.barra.length > 60) throw new Error('fila inválida');
    st.push(env.DB.prepare('DELETE FROM cie_wisk WHERE venue = ? AND jornada = ? AND barra = ?').bind(venue, r.jornada, r.barra));
    st.push(env.DB.prepare(`INSERT INTO cie_wisk (${WISK_COLS.join(', ')}) VALUES (${WISK_COLS.map(() => '?').join(', ')})`).bind(venue, r.jornada, semanaOf(r.jornada), r.barra, n(r.faltante), n(r.sobrante), n(r.neto), n(r.ventas), String(r.detalle || '').slice(0, 500), String(r.desde || '').slice(0, 30), String(r.hasta || '').slice(0, 30), String(r.noches || '').slice(0, 120)));
  }
  for (let i = 0; i < st.length; i += 400) await env.DB.batch(st.slice(i, i + 400));
  return { ok: true, filas: rows.length };
}
const toCsv = (cols, rows) => '﻿' + [cols.join(';'), ...rows.map(r => cols.map(c => { const v = r[c]; if (v == null) return ''; if (typeof v === 'number') return String(v).replace('.', ','); const s = String(v); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(';'))].join('\r\n');

// endpoints /<local>/control/{status,test,dry} (requieren el token del panel)
async function controlRoute(env, venue, v, action, url) {
  const conf = alertsConf(env, venue, v);
  if (action === 'status') {
    let s = {}; if (env.DB) { try { await ensureSchema(env); s = await getState(env, venue); } catch (e) { s = { err: e.message }; } }
    return { venue, telegram: !!(env.TG_TOKEN && conf.chat.length), grupos: conf.chat.length, db: !!env.DB, sev: conf.sev, off: !!conf.off, jornada: s.j, pedidos: s.n, ultimaVenta: s.last ? hhmmAR(s.last) : null, ultimaCorrida: s.run ? new Date(s.run).toISOString() : null, enviadas: s.sent || 0, ultimo: s.res || null, ultimoCierre: s.cierre || null, reembolsos: s.refErr ? 'error: ' + s.refErr : 'ok' };
  }
  if (action === 'test') { const grupos = []; for (const c of conf.chat) grupos.push({ chat: c, ok: await tgSend(env, c, `🧪 Prueba de alertas automáticas — ${conf.name}\nSi ves esto, el servidor puede avisarte aunque no haya ninguna pantalla abierta.`) }); return { ok: grupos.some(g => g.ok), grupos }; }
  if (action === 'dry') { const d = url.searchParams.get('date'); if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return { error: 'date=AAAA-MM-DD' }; return dryRun(v, d); }
  return { error: 'acción desconocida' };
}

// ===== CATÁLOGO AUTOMÁTICO DE SAMSARA (evento 502) =====
// 00:00 a 11:59 (hora de Buenos Aires) las estaciones usan "Noche"; 12:00 a 23:59, "After".
// Usa la API backoffice de Gofun con el secreto GOFUN_API_KEY. Esa key sirve para TODOS los eventos,
// por eso acá todo está fijo al evento 502 y a estas estaciones y catálogos: si un id no pertenece al 502, no se escribe nada.
const CATSW = { base: 'https://api-gofun.go-fun.cloud/prod-v2/backoffice', event: 502, stations: [4370, 4351, 4350, 4349, 4348], after: 2947, noche: 2948, win: 30 };
const arParts = t => { const d = new Date(t - 3 * 3600e3); return { date: d.toISOString().slice(0, 10), h: d.getUTCHours(), m: d.getUTCMinutes() }; };
const catSlot = t => { const p = arParts(t); const noche = p.h < 12; return { key: p.date + (noche ? '|N' : '|A'), cat: noche ? CATSW.noche : CATSW.after, name: noche ? 'Noche' : 'After', min: (p.h % 12) * 60 + p.m }; };
async function catApi(env, method, path, body) {
  const r = await fetch(CATSW.base + path, { method, headers: { 'x-api-key': env.GOFUN_API_KEY, 'Accept': 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; if (r.status !== 204) { try { j = await r.json(); } catch {} }
  return { status: r.status, ok: r.ok, body: j };
}
// el mismo cuerpo que arma el formulario del panel (serialize de la estación); solo cambia catalog_id
const stationBody = (s, catalogId) => ({
  event_id: s.event_id, id: s.id, name: s.name, type: s.type,
  zone_id: s.zone ? s.zone.id : null, zone_in_id: s.zone_in ? s.zone_in.id : null, zone_out_id: s.zone_out ? s.zone_out.id : null,
  recharge_concepts: s.recharge_concepts && s.recharge_concepts.length ? s.recharge_concepts : null,
  catalog_id: catalogId,
  payment_method_ids: s.payment_method_ids && s.payment_method_ids.length ? s.payment_method_ids : null,
  discount_ids: s.discounts && s.discounts.length ? s.discounts.map(d => d.id) : null,
  allowed_access_group_ids: s.allowed_access_group_ids && s.allowed_access_group_ids.length ? s.allowed_access_group_ids : null,
  default_topup_amounts: s.default_topup_amounts && s.default_topup_amounts.length ? s.default_topup_amounts : null,
});
// todo salvo el catálogo debe quedar igual después del cambio
const stationSig = s => JSON.stringify({ ...stationBody(s, 0), hidden: !!s.hidden });
async function catSetOne(env, id, target) {
  const g = await catApi(env, 'GET', `/stations/${id}`);
  if (!g.ok || !g.body) return { id, ok: false, err: `GET ${g.status}` };
  const s = g.body;
  if (s.event_id !== CATSW.event || s.id !== id || s.type !== 'POS') return { id, ok: false, err: `no es una estación POS del evento ${CATSW.event}` };
  const cur = s.catalog ? s.catalog.id : null;
  if (cur === target) return { id, ok: true, cambio: false, catalogo: cur };
  const p = await catApi(env, 'PUT', `/stations/${id}`, stationBody(s, target));
  if (!p.ok) return { id, ok: false, err: `PUT ${p.status}` };
  const v = await catApi(env, 'GET', `/stations/${id}`);
  const ok = v.ok && v.body && v.body.catalog && v.body.catalog.id === target && stationSig(v.body) === stationSig(s);
  if (!ok) { // algo más cambió o el catálogo no quedó: volver atrás
    await catApi(env, 'PUT', `/stations/${id}`, stationBody(s, cur));
    return { id, ok: false, err: 'verificación fallida, se restauró el catálogo anterior' };
  }
  return { id, ok: true, cambio: true, de: cur, catalogo: target };
}
async function catCheck(env) { // los catálogos de destino tienen que seguir siendo After y Noche del evento 502
  const c = await catApi(env, 'GET', `/events/${CATSW.event}/catalogs`);
  if (!c.ok || !Array.isArray(c.body)) return `catálogos GET ${c.status}`;
  for (const [id, n] of [[CATSW.after, 'after'], [CATSW.noche, 'noche']]) { const x = c.body.find(k => k.id === id); if (!x || x.event_id !== CATSW.event || String(x.name).trim().toLowerCase() !== n) return `el catálogo ${id} ya no es "${n}" del evento ${CATSW.event}`; }
  return null;
}
async function catSwitch(env, now = Date.now(), force = false) {
  if (!env.GOFUN_API_KEY) return { skip: 'sin GOFUN_API_KEY' };
  const slot = catSlot(now);
  if (!force && slot.min >= CATSW.win) return { skip: 'fuera de ventana' };
  if (!env.DB) return { skip: 'sin D1' };
  await ensureSchema(env);
  const st = await getState(env, 'sys-catalogos');
  if (!force && st.done === slot.key) return { skip: 'ya aplicado' };
  const v = ((await getVenues(env)) || {}).samsara;
  const chat = alertsConf(env, 'samsara', v).chat;
  const bad = await catCheck(env);
  const res = []; if (!bad) for (const id of CATSW.stations) res.push(await catSetOne(env, id, slot.cat));
  const fail = bad ? [bad] : res.filter(r => !r.ok).map(r => `${r.id}: ${r.err}`);
  if (!fail.length) {
    await putState(env, 'sys-catalogos', { ...st, done: slot.key, at: now, errSent: null });
    const ch = res.filter(r => r.cambio).map(r => r.id);
    if (ch.length) await tgSend(env, chat, `🔄 Samsara — catálogo ${slot.name} activo (${hhmmAR(now)})\nEstaciones cambiadas: ${ch.join(', ')}`);
    return { slot: slot.key, catalogo: slot.name, res };
  }
  if (st.errSent !== slot.key) { // un aviso por tramo; sigue reintentando cada minuto dentro de la ventana
    await tgSend(env, chat, `⚠️ Samsara — NO se pudo poner el catálogo ${slot.name} (${hhmmAR(now)})\n${fail.join('\n')}\nSigue reintentando durante ${CATSW.win} min. Si no se resuelve, cambiarlo a mano en el panel.`);
    await putState(env, 'sys-catalogos', { ...st, errSent: slot.key });
  }
  return { slot: slot.key, catalogo: slot.name, fail, res };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // si viene de un navegador con un origen no autorizado, se rechaza (los paneles solo se sirven desde GitHub Pages)
    if (origin && !cors['Access-Control-Allow-Origin']) return json(403, { error: 'Origen no autorizado' }, cors);
    if (url.pathname === '/' || url.pathname === '/health') return json(200, { ok: true, service: 'gofun-proxy' }, cors);
    // /<local>/control/marks: pedidos marcados como "Controlado" en la pestaña En vivo, compartidos entre pantallas
    //   GET  ?j=AAAA-MM-DD&since=<ms>  -> { marks: [{ id, at, hold, t }], now }   (solo lo cambiado después de since)
    //   POST { j, id, at, hold }         at = hora de la confirmación (null si se devolvió a Por controlar); hold = 1 si se devolvió
    const mk = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/marks$/i);
    if (mk) {
      const venues = (await getVenues(env)) || {}; const vn = mk[1].toLowerCase(), v = venues[vn];
      if (!v || !v.token) return json(404, { error: 'Local no configurado' }, cors);
      if (!safeEqual(request.headers.get('x-api-key') || '', v.token)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      try {
        await ensureSchema(env);
        const now = Date.now();
        if (request.method === 'GET') {
          const j = url.searchParams.get('j') || ''; const since = +url.searchParams.get('since') || 0;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(j)) return json(400, { error: 'j=AAAA-MM-DD' }, cors);
          const { results } = await env.DB.prepare('SELECT id, at, hold, t FROM ctl_marks WHERE venue = ? AND jornada = ? AND t > ? ORDER BY t LIMIT 5000').bind(vn, j, since).all();
          return json(200, { marks: results || [], now }, cors);
        }
        if (request.method === 'POST') {
          let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
          const list = Array.isArray(b.marks) ? b.marks : [b];
          if (!/^\d{4}-\d{2}-\d{2}$/.test(b.j || '') || !list.length || list.length > 200) return json(400, { error: 'datos inválidos' }, cors);
          const st = [];
          for (const x of list) {
            if (typeof x.id !== 'string' || !x.id || x.id.length > 64) return json(400, { error: 'id inválido' }, cors);
            st.push(env.DB.prepare('INSERT INTO ctl_marks (venue, jornada, id, at, hold, t) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(venue, jornada, id) DO UPDATE SET at = excluded.at, hold = excluded.hold, t = excluded.t')
              .bind(vn, b.j, x.id, x.at == null ? null : Math.round(+x.at) || null, x.hold ? 1 : 0, now));
          }
          // limpieza: se guardan solo las últimas jornadas
          const old = new Date(Date.parse(b.j + 'T00:00:00Z') - 3 * 864e5).toISOString().slice(0, 10);
          st.push(env.DB.prepare('DELETE FROM ctl_marks WHERE venue = ? AND jornada < ?').bind(vn, old));
          await env.DB.batch(st);
          return json(200, { ok: true, t: now }, cors);
        }
        return json(405, { error: 'Método no permitido' }, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }
    // /<local>/kds/state: estado servido / reembolsado de Gestión de Pedidos, compartido entre las pantallas del local
    //   GET  ?since=<ms>               -> { states: [{ id, st, at, seen, auto, t }], now, more }   st: served | refunded | pending (sin las filas de archivado automático)
    //   POST { states: [{ id, st, at, seen, auto }] }  (hasta 200)    pending = el pedido volvió a Pendientes
    const ks = url.pathname.match(/^\/([a-z0-9_-]+)\/kds\/state$/i);
    if (ks) {
      const venues = (await getVenues(env)) || {}; const vn = ks[1].toLowerCase(), v = venues[vn];
      if (!v || !v.token) return json(404, { error: 'Local no configurado' }, cors);
      if (!safeEqual(request.headers.get('x-api-key') || '', v.token)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      try {
        await ensureSchema(env);
        const now = Date.now();
        if (request.method === 'GET') {
          const since = Math.max(+url.searchParams.get('since') || 0, now - 864e5);
          const { results } = await env.DB.prepare('SELECT id, st, at, seen, auto, t FROM kds_state WHERE venue = ? AND auto = 0 AND t > ? ORDER BY t LIMIT 5000').bind(vn, since).all();
          return json(200, { states: results || [], now, more: (results || []).length >= 5000 }, cors);
        }
        if (request.method === 'POST') {
          let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
          const list = Array.isArray(b.states) ? b.states : [];
          if (!list.length || list.length > 200) return json(400, { error: 'states: 1 a 200' }, cors);
          const st = [];
          for (const x of list) {
            if (typeof x.id !== 'string' || !x.id || x.id.length > 64) return json(400, { error: 'id inválido' }, cors);
            if (!['served', 'refunded', 'pending'].includes(x.st)) return json(400, { error: 'st inválido' }, cors);
            if (x.auto) continue;   // el archivado automático lo hace cada pantalla sola: no se guarda (pantallas con el código anterior todavía lo mandan)
            st.push(env.DB.prepare('INSERT INTO kds_state (venue, id, st, at, seen, auto, t) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(venue, id) DO UPDATE SET st = excluded.st, at = excluded.at, seen = excluded.seen, auto = excluded.auto, t = excluded.t')
              .bind(vn, x.id, x.st, Math.round(+x.at) || now, x.seen ? Math.round(+x.seen) : null, x.auto ? 1 : 0, now));
          }
          st.push(env.DB.prepare('DELETE FROM kds_state WHERE venue = ? AND (t < ? OR auto = 1)').bind(vn, now - 3 * 864e5));   // también limpia las filas automáticas que dejó el código anterior
          await env.DB.batch(st);
          return json(200, { ok: true, t: now }, cors);
        }
        return json(405, { error: 'Método no permitido' }, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }
    // /<local>/config: configuración de un local dado de alta desde el historial (los demás siguen usando config/<local>.json del repo)
    const cf = url.pathname.match(/^\/([a-z0-9_-]+)\/config$/i);
    if (cf && request.method === 'GET') {
      const vn = cf[1].toLowerCase(), v = ((await getVenues(env)) || {})[vn];
      if (!v || !v.db) return json(404, { error: 'Local no configurado' }, cors);
      const o = url.origin;
      return json(200, Object.assign({ venueName: v.name || vn, apiKey: v.token, stationIds: v.stations || [], apiUrl: `${o}/${vn}/ego`, toolkitUrl: `${o}/${vn}/tk`, pollSec: v.poll || 6 }, v.startSeq > 0 ? { startSequence: v.startSeq } : {}), cors);
    }
    // /todos/catalogos (ADMIN_TOKEN): catálogo automático de Samsara
    //   GET                          -> estado actual de las estaciones y el catálogo que corresponde ahora (no escribe nada)
    //   POST { estacion, catalogo }  -> cambia UNA estación (solo las 5 de Samsara y solo After/Noche del evento 502)
    if (url.pathname === '/todos/catalogos') {
      const key = request.headers.get('x-api-key') || '';
      if (!env.ADMIN_TOKEN || !safeEqual(key, env.ADMIN_TOKEN)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.GOFUN_API_KEY) return json(503, { error: 'Falta el secreto GOFUN_API_KEY' }, cors);
      try {
        if (request.method === 'GET') {
          const slot = catSlot(Date.now()), bad = await catCheck(env), est = [];
          for (const id of CATSW.stations) { const g = await catApi(env, 'GET', `/stations/${id}`); est.push({ id, http: g.status, evento: g.body && g.body.event_id, tipo: g.body && g.body.type, nombre: g.body && g.body.name, catalogo: g.body && g.body.catalog ? g.body.catalog.id : null }); }
          return json(200, { ahora: slot.name, catalogoEsperado: slot.cat, catalogosOk: !bad, problema: bad, estaciones: est }, cors);
        }
        if (request.method === 'POST') {
          let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
          if (!CATSW.stations.includes(b.estacion) || ![CATSW.after, CATSW.noche].includes(b.catalogo)) return json(400, { error: 'estacion o catalogo fuera de lo permitido' }, cors);
          const bad = await catCheck(env); if (bad) return json(409, { error: bad }, cors);
          return json(200, await catSetOne(env, b.estacion, b.catalogo), cors);
        }
      } catch (e) { return json(500, { error: e.message }, cors); }
      return json(405, { error: 'GET o POST' }, cors);
    }
    // /todos/admin/venues (ADMIN_TOKEN): alta, edición y baja de locales
    //   GET                         -> { encKey, locales: [...] }
    //   POST { slug, name, key?, chat, stationIds, pollSec, startSequence, active }   crea o edita (key solo al crear o para cambiarla)
    //   DELETE ?slug=...            -> da de baja el local (no borra su historial)
    if (url.pathname === '/todos/admin/venues') {
      const key = request.headers.get('x-api-key') || '';
      if (!env.ADMIN_TOKEN || !safeEqual(key, env.ADMIN_TOKEN)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      try {
        await ensureSchema(env);
        const fixed = loadVenues(env) || {};
        if (request.method === 'GET') {
          const { results } = await env.DB.prepare('SELECT slug, name, token, chat, stations, poll, start_seq, active, created FROM venues ORDER BY slug').all();
          const locales = [...Object.keys(fixed).filter(x => !RETIRED.includes(x)).map(x => ({ slug: x, name: NAMES[x] || x, origen: 'secreto' })),
            ...(results || []).map(r => ({ slug: r.slug, name: r.name, origen: 'D1', token: r.token, chat: r.chat, stationIds: JSON.parse(r.stations || '[]'), pollSec: r.poll, startSequence: r.start_seq, active: !!r.active, created: r.created }))];
          return json(200, { encKey: !!env.ENC_KEY, locales }, cors);
        }
        if (request.method === 'POST') {
          if (!env.ENC_KEY) return json(503, { error: 'Falta el secreto ENC_KEY en el Worker (cualquier texto largo y secreto): con eso se cifran las keys de Easygoband que se cargan desde acá' }, cors);
          let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
          const slug = String(b.slug || '').toLowerCase();
          if (!/^[a-z0-9]{2,24}$/.test(slug)) return json(400, { error: 'slug: 2 a 24 letras o números, sin espacios' }, cors);
          if (fixed[slug]) return json(409, { error: `"${slug}" ya existe como local fijo (secreto del Worker); no se puede pisar desde acá` }, cors);
          const old = await env.DB.prepare('SELECT key_enc, token, created FROM venues WHERE slug = ?').bind(slug).first();
          const k = String(b.key || '').trim();
          if (!old && !k) return json(400, { error: 'Falta la key de Easygoband del local' }, cors);
          const keyEnc = k ? await sealKey(env, k) : old.key_enc;
          const token = old ? old.token : [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, '0')).join('');
          const stationIds = (Array.isArray(b.stationIds) ? b.stationIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0);
          const chat = String(b.chat || '').split(',').map(x => x.trim()).filter(x => /^-?\d+$/.test(x)).join(',');
          await env.DB.prepare('INSERT INTO venues (slug, name, key_enc, token, chat, stations, poll, start_seq, active, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slug) DO UPDATE SET name = excluded.name, key_enc = excluded.key_enc, chat = excluded.chat, stations = excluded.stations, poll = excluded.poll, start_seq = excluded.start_seq, active = excluded.active')
            .bind(slug, String(b.name || slug).slice(0, 60), keyEnc, token, chat, JSON.stringify(stationIds), Math.min(60, Math.max(2, +b.pollSec || 6)), Math.max(0, Math.round(+b.startSequence) || 0), b.active === false ? 0 : 1, old ? old.created : Date.now()).run();
          VCACHE.t = 0;
          const o = url.origin;
          return json(200, { ok: true, slug, token, config: `${o}/${slug}/config`, kds: `https://gofun-ar.github.io/Pedidos/index.html?v=${slug}`, control: `https://gofun-ar.github.io/Pedidos/control.html?v=${slug}` }, cors);
        }
        if (request.method === 'DELETE') {
          const slug = String(url.searchParams.get('slug') || '').toLowerCase();
          if (!/^[a-z0-9]{2,24}$/.test(slug)) return json(400, { error: 'slug inválido' }, cors);
          await env.DB.prepare('UPDATE venues SET active = 0 WHERE slug = ?').bind(slug).run();
          VCACHE.t = 0;
          return json(200, { ok: true }, cors);
        }
        return json(405, { error: 'Método no permitido' }, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }
    // /<local>/control/wisk  POST { rows: [{ jornada, barra, faltante, sobrante, neto, ventas, detalle, desde, hasta, noches }] }
    const wk = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/wisk$/i);
    if (wk && request.method === 'POST') {
      const vn = wk[1].toLowerCase(), v = ((await getVenues(env)) || {})[vn], key = request.headers.get('x-api-key') || '';
      if (!v) return json(404, { error: 'Local no configurado' }, cors);
      if (!(env.ADMIN_TOKEN && safeEqual(key, env.ADMIN_TOKEN)) && !(v.token && safeEqual(key, v.token))) return json(401, { error: 'Token inválido' }, cors);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      let b; try { b = await request.json(); } catch { return json(400, { error: 'JSON inválido' }, cors); }
      if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 300) return json(400, { error: 'rows: 1 a 300 filas' }, cors);
      try { return json(200, await wiskSave(env, vn, b.rows), cors); } catch (e) { return json(400, { error: e.message }, cors); }
    }
    if (request.method !== 'GET') return json(405, { error: 'Solo lectura (GET)' }, cors);

    // /todos/control/telegram-chats (ADMIN_TOKEN): grupos donde está el bot, con su chat id, para cargarlos en ALERTS
    if (url.pathname === '/todos/control/telegram-chats' && request.method === 'GET') {
      const key = request.headers.get('x-api-key') || url.searchParams.get('key') || '';
      if (!env.ADMIN_TOKEN || !safeEqual(key, env.ADMIN_TOKEN)) return json(401, { error: 'Token inválido' }, cors);
      if (!env.TG_TOKEN) return json(500, { error: 'Falta TG_TOKEN' }, cors);
      try {
        const r = await (await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/getUpdates?allowed_updates=${encodeURIComponent('["message","my_chat_member","channel_post"]')}`)).json();
        if (!r.ok) return json(502, { error: r.description || 'Telegram no respondió' }, cors);
        const m = new Map();
        for (const u of r.result || []) { const c = (u.message || u.my_chat_member || u.channel_post || {}).chat; if (c && c.type !== 'private') m.set(c.id, { id: String(c.id), grupo: c.title || '', tipo: c.type }); }
        const conf = {}, all = (await getVenues(env)) || {}; for (const vn of Object.keys(all)) conf[vn] = alertsConf(env, vn, all[vn]).chat;
        return json(200, { grupos: [...m.values()], configurados: conf, nota: 'Si un grupo no aparece, mandá cualquier mensaje en ese grupo (con el bot adentro) y volvé a abrir este link.' }, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }
    // /<local|todos>/control/cierre?tabla=noche|operadores|barras|alertas&desde=&hasta=&formato=json|csv  (requiere ADMIN_TOKEN)
    // /<local>/control/cierre/rebuild?date=AAAA-MM-DD                                                   (token del panel o ADMIN_TOKEN)
    const ci = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/cierre(\/rebuild)?$/i);
    if (ci && request.method === 'GET') {
      const vn = ci[1].toLowerCase(), venues = (await getVenues(env)) || {}, v = venues[vn], key = request.headers.get('x-api-key') || url.searchParams.get('key') || '';
      const admin = !!env.ADMIN_TOKEN && safeEqual(key, env.ADMIN_TOKEN);
      if (!env.DB) return json(500, { error: 'Falta el enlace D1 "DB"' }, cors);
      try {
        if (ci[2]) {
          if (!v || !v.key) return json(404, { error: 'Local no configurado' }, cors);
          if (!admin && !(v.token && safeEqual(key, v.token))) return json(401, { error: 'Token inválido' }, cors);
          const d = url.searchParams.get('date'); if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return json(400, { error: 'date=AAAA-MM-DD' }, cors);
          await ensureSchema(env);
          return json(200, await cierreRebuild(env, vn, v, d), cors);
        }
        if (!env.ADMIN_TOKEN) return json(503, { error: 'Falta el secreto ADMIN_TOKEN en el Worker' }, cors);
        if (!admin) return json(401, { error: 'Token inválido (el historial usa ADMIN_TOKEN)' }, cors);
        if (vn !== 'todos' && !v) return json(404, { error: 'Local no configurado' }, cors);
        const r = await cierreExport(env, vn, url);
        if (r.error) return json(400, r, cors);
        if ((url.searchParams.get('formato') || 'json') === 'csv') return new Response(toCsv(r.columnas, r.filas), { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="cierre_${r.tabla}_${vn}.csv"`, 'Cache-Control': 'no-store', ...cors } });
        return json(200, r, cors);
      } catch (e) { return json(500, { error: e.message }, cors); }
    }

    // /<local>/control/<acción>: estado y prueba de las alertas automáticas
    const c = url.pathname.match(/^\/([a-z0-9_-]+)\/control\/(status|test|dry)$/i);
    if (c) {
      const venues = (await getVenues(env)) || {}; const v = venues[c[1].toLowerCase()];
      if (!v || !v.token) return json(404, { error: 'Local no configurado' }, cors);
      if (!safeEqual(request.headers.get('x-api-key') || '', v.token)) return json(401, { error: 'Token inválido' }, cors);
      try { return json(200, await controlRoute(env, c[1].toLowerCase(), v, c[2].toLowerCase(), url), cors); }
      catch (e) { return json(500, { error: e.message }, cors); }
    }

    // /<local>/<api>/<resto>
    const m = url.pathname.match(/^\/([a-z0-9_-]+)\/(ego|tk)(\/.*)$/i);
    if (!m) return json(404, { error: 'Ruta no reconocida. Usar /<local>/ego/... o /<local>/tk/...' }, cors);
    const [, venueRaw, api, rest] = m;
    const venue = venueRaw.toLowerCase();

    if (!ALLOW[api].some(re => re.test(rest))) return json(403, { error: `Ruta no permitida: ${rest}` }, cors);

    const venues = await getVenues(env);
    if (!venues) return json(500, { error: 'VENUES mal configurado (JSON inválido)' }, cors);
    const v = venues[venue];
    if (!v || !v.key || !v.token) return json(404, { error: `Local no configurado: ${venue}` }, cors);

    const token = request.headers.get('x-api-key') || '';
    if (!safeEqual(token, v.token)) return json(401, { error: 'Token inválido' }, cors);

    const upstream = UPSTREAM[api] + rest + url.search;
    let resp;
    try {
      resp = await fetch(upstream, { method: 'GET', headers: { 'x-api-key': v.key, 'Accept': 'application/json' } });
    } catch (e) {
      return json(502, { error: 'Easygoband no respondió', detail: String(e && e.message || e) }, cors);
    }
    const headers = new Headers(cors);
    headers.set('Content-Type', resp.headers.get('Content-Type') || 'application/json');
    headers.set('Cache-Control', 'no-store');
    const clean = (CLEAN[api].find(([re]) => re.test(rest)) || [])[1];
    if (clean) {
      // si falla, nunca se reenvía la respuesta original: podría traer lo que se quiere ocultar
      if (!resp.ok) return json(resp.status, { error: `Easygoband respondió ${resp.status}` }, cors);
      let data; try { data = await resp.json(); } catch { return json(502, { error: 'Respuesta inválida de Easygoband' }, cors); }
      headers.set('Content-Type', 'application/json; charset=utf-8');
      return new Response(JSON.stringify(clean(data)), { status: 200, headers });
    }
    return new Response(resp.body, { status: resp.status, headers });
  },

  // Cron Trigger (cada minuto): alertas automáticas a Telegram
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAll(env, event.scheduledTime || Date.now()).then(r => console.log(JSON.stringify(r))));
    ctx.waitUntil(catSwitch(env, event.scheduledTime || Date.now()).then(r => { if (!r.skip) console.log('catalogos ' + JSON.stringify(r)); }).catch(e => console.log('catalogos error ' + e.message)));
  },
};
