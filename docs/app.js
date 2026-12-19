/* DriftWatch — ship speed & drift tracker.
   Coordinates never leave the device: no fetch/XHR/beacon with geodata.
   Everything is local, no CDN and no external fonts. */
(function () {
  'use strict';

  var LS_TRACK = 'driftwatch.track.v1';
  var LS_CFG = 'driftwatch.cfg.v1';
  var LS_STARTED = 'driftwatch.started.v1';

  var KNOTS = 1.94384;   // knots per m/s
  var MS_TO_KM = 3.6;

  var el = function (id) { return document.getElementById(id); };

  var S = {
    running: false,
    watchId: null,
    raw: null,
    sog: null,          // smoothed speed over ground, m/s
    cog: null,          // smoothed COG, degrees
    cogSource: 'unavailable', // 'gps-heading' | 'gps-track' | 'unavailable'
    cogSamples: [],
    heading: null,      // estimated vessel course, degrees
    headingSource: 'unavailable',
    headingRaw: null,
    gyroOffset: null,
    lastGyroT: null,
    lastAlpha: null,
    lastFix: null,
    gpsCmg: null,
    gpsCmgSmooth: null,
    wakeLock: null,
    track: [],
    lastTrackAt: 0,
    distance: 0
  };

  /* ---------------------------------------------------------- utilities */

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

  function knots(ms) { return ms * KNOTS; }

  function distBetween(aLat, aLon, bLat, bLon) {
    var R = 6371000, toRad = Math.PI / 180;
    var dLat = (bLat - aLat) * toRad, dLon = (bLon - aLon) * toRad;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(aLat * toRad) * Math.cos(bLat * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function bearingBetween(aLat, aLon, bLat, bLon) {
    var toRad = Math.PI / 180;
    var y = Math.sin((bLon - aLon) * toRad) * Math.cos(bLat * toRad);
    var x = Math.cos(aLat * toRad) * Math.sin(bLat * toRad) -
      Math.sin(aLat * toRad) * Math.cos(bLat * toRad) * Math.cos((bLon - aLon) * toRad);
    return norm360(Math.atan2(y, x) / toRad);
  }

  function saveLS(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function loadLS(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
  }

  /* ------------------------------------------------------- speed / COG */

  function smoothSpeed(v) {
    if (v === null || v === undefined || !isFinite(v)) return null;
    if (S.sog === null) return v;
    return S.sog + (v - S.sog) * 0.35;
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

  /* ----------------------------------------------------- heading sources */

  // Source 1: compass (magnetic azimuth).
  function onOrientation(ev) {
    var hdg = null;
    if (typeof ev.webkitCompassHeading === 'number' && isFinite(ev.webkitCompassHeading) && ev.webkitCompassHeading >= 0) {
      hdg = norm360(ev.webkitCompassHeading);
    } else if (ev.alpha !== null && ev.alpha !== undefined && isFinite(ev.alpha)) {
      hdg = norm360(360 - ev.alpha);
    }
    if (hdg !== null) {
      S.headingRaw = hdg;
      S.lastAlpha = ev.alpha;
      applyHeading(hdg, 'compass');
      render();
    }
  }

  // Source 2: gyroscope — angular rate around Z, used to refine the compass.
  function onMotion(ev) {
    var z = ev.rotationRate && typeof ev.rotationRate.z === 'number' ? ev.rotationRate.z : null;
    if (z === null || !isFinite(z)) return;
    var now = Date.now();
    if (S.lastGyroT === null) { S.lastGyroT = now; return; }
    var dt = Math.min(0.5, (now - S.lastGyroT) / 1000);
    S.lastGyroT = now;
    S.gyroOffset = norm360((S.gyroOffset || 0) - z * dt);
    if (S.headingRaw !== null) {
      applyHeading(norm360(S.headingRaw + S.gyroOffset), 'gyro');
    }
    render();
  }

  function applyHeading(v, src) {
    if (S.heading === null) {
      S.heading = v; S.headingSource = src;
    } else {
      var d = norm180(v - S.heading);
      S.heading = norm360(S.heading + d * 0.35);
      S.headingSource = src;
    }
  }

  // Source 3: course made good from successive GPS fixes.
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

  function currentHeading() {
    if (S.headingSource === 'compass' || S.headingSource === 'gyro') {
      return { value: S.heading, source: S.headingSource };
    }
    if (S.gpsCmgSmooth !== null) return { value: S.gpsCmgSmooth, source: 'gps-track' };
    return { value: null, source: 'unavailable' };
  }

  function sourceLabel(src) {
    if (src === 'compass') return 'compass';
    if (src === 'gyro') return 'gyro (compass + gyro)';
    if (src === 'gps-track') return 'GPS track';
    return 'unavailable';
  }

  /* ------------------------------------------------------------ calc */

  function driftState() {
    var h = currentHeading();
    var out = {
      heading: h.value,
      headingSource: h.source,
      drift: null,
      cross: null,      // m/s, positive = to starboard
      along: null,      // m/s, positive = forward
      dir: null,
      approx: false
    };
    if (h.value === null || S.cog === null || S.sog === null) return out;
    if (h.source === 'gps-track') out.approx = true;
    var drift = norm180(S.cog - h.value);   // >0: pushed to starboard of the bow
    out.drift = drift;
    var rad = drift * Math.PI / 180;
    out.cross = S.sog * Math.sin(rad);
    out.along = S.sog * Math.cos(rad);
    out.dir = norm360(S.cog);
    return out;
  }

  /* ---------------------------------------------------------- track */

  function loadTrack() { return loadLS(LS_TRACK) || []; }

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
    el('vDist').textContent = pts.length > 1 ? fmt(S.distance / 1852, 2) : '—';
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
    if (!S.track.length) { setStatus('Track is empty — nothing to export.'); return; }
    var head = ['time', 'lat', 'lon', 'accuracy_m', 'sog_kn', 'cog_deg', 'heading_deg', 'heading_source', 'drift_deg', 'cross_kn', 'along_kn'];
    var lines = [head.join(';')];
    for (var i = 0; i < S.track.length; i++) {
      var r = S.track[i];
      lines.push([r.t, r.lat, r.lon, r.acc, r.sogKn, r.cog, r.hdg, r.src, r.drift, r.crossKn, r.alongKn].join(';'));
    }
    var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    a.href = url;
    a.download = 'driftwatch-track-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '.csv';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
    setStatus('Exported track points: ' + S.track.length + '.', 'ok');
  }

  /* ---------------------------------------------------------- render */

  function arrow(gid, bearing, len, cls, cx, cy) {
    var g = el(gid);
    if (!g) return;
    cx = cx === undefined ? 110 : cx;
    cy = cy === undefined ? 110 : cy;
    if (bearing === null || !isFinite(bearing)) {
      g.innerHTML = '<line x1="' + cx + '" y1="' + cy + '" x2="' + cx + '" y2="' + cy + '" class="' + cls + '"/>';
      return;
    }
    var a = bearing * Math.PI / 180;
    var dx = Math.sin(a) * len, dy = -Math.cos(a) * len;
    g.innerHTML =
      '<line x1="' + cx + '" y1="' + cy + '" x2="' + (cx + dx * 0.85).toFixed(1) + '" y2="' + (cy + dy * 0.85).toFixed(1) + '" class="' + cls + '"/>'
      + '<polygon points="' + (cx + dx).toFixed(1) + ',' + (cy + dy).toFixed(1) + ' '
      + (cx + dx * 0.72 + dy * 0.20).toFixed(1) + ',' + (cy + dy * 0.72 - dx * 0.20).toFixed(1) + ' '
      + (cx + dx * 0.72 - dy * 0.20).toFixed(1) + ',' + (cy + dy * 0.72 + dx * 0.20).toFixed(1) + '" class="' + cls + '"/>';
  }

  function setNote(text) {
    var n = el('note');
    if (!text) { n.hidden = true; n.textContent = ''; return; }
    n.hidden = false;
    n.textContent = text;
  }

  function render() {
    var raw = S.raw;
    var d = driftState();

    /* position */
    if (!raw) {
      el('vLat').textContent = '—';
      el('vLon').textContent = '—';
      el('vAcc').textContent = '—';
      el('vAlt').textContent = '—';
      el('vTime').textContent = '—';
    } else {
      el('vLat').textContent = fmt(raw.lat, 6);
      el('vLon').textContent = fmt(raw.lon, 6);
      el('vAcc').textContent = raw.acc === null ? '—' : Math.round(raw.acc) + ' m';
      el('vAlt').textContent = raw.alt === null ? '—' : fmt(raw.alt, 1) + ' m';
      el('vTime').textContent = fmtClock(raw.ts);
    }
    el('vSat').textContent = 'no data';

    /* speed, knots only */
    if (S.sog === null) {
      el('vSog').textContent = '—';
      el('vSogSub').textContent = 'no data available';
    } else {
      el('vSog').textContent = fmt(knots(S.sog), 1);
      el('vSogSub').textContent = 'speed over ground';
    }
    el('vCog').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('vCogSub').textContent = S.cog === null ? 'no data available'
      : (S.cogSource === 'gps-heading' ? 'from GPS heading' : 'from GPS track');

    /* heading */
    if (d.heading === null) {
      el('vHdg').textContent = '—';
      el('vHdgSrc').textContent = 'heading unavailable — allow compass and location';
    } else {
      el('vHdg').textContent = Math.round(d.heading) + '°';
      el('vHdgSrc').textContent = d.approx ? 'course from GPS track (approximate)' : 'course from ' + sourceLabel(d.headingSource);
    }
    el('vSrc').textContent = sourceLabel(d.headingSource);

    /* drift */
    if (d.drift === null) {
      el('vDrift').textContent = '—';
      el('vDriftDir').textContent = '—';
      el('vCross').textContent = '—';
      el('vAlong').textContent = '—';
      if (S.cog === null || S.sog === null) {
        setNote('No speed or track data: the browser is not reporting speed/heading while the signal is weak. Drift cannot be calculated.');
      } else {
        setNote('Drift is unavailable without heading data: allow compass access (or enable location) — the course is then taken from compass, gyroscope or GPS track.');
      }
    } else {
      var sign = d.drift > 0 ? '+' : (d.drift < 0 ? '−' : '');
      el('vDrift').textContent = sign + Math.abs(Math.round(d.drift)) + '°';
      el('vDriftDir').textContent = driftWord(d.drift);
      var crossKn = knots(Math.abs(d.cross));
      var crossPct = S.sog > 0 ? Math.round(Math.abs(d.cross) / S.sog * 100) : 0;
      el('vCross').textContent = fmt(crossKn, 1) + ' kn · ' + crossPct + '%'
        + (d.cross > 0 ? ' to starboard' : (d.cross < 0 ? ' to port' : ''));
      el('vAlong').textContent = fmt(knots(Math.abs(d.along)), 1) + ' kn'
        + (d.along > 0 ? ' forward' : (d.along < 0 ? ' astern' : ''));
      if (S.sog < 0.3) {
        setNote('Speed is nearly zero: the drift direction is unreliable — wait until the ship gets under way.');
      } else if (d.approx) {
        setNote('Course is taken from the GPS track (compass unavailable), so the drift is approximate and close to zero. Allow compass access for an accurate drift.');
      } else {
        setNote('');
      }
    }

    /* arrows */
    var hdgForArrow = d.heading;
    var cogForArrow = S.cog;
    if (el('hullG')) el('hullG').setAttribute('transform', 'rotate(' + (hdgForArrow === null ? 0 : hdgForArrow) + ' 110 110)');
    arrow('cogG', cogForArrow, 74, 'cogline');
    arrow('driftG', d.dir, 92, 'driftline');
    arrow('cmpCogArrow', cogForArrow, 80, 'cogline');
    if (el('cmpHull')) {
      el('cmpHull').setAttribute('transform', 'rotate(' + (hdgForArrow === null ? 0 : hdgForArrow) + ' 110 110)');
      el('cmpHull').setAttribute('opacity', hdgForArrow === null ? '0' : '1');
    }
    el('cmpHdg').textContent = d.heading === null ? '—' : Math.round(d.heading) + '°';
    el('cmpCogVal').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('cmpDrift').textContent = d.drift === null ? '—' : (d.drift > 0 ? '+' : (d.drift < 0 ? '−' : '')) + Math.abs(Math.round(d.drift)) + '°';

    /* side-by-side pair */
    arrow('bowArrow', hdgForArrow, 34, 'cogline', 50, 50);
    arrow('cogArrow', cogForArrow, 34, 'driftline', 50, 50);
    el('pairHdg').textContent = d.heading === null ? '—' : Math.round(d.heading) + '°';
    el('pairCog').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('pairAngle').textContent = d.drift === null ? '—' : (d.drift > 0 ? '+' : (d.drift < 0 ? '−' : '')) + Math.abs(Math.round(d.drift)) + '°';

    /* HUD */
    el('hSog').textContent = S.sog === null ? '—' : fmt(knots(S.sog), 1);
    el('hSogU').textContent = 'kn';
    el('hDrift').textContent = d.drift === null ? '—' : (d.drift > 0 ? '+' : (d.drift < 0 ? '−' : '')) + Math.abs(Math.round(d.drift)) + '°';
    el('hHdg').textContent = d.heading === null ? '—' : Math.round(d.heading) + '°';
    el('hCog').textContent = S.cog === null ? '—' : Math.round(S.cog) + '°';
    el('hudSrc').textContent = 'heading: ' + sourceLabel(d.headingSource);
  }

  function driftWord(drift) {
    if (drift === null || drift === undefined) return '—';
    if (Math.abs(drift) < 0.5) return 'no drift';
    if (drift > 0) return 'drifting to starboard';
    return 'drifting to port';
  }

  /* ------------------------------------------------------------ GPS */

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
    S.cogSource = (raw.heading !== null) ? 'gps-heading' : (S.gpsCmgSmooth !== null ? 'gps-track' : 'unavailable');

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
        sogKn: S.sog === null ? '' : fmt(knots(S.sog), 1),
        cog: S.cog === null ? '' : Math.round(S.cog),
        hdg: dd.heading === null ? '' : Math.round(dd.heading),
        src: dd.headingSource,
        drift: dd.drift === null ? '' : fmt(dd.drift, 1),
        crossKn: dd.cross === null ? '' : fmt(knots(Math.abs(dd.cross)), 1),
        alongKn: dd.along === null ? '' : fmt(knots(Math.abs(dd.along)), 1)
      });
    }
    render();
  }

  function onError(err) {
    var msg = 'GPS error: ' + (err && err.message ? err.message : 'unknown error');
    if (err && err.code === 1) msg = 'Location access denied. Allow it in the browser settings and tap Start GPS again.';
    if (err && err.code === 2) msg = 'GPS signal unavailable. Move to an open place and wait.';
    if (err && err.code === 3) msg = 'GPS timed out (15 s). Try again in an open place.';
    setStatus(msg, 'err');
  }

  function startGps() {
    if (!('geolocation' in navigator)) {
      setStatus('This browser does not support geolocation. Open the app in Chrome or Safari, not in an in-app webview.', 'err');
      return;
    }
    if (S.watchId !== null) return;
    try {
      S.watchId = navigator.geolocation.watchPosition(onPosition, onError, {
        enableHighAccuracy: true, timeout: 15000, maximumAge: 1000
      });
      S.running = true;
      el('gpsBtn').textContent = 'Stop GPS';
      el('gpsBtn').classList.add('on');
      setStatus('GPS on, looking for satellites…');
      saveLS(LS_STARTED, true);
      requestWakeLock();
    } catch (e) {
      setStatus('Could not start GPS: ' + (e && e.message ? e.message : 'error'), 'err');
    }
  }

  function stopGps() {
    if (S.watchId !== null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
    S.running = false;
    el('gpsBtn').textContent = 'Start GPS';
    el('gpsBtn').classList.remove('on');
    setStatus('GPS off.');
  }

  /* ------------------------------------------------- compass / gyroscope */

  function startSensors() {
    window.addEventListener('deviceorientationabsolute', onOrientation, true);
    window.addEventListener('deviceorientation', onOrientation, true);
    window.addEventListener('devicemotion', onMotion, true);
  }

  // iOS 16.4+: compass permission can only be requested from a user gesture.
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

  /* -------------------------------------------------------- wakelock */

  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (S.wakeLock) return;
    navigator.wakeLock.request('screen').then(function (lock) {
      S.wakeLock = lock;
      el('wakeBtn').hidden = false;
      el('wakeBtn').textContent = 'Screen on';
      lock.addEventListener('release', function () {
        S.wakeLock = null;
        el('wakeBtn').hidden = true;
      });
    }).catch(function () {});
  }

  function setHud(on) {
    el('hud').hidden = !on;
    el('main').hidden = on;
    if (on) requestWakeLock();
  }

  /* ----------------------------------------------------------- init */

  function init() {
    S.track = loadTrack();
    if (S.track.length > 1) {
      for (var i = 1; i < S.track.length; i++) {
        S.distance += distBetween(parseFloat(S.track[i - 1].lat), parseFloat(S.track[i - 1].lon), parseFloat(S.track[i].lat), parseFloat(S.track[i].lon));
      }
    }

    el('gpsBtn').addEventListener('click', function () {
      if (S.running) { stopGps(); return; }
      requestMotionPermission();
      startGps();
    });
    el('exportBtn').addEventListener('click', exportCsv);
    el('clearBtn').addEventListener('click', function () {
      if (!S.track.length) { setStatus('Track is already empty.'); return; }
      S.track = []; S.distance = 0;
      saveLS(LS_TRACK, []);
      renderTrack();
      setStatus('Track cleared.', 'ok');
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

    // PWA: service worker for offline use
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }

    // Auto-start if location permission was already granted.
    var secure = (window.isSecureContext !== false);
    if (!secure) {
      setStatus('GPS needs a secure address (https). Open the app via the https link.', 'err');
      return;
    }
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (p) {
        if (p && p.state === 'granted') {
          startSensors();
          startGps();
        }
      }).catch(function () {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
