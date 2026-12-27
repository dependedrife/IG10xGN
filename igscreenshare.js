// ==UserScript==
// @name         IG WebRTC Max Suite (Remote SDP Opus 384k + H.264 L5.2 + 100dB Wheel UI)
// @namespace    https://instagram.com/
// @version      7.46.0-es6
// @description  ES6+ Instagram WebRTC userscript: remote-only SDP tuning, outbound sender sync, live inbound/outbound stats, and 0-100 dB (0 dB=1x, 100 dB=100000x) preamp wheel.
// @match        https://www.instagram.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const CFG = Object.freeze({
    enableSdpMunge: true,
    mungeLocalOffer: false,
    mungeLocalAnswer: false,
    mungeRemoteOffer: true,
    mungeRemoteAnswer: true,
    applyBandwidthLines: true,

    forceH264OnlyVideo: true,
    forceOpusOnlyAudio: true,
    keepVideoRtxAndFec: true,

    h264ProfileLevelId: '640034',
    h264PacketizationMode: '1',
    h264MaxMbps: 489_600,
    h264MaxFs: 8_160,
    h264MaxBrKbps: 240_000,
    h264MaxCpbKbps: 240_000,
    h264MaxDpbMbs: 163_200,

    videoWidth: 1920,
    videoHeight: 1080,
    videoFps: 60,
    videoContentHint: 'motion',
    scaleResolutionDownBy: 1,
    degradationPreference: 'maintain-framerate',
    senderPriority: 'high',
    senderNetworkPriority: 'high',
    videoMaxBitrateBps: 50_000_000,
    videoMaxBitrateKbps: 50_000,
    videoStartBitrateKbps: 25_000,
    videoMinBitrateKbps: 12_000,

    opusCodecName: 'opus',
    opusSampleRate: 48_000,
    opusChannels: 2,
    opusPtime: 20,
    opusMaxPtime: 20,
    opusStereo: '1',
    opusSpropStereo: '1',
    opusCbr: '1',
    opusUseDtx: '0',
    opusUseInbandFec: '0',
    audioMaxBitrateBps: 384_000,
    audioMaxBitrateKbps: 384,

    dbMin: 0,
    dbMax: 100,
    dbDefault: 0,
    storageKey: 'ig.webrtc.suite.db.v2',
  });

  const clampDb = (db) => {
    const n = Number(db);
    if (!Number.isFinite(n)) return CFG.dbDefault;
    return Math.min(CFG.dbMax, Math.max(CFG.dbMin, n));
  };

  // 0 dB = 1x unity gain; 100 dB = 100000x linear amplitude
  const dbToLinear = (db) => 10 ** (clampDb(db) / 20);

  class PreampBus {
    #ctx = null;
    #micGain = null;
    #preampGain = null;
    #analyser = null;
    #dest = null;
    #db = CFG.dbDefault;
    #muted = false;
    #wired = new WeakSet();
    #buf = null;

    constructor() {
      try {
        const saved = Number(localStorage.getItem(CFG.storageKey));
        if (Number.isFinite(saved)) this.#db = clampDb(saved);
      } catch {}
    }

    get db() { return this.#db; }
    get linear() { return dbToLinear(this.#db); }
    get outboundTrack() { return this.#dest?.stream?.getAudioTracks?.()?.[0] ?? null; }

    ensure() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      if (!this.#ctx || this.#ctx.state === 'closed') {
        const ctx = new AudioCtx({ sampleRate: CFG.opusSampleRate, latencyHint: 'interactive' });
        const micGain = ctx.createGain();
        const preampGain = ctx.createGain();
        const analyser = ctx.createAnalyser();
        const dest = ctx.createMediaStreamDestination();

        micGain.channelCount = CFG.opusChannels;
        micGain.channelCountMode = 'explicit';
        preampGain.channelCount = CFG.opusChannels;
        preampGain.channelCountMode = 'explicit';
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0;

        micGain.gain.value = this.#muted ? 0 : 1;
        preampGain.gain.value = this.linear;

        micGain.connect(preampGain);
        preampGain.connect(analyser);
        preampGain.connect(dest);

        this.#ctx = ctx;
        this.#micGain = micGain;
        this.#preampGain = preampGain;
        this.#analyser = analyser;
        this.#dest = dest;
      }
      if (this.#ctx.state === 'suspended') this.#ctx.resume().catch(() => {});
      return this.#ctx;
    }

    setDb(val) {
      this.#db = clampDb(val);
      try { localStorage.setItem(CFG.storageKey, String(this.#db)); } catch {}
      const ctx = this.ensure();
      if (ctx && this.#preampGain) {
        this.#preampGain.gain.setValueAtTime(this.linear, ctx.currentTime);
      }
      return this.#db;
    }

    setMuted(flag) {
      this.#muted = Boolean(flag);
      const ctx = this.ensure();
      if (ctx && this.#micGain) {
        this.#micGain.gain.setValueAtTime(this.#muted ? 0 : 1, ctx.currentTime);
      }
    }

    attachTrack(track) {
      if (!track || track.kind !== 'audio' || this.#wired.has(track)) return;
      const ctx = this.ensure();
      if (!ctx || !this.#micGain) return;
      try {
        ctx.createMediaStreamSource(new MediaStream([track])).connect(this.#micGain);
        this.#wired.add(track);
      } catch {}
    }

    readPeak() {
      if (!this.#analyser) return 0;
      const len = this.#analyser.fftSize;
      if (!this.#buf || this.#buf.length !== len) this.#buf = new Float32Array(len);
      this.#analyser.getFloatTimeDomainData(this.#buf);
      let peak = 0;
      for (let i = 0; i < len; i++) {
        const v = Math.abs(this.#buf[i]);
        if (v > peak) peak = v;
      }
      return peak;
    }
  }

  const bus = new PreampBus();
  const peers = new Set();
  const queues = new WeakMap();

  const enqueue = (pc, fn) => {
    const prev = queues.get(pc) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => {
      if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') return undefined;
      return fn();
    });
    queues.set(pc, next);
    return next;
  };

  const splitSdp = (sdp) => {
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const sections = [];
    let cur = { kind: 'session', lines: [] };
    for (const line of sdp.split(/\r?\n/)) {
      if (!line) continue;
      const m = line.match(/^m=(audio|video|application|\S+)\s+/i);
      if (m) {
        sections.push(cur);
        cur = { kind: m[1].toLowerCase(), lines: [line] };
      } else {
        cur.lines.push(line);
      }
    }
    sections.push(cur);
    return { eol, sections };
  };

  const collectPts = (lines, codec) => {
    const pts = new Set();
    const target = codec.toLowerCase();
    for (const l of lines) {
      const m = l.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
      if (m && m[2].toLowerCase() === target) pts.add(m[1]);
    }
    return pts;
  };

  const filterCodecs = (lines, allowed, keepRtx = true) => {
    if (!lines.length) return lines;
    const parts = lines[0].split(/\s+/);
    if (parts.length < 4) return lines;
    const allowedSet = new Set(allowed.map((c) => c.toLowerCase()));
    const kept = new Set();
    for (const l of lines) {
      const m = l.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
      if (m && allowedSet.has(m[2].toLowerCase())) kept.add(m[1]);
    }
    if (!kept.size) return lines;
    const finalPts = new Set(kept);
    if (keepRtx) {
      for (const l of lines) {
        const apt = l.match(/^a=fmtp:(\d+)\s+apt=(\d+)/i);
        if (apt && finalPts.has(apt[2])) finalPts.add(apt[1]);
        const fec = l.match(/^a=rtpmap:(\d+)\s+(red|ulpfec|flexfec-03)(?:\/|\s|$)/i);
        if (fec) finalPts.add(fec[1]);
      }
    }
    const nextPts = parts.slice(3).filter((pt) => finalPts.has(pt));
    if (!nextPts.length) return lines;
    const out = [[...parts.slice(0, 3), ...nextPts].join(' ')];
    for (let i = 1; i < lines.length; i++) {
      const m = lines[i].match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|\/|$)/i);
      if (!m || finalPts.has(m[1])) out.push(lines[i]);
    }
    return out;
  };

  const upsertFmtp = (lines, pts, entries) => {
    if (!pts.size) return lines;
    const seen = new Set();
    const out = lines.map((line) => {
      const m = line.match(/^(a=fmtp:(\d+)\s+)(.*)$/);
      if (!m || !pts.has(m[2])) return line;
      seen.add(m[2]);
      const map = new Map();
      for (const tok of m[3].split(';').map((t) => t.trim()).filter(Boolean)) {
        const idx = tok.indexOf('=');
        const k = (idx >= 0 ? tok.slice(0, idx) : tok).trim().toLowerCase();
        const v = idx >= 0 ? tok.slice(idx + 1).trim() : null;
        map.set(k, v);
      }
      for (const [k, v] of entries) map.set(k.toLowerCase(), String(v));
      const joined = [...map.entries()].map(([k, v]) => (v === null ? k : `${k}=${v}`)).join(';');
      return `${m[1]}${joined}`;
    });
    const fallback = entries.map(([k, v]) => `${k}=${v}`).join(';');
    for (const pt of pts) {
      if (!seen.has(pt)) out.push(`a=fmtp:${pt} ${fallback}`);
    }
    return out;
  };

  const setBandwidth = (lines, kbps, bps) => {
    const out = [];
    let sawAs = false;
    let sawTias = false;
    let idx = 1;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^c=/i.test(l)) idx = Math.max(idx, i + 1);
      if (/^b=AS:/i.test(l)) { out.push(`b=AS:${kbps}`); sawAs = true; }
      else if (/^b=TIAS:/i.test(l)) { out.push(`b=TIAS:${bps}`); sawTias = true; }
      else out.push(l);
    }
    const add = [];
    if (!sawAs) add.push(`b=AS:${kbps}`);
    if (!sawTias) add.push(`b=TIAS:${bps}`);
    if (add.length) out.splice(Math.min(idx, out.length), 0, ...add);
    return out;
  };

  const mungeRemoteSdp = (sdp) => {
    if (!CFG.enableSdpMunge || typeof sdp !== 'string') return sdp;
    const { eol, sections } = splitSdp(sdp);
    const lines = sections.flatMap((sec) => {
      let l = [...sec.lines];
      if (sec.kind === 'audio') {
        if (CFG.forceOpusOnlyAudio) l = filterCodecs(l, [CFG.opusCodecName], false);
        l = upsertFmtp(l, collectPts(l, CFG.opusCodecName), [
          ['maxaveragebitrate', CFG.audioMaxBitrateBps],
          ['maxplaybackrate', CFG.opusSampleRate],
          ['sprop-maxcapturerate', CFG.opusSampleRate],
          ['stereo', CFG.opusStereo],
          ['sprop-stereo', CFG.opusSpropStereo],
          ['cbr', CFG.opusCbr],
          ['usedtx', CFG.opusUseDtx],
          ['useinbandfec', CFG.opusUseInbandFec],
        ]);
        if (CFG.applyBandwidthLines) l = setBandwidth(l, CFG.audioMaxBitrateKbps, CFG.audioMaxBitrateBps);
      } else if (sec.kind === 'video') {
        if (CFG.forceH264OnlyVideo) l = filterCodecs(l, ['H264'], CFG.keepVideoRtxAndFec);
        const pts = collectPts(l, 'H264');
        if (pts.size) {
          l = upsertFmtp(l, pts, [
            ['level-asymmetry-allowed', '1'],
            ['packetization-mode', CFG.h264PacketizationMode],
            ['profile-level-id', CFG.h264ProfileLevelId],
            ['max-br', CFG.h264MaxBrKbps],
            ['max-cpb', CFG.h264MaxCpbKbps],
            ['max-dpb', CFG.h264MaxDpbMbs],
            ['max-mbps', CFG.h264MaxMbps],
            ['max-fs', CFG.h264MaxFs],
            ['x-google-start-bitrate', CFG.videoStartBitrateKbps],
            ['x-google-max-bitrate', CFG.videoMaxBitrateKbps],
            ['x-google-min-bitrate', CFG.videoMinBitrateKbps],
          ]);
        }
        if (CFG.applyBandwidthLines) l = setBandwidth(l, CFG.videoMaxBitrateKbps, CFG.videoMaxBitrateBps);
      }
      return l;
    });
    return `${lines.join(eol)}${eol}`;
  };

  const applySenderParams = async (sender) => {
    const track = sender?.track;
    if (!track || track.readyState === 'ended' || !sender.getParameters || !sender.setParameters) return;
    try {
      const params = sender.getParameters();
      if (!Array.isArray(params?.encodings) || !params.encodings.length) return;
      const next = { ...params };
      if (track.kind === 'video') {
        if ('contentHint' in track) track.contentHint = CFG.videoContentHint;
        next.degradationPreference = CFG.degradationPreference;
        next.encodings = params.encodings.map((enc) => ({
          ...enc,
          scaleResolutionDownBy: CFG.scaleResolutionDownBy,
          maxFramerate: CFG.videoFps,
          maxBitrate: CFG.videoMaxBitrateBps,
          priority: CFG.senderPriority,
          networkPriority: CFG.senderNetworkPriority,
        }));
      } else if (track.kind === 'audio') {
        next.encodings = params.encodings.map((enc) => ({
          ...enc,
          maxBitrate: CFG.audioMaxBitrateBps,
          priority: CFG.senderPriority,
          networkPriority: CFG.senderNetworkPriority,
        }));
      }
      await sender.setParameters(next);
    } catch {}
  };

  const pushAllSenders = () => {
    for (const pc of peers) {
      if (!pc || pc.connectionState === 'closed') continue;
      void enqueue(pc, async () => {
        for (const s of pc.getSenders?.() ?? []) await applySenderParams(s);
      });
    }
  };

  const patchMedia = () => {
    const md = navigator.mediaDevices;
    if (!md?.getUserMedia) return;
    const origGum = md.getUserMedia.bind(md);
    md.getUserMedia = async (constraints = {}) => {
      const next = { ...constraints };
      if (next.audio && typeof next.audio === 'object') {
        next.audio = {
          ...next.audio,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: CFG.opusChannels },
          sampleRate: { ideal: CFG.opusSampleRate },
        };
      }
      const stream = await origGum(next);
      const t = stream?.getAudioTracks?.()?.[0];
      if (t) bus.attachTrack(t);
      return stream;
    };
  };

  const attachPeer = (pc) => {
    if (!pc || peers.has(pc)) return;
    peers.add(pc);

    const origSetRemote = pc.setRemoteDescription?.bind(pc);
    const origAddTrack = pc.addTrack?.bind(pc);

    if (origSetRemote) {
      pc.setRemoteDescription = (desc) =>
        enqueue(pc, async () => {
          let target = desc;
          if (desc?.sdp && (CFG.mungeRemoteOffer || CFG.mungeRemoteAnswer)) {
            const nextSdp = mungeRemoteSdp(desc.sdp);
            target = typeof RTCSessionDescription === 'function'
              ? new RTCSessionDescription({ type: desc.type, sdp: nextSdp })
              : { type: desc.type, sdp: nextSdp };
          }
          const res = await origSetRemote(target);
          for (const s of pc.getSenders?.() ?? []) await applySenderParams(s);
          return res;
        });
    }

    if (origAddTrack) {
      pc.addTrack = (track, ...streams) => {
        let sendTrack = track;
        if (track?.kind === 'audio') {
          bus.attachTrack(track);
          const routed = bus.outboundTrack;
          if (routed && routed.readyState === 'live') sendTrack = routed;
        }
        const sender = origAddTrack(sendTrack, ...streams);
        void enqueue(pc, () => applySenderParams(sender));
        return sender;
      };
    }

    pc.addEventListener?.('connectionstatechange', () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') peers.delete(pc);
    });
  };

  const sampleStats = async () => {
    const codecs = new Map();
    let outAudioBps = 0, outVideoBps = 0, inAudioBps = 0, inVideoBps = 0, outFps = 0, inFps = 0;
    const prev = sampleStats._prev ?? (sampleStats._prev = new Map());
    const now = performance.now();

    for (const pc of peers) {
      if (!pc || pc.connectionState === 'closed' || !pc.getStats) continue;
      try {
        const report = await pc.getStats();
        for (const r of report.values()) {
          if (r.type === 'codec' && r.mimeType) codecs.set(r.id, r.mimeType.replace(/^audio\/|^video\//i, '').toUpperCase());
        }
        for (const r of report.values()) {
          if (r.type !== 'outbound-rtp' && r.type !== 'inbound-rtp') continue;
          const key = `${r.id}:${r.type}`;
          const bytes = r.type === 'outbound-rtp' ? r.bytesSent : r.bytesReceived;
          const last = prev.get(key);
          prev.set(key, { bytes, t: now });
          const rate = last && typeof bytes === 'number' && now > last.t
            ? ((bytes - last.bytes) * 8) / ((now - last.t) / 1000)
            : 0;
          if (r.type === 'outbound-rtp' && r.kind === 'audio') outAudioBps += rate;
          if (r.type === 'outbound-rtp' && r.kind === 'video') { outVideoBps += rate; outFps = Math.max(outFps, r.framesPerSecond || 0); }
          if (r.type === 'inbound-rtp' && r.kind === 'audio') inAudioBps += rate;
          if (r.type === 'inbound-rtp' && r.kind === 'video') { inVideoBps += rate; inFps = Math.max(inFps, r.framesPerSecond || 0); }
        }
      } catch {}
    }
    return {
      outAudioKbps: Math.round(outAudioBps / 1000),
      outVideoMbps: (outVideoBps / 1e6).toFixed(2),
      inAudioKbps: Math.round(inAudioBps / 1000),
      inVideoMbps: (inVideoBps / 1e6).toFixed(2),
      outFps: Math.round(outFps),
      inFps: Math.round(inFps),
      peerCount: peers.size,
      codecList: [...new Set(codecs.values())].slice(0, 4).join(', ') || 'none',
    };
  };

  const mountUi = () => {
    if (document.getElementById('ig-suite-ui')) return;
    const style = document.createElement('style');
    style.textContent = `
      #ig-suite-ui { position: fixed; right: 14px; bottom: 14px; z-index: 2147483647; width: 256px; background: #090d16; color: #e5ecff; border: 1px solid #283655; border-radius: 12px; padding: 10px 12px; font: 12px/1.35 system-ui, sans-serif; box-shadow: 0 12px 32px #000b; }
      #ig-suite-ui .row { display: flex; align-items: center; gap: 10px; }
      #ig-suite-ui .wheel { width: 54px; height: 54px; border-radius: 50%; border: 2px solid #7aa2ff; background: radial-gradient(circle at 30% 30%, #1d2942, #090d16); position: relative; cursor: ns-resize; flex-shrink: 0; }
      #ig-suite-ui .needle { position: absolute; left: 50%; top: 50%; width: 2px; height: 23px; background: #7aa2ff; transform-origin: 50% 0; }
      #ig-suite-ui input { width: 68px; background: #0d1424; color: #fff; border: 1px solid #283655; border-radius: 6px; padding: 3px 6px; }
      #ig-suite-ui .meter { margin-top: 7px; height: 5px; background: #111827; border-radius: 99px; overflow: hidden; }
      #ig-suite-ui .meter > i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #34d399, #fbbf24, #ef4444); }
      #ig-suite-ui .stats { margin-top: 7px; font-size: 11px; color: #9fb2d8; display: grid; grid-template-columns: 1fr 1fr; gap: 2px 6px; }
      #ig-suite-ui .btns { margin-top: 8px; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 5px; }
      #ig-suite-ui button { background: #142038; color: #dbe7ff; border: 1px solid #2c416b; border-radius: 6px; padding: 4px 6px; cursor: pointer; font-size: 11px; }
    `;
    (document.head || document.documentElement).appendChild(style);

    const el = document.createElement('div');
    el.id = 'ig-suite-ui';
    el.innerHTML = `
      <div class="row">
        <div class="wheel" id="ig-wheel" title="Scroll or drag (0 dB=1x, 100 dB=100000x)">
          <div class="needle" id="ig-needle"></div>
        </div>
        <div>
          <div>dB <input id="ig-db" type="number" min="0" max="100" step="1" value="0"></div>
          <div id="ig-mult">1.00e+0x</div>
        </div>
      </div>
      <div class="meter"><i id="ig-bar"></i></div>
      <div class="stats" id="ig-stats">
        <span>OUT A: 0k</span><span>IN A: 0k</span>
        <span>OUT V: 0.0M (0)</span><span>IN V: 0.0M (0)</span>
        <span style="grid-column:1/-1">PC: 0 · none</span>
      </div>
      <div class="btns">
        <button id="ig-unity" type="button">0dB 1x</button>
        <button id="ig-push" type="button">Push Max</button>
        <button id="ig-mute" type="button">Mute</button>
      </div>
    `;
    (document.body || document.documentElement).appendChild(el);

    const wheel = el.querySelector('#ig-wheel');
    const needle = el.querySelector('#ig-needle');
    const dbInput = el.querySelector('#ig-db');
    const multEl = el.querySelector('#ig-mult');
    const barEl = el.querySelector('#ig-bar');
    const statsEl = el.querySelector('#ig-stats');
    const muteBtn = el.querySelector('#ig-mute');

    let dragging = false, startY = 0, startDb = 0, muted = false;

    const sync = (val) => {
      const db = bus.setDb(val);
      dbInput.value = String(db);
      multEl.textContent = `${bus.linear.toExponential(2)}x`;
      const deg = -135 + (db / CFG.dbMax) * 270;
      needle.style.transform = `translate(-50%, 0) rotate(${deg.toFixed(1)}deg)`;
    };

    wheel.addEventListener('mousedown', (e) => { e.preventDefault(); dragging = true; startY = e.clientY; startDb = bus.db; });
    wheel.addEventListener('wheel', (e) => { e.preventDefault(); sync(bus.db + (e.deltaY < 0 ? 5 : -5)); }, { passive: false });
    window.addEventListener('mousemove', (e) => { if (dragging) sync(startDb + (startY - e.clientY) * 0.5); }, { passive: true });
    window.addEventListener('mouseup', () => { dragging = false; }, { passive: true });
    dbInput.addEventListener('change', () => sync(dbInput.value));
    el.querySelector('#ig-unity').addEventListener('click', () => sync(0));
    el.querySelector('#ig-push').addEventListener('click', pushAllSenders);
    muteBtn.addEventListener('click', () => {
      muted = !muted;
      bus.setMuted(muted);
      muteBtn.textContent = muted ? 'Unmute' : 'Mute';
    });

    sync(bus.db);

    const meterLoop = () => {
      const peak = bus.readPeak();
      const db = peak > 1e-6 ? 20 * Math.log10(peak) : -96;
      barEl.style.width = `${Math.min(100, Math.max(0, ((db + 48) / 48) * 100))}%`;
      requestAnimationFrame(meterLoop);
    };
    requestAnimationFrame(meterLoop);

    window.setInterval(async () => {
      const s = await sampleStats();
      statsEl.innerHTML = `
        <span>OUT A: ${s.outAudioKbps}k</span><span>IN A: ${s.inAudioKbps}k</span>
        <span>OUT V: ${s.outVideoMbps}M (${s.outFps})</span><span>IN V: ${s.inVideoMbps}M (${s.inFps})</span>
        <span style="grid-column:1/-1">PC: ${s.peerCount} · ${s.codecList}</span>
      `;
    }, 1500);
  };

  patchMedia();

  const NativePC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (NativePC) {
    const WrappedPC = new Proxy(NativePC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        attachPeer(pc);
        return pc;
      },
    });
    window.RTCPeerConnection = WrappedPC;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = WrappedPC;
  }

  if (document.body) mountUi();
  else window.addEventListener('DOMContentLoaded', mountUi, { once: true });
})();
