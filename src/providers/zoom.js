// Zoom Video SDK provider: same interface as livekit.js
import ZoomVideo, { VideoQuality } from '@zoom/videosdk';

const QUALITY_LABELS = ['lost', 'poor', 'poor', 'good', 'good', 'excellent']; // Zoom levels 0-5

export function createProvider(ui) {
  let client = null;
  let stream = null;
  let selfId = null;
  let videoOn = false;
  const latest = { video: null, audio: null, level: null };

  const tileId = (userId) => `zm:${userId}`;
  const nameOf = (userId) => client.getUser(userId)?.displayName || 'Guest';

  function ensure(userId) {
    return ui.ensureTile(tileId(userId), userId === selfId ? `${nameOf(userId)} (you)` : nameOf(userId), userId === selfId);
  }

  async function render(userId) {
    const tile = ensure(userId);
    const el = await stream.attachVideo(userId, VideoQuality.Video_720P);
    if (el instanceof HTMLElement) {
      ui.setVideo(tile, el);
      ui.setMuted(tile, false);
    }
  }

  async function unrender(userId) {
    const els = await stream.detachVideo(userId);
    [].concat(els || []).forEach((e) => e?.remove?.());
    const tile = ui.getTile(tileId(userId));
    if (tile) ui.setMuted(tile, true);
  }

  return {
    name: 'Zoom',
    supportsShare: false, // kept out of the pilot: the test compares call quality

    async join({ topic, signature }, userName) {
      client = ZoomVideo.createClient();
      await client.init('en-US', 'Global', { patchJsMedia: true, leaveOnPageUnload: true });

      client.on('user-added', (users) => {
        users.forEach((u) => ensure(u.userId));
        ui.updateCount(client.getAllUser().length);
      });
      client.on('user-removed', (users) => {
        users.forEach((u) => ui.removeTile(tileId(u.userId)));
        ui.updateCount(client.getAllUser().length);
      });
      client.on('peer-video-state-change', ({ action, userId }) => {
        if (action === 'Start') render(userId);
        else unrender(userId);
      });
      client.on('video-statistic-data-change', ({ data }) => {
        if (!data.encoding) latest.video = data; // received video
      });
      client.on('audio-statistic-data-change', ({ data }) => {
        if (!data.encoding) latest.audio = data; // received audio
      });
      client.on('network-quality-change', ({ userId, type, level }) => {
        if (userId === selfId && type === 'downlink') latest.level = level;
      });
      client.on('connection-change', ({ state }) => {
        if (state === 'Closed') ui.onDisconnected();
      });

      await client.join(topic, signature, userName);
      stream = client.getMediaStream();
      selfId = client.getCurrentUserInfo().userId;

      client.getAllUser().forEach((u) => {
        ensure(u.userId);
        if (u.userId !== selfId && u.bVideoOn) render(u.userId);
      });
      ui.updateCount(client.getAllUser().length);

      await stream.startAudio().catch((e) => console.warn('Zoom audio:', e));
      await stream.startVideo();
      videoOn = true;
      await render(selfId);

      await stream.subscribeVideoStatisticData().catch(() => {});
      await stream.subscribeAudioStatisticData().catch(() => {});
    },

    async setMic(on) {
      if (on) await stream.unmuteAudio();
      else await stream.muteAudio();
    },

    async setCam(on) {
      if (on && !videoOn) {
        await stream.startVideo();
        videoOn = true;
        await render(selfId);
      } else if (!on && videoOn) {
        await stream.stopVideo();
        videoOn = false;
        await unrender(selfId);
      }
    },

    setShare: async () => {},

    async getSample() {
      const v = latest.video;
      const a = latest.audio;
      return {
        rttMs: v?.rtt ?? a?.rtt ?? null,
        jitterMs: v?.jitter ?? a?.jitter ?? null,
        videoLossPct: v?.avg_loss ?? null, // as reported by Zoom
        audioLossPct: a?.avg_loss ?? null,
        fps: v?.fps ?? null,
        width: v?.width ?? null,
        height: v?.height ?? null,
        freezes: null, // Zoom does not report freezes
        quality: latest.level == null ? null : QUALITY_LABELS[latest.level] || null,
      };
    },

    async leave() {
      try {
        if (client) await client.leave();
      } finally {
        await ZoomVideo.destroyClient().catch(() => {});
      }
    },
  };
}
