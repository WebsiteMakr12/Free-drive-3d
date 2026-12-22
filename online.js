/* Open Road online: accounts (name + password), shared free roam, map markers, admin and the secret car.
   Uses Supabase over plain web requests (no extra libraries). */
(() => {
'use strict';
const URL_BASE = 'https://etresgxxkcdjncuyeyza.supabase.co';
const KEY = 'sb_publishable_VpE_TZBd4_6FWzZJjwIHCA_YlrNXaxc';
const SYNC_MS = 500;      // how often your position is sent and everyone else's is fetched
const TAG_DIST = 500;     // name tags show on cars closer than this (metres)
const NAME_RE = /^[A-Za-z0-9]{3,12}$/;
const $ = id => document.getElementById(id);

let A = null, session = null, sessionP = null;
let want = null, me = null;   // want = the signed-in account name that wants to join the world
let inWorld = false, busy = false, fails = 0, syncT = 0, toastT = 0;
let pingMs = 0; const pings = []; // round-trip time of the last sync requests, shown next to the player count
let account = null;
let walletCb = null;      // told whenever the balance changes, so menus and the HUD can redraw       // who is signed in on this device: { name, admin, super, infinite, money, miles, top_speed, col } or null
let perks = { admin: false, super: false }, perksCb = null;
let adminOn = false;      // true while the admin panel is available (free roam online, or the motorway)
const remotes = {};       // lower-case name -> other player

// ---------- admin acceleration (set with the slider in the admin panel) ----------
const MPHF = 2.23694;
const ACC_MIN = (1 / 5) / MPHF;     // slider at the bottom: 1 mph every 5 seconds (m/s²)
const ACC_MAX = (1000 / 5) / MPHF;  // slider at the top: 0 to 1000 mph in 5 seconds (m/s²)
const acc = { on: false, v: 100 }; // v is the slider position, 0 to 100
const accelMS2 = () => ACC_MIN * Math.pow(ACC_MAX / ACC_MIN, acc.v / 100); // the slider is logarithmic, so every step feels even
function accelText() {
  const mphS = accelMS2() * MPHF, t = 1000 / mphS;
  const rate = mphS >= 10 ? '+' + Math.round(mphS) + ' mph per second' : mphS >= 1 ? '+' + mphS.toFixed(1) + ' mph per second' : '+1 mph per ' + (1 / mphS).toFixed(1) + ' s';
  const time = t < 120 ? t.toFixed(1) + ' s' : t < 7200 ? Math.round(t / 60) + ' min' : (t / 3600).toFixed(1) + ' h';
  return rate + ' · 0 to 1000 mph in ' + time;
}

// ---------- sign-in (anonymous, no account needed) ----------
const loadSession = () => {
  try { const s = JSON.parse(localStorage.getItem('oro_session') || 'null'); if (s && s.access_token && s.refresh_token) return s; } catch (e) {}
  return null;
};
const saveSession = j => {
  session = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600) };
  try { localStorage.setItem('oro_session', JSON.stringify(session)); } catch (e) {}
  return session;
};
const userError = msg => { const e = new Error(msg); e.user = true; return e; };
function authCall(path, body) {
  return fetch(URL_BASE + '/auth/v1/' + path, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(r => r.json().catch(() => ({})).then(j => {
      if (!r.ok) throw new Error(j.msg || j.error_description || j.message || ('Sign-in failed (' + r.status + ')'));
      return j;
    }));
}
function ensureSession() {
  const now = Math.floor(Date.now() / 1000);
  if (!session) session = loadSession();
  if (session && session.expires_at - now > 120) return Promise.resolve(session);
  if (sessionP) return sessionP;
  const fresh = () => authCall('signup', { data: {} }).then(saveSession);
  const p = session
    ? authCall('token?grant_type=refresh_token', { refresh_token: session.refresh_token }).then(saveSession)
        .catch(() => { session = null; try { localStorage.removeItem('oro_session'); } catch (e) {} return fresh(); })
    : fresh();
  sessionP = p.then(s => { sessionP = null; return s; }, e => { sessionP = null; throw e; });
  return sessionP;
}
function rpc(name, args) {
  return ensureSession().then(s => fetch(URL_BASE + '/rest/v1/rpc/' + name, {
    method: 'POST',
    headers: { apikey: KEY, Authorization: 'Bearer ' + s.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {})
  })).then(r => r.text().then(t => {
    let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {}
    if (!r.ok) throw new Error((j && (j.message || j.hint)) || ('Server error ' + r.status));
    return j;
  }));
}

// ---------- perks: admin and the secret car ----------
function setPerks(p, announce) {
  const had = perks.super;
  perks = { admin: !!(p && p.admin), super: !!(p && p.super) };
  if (announce && perks.super && !had && !perks.admin) toast('You were given the super car! It is on the car screen next time you choose a car.');
  updateAdminUI();
  if (perksCb) perksCb(perks);
}
// asks the server who is signed in on this device, and updates the perks (admin, super car) to match
const refreshAccount = () => rpc('account_me').then(a => {
  account = a && a.name ? a : null;
  setPerks(account ? { admin: !!account.admin, super: !!account.super } : {}, false);
  if (walletCb) walletCb();
  return account;
});

// ---------- driving, money and achievements ----------
// The game feeds us what you drive; every ~20 s we send it to the server, which works out the pay and checks it against what was possible.
const REPORT_MS = 20000, MILE = 1609.344;
const drv = { miles: 0, top: 0, last: 0, mode: 'free', car: 0 };
const fmtMoney = n => '£' + Math.max(0, Math.floor(n)).toLocaleString('en-GB');
function walletText() { // what to show as your balance: infinity for the admin, otherwise saved money plus what you have earned since the last report
  if (!account) return '';
  if (account.infinite) return '∞';
  return fmtMoney((account.money || 0) + drv.miles * 70 * (drv.mode === 'free' ? 1 : 0.5));
}
function applyProgress(r) {
  if (!account || !r) return;
  if ('money' in r) account.money = r.money;
  if ('infinite' in r) account.infinite = !!r.infinite;
  if ('miles' in r) account.miles = r.miles;
  if ('top_speed' in r) account.top_speed = r.top_speed;
  if (walletCb) walletCb();
}
function drive(dt, speedMs, mode, carIdx, earning) { // called every frame by the game while it is running
  if (!account) return;
  if (!drv.last) drv.last = performance.now();
  if (earning) { drv.miles += speedMs * dt / MILE; drv.top = Math.max(drv.top, speedMs * 2.23694); drv.mode = mode; drv.car = carIdx; }
  if (performance.now() - drv.last > REPORT_MS) flushDrive();
}
function flushDrive() {
  const miles = drv.miles, top = drv.top; drv.last = performance.now();
  if (!account || (miles < 0.0001 && top <= 0)) return Promise.resolve();
  drv.miles = 0; drv.top = 0;
  return rpc('report_drive', { p_miles: miles, p_top_mph: top, p_mode: drv.mode, p_car: drv.car }).then(r => {
    if (!r || !r.ok) return;
    applyProgress(r);
    (r.new || []).forEach(id => { if (A && A.achieved) A.achieved(id); });
  }).catch(() => { drv.miles += miles; drv.top = Math.max(drv.top, top); }); // network problem: keep it and send it next time
}
function beaconDrive() { // when the tab closes: one last report that is allowed to finish after the page has gone
  if (!account || !session || (drv.miles < 0.0001 && drv.top <= 0)) return;
  const body = JSON.stringify({ p_miles: drv.miles, p_top_mph: drv.top, p_mode: drv.mode, p_car: drv.car }); drv.miles = 0; drv.top = 0;
  try { fetch(URL_BASE + '/rest/v1/rpc/report_drive', { method: 'POST', keepalive: true, headers: { apikey: KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' }, body }).catch(() => {}); } catch (e) {}
}
function fetchProgress() { // for the achievements screen
  return rpc('my_progress').then(p => {
    if (!p) throw new Error('not signed in');
    const unlocked = {}; (p.achievements || []).forEach(a => { if (a.unlocked_at) unlocked[a.id] = a.unlocked_at; });
    applyProgress(p);
    return { money: p.money, infinite: !!p.infinite, miles: p.miles, top_speed: p.top_speed, unlocked };
  });
}
const leaderboard = kind => rpc('leaderboard', { p_kind: kind }).then(rows => Array.isArray(rows) ? rows : []);

// ---------- what we send about you ----------
const fin = (v, m, d) => { v = +v; return isFinite(v) ? Math.max(-m, Math.min(m, Math.round(v * d) / d)) : 0; };
function myState() {
  const c = A.getCar();
  return {
    p_x: fin(c.x, 1e8, 100), p_y: fin(c.y, 9e4, 100), p_z: fin(c.z, 1e8, 100),
    p_yaw: fin(Math.atan2(Math.sin(c.yaw), Math.cos(c.yaw)), 10, 1000),
    p_vx: fin(c.vx, 900, 10), p_vz: fin(c.vz, 900, 10)
  };
}
const claimRaw = (name, car, col, st) => rpc('claim_name', { p_name: name, p_car: car, p_col: col, p_x: st.p_x, p_y: st.p_y, p_z: st.p_z, p_yaw: st.p_yaw });
const claimMsg = r => r === 'online' ? 'This account is already online on another device.'
  : r === 'full' ? 'The server is full (20 players). Try again later.'
  : r === 'auth' ? 'You are signed out. Go Back and sign in again.'
  : 'Sign-in problem. Reload the page and try again.';

// ---------- the password pop-up (creating a password, or typing your password) ----------
// opts: { title, text, confirm, submit(pw) }. submit() answers null when the password was accepted, or a message to show.
function askPassword(o) {
  return new Promise((resolve, reject) => {
    const box = $('pw'), form = $('pwForm'), input = $('pwInput'), input2 = $('pwInput2'), cancel = $('pwCancel'), go = $('pwGo'), msg = $('pwMsg');
    if (!box || !form || !input || !input2 || !cancel || !go) { reject(userError('The password window is missing from index.html.')); return; }
    $('pwTitle').textContent = o.title; $('pwNote').textContent = o.text;
    input.autocomplete = o.confirm ? 'new-password' : 'current-password';
    input2.classList.toggle('hidden', !o.confirm);
    msg.textContent = ''; msg.className = ''; input.value = ''; input2.value = ''; go.disabled = false;
    box.classList.remove('hidden'); setTimeout(() => input.focus(), 50);
    let working = false;
    const say = (t, err) => { msg.textContent = t; msg.className = err ? 'err' : ''; };
    const close = () => { box.classList.add('hidden'); input.value = ''; input2.value = ''; form.removeEventListener('submit', onSubmit); cancel.removeEventListener('click', onCancel); };
    const onSubmit = e => {
      e.preventDefault(); if (working) return;
      const pw = input.value;
      if (!pw) { say('Type the password.', true); return; }
      if (o.confirm && pw !== input2.value) { say('The two passwords do not match.', true); return; }
      working = true; go.disabled = true; say('Checking…', false);
      Promise.resolve().then(() => o.submit(pw)).then(err => {
        working = false; go.disabled = false;
        if (err) { say(err, true); input.value = ''; input2.value = ''; input.focus(); return; }
        close(); resolve();
      }).catch(e2 => { working = false; go.disabled = false; say('Could not reach the server: ' + e2.message, true); });
    };
    const onCancel = () => { close(); reject(userError('Cancelled. Type a name to try again.')); };
    form.addEventListener('submit', onSubmit); cancel.addEventListener('click', onCancel);
  });
}
function createAccount(name) {
  return askPassword({
    title: 'Create your password',
    text: 'Nobody has the name ' + name + ' yet. Choose a password (6 to 64 characters). You will need it to play as ' + name + ' on another device. There is no password reset, so remember it.',
    confirm: true,
    submit: pw => rpc('register_account', { p_name: name, p_password: pw }).then(r =>
      r === 'ok' ? null
      : r === 'weak' ? 'Passwords need 6 to 64 characters.'
      : r === 'taken' ? 'Someone just took that name. Cancel and pick another one.'
      : r === 'slow' ? 'You made several accounts just now. Wait a few minutes.'
      : r === 'reserved' ? 'That name is reserved. Cancel and pick another one.'
      : r === 'bad' ? 'Names need 3 to 12 letters or numbers.'
      : 'Sign-in problem. Reload the page and try again.')
  });
}
function loginAccount(name) {
  return askPassword({
    title: 'Enter your password',
    text: name + ' already has an account. Type its password to play as ' + name + '.',
    confirm: false,
    submit: pw => rpc('login_account', { p_name: name, p_password: pw }).then(r =>
      r === 'ok' ? null
      : r === 'wrong' ? 'Wrong password.'
      : r === 'locked' ? 'Too many wrong tries for this name. Wait 10 minutes.'
      : 'Sign-in problem. Reload the page and try again.')
  });
}
// the name screen: already signed in as this name = straight through; new name = create a password; used name = type its password
function signIn(name) {
  return ensureSession().then(() => rpc('account_me')).then(cur => {
    if (cur && cur.name && cur.name.toLowerCase() === name.toLowerCase()) return null;
    return rpc('name_status', { p_name: name }).then(st => {
      if (st === 'free') return createAccount(name);
      if (st === 'taken') return loginAccount(name);
      throw userError(st === 'reserved' ? 'That name is reserved. Try another one.' : st === 'bad' ? 'Names need 3 to 12 letters or numbers.' : 'Sign-in problem. Reload the page and try again.');
    });
  }).then(() => refreshAccount()).then(a => {
    if (!a) throw userError('Sign-in failed. Try again.');
    want = a.name;
  });
}
function logout() { // "Switch account": signs this device out of the account
  leave();
  return rpc('logout_account').catch(() => {}).then(() => { account = null; setPerks({}, false); });
}

// ---------- joining and leaving the shared world ----------
function stopTimers() { clearInterval(syncT); syncT = 0; }
function enter(car, col) { // called when free roam starts
  stopTimers(); updateAdminUI(); // hides a leftover motorway admin panel until you are really online
  if (!want) return;      // playing offline
  const name = want;
  claimRaw(name, car, col, myState()).then(r => {
    if (want !== name) return;
    if (r !== 'ok') { want = null; toast(claimMsg(r) + ' Playing offline. Press Back to try again.'); return; }
    me = { name, car, col }; inWorld = true; fails = 0; showChip(); updateAdminUI();
    syncT = setInterval(syncOnce, SYNC_MS);
  }).catch(e => { want = null; toast('Could not join the online players (' + e.message + '). Playing offline.'); });
}
function leave() { // leaves the world (you stay signed in to your account)
  flushDrive();
  const had = want || inWorld;
  stopTimers(); clearRemotes(); hideChip();
  want = null; me = null; inWorld = false; updateAdminUI();
  if (had && session) {
    try {
      fetch(URL_BASE + '/rest/v1/rpc/leave', { method: 'POST', keepalive: true,
        headers: { apikey: KEY, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
    } catch (e) {}
  }
}
addEventListener('pagehide', () => { beaconDrive(); if (want || inWorld) leave(); });

// ---------- the live loop: send yourself, get everyone else ----------
function syncOnce() {
  if (!inWorld || busy) return;
  busy = true; const t0 = performance.now();
  rpc('sync', myState()).then(res => {
    busy = false; fails = 0;
    pings.push(performance.now() - t0); if (pings.length > 10) pings.shift(); pingMs = pings.reduce((a, b) => a + b, 0) / pings.length;
    if (!inWorld) return;
    if (res && res.super && !perks.super) setPerks({ admin: perks.admin, super: true }, true);
    if (res && res.me === false) { reclaim(); return; }
    applyPlayers((res && res.players) || []);
  }).catch(() => { busy = false; fails++; updateChip(); });
}
function reclaim() { // your row expired (for example the tab was asleep): take it back
  if (!want || !me) return;
  claimRaw(want, me.car, me.col, myState()).then(r => {
    if (r !== 'ok') { toast('You were disconnected and could not rejoin (is this account online on another device?). Press Back and try again.'); leave(); }
  }).catch(() => {});
}
function applyPlayers(list) {
  const now = performance.now(), keep = {};
  for (const p of list) {
    if (!p || typeof p.name !== 'string' || !NAME_RE.test(p.name)) continue;       // ignore anything odd
    if (![p.x, p.y, p.z, p.yaw].every(Number.isFinite) || p.y < -50000) continue;  // still choosing a car
    const k = p.name.toLowerCase(); keep[k] = 1;
    let r = remotes[k];
    if (r && (r.car !== p.car || r.col !== p.col)) { removeRemote(k); r = null; }
    if (!r) r = remotes[k] = makeRemote(p);
    r.tx = p.x; r.ty = p.y; r.tz = p.z; r.tyaw = p.yaw; r.vx = +p.vx || 0; r.vz = +p.vz || 0; r.at = now;
  }
  Object.keys(remotes).forEach(k => { if (!keep[k]) removeRemote(k); });
  updateChip();
}

// ---------- other players' cars and name tags ----------
function rr(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function makeTag(name) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(10,20,16,0.72)'; rr(g, 4, 6, 248, 52, 14); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(name, 128, 33);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, fog: false }));
  sp.renderOrder = 999; return sp;
}
function makeRemote(p) {
  const def = A.CARS[p.car] || A.CARS[0], pal = A.PALETTE[p.col] || A.PALETTE[0];
  const m = def.build(pal.hex);
  m.group.traverse(o => { if (o.isMesh) o.castShadow = false; }); // keeps the game fast with many cars
  A.scene.add(m.group);
  const tag = makeTag(p.name); A.scene.add(tag);
  const r = { name: p.name, car: p.car, col: p.col, m, g: m.group, tag, x: p.x, y: p.y, z: p.z, yaw: p.yaw, tx: p.x, ty: p.y, tz: p.z, tyaw: p.yaw, vx: 0, vz: 0, at: performance.now(), wr: 0 };
  r.g.position.set(r.x, r.y, r.z); r.g.rotation.y = r.yaw;
  return r;
}
function removeRemote(k) {
  const r = remotes[k]; if (!r) return;
  A.scene.remove(r.g); A.dispose(r.g);
  A.scene.remove(r.tag); if (r.tag.material.map) r.tag.material.map.dispose(); r.tag.material.dispose();
  delete remotes[k];
}
function clearRemotes() { Object.keys(remotes).forEach(removeRemote); }
function tick(dt) { // every frame: glide the other cars smoothly towards where they are heading
  if (!A || !inWorld) return;
  const now = performance.now(), cam = A.camera, f = Math.min(1, dt * 8);
  for (const k in remotes) {
    const r = remotes[k], age = (now - r.at) / 1000;
    if (age > 6) { r.g.visible = false; r.tag.visible = false; continue; }
    const a = Math.min(age, 1.2);
    r.x += (r.tx + r.vx * a - r.x) * f; r.z += (r.tz + r.vz * a - r.z) * f; r.y += (r.ty - r.y) * f;
    r.yaw += Math.atan2(Math.sin(r.tyaw - r.yaw), Math.cos(r.tyaw - r.yaw)) * f;
    r.g.position.set(r.x, r.y, r.z); r.g.rotation.y = r.yaw;
    r.wr += Math.hypot(r.vx, r.vz) * dt / 0.38;
    for (let i = 0; i < r.m.wheels.length; i++) r.m.wheels[i].w.rotation.x = r.wr;
    const d = cam.position.distanceTo(r.g.position), tagOn = d < TAG_DIST && d > 4;
    r.g.visible = d < 650; r.tag.visible = tagOn;
    if (tagOn) { const s = d * 0.045; r.tag.position.set(r.x, r.y + 3.6, r.z); r.tag.scale.set(s * 4, s, 1); }
  }
}

// ---------- minimap: everybody's dot with their name underneath ----------
function drawMap(g, X, Z, u, big, W) {
  if (!inWorld || !me) return;
  const now = performance.now(), pad = 9 * u, rad = (big ? 6 : 5) * u;
  g.save(); g.textAlign = 'center'; g.textBaseline = 'top'; g.lineJoin = 'round';
  g.font = 'bold ' + (big ? 13 : 10) * u + 'px sans-serif';
  for (const k in remotes) {
    const r = remotes[k]; if (now - r.at > 6000) continue;
    let px = X(r.x), py = Z(r.z);
    const edge = px < pad || px > W - pad || py < pad || py > W - pad;
    px = Math.max(pad, Math.min(W - pad, px)); py = Math.max(pad, Math.min(W - pad, py));
    g.globalAlpha = edge ? 0.8 : 1;
    g.beginPath(); g.arc(px, py, edge ? rad * 0.8 : rad, 0, 6.2832);
    g.fillStyle = '#' + ((A.PALETTE[r.col] || A.PALETTE[0]).hex >>> 0).toString(16).padStart(6, '0'); g.fill();
    g.lineWidth = 2 * u; g.strokeStyle = '#fff'; g.stroke();
    const tw = g.measureText(r.name).width / 2 + 3 * u, tx = Math.max(tw, Math.min(W - tw, px)), ty = Math.min(W - 14 * u, py + rad + 2 * u);
    g.lineWidth = 3 * u; g.strokeStyle = 'rgba(0,0,0,.7)'; g.strokeText(r.name, tx, ty);
    g.fillStyle = '#fff'; g.fillText(r.name, tx, ty);
  }
  g.globalAlpha = 1; // your own name under your arrow
  g.lineWidth = 3 * u; g.strokeStyle = 'rgba(0,0,0,.7)'; g.strokeText(me.name, W / 2, W / 2 + 11 * u);
  g.fillStyle = '#ffd34d'; g.fillText(me.name, W / 2, W / 2 + 11 * u);
  g.restore();
}

// ---------- the admin panel (only appears for the admin: online free roam and the motorway) ----------
function giveCar(name) {
  const msg = $('giveMsg');
  if (!NAME_RE.test(name)) { msg.textContent = 'Type a name: 3 to 12 letters or numbers.'; msg.className = 'err'; return; }
  msg.textContent = 'Sending…'; msg.className = '';
  rpc('give_supercar', { p_name: name }).then(r => {
    if (r === 'ok') { msg.textContent = 'Done: ' + name + ' now has the super car.'; msg.className = ''; $('giveName').value = ''; }
    else if (r === 'notfound') { msg.textContent = 'No account has that name.'; msg.className = 'err'; }
    else { msg.textContent = 'Only the admin can do that.'; msg.className = 'err'; }
  }).catch(e => { msg.textContent = 'Failed: ' + e.message; msg.className = 'err'; });
}
function giftMoney() {
  const msg = $('gmMsg'), name = $('gmName').value.trim(), amt = parseInt($('gmAmount').value, 10);
  const say = (t, err) => { msg.textContent = t; msg.className = err ? 'err' : ''; };
  if (!NAME_RE.test(name)) { say('Type a name: 3 to 12 letters or numbers.', true); return; }
  if (!(amt >= 1 && amt <= 1000000000)) { say('Type an amount from 1 to 1,000,000,000.', true); return; }
  say('Sending…', false);
  rpc('gift_money', { p_name: name, p_amount: amt }).then(r => {
    if (r === 'ok') { say('Done: gave ' + fmtMoney(amt) + ' to ' + name + '.', false); $('gmAmount').value = ''; }
    else if (r === 'notfound') say('No account has that name.', true);
    else if (r === 'admin') say('That is the admin: unlimited money already.', true);
    else if (r === 'amount') say('Type an amount from 1 to 1,000,000,000.', true);
    else say('Only the admin can do that.', true);
  }).catch(e => say('Failed: ' + e.message, true));
}
function buildAdminUI() {
  if ($('adminBtn')) return;
  const hud = $('hud');
  const btn = document.createElement('button'); btn.type = 'button'; btn.id = 'adminBtn'; btn.textContent = 'Admin'; btn.tabIndex = -1;
  const panel = document.createElement('form'); panel.id = 'adminPanel'; panel.setAttribute('autocomplete', 'off');
  const label = document.createElement('label'); label.setAttribute('for', 'giveName'); label.textContent = 'Give super car to:';
  const input = document.createElement('input'); input.id = 'giveName'; input.type = 'text'; input.maxLength = 12; input.placeholder = 'Player name';
  input.setAttribute('autocapitalize', 'off'); input.setAttribute('autocorrect', 'off'); input.setAttribute('spellcheck', 'false');
  const go = document.createElement('button'); go.type = 'submit'; go.textContent = 'Give super car';
  const msg = document.createElement('div'); msg.id = 'giveMsg'; msg.setAttribute('role', 'status');
  panel.appendChild(label); panel.appendChild(input); panel.appendChild(go); panel.appendChild(msg);

  // acceleration control: a tick box to turn it on and a slider from "slowest anything" to "0 to 1000 mph in 5 seconds"
  const sec = document.createElement('div'); sec.className = 'accSec';
  const tl = document.createElement('label'); tl.className = 'accOn'; tl.setAttribute('for', 'accelOn');
  const tick = document.createElement('input'); tick.type = 'checkbox'; tick.id = 'accelOn';
  tl.appendChild(tick); tl.appendChild(document.createTextNode(' Custom acceleration'));
  const range = document.createElement('input'); range.type = 'range'; range.id = 'accelRange'; range.min = '0'; range.max = '100'; range.step = '1'; range.value = String(acc.v); range.disabled = true;
  range.setAttribute('aria-label', 'Acceleration, from slowest to fastest');
  const ends = document.createElement('div'); ends.className = 'accEnds'; ends.innerHTML = '<span>Slowest</span><span>Fastest</span>';
  const out = document.createElement('div'); out.id = 'accelOut'; out.setAttribute('role', 'status');
  const showOut = () => { out.textContent = acc.on ? accelText() : 'Off: normal car physics'; sec.classList.toggle('on', acc.on); range.disabled = !acc.on; };
  tick.addEventListener('change', () => { acc.on = tick.checked; showOut(); tick.blur(); });
  range.addEventListener('input', () => { acc.v = +range.value; showOut(); });
  range.addEventListener('change', () => range.blur()); // so the driving keys work again straight away
  showOut();
  sec.appendChild(tl); sec.appendChild(range); sec.appendChild(ends); sec.appendChild(out);
  panel.appendChild(sec);

  // gift money (admin only; the server checks the admin again, so this box is only a convenience)
  const gm = document.createElement('div'); gm.className = 'accSec';
  const gl = document.createElement('label'); gl.setAttribute('for', 'gmName'); gl.textContent = 'Give money to:';
  const gn = document.createElement('input'); gn.id = 'gmName'; gn.type = 'text'; gn.maxLength = 12; gn.placeholder = 'Player name';
  gn.setAttribute('autocapitalize', 'off'); gn.setAttribute('autocorrect', 'off'); gn.setAttribute('spellcheck', 'false');
  const ga = document.createElement('input'); ga.id = 'gmAmount'; ga.type = 'text'; ga.inputMode = 'numeric'; ga.placeholder = 'Amount in pounds'; ga.maxLength = 10;
  const gb = document.createElement('button'); gb.type = 'button'; gb.textContent = 'Give money';
  const gmsg = document.createElement('div'); gmsg.id = 'gmMsg'; gmsg.setAttribute('role', 'status');
  gm.appendChild(gl); gm.appendChild(gn); gm.appendChild(ga); gm.appendChild(gb); gm.appendChild(gmsg); panel.appendChild(gm);
  gn.addEventListener('input', () => { gn.value = gn.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12); });
  ga.addEventListener('input', () => { ga.value = ga.value.replace(/[^0-9]/g, '').slice(0, 10); });
  gb.addEventListener('click', () => { giftMoney(); gb.blur(); });

  hud.appendChild(btn); hud.appendChild(panel);
  btn.addEventListener('click', () => {
    const open = panel.style.display === 'block';
    panel.style.display = open ? 'none' : 'block';
    if (open) btn.blur(); else setTimeout(() => input.focus(), 30);
  });
  input.addEventListener('input', () => { input.value = input.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12); });
  panel.addEventListener('submit', e => { e.preventDefault(); giveCar(input.value.trim()); input.blur(); });
}
function updateAdminUI() {
  const on = !!(perks.admin && (inWorld || (A && A.mode && A.mode() === 'motorway')));
  adminOn = on;
  if (on) buildAdminUI();
  const b = $('adminBtn'), p = $('adminPanel');
  if (b) b.style.display = on ? 'block' : 'none';
  if (p && !on) p.style.display = 'none';
}

// ---------- small on-screen helpers ----------
function showChip() { let c = $('online'); if (!c) { c = document.createElement('div'); c.id = 'online'; $('hud').appendChild(c); } c.style.display = 'block'; updateChip(); }
function hideChip() { const c = $('online'); if (c) c.style.display = 'none'; }
function updateChip() {
  const c = $('online'); if (!c || !inWorld) return;
  c.textContent = fails >= 3 ? 'Online: reconnecting…' : 'Online: ' + (Object.keys(remotes).length + 1) + ' · you are ' + (me ? me.name : '') + (pingMs > 0 ? ' · ' + Math.round(pingMs) + ' ms' : '');
}
function toast(t) {
  let e = $('toast'); if (!e) { e = document.createElement('div'); e.id = 'toast'; $('hud').appendChild(e); }
  e.textContent = t; e.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => { e.style.display = 'none'; }, 8000);
}

// ---------- the name screen ----------
function setMsg(t, err) { const m = $('nameMsg'); if (m) { m.textContent = t; m.className = err ? 'err' : ''; } }
function showSwitch() { const b = $('nameSwitch'); if (b) b.classList.toggle('hidden', !account); }
function openNameScreen() {
  setMsg('', false); const i = $('nameInput'); if (i) setTimeout(() => i.focus(), 60);
  ensureSession().then(() => refreshAccount()).then(a => { // already signed in on this device? then no password is needed
    showSwitch();
    if (a && i) { i.value = a.name; setMsg('Signed in as ' + a.name + '. Press Continue, or Switch account.', false); }
  }).catch(() => {});
}
function submitName() {
  const input = $('nameInput'), go = $('nameGo'), name = input.value.trim();
  if (!NAME_RE.test(name)) { setMsg('Names need 3 to 12 letters or numbers.', true); return; }
  go.disabled = true; setMsg('Checking name…', false);
  signIn(name).then(() => {
    go.disabled = false; setMsg('', false); showSwitch();
    try { localStorage.setItem('oro_name', name); } catch (e) {}
    A.toPick();
  }).catch(e => {
    go.disabled = false;
    setMsg(e.user ? e.message : 'Could not reach the online server: ' + e.message + '. You can tap Play offline.', true);
  });
}
function initUI() {
  const form = $('nameForm'), input = $('nameInput');
  if (!form || !input) return;
  try { input.value = (localStorage.getItem('oro_name') || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12); } catch (e) {}
  input.addEventListener('input', () => { // only letters and numbers can be typed
    const clean = input.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
    if (clean !== input.value) { input.value = clean; setMsg('Only letters and numbers are allowed.', true); } else setMsg('', false);
  });
  form.addEventListener('submit', e => { e.preventDefault(); submitName(); });
  $('nameSkip').addEventListener('click', () => { leave(); if (A) A.toPick(); });
  $('nameBack').addEventListener('click', () => { if (A) A.toModes(); });
  const sw = $('nameSwitch');
  if (sw) sw.addEventListener('click', () => { logout().then(() => { showSwitch(); input.value = ''; setMsg('Signed out. Type a name to sign in.', false); input.focus(); }); });
}

window.ORO = {
  attach: h => { A = h; if (loadSession()) refreshAccount().catch(() => {}); }, ready: () => !!A, openNameScreen, enter, leave, tick, drawMap,
  perks: () => perks, onPerks: f => { perksCb = f; },
  accel: () => (perks.admin && adminOn && acc.on) ? accelMS2() : 0, // the admin's custom acceleration in m/s² (0 = off)
  signedIn: () => !!account, accountName: () => account ? account.name : '',
  drive, walletText, onWallet: f => { walletCb = f; }, refresh: () => refreshAccount().catch(() => null), fetchProgress, leaderboard
};
initUI();
})();
