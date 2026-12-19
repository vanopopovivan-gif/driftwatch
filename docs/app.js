/* Снос судна / DriftWatch — GPS-трекер сноса.
   Координаты не покидают устройство: никаких fetch/XHR/beacon с геоданными.
   Весь код локальный, без CDN и внешних шрифтов. */
(function () {
  'use strict';

  var LS_TRACK = 'driftwatch.track.v1';
  var LS_CFG = 'driftwatch.cfg.v1';
  var LS_STARTED = 'driftwatch.started.v1';

  var DRIFT_ALERT_DEG = 5;

  var el = function (id) { return document.getElementById(id); };

  var S = {
    running: false,
    watchId: null,
    raw: null,
    sog: null,          // сглаженная скорость над землёй, м/с
    cog: null,          // сглаженный COG, градусы
    cogSource: 'недоступен', // 'gps-heading' | 'gps-track' | 'недоступен'
    cogSamples: [],
    heading: null,      // оценка курса судна, градусы
    headingSource: 'недоступен',
    headingRaw: null,   // последнее сырое значение источника
    gyroOffset: null,   // накопленная поправка гироскопа
    lastGyroT: null,
    lastAlpha: null,
    lastFix: null,      // предыдущая фикса для course made good
    gpsCmg: null,       // курс по GPS-треку
    gpsCmgSmooth: null,
    wakeLock: null,
    alertOn: false,
    audioCtx: null,
    track: [],
    lastTrackAt: 0,
    distance: 0
  };

  /* ---------------------------------------------------------- утилиты */

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function norm180(a) {
    var x = a % 360;
    if (x > 180) x -= 360;
    if (x < -180) x += 360;
    return x;
  }
  function norm360(a) { return ((a % 360) + 360) % 360; }

  function fmt(v, d) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return v.toFixed(d === undefined ? 1 : d);
  }

  function fmtClock(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function loadLS(k, fb) {
    try { var r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; }
    catch (e) { return fb; }
  }
  function saveLS(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; }
    catch (e) { return false; }
  }

  function bearingBetween(lat1, lon1, lat2, lon2) {
    var p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    var dl = (lon2 - lon1) * Math.PI / 180;
    var y = Math.sin(dl) * Math.cos(p2);
    var x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return norm360(Math.atan2(y, x) * 180 / Math.PI);
  }

  function distBetween(lat1, lon1, lat2, lon2) {
    var R = 6371000, p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    var dp = (lat2 - lat1) * Math.PI / 180, dl = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function knots(ms) { return ms * 1.94384; }

  /* ------------------------------------------------ сглаживание GPS */

  function smoothSpeed(raw) {
    if (raw === null || raw === undefined || !isFinite(raw)) return null;
    if (S.sog === null) { S.sog = raw; return S.sog; }
    S.sog += 0.35 * (raw - S.sog);
    return S.sog;
  }

  function smoothCog(raw) {
    if (raw === null || raw === undefined || !isFinite(raw)) return null;
    var rad = raw * Math.PI / 180;
    S.cogSamples.push({ s: Math.sin(rad), c: Math.cos(rad), t: Date.now() });
    var cut = Date.now() - 12000;
    S.cogSamples = S.cogSamples.filter(function (x) { return x.t >= cut; });
    var s = 0, c = 0;
    for (var i = 0; i < S.cogSamples.length; i++) { s += S.cogSamples[i].s; c += S.cogSamples[i].c; }
    if (!s && !c) return null;
    var deg = norm360(Math.atan2(s, c) * 180 / Math.PI);
    S.cog = deg;
    return deg;
  }

  /* ------------------------------------------------- источники курса */

  // Источник 1: компас (магнитный азимут).
  function onOrientation(ev) {
    var hdg = null;
    if (typeof ev.webkitCompassHeading === 'number' && isFinite(ev.webkitCompassHeading) && ev.webkitCompassHeading >= 0) {
      hdg = norm360(ev.webkitCompassHeading);
    } else if (ev.alpha !== null && ev.alpha !== undefined && isFinite(ev.alpha)) {
      // absolute=true (Android) — alpha отсчитывается от севера
      hdg = norm360(360 - ev.alpha);
    }
    if (hdg !== null) {
      S.headingRaw = hdg;
      S.lastAlpha = ev.alpha;
      applyHeading(hdg, 'компас');
      render();
    }
  }

  // Источник 2: гироскоп — угловая скорость по Z, доворот между показаниями компаса.
  function onMotion(ev) {
    var z = ev.rotationRate && typeof ev.rotationRate.z === 'number' ? ev.rotationRate.z : null;
    if (z === null || !isFinite(z)) return;
    var now = Date.now();
    if (S.lastGyroT === null) { S.lastGyroT = now; return; }
    var dt = Math.min(0.5, (now - S.lastGyroT) / 1000);
    S.lastGyroT = now;
    // экран: поворот против часовой стрелки = увеличение азимута
    S.gyroOffset = norm360((S.gyroOffset || 0) - z * dt);
    if (S.headingSource === 'гироскоп' && S.headingRaw !== null) {
      applyHeading(norm360(S.headingRaw + S.gyroOffset), 'гироскоп');
    } else if (S.headingRaw !== null) {
      // компас есть, но доводим показание гироскопом — помечаем как гироскоп+компас
      applyHeading(norm360(S.headingRaw + S.gyroOffset), 'гироскоп');
    }
    render();
  }

  function applyHeading(v, src) {
    if (S.heading === null) {
      S.heading = v; S.headingSource = src;
    } else {
      // мягкое сглаживание, чтобы не плавало
      var d = norm180(v - S.heading);
      S.heading = norm360(S.heading + d * 0.35);
      S.headingSource = src;
    }
  }

  // Источник 3: курс по GPS-треку (course made good).
  function updateGpsCmg(pos) {
    if (!S.lastFix) { S.lastFix = { lat: pos.lat, lon: pos.lon, t: pos.t }; return; }
    var d = distBetween(S.lastFix.lat, S.lastFix.lon, pos.lat, pos.lon);
    var dt = (pos.t - S.lastFix.t) / 1000;
    var b = bearingBetween(S.lastFix.lat, S.lastFix.lon, pos.lat, pos.lon);
    S.lastFix = { lat: pos.lat, lon: pos.lon, t: pos.t };
    if (d < 2 || dt < 0.3) return;
    S.gpsCmg = b;
    if (S.gpsCmgSmooth === null) S.gpsCmgSmooth = b;
    else {
      var dd = norm180(b - S.gpsCmgSmooth);
      S.gpsCmgSmooth = norm360(S.gpsCmgSmooth + dd * 0.3);
    }
  }

  // Выбор источника курса по приоритету.
  function currentHeading() {
    if (S.headingSource === 'компас' || S.headingSource === 'гироскоп') {
      return { value: S.heading, source: S.headingSource };
    }
    if (S.gpsCmgSmooth !== null) return { value: S.gpsCmgSmooth, source: 'GPS-трек' };
    return { value: null, source: 'недоступен' };
  }

  function sourceLabel(src) {
    if (src === 'компас') return 'курс по компасу';
    if (src === 'гироскоп') return 'курс по гироскопу (компас + доворот)';
    if (src === 'GPS-трек') return 'курс по GPS-треку';
    return 'курс недоступен';
  }

  /* ------------------------------------------------------ расчёт */

  function driftState() {
    var h = currentHeading();
    var out = {
      heading: h.value,
      headingSource: h.source,
      drift: null,
      cross: null,
      along: null,
      dir: null,
      alert: false
    };
    if (h.value === null || S.cog === null || S.sog === null) {
      return out;
    }
    if (h.source === 'GPS-трек') {
      // курс судна по GPS-треку и COG по GPS — снос получится около нуля; показываем, но честно предупреждаем
      out.approx = true;
    }
    var drift = norm180(S.cog - h.value);   // >0: несёт вправо от курса судна
    out.drift = drift;
    var rad = drift * Math.PI / 180;
    out.cross = S.sog * Math.sin(rad);
    out.along = S.sog * Math.cos(rad);
    out.dir = norm360(S.cog);
    out.alert = Math.abs(drift) >= DRIFT_ALERT_DEG && S.sog >= 0.5;
    return out;
  }

  /* --------------------------------------------------------- трек */

  function loadTrack() { return loadLS(LS_TRACK, []) || []; }

  function addTrackPoint(p) {
    S.track.push(p);
    if (S.track.length > 3000) S.track = S.track.slice(S.track.length - 3000);
    saveLS(LS_TRACK, S.track);
    renderTrack();
  }

  function renderTrack() {
    var pts = S.track;
    el('trackCount').textContent = String(pts.length);
    el('vTrackN').textContent = String(pts.length);
    el('vDist').textContent = pts.length > 1 ? fmt(S.distance / 1000, 2) : '—';
    var svg = el('trackSvg');
    var line = el('trackLine');
    var now = el('trackNow');
    if (pts.length < 2) { line.setAttribute('points', ''); now.setAttribute('cx', '-10'); return; }
    var minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      var p = pts[i];
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
    var spanLat = Math.max(1e-6, maxLat - minLat);
    var spanLon = Math.max(1e-6, maxLon - minLon);
    var scale = Math.min((300 - 24) / spanLon, (180 - 24) / spanLat);
    var cx = (minLon + maxLon) / 2, cy = (minLat + maxLat) / 2;
    function xy(p) {
      var x = 150 + (p.lon - cx) * scale * Math.cos(cy * Math.PI / 180);
      var y = 90 - (p.lat - cy) * scale;
      return x.toFixed(1) + ',' + y.toFixed(1);
    }
    var str = '';
    for (var j = 0; j < pts.length; j++) str += xy(pts[j]) + ' ';
    line.setAttribute('points', str.trim());
    var last = pts[pts.length - 1];
    var lc = xy(last).split(',');
    now.setAttribute('cx', lc[0]);
    now.setAttribute('cy', lc[1]);
  }

  function exportCsv() {
    if (!S.track.length) { setStatus('Трек пуст — нечего экспортировать.'); return; }
    var head = ['time', 'lat', 'lon', 'accuracy_m', 'sog_ms', 'sog_kmh', 'sog_kn', 'cog_deg', 'heading_deg', 'heading_source', 'drift_deg', 'cross_ms', 'cross_kmh', 'along_ms'];
    var lines = [head.join(';')];
    for (var i = 0; i < S.track.length; i++) {
      var r = S.track[i];
      lines.push([r.t, r.lat, r.lon, r.acc, r.sogMs, r.sogKmh, r.sogKn, r.cog, r.hdg, r.src, r.drift, r.cross, r.crossKmh, r.along].join(';'));
    }
    var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    a.href = url;
    a.download = 'snos-sudna-trek-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '.csv';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    setStatus('Экспортировано точек трека: ' + S.track.length + '.', 'ok');
  }

  /* ------------------------------------------ предупреждение о сносе */

  function beep() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!S.audioCtx) S.audioCtx = new AC();
      var ctx = S.audioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      var osc = ctx.createOscillator();
      var g = ctx.createGain();
      osc.type = 'square';
      osc.frequency.value = 880;
      g.gain.value = 0.0001;
      osc.connect(g); g.connect(ctx.destination);
      var t = ctx.currentTime;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
      osc.start(t); osc.stop(t + 0.3);
    } catch (e) { /* звук недоступен — тихо */ }
  }

  function vibrate() {
    try { if (navigator.vibrate) navigator.vibrate([180, 120, 180]); } catch (e) {}
  }

  function updateAlert(alert) {
    var changed = (alert !== S.alertOn);
    S.alertOn = alert;
    var w = el('driftWarn');
    var hw = el('hudWarn');
    if (alert) {
      w.hidden = false;
      w.textContent = 'ВНИМАНИЕ: снос больше ' + DRIFT_ALERT_DEG + '° — судно сносит в сторону.';
      hw.hidden = false;
      if (changed) { beep(); vibrate(); }
    } else {
      if (w.dataset.base) { w.textContent = w.dataset.base; w.hidden = false; }
      else w.hidden = true;
      hw.hidden = true;
    }
  }

  /* ------------------------------------------------------- рендер */

  function arrow(gid, bearing, len, cls) {
    var g = el(gid);
    if (bearing === null || !isFinite(bearing)) {
      g.innerHTML = '<line x1="110" y1="110" x2="110" y2="110" class="' + cls + '"/>';
      return;
    }
    var a = bearing * Math.PI / 180;
    var dx = Math.sin(a) * len, dy = -Math.cos(a) * len;
    g.innerHTML =
      '<line x1="110" y1="110" x2="' + (110 + dx * 0.85).toFixed(1) + '" y2="' + (110 + dy * 0.85).toFixed(1) + '" class="' + cls + '"/>'
      + '<polygon points="' + (110 + dx).toFixed(1) + ',' + (110 + dy).toFixed(1) + ' '
      + (110 + dx * 0.72 + dy * 0.20).toFixed(1) + ',' + (110 + dy * 0.72 - dx * 0.20).toFixed(1) + ' '
      + (110 + dx * 0.72 - dy * 0.20).toFixed(1) + ',' + (110 + dy * 0.72 + dx * 0.20).toFixed(1) + '" class="' + cls + '"/>';
  }

  function render() {
    var raw = S.raw;
    var d = driftState();

    if (!raw) {
      el('vLat').textContent = '—'; el('vLon').textContent = '—';
      el('vAcc').textContent = '—'; el('vAlt').textContent = '—';
      el('vSog').textContent = '—'; el('vSogSub').textContent = 'данные недоступны';
      el('vCog').textContent = '—'; el('vCogSub').textContent = 'данные недоступны';
      el('vTime').textContent = '—';
    } else {
      el('vLat').textContent = fmt(raw.lat, 6);
      el('vLon').textContent = fmt(raw.lon, 6);
      el('vAcc').textContent = raw.acc === null ? '—' : Math.round(raw.acc) + ' м';
      el('vAlt').textContent = raw.alt === null ? '—' : fmt(raw.alt, 1) + ' м';
      el('vSog').textContent = S.sog === null ? '—' : fmt(S.sog, 2) + ' м/с';
      el('vSogSub').textContent = S.sog === null ? 'данные недоступны'
        : fmt(S.sog * 3.6, 1) + ' км/ч · ' + fmt(knots(S.sog), 1) + ' уз';
      el('vCog').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
      el('vCogSub').textContent = S.cog === null ? 'данные недоступны'
        : (S.cogSource === 'gps-heading' ? 'курс над землёй по GPS' : 'курс над землёй по GPS-треку');
      el('vTime').textContent = fmtClock(raw.ts);
    }
    el('vSat').textContent = 'данные недоступны';

    // курс судна
    if (d.heading === null) {
      el('vHdg').textContent = '—';
      el('vHdgSrc').textContent = 'недоступен: разрешите компас и геолокацию';
    } else {
      el('vHdg').textContent = Math.round(d.heading) + '°';
      el('vHdgSrc').textContent = sourceLabel(d.headingSource);
    }

    // снос
    var warn = el('driftWarn');
    if (d.drift === null) {
      el('vDrift').textContent = '—';
      el('vDriftDir').textContent = '—';
      el('vCross').textContent = '—';
      el('vAlong').textContent = '—';
      warn.hidden = false;
      if (S.cog === null || S.sog === null) {
        warn.textContent = 'Нет данных о скорости или курсе над землёй: браузер не отдаёт speed/heading, пока сигнал слабый. Снос посчитать нельзя.';
      } else {
        warn.textContent = 'Снос недоступен без данных о курсе судна: разрешите доступ к компасу (или включите геолокацию) — курс возьмётся из компаса, гироскопа или GPS-трека.';
      }
      warn.dataset.base = warn.textContent;
    } else {
      var sign = d.drift > 0 ? '+' : '';
      el('vDrift').textContent = sign + Math.round(d.drift) + '°';
      el('vDriftDir').textContent = Math.round(d.dir) + '°';
      el('vCross').textContent = fmt(Math.abs(d.cross), 2) + ' м/с · ' + fmt(Math.abs(d.cross) * 3.6, 1) + ' км/ч'
        + (d.cross > 0 ? ' вправо' : (d.cross < 0 ? ' влево' : ''));
      el('vAlong').textContent = fmt(d.along, 2) + ' м/с · ' + fmt(d.along * 3.6, 1) + ' км/ч'
        + (d.along > 0 ? ' вперёд' : (d.along < 0 ? ' назад' : ''));
      if (S.sog < 0.3) {
        warn.hidden = false;
        warn.textContent = 'Скорость почти нулевая (' + fmt(S.sog, 2) + ' м/с): направление сноса определено ненадёжно — дождитесь хода.';
        warn.dataset.base = warn.textContent;
      } else if (d.approx) {
        warn.hidden = false;
        warn.textContent = 'Курс судна взят по GPS-треку (компас недоступен) — снос получится приблизительным, близким к нулю. Для точного сноса разрешите доступ к компасу.';
        warn.dataset.base = warn.textContent;
      } else {
        warn.hidden = true;
        warn.dataset.base = '';
      }
    }
    updateAlert(d.alert);

    // стрелки
    var hdgForArrow = d.heading;
    var cogForArrow = S.cog;
    if (el('hullG')) el('hullG').setAttribute('transform', 'rotate(' + (hdgForArrow === null ? 0 : hdgForArrow) + ' 110 110)');
    arrow('cogG', cogForArrow, 74, 'cogline');
    arrow('driftG', d.dir, 92, 'driftline');
    arrow('cmpCogArrow', cogForArrow, 80, 'cogline');
    if (el('cmpHull')) el('cmpHull').setAttribute('transform', 'rotate(' + (hdgForArrow === null ? 0 : hdgForArrow) + ' 110 110)');
    el('cmpHdg').textContent = d.heading === null ? '—' : Math.round(d.heading) + '°';
    el('cmpCogVal').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('cmpDrift').textContent = d.drift === null ? '—' : (d.drift > 0 ? '+' : '') + Math.round(d.drift) + '°';

    // HUD
    el('hSog').textContent = S.sog === null ? '—' : fmt(S.sog * 3.6, 1);
    el('hSogU').textContent = S.sog === null ? 'км/ч · уз' : fmt(knots(S.sog), 1) + ' уз';
    el('hDrift').textContent = d.drift === null ? '—' : (d.drift > 0 ? '+' : '') + Math.round(d.drift) + '°';
    el('hHdg').textContent = d.heading === null ? '—' : Math.round(d.heading) + '°';
    el('hCog').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('hudSrc').textContent = 'курс: ' + sourceLabel(d.headingSource);
  }

  /* ---------------------------------------------------------- GPS */

  function setStatus(text, cls) {
    var s = el('gpsStatus');
    s.textContent = text;
    s.className = 'status' + (cls ? ' ' + cls : '');
  }

  function onPosition(pos) {
    var c = pos.coords || {};
    var ts = (c.timestamp && isFinite(c.timestamp)) ? c.timestamp : Date.now();
    var raw = {
      lat: typeof c.latitude === 'number' ? c.latitude : null,
      lon: typeof c.longitude === 'number' ? c.longitude : null,
      acc: typeof c.accuracy === 'number' ? c.accuracy : null,
      alt: typeof c.altitude === 'number' ? c.altitude : null,
      speed: (typeof c.speed === 'number' && isFinite(c.speed)) ? c.speed : null,
      heading: (typeof c.heading === 'number' && isFinite(c.heading)) ? c.heading : null,
      ts: ts
    };
    S.raw = raw;
    S.sog = smoothSpeed(raw.speed);
    if (raw.lat !== null && raw.lon !== null) updateGpsCmg({ lat: raw.lat, lon: raw.lon, t: ts });
    S.cog = smoothCog(raw.heading !== null ? raw.heading : S.gpsCmgSmooth);
    S.cogSource = (raw.heading !== null) ? 'gps-heading' : (S.gpsCmgSmooth !== null ? 'gps-track' : 'недоступен');

    // трек: точка раз в 2 секунды
    var now = Date.now();
    if (raw.lat !== null && raw.lon !== null && now - S.lastTrackAt > 2000) {
      S.lastTrackAt = now;
      var prev = S.track.length ? S.track[S.track.length - 1] : null;
      if (prev) S.distance += distBetween(prev.lat, prev.lon, raw.lat, raw.lon);
      var dd = driftState();
      addTrackPoint({
        t: new Date(ts).toISOString(),
        lat: fmt(raw.lat, 6), lon: fmt(raw.lon, 6),
        acc: raw.acc === null ? '' : Math.round(raw.acc),
        sogMs: S.sog === null ? '' : fmt(S.sog, 2),
        sogKmh: S.sog === null ? '' : fmt(S.sog * 3.6, 1),
        sogKn: S.sog === null ? '' : fmt(knots(S.sog), 1),
        cog: S.cog === null ? '' : Math.round(S.cog),
        hdg: dd.heading === null ? '' : Math.round(dd.heading),
        src: dd.headingSource,
        drift: dd.drift === null ? '' : fmt(dd.drift, 1),
        cross: dd.cross === null ? '' : fmt(dd.cross, 2),
        crossKmh: dd.cross === null ? '' : fmt(dd.cross * 3.6, 2),
        along: dd.along === null ? '' : fmt(dd.along, 2)
      });
    }
    render();
  }

  function onError(err) {
    var msg = 'Ошибка GPS: ' + (err && err.message ? err.message : 'неизвестная ошибка');
    if (err && err.code === 1) msg = 'Доступ к геолокации не выдан. Разрешите его в настройках браузера и нажмите «Включить GPS» ещё раз.';
    if (err && err.code === 2) msg = 'Сигнал GPS недоступен. Выйдите на открытое место и подождите.';
    if (err && err.code === 3) msg = 'Превышено время ожидания GPS (15 с). Попробуйте ещё раз на открытом месте.';
    setStatus(msg, 'err');
  }

  function startGps() {
    if (!('geolocation' in navigator)) {
      setStatus('Браузер не поддерживает геолокацию. Откройте приложение в Chrome или Safari, а не в Telegram WebView.', 'err');
      return;
    }
    if (S.watchId !== null) return;
    try {
      S.watchId = navigator.geolocation.watchPosition(onPosition, onError, {
        enableHighAccuracy: true, timeout: 15000, maximumAge: 1000
      });
      S.running = true;
      el('gpsBtn').textContent = 'Выключить GPS';
      el('gpsBtn').classList.add('on');
      setStatus('GPS включён, идёт поиск спутников…');
      saveLS(LS_STARTED, true);
      requestWakeLock();
    } catch (e) {
      setStatus('Не удалось запустить GPS: ' + (e && e.message ? e.message : 'ошибка'), 'err');
    }
  }

  function stopGps() {
    if (S.watchId !== null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
    S.running = false;
    el('gpsBtn').textContent = 'Включить GPS';
    el('gpsBtn').classList.remove('on');
    setStatus('GPS выключен.');
  }

  /* ------------------------------------------------ компас/гироскоп */

  function startSensors() {
    window.addEventListener('deviceorientationabsolute', onOrientation, true);
    window.addEventListener('deviceorientation', onOrientation, true);
    window.addEventListener('devicemotion', onMotion, true);
  }

  // iOS 16.4+: запрос разрешения на компас возможен только из обработчика жеста.
  function requestMotionPermission() {
    var DOE = window.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === 'function') {
      return DOE.requestPermission().then(function (r) {
        if (r === 'granted') { startSensors(); return true; }
        return false;
      }).catch(function () { return false; });
    }
    startSensors();
    return Promise.resolve(true);
  }

  /* ------------------------------------------------------- wakelock */

  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (S.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      S.wakeLock = lock;
      el('wakeBtn').hidden = false;
      lock.addEventListener('release', function () { S.wakeLock = null; el('wakeBtn').hidden = true; });
    }).catch(function () {});
  }

  /* ------------------------------------------------------ HUD-режим */

  function setHud(on) {
    var hud = el('hud');
    hud.hidden = !on;
    document.body.classList.toggle('hud-mode', on);
    el('hudBtn').textContent = on ? 'Обычный вид' : 'HUD';
    if (on) {
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(function () {});
      }
      if (screen.orientation && screen.orientation.lock) {
        screen.orientation.lock('landscape').catch(function () {});
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(function () {});
    }
  }

  /* ---------------------------------------------------------- init */

  function init() {
    S.track = loadTrack();
    if (S.track.length > 1) {
      for (var i = 1; i < S.track.length; i++) {
        S.distance += distBetween(parseFloat(S.track[i - 1].lat), parseFloat(S.track[i - 1].lon), parseFloat(S.track[i].lat), parseFloat(S.track[i].lon));
      }
    }

    el('gpsBtn').addEventListener('click', function () {
      if (S.running) { stopGps(); return; }
      // жест пользователя: разрешаем и геолокацию, и компас
      requestMotionPermission();
      startGps();
    });
    el('exportBtn').addEventListener('click', exportCsv);
    el('clearBtn').addEventListener('click', function () {
      if (!S.track.length) { setStatus('Трек и так пуст.'); return; }
      S.track = []; S.distance = 0;
      saveLS(LS_TRACK, []);
      renderTrack();
      setStatus('Трек очищен.', 'ok');
    });
    el('hudBtn').addEventListener('click', function () { setHud(el('hud').hidden); });
    el('hudClose').addEventListener('click', function () { setHud(false); });
    el('wakeBtn').addEventListener('click', function () {
      if (S.wakeLock) { S.wakeLock.release(); S.wakeLock = null; el('wakeBtn').hidden = true; }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && S.running) requestWakeLock();
    });

    renderTrack();
    render();

    // PWA: service worker для офлайна
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }

    // Автозапуск, если разрешение геолокации уже было выдано.
    var secure = (window.isSecureContext !== false);
    if (!secure) {
      setStatus('Для GPS нужен защищённый адрес (https). Откройте приложение по ссылке https://.', 'err');
      return;
    }
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (p) {
        if (p.state === 'granted') {
          requestMotionPermission();
          startGps();
        } else {
          setStatus('Нажмите «Включить GPS» — браузер спросит разрешение. Дальше приложение запускается само.');
        }
      }).catch(function () {
        setStatus('Нажмите «Включить GPS», чтобы разрешить геолокацию.');
      });
    } else {
      setStatus('Нажмите «Включить GPS», чтобы разрешить геолокацию.');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
