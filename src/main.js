// MeetSpace pilot: lobby -> call -> rating
const $ = (sel) => document.querySelector(sel);
const SAMPLE_EVERY_MS = 5000;
const FLUSH_EVERY_MS = 30000;

const state = {
  provider: null,
  session: null,
  joinedAt: 0,
  samples: [],
  timers: [],
  mic: true,
  cam: true,
  share: false,
  ended: false,
};

// ---------- small helpers ----------
async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok && res.status !== 204) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

function beacon(path, body) {
  const blob = new Blob([JSON.stringify(body)], { type: 'application/json' });
  if (!navigator.sendBeacon?.(path, blob)) api(path, body).catch(() => {});
}

function show(screen) {
  ['#lobby', '#call', '#rating', '#thanks'].forEach((s) => ($(s).hidden = s !== screen));
}

function setError(msg) {
  $('#lobby-error').textContent = msg || '';
}

const fmt = (v, digits = 0, unit = '') => (v == null || Number.isNaN(v) ? '–' : `${Number(v).toFixed(digits)}${unit}`);

// ---------- video grid (shared by both providers) ----------
const grid = () => $('#grid');

const ui = {
  ensureTile(id, label, isLocal = false, isScreen = false) {
    let tile = grid().querySelector(`[data-tile="${CSS.escape(id)}"]`);
    if (tile) return tile;
    tile = document.createElement('div');
    tile.className = `tile${isLocal ? ' local' : ''}${isScreen ? ' screen' : ''} muted`;
    tile.dataset.tile = id;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = label;
    tile.appendChild(name);
    grid().appendChild(tile);
    layout();
    return tile;
  },
  getTile: (id) => grid().querySelector(`[data-tile="${CSS.escape(id)}"]`),
  setVideo(tile, el) {
    tile.querySelectorAll('video, video-player').forEach((old) => old !== el && old.remove());
    if (el.parentElement !== tile) tile.prepend(el);
  },
  setMuted: (tile, muted) => tile.classList.toggle('muted', Boolean(muted)),
  removeTile(id) {
    ui.getTile(id)?.remove();
    layout();
  },
  removeTilesWithPrefix(prefix) {
    grid().querySelectorAll('[data-tile]').forEach((t) => t.dataset.tile.startsWith(prefix) && t.remove());
    layout();
  },
  addAudio: (el) => $('#audio-sink').appendChild(el),
  updateCount: (n) => ($('#count').textContent = `${n} in call`),
  needAudioClick(start) {
    const btn = $('#enable-audio');
    btn.hidden = false;
    btn.onclick = async () => {
      await start();
      btn.hidden = true;
    };
  },
  onShareEnded() {
    state.share = false;
    $('#btn-share').classList.remove('on');
  },
  onDisconnected() {
    if (!state.ended) endCall('disconnected');
  },
};

function layout() {
  const n = grid().querySelectorAll('.tile').length || 1;
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  grid().style.setProperty('--cols', cols);
}

// ---------- stats ----------
async function takeSample() {
  if (!state.provider) return;
  try {
    const s = await state.provider.getSample();
    s.ts = Date.now();
    state.samples.push(s);
    $('#stat-rtt').textContent = fmt(s.rttMs, 0, ' ms');
    $('#stat-loss').textContent = fmt(s.videoLossPct, 1, '%');
    $('#stat-aloss').textContent = fmt(s.audioLossPct, 1, '%');
    $('#stat-fps').textContent = fmt(s.fps, 0);
    $('#stat-res').textContent = s.height ? `${s.height}p` : '–';
    $('#stat-quality').textContent = s.quality || '–';
  } catch (e) {
    console.warn('stats', e);
  }
}

function flushSamples(useBeacon = false) {
  if (!state.session || !state.samples.length) return;
  const samples = state.samples.splice(0, state.samples.length);
  const path = `/api/sessions/${state.session.sessionId}/metrics`;
  if (useBeacon) beacon(path, { samples });
  else api(path, { samples }).catch(() => state.samples.unshift(...samples));
}

// ---------- join ----------
async function join(event) {
  event.preventDefault();
  setError('');
  const name = $('#name').value.trim();
  const room = $('#room').value.trim().toLowerCase();
  const provider = document.querySelector('input[name="provider"]:checked')?.value;
  localStorage.setItem('pilot-name', name);

  const btn = $('#join-btn');
  btn.disabled = true;
  btn.textContent = 'Joining…';
  const t0 = performance.now();

  try {
    const session = await api('/api/join', {
      name,
      room,
      provider,
      networkType: navigator.connection?.effectiveType || null,
    });
    state.session = session;

    const mod = session.provider === 'livekit' ? await import('./providers/livekit.js') : await import('./providers/zoom.js');
    state.provider = mod.createProvider(ui);

    $('#room-label').textContent = `Room ${session.room}`;
    $('#provider-label').textContent = session.blind ? 'Blind test' : state.provider.name;
    // In blind rooms, hide provider-only features so the UI doesn't give the provider away.
    $('#btn-share').hidden = session.blind || !state.provider.supportsShare;
    history.replaceState(null, '', `?room=${encodeURIComponent(session.room)}`);
    show('#call');

    await state.provider.join(session[session.provider], name);
    state.joinedAt = Date.now();
    api(`/api/sessions/${session.sessionId}/joined`, { joinMs: Math.round(performance.now() - t0) }).catch(() => {});

    state.timers.push(setInterval(takeSample, SAMPLE_EVERY_MS), setInterval(() => flushSamples(), FLUSH_EVERY_MS));
  } catch (e) {
    console.error(e);
    await state.provider?.leave().catch(() => {});
    state.provider = null;
    show('#lobby');
    setError(friendlyError(e));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Join test call';
  }
}

