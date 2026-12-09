// LiveKit Cloud provider: same interface as zoom.js
import { Room, RoomEvent, Track, VideoPresets } from 'livekit-client';

export function createProvider(ui) {
  let room = null;
  const prevStats = new Map(); // per stats id: previous counters, for deltas

  const tileId = (participant, source) => `lk:${participant.identity}:${source}`;
  const isScreen = (pub) => pub.source === Track.Source.ScreenShare;

  function cameraTile(participant, isLocal) {
    const name = participant.name || 'Guest';
    // Same label style as zoom.js, so blind-test users can't tell the providers apart.
    return ui.ensureTile(tileId(participant, Track.Source.Camera), isLocal ? `${name} (you)` : name, isLocal);
  }

  async function collectStats(track, acc) {
    const report = await track.getRTCStatsReport().catch(() => undefined);
    if (!report) return;
    report.forEach((s) => {
      if (s.type === 'candidate-pair' && s.nominated && s.currentRoundTripTime != null) {
        acc.rtt.push(s.currentRoundTripTime * 1000);
      }
      if (s.type === 'remote-inbound-rtp' && s.roundTripTime != null) {
        acc.rtt.push(s.roundTripTime * 1000);
      }
      if (s.type !== 'inbound-rtp') return;
      const prev = prevStats.get(s.id) || { lost: 0, received: 0, freezes: 0 };
      const lost = (s.packetsLost || 0) - prev.lost;
      const received = (s.packetsReceived || 0) - prev.received;
      const total = lost + received;
      prevStats.set(s.id, { lost: s.packetsLost || 0, received: s.packetsReceived || 0, freezes: s.freezeCount || 0 });
      const lossPct = total > 0 ? (Math.max(lost, 0) / total) * 100 : 0;
      if (s.jitter != null) acc.jitter.push(s.jitter * 1000);
      if (s.kind === 'video') {
        acc.videoLoss.push(lossPct);
        if (s.framesPerSecond != null) acc.fps.push(s.framesPerSecond);
        if (s.frameWidth) acc.width.push(s.frameWidth);
        if (s.frameHeight) acc.height.push(s.frameHeight);
        acc.freezes += Math.max((s.freezeCount || 0) - prev.freezes, 0);
      } else if (s.kind === 'audio') {
        acc.audioLoss.push(lossPct);
      }
    });
  }

  return {
    name: 'LiveKit',
    supportsShare: true,

    async join({ url, token }) {
      room = new Room({
        adaptiveStream: true, // send each viewer only the resolution their tile needs
        dynacast: true, // stop sending layers nobody watches
        publishDefaults: { simulcast: true, red: true, dtx: true, videoCodec: 'vp8' },
        videoCaptureDefaults: { resolution: VideoPresets.h720.resolution },
      });

      room
        .on(RoomEvent.ParticipantConnected, (p) => {
          cameraTile(p, false);
          ui.updateCount(room.numParticipants);
        })
        .on(RoomEvent.ParticipantDisconnected, (p) => {
          ui.removeTilesWithPrefix(`lk:${p.identity}:`);
          ui.updateCount(room.numParticipants);
        })
        .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
          if (track.kind === Track.Kind.Video) {
            const tile = isScreen(pub)
              ? ui.ensureTile(tileId(p, pub.source), `${p.name || 'Guest'} (screen)`, false, true)
              : cameraTile(p, false);
            ui.setVideo(tile, track.attach());
            ui.setMuted(tile, pub.isMuted);
          } else {
            ui.addAudio(track.attach());
          }
        })
        .on(RoomEvent.TrackUnsubscribed, (track, pub, p) => {
          track.detach().forEach((el) => el.remove());
          if (isScreen(pub)) ui.removeTile(tileId(p, pub.source));
        })
        .on(RoomEvent.TrackMuted, (pub, p) => {
          if (pub.kind === Track.Kind.Video && !isScreen(pub)) ui.setMuted(cameraTile(p, p.isLocal), true);
        })
        .on(RoomEvent.TrackUnmuted, (pub, p) => {
          if (pub.kind === Track.Kind.Video && !isScreen(pub)) ui.setMuted(cameraTile(p, p.isLocal), false);
        })
        .on(RoomEvent.LocalTrackPublished, (pub) => {
          if (pub.kind !== Track.Kind.Video || !pub.track) return;
          const local = room.localParticipant;
          const tile = isScreen(pub)
            ? ui.ensureTile(tileId(local, pub.source), 'Your screen', true, true)
            : cameraTile(local, true);
          ui.setVideo(tile, pub.track.attach());
        })
        .on(RoomEvent.LocalTrackUnpublished, (pub) => {
          if (isScreen(pub)) {
            ui.removeTile(tileId(room.localParticipant, pub.source));
            ui.onShareEnded();
          }
        })
        .on(RoomEvent.AudioPlaybackStatusChanged, () => {
          if (!room.canPlaybackAudio) ui.needAudioClick(() => room.startAudio());
        })
        .on(RoomEvent.Disconnected, () => ui.onDisconnected());

      await room.connect(url, token);
      cameraTile(room.localParticipant, true);
      room.remoteParticipants.forEach((p) => cameraTile(p, false));
      ui.updateCount(room.numParticipants);
      await room.startAudio().catch(() => {});
      await room.localParticipant.enableCameraAndMicrophone();
    },

    setMic: (on) => room.localParticipant.setMicrophoneEnabled(on),
    setCam: (on) => room.localParticipant.setCameraEnabled(on),
    setShare: (on) => room.localParticipant.setScreenShareEnabled(on),

    async getSample() {
      const acc = { rtt: [], jitter: [], videoLoss: [], audioLoss: [], fps: [], width: [], height: [], freezes: 0 };
      const tracks = [];
      room.remoteParticipants.forEach((p) =>
        p.trackPublications.forEach((pub) => pub.track && pub.isSubscribed && tracks.push(pub.track)),
      );
      const localCam = room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
      if (localCam) tracks.push(localCam); // gives round-trip time even when alone
      await Promise.all(tracks.map((t) => collectStats(t, acc)));
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
      return {
        rttMs: avg(acc.rtt),
        jitterMs: avg(acc.jitter),
        videoLossPct: avg(acc.videoLoss),
        audioLossPct: avg(acc.audioLoss),
        fps: avg(acc.fps),
        width: acc.width.length ? Math.round(avg(acc.width)) : null,
        height: acc.height.length ? Math.round(avg(acc.height)) : null,
        freezes: acc.freezes,
        quality: room.localParticipant.connectionQuality || null,
      };
    },

    async leave() {
      if (room) await room.disconnect();
    },
  };
}