function friendlyError(e) {
  const msg = String(e?.message || e?.reason || e || '');
  if (/permission|notallowed/i.test(msg)) return 'Camera or microphone access was blocked. Allow it in your browser and try again.';
  if (/signal connection|websocket|failed to fetch|network/i.test(msg)) {
    return 'Could not connect to the video service. Check your internet connection; if it keeps happening, the server keys or URL may be wrong.';
  }
  return msg || 'Could not join the call. Please try again.';
}

// ---------- leave / end ----------
async function endCall(reason = 'left') {
  if (state.ended) return;
  state.ended = true;
  state.timers.forEach(clearInterval);
  state.timers = [];
  await takeSample();
  flushSamples();
  const durationS = state.joinedAt ? Math.round((Date.now() - state.joinedAt) / 1000) : 0;
  if (state.session) api(`/api/sessions/${state.session.sessionId}/end`, { durationS }).catch(() => {});
  await state.provider?.leave().catch(() => {});
  grid().innerHTML = '';
  $('#audio-sink').innerHTML = '';
  $('#rating-note').textContent = reason === 'disconnected' ? 'The call was disconnected. Please still rate what you experienced.' : '';
  show('#rating');
}

window.addEventListener('pagehide', () => {
  if (!state.session || state.ended) return;
  flushSamples(true);
  const durationS = state.joinedAt ? Math.round((Date.now() - state.joinedAt) / 1000) : 0;
  beacon(`/api/sessions/${state.session.sessionId}/end`, { durationS });
});

// ---------- controls ----------
function wireControls() {
  $('#btn-mic').onclick = async () => {
    state.mic = !state.mic;
    await state.provider.setMic(state.mic).catch(console.warn);
    $('#btn-mic').classList.toggle('off', !state.mic);
    $('#btn-mic').textContent = state.mic ? 'Mute' : 'Unmute';
  };
  $('#btn-cam').onclick = async () => {
    state.cam = !state.cam;
    await state.provider.setCam(state.cam).catch(console.warn);
    $('#btn-cam').classList.toggle('off', !state.cam);
    $('#btn-cam').textContent = state.cam ? 'Stop video' : 'Start video';
  };
  $('#btn-share').onclick = async () => {
    state.share = !state.share;
    try {
      await state.provider.setShare(state.share);
      $('#btn-share').classList.toggle('on', state.share);
    } catch (e) {
      state.share = false;
      console.warn(e);
    }
  };
  $('#btn-stats').onclick = () => ($('#stats').hidden = !$('#stats').hidden);
  $('#btn-copy').onclick = async () => {
    const link = `${location.origin}/?room=${encodeURIComponent(state.session.room)}`;
    await navigator.clipboard?.writeText(link).catch(() => {});
    $('#btn-copy').textContent = 'Link copied';
    setTimeout(() => ($('#btn-copy').textContent = 'Copy invite link'), 2000);
  };
  $('#btn-leave').onclick = () => endCall('left');
}

// ---------- rating ----------
function wireRating() {
  document.querySelectorAll('.stars').forEach((group) => {
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = '★';
      b.setAttribute('aria-label', `${i} of 5`);
      b.onclick = () => {
        group.dataset.value = i;
        group.querySelectorAll('button').forEach((x, idx) => x.classList.toggle('lit', idx < i));
      };
      group.appendChild(b);
    }
  });

  $('#rating-form').onsubmit = async (e) => {
    e.preventDefault();
    const val = (k) => Number(document.querySelector(`.stars[data-key="${k}"]`).dataset.value || 0);
    const body = { audio: val('audio'), video: val('video'), overall: val('overall'), comment: $('#comment').value };
    if (!body.audio || !body.video || !body.overall) {
      $('#rating-error').textContent = 'Please give a score for audio, video and overall.';
      return;
    }
    try {
      await api(`/api/sessions/${state.session.sessionId}/rating`, body);
      $('#reveal').textContent = state.session.blind
        ? `Thanks! This call used ${state.provider?.name || state.session.provider}.`
        : 'Thanks for helping us test.';
      show('#thanks');
    } catch (err) {
      $('#rating-error').textContent = err.message;
    }
  };
}

// ---------- start ----------
async function init() {
  const params = new URLSearchParams(location.search);
  $('#room').value = params.get('room') || `test-${Math.random().toString(36).slice(2, 7)}`;
  $('#name').value = localStorage.getItem('pilot-name') || '';

  try {
    const { providers } = await (await fetch('/api/config')).json();
    document.querySelectorAll('input[name="provider"]').forEach((input) => {
      const ok = input.value === 'blind' ? providers.livekit && providers.zoom : providers[input.value];
      input.disabled = !ok;
      input.closest('label').classList.toggle('disabled', !ok);
    });
    const first = document.querySelector('input[name="provider"]:not(:disabled)');
    if (first && document.querySelector('input[name="provider"]:checked')?.disabled) first.checked = true;
    if (!first) setError('No video provider is configured on the server yet. See README: LiveKit and Zoom keys.');
  } catch {
    setError('Cannot reach the server.');
  }

  $('#join-form').onsubmit = join;
  $('#again').onclick = () => location.reload();
  wireControls();
  wireRating();
  show('#lobby');
}

init();
