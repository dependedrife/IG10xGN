// ==UserScript==
// @name         WebRTC Opus & H.264 Outbound Gain Injector + Remote SDP HUD
// @namespace    https://tampermonkey.local/webrtc-outbound-injector
// @version      4.0.0
// @description  Injects live GainNode (100=100000x) onto existing outbound mic via replaceTrack, remote-only SDP tuning, max Opus/H.264 setParameters hints, Reset
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const CONFIG = Object.freeze({
    POLL_MS: 500,
    DEFAULT_GAIN: 1.0,
    DEFAULT_WHEEL: 1.0,
    MAX_GAIN: 100000,
    OPUS_MAX_BPS: 510000,
    H264_MAX_BPS: 12000000,
    H264_HIGH: '640034',
    H264_BASE: '42e034',
    H264_MAIN: '4d002a',
    STORAGE_KEY: '__TM_WEBRTC_V4__',
    SPARK_LEN: 60,
    LOG_LIMIT: 250
  });

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const nowTs = () => new Date().toISOString().split('T')[1].replace('Z', '');

  class Logger {
    constructor(limit = CONFIG.LOG_LIMIT) {
      this.limit = limit;
      this.entries = [];
      this.subs = new Set();
    }
    push(tag, msg) {
      const e = { ts: nowTs(), tag, msg };
      this.entries.push(e);
      if (this.entries.length > this.limit) this.entries.shift();
      this.subs.forEach((fn) => { try { fn(e); } catch (_) {} });
    }
    clear() {
      this.entries.length = 0;
      this.subs.forEach((fn) => { try { fn(null); } catch (_) {} });
    }
    subscribe(fn) {
      this.subs.add(fn);
      return () => this.subs.delete(fn);
    }
  }

  class Store {
    constructor(logger) {
      this.logger = logger;
      this.subs = new Set();
      this.state = {
        wheel: CONFIG.DEFAULT_WHEEL,
        gain: CONFIG.DEFAULT_GAIN,
        injectOutboundGain: true,
        autoResetOnClose: true,
        remoteOnlySdp: true,
        sdpTuning: true,
        senderHints: true,
        maintainFps: true,
        opusCbr: true,
        disableFec: true,
        disableDtx: true,
        stereo48k: true,
        opusKbps: 510,
        h264Mbps: 12,
        h264Profile: CONFIG.H264_HIGH,
        collapsed: false,
        posX: null,
        posY: null
      };
      this.load();
    }
    load() {
      try {
        const raw = localStorage.getItem(CONFIG.STORAGE_KEY);
        if (raw) this.state = { ...this.state, ...JSON.parse(raw) };
      } catch (_) {}
    }
    save() {
      try { localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(this.state)); } catch (_) {}
    }
    get() { return this.state; }
    patch(partial, persist = true) {
      this.state = { ...this.state, ...partial };
      if (persist) this.save();
      this.subs.forEach((fn) => { try { fn(this.state); } catch (_) {} });
    }
    subscribe(fn) {
      this.subs.add(fn);
      return () => this.subs.delete(fn);
    }
    wheelToGain(w) {
      const x = clamp(Number(w) || 0, 0, 100);
      if (x === 0) return 0;
      if (x === 100) return CONFIG.MAX_GAIN;
      return Math.pow(10, Math.log10(CONFIG.MAX_GAIN) * (x / 100));
    }
    resetGain(reason = 'manual') {
      this.patch({ wheel: CONFIG.DEFAULT_WHEEL, gain: CONFIG.DEFAULT_GAIN });
      this.logger.push('GAIN', `Reset to 1.00x (${reason})`);
    }
  }

  class OutboundAudioInjector {
    constructor(store, logger) {
      this.store = store;
      this.logger = logger;
      this.ctx = null;
      this.gainNode = null;
      this.dest = null;
      this.analyser = null;
      this.buf = null;
      this.sourceMap = new WeakMap(); // origTrackId -> MediaStreamAudioSourceNode
      this.senderOrigTrack = new WeakMap(); // sender -> original MediaStreamTrack
      this.injectedSenders = new WeakSet();
      this.activeOutTrack = null;

      this.store.subscribe((s) => this.syncGain(s.gain));
    }

    ensureGraph() {
      if (this.ctx) return this.ctx;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;

      const ctx = new AC({ sampleRate: 48000, latencyHint: 'interactive' });
      const gainNode = ctx.createGain();
      gainNode.gain.value = clamp(Number(this.store.get().gain) || 0, 0, CONFIG.MAX_GAIN);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      this.buf = new Float32Array(analyser.fftSize);

      const dest = ctx.createMediaStreamDestination();
      // Raw zero-DSP chain: source -> GainNode -> AnalyserNode -> MediaStreamDestination
      gainNode.connect(analyser);
      gainNode.connect(dest);

      this.ctx = ctx;
      this.gainNode = gainNode;
      this.analyser = analyser;
      this.dest = dest;
      this.activeOutTrack = dest.stream.getAudioTracks()[0] || null;
      return ctx;
    }

    syncGain(gain) {
      if (!this.gainNode || !this.ctx) return;
      const val = clamp(Number(gain) || 0, 0, CONFIG.MAX_GAIN);
      try {
        this.gainNode.gain.setValueAtTime(val, this.ctx.currentTime);
      } catch (_) {
        this.gainNode.gain.value = val;
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    }

    connectSourceOnce(track) {
      const ctx = this.ensureGraph();
      if (!ctx || !track || track.kind !== 'audio') return;
      if (this.sourceMap.has(track)) return;
      try {
        const src = ctx.createMediaStreamSource(new MediaStream([track]));
        src.connect(this.gainNode);
        this.sourceMap.set(track, src);
        this.logger.push('AUDIO', `Tapped mic track: ${track.label || track.id}`);
      } catch (err) {
        this.logger.push('WARN', `Tap failed: ${err.message}`);
      }
    }

    async attachToSender(sender) {
      const st = this.store.get();
      const track = sender?.track;
      if (!track || track.kind !== 'audio') return;

      // Remember original track so we never re-tap our own injected destination track
      const isOwnTrack = this.dest && this.dest.stream.getAudioTracks().some((t) => t.id === track.id);
      if (!isOwnTrack && !this.senderOrigTrack.has(sender)) {
        this.senderOrigTrack.set(sender, track);
      }

      const origTrack = this.senderOrigTrack.get(sender) || track;
      this.connectSourceOnce(origTrack);
      this.syncGain(st.gain);

      if (!st.injectOutboundGain) {
        if (this.injectedSenders.has(sender) && origTrack.readyState === 'live') {
          try {
            await sender.replaceTrack(origTrack);
            this.injectedSenders.delete(sender);
            this.logger.push('AUDIO', 'Restored original mic track on sender');
          } catch (_) {}
        }
        return;
      }

      const outTrack = this.activeOutTrack;
      if (!outTrack || track.id === outTrack.id || typeof sender.replaceTrack !== 'function') return;

      try {
        await sender.replaceTrack(outTrack);
        this.injectedSenders.add(sender);
        this.logger.push('AUDIO', `Injected GainNode track (${st.gain.toFixed(2)}x) via replaceTrack`);
      } catch (err) {
        this.logger.push('WARN', `replaceTrack skipped: ${err.message}`);
      }
    }

    sample() {
      if (!this.analyser || !this.buf) return { rmsDb: -120, clipping: false };
      this.analyser.getFloatTimeDomainData(this.buf);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < this.buf.length; i++) {
        const v = Math.abs(this.buf[i]);
        if (v > peak) peak = v;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.buf.length);
      return {
        rmsDb: rms > 1e-7 ? 20 * Math.log10(rms) : -120,
        clipping: peak >= 0.999
      };
    }
  }

  class RemoteSdpTuner {
    constructor(store, logger) {
      this.store = store;
      this.logger = logger;
      this.catalog = { opus: [], h264: [] };
    }
    parseFmtp(str) {
      const m = new Map();
      if (!str) return m;
      for (const p of str.split(';')) {
        const t = p.trim();
        if (!t) continue;
        const i = t.indexOf('=');
        if (i === -1) m.set(t, '');
        else m.set(t.slice(0, i).trim(), t.slice(i + 1).trim());
      }
      return m;
    }
    serializeFmtp(m) {
      return [...m.entries()].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
    }
    tuneRemote(sdp) {
      if (!sdp) return sdp;
      const lines = sdp.split(/\r?\n/);
      const opus = [];
      const h264 = [];
      const fmtpByPt = new Map();

      for (const l of lines) {
        const m = l.match(/^a=fmtp:(\d+)\s+(.+)$/i);
        if (m) fmtpByPt.set(m[1], m[2].trim());
      }
      for (const l of lines) {
        const m = l.match(/^a=rtpmap:(\d+)\s+([^/\s]+)\/(\d+)(?:\/(\d+))?/i);
        if (!m) continue;
        const [, pt, codec, clock, ch] = m;
        const low = codec.toLowerCase();
        const entry = { pt, clock: Number(clock), channels: ch ? Number(ch) : 1, fmtp: fmtpByPt.get(pt) || '' };
        if (low === 'opus') opus.push(entry);
        if (low === 'h264') h264.push(entry);
      }
      this.catalog = { opus, h264 };

      const st = this.store.get();
      if (!st.sdpTuning || !st.remoteOnlySdp) return sdp;
      const opusPts = new Set(opus.map((x) => x.pt));
      const h264Pts = new Set(h264.map((x) => x.pt));
      if (!opusPts.size && !h264Pts.size) return sdp;

      const bps = clamp(Math.round((Number(st.opusKbps) || 510) * 1000), 6000, CONFIG.OPUS_MAX_BPS);
      const out = sdp.split(/\r\n/).map((line) => {
        const rm = line.match(/^a=rtpmap:(\d+)\s+opus\/(\d+)(?:\/(\d+))?/i);
        if (rm && st.stereo48k) return `a=rtpmap:${rm[1]} opus/48000/2`;
        const fm = line.match(/^a=fmtp:(\d+)\s+(.+)$/i);
        if (!fm) return line;
        const [, pt, raw] = fm;
        if (opusPts.has(pt)) {
          const p = this.parseFmtp(raw);
          p.set('maxplaybackrate', '48000');
          p.set('maxaveragebitrate', String(bps));
          p.set('cbr', st.opusCbr ? '1' : '0');
          p.set('useinbandfec', st.disableFec ? '0' : '1');
          p.set('usedtx', st.disableDtx ? '0' : '1');
          if (st.stereo48k) { p.set('stereo', '1'); p.set('sprop-stereo', '1'); }
          return `a=fmtp:${pt} ${this.serializeFmtp(p)}`;
        }
        if (h264Pts.has(pt)) {
          const p = this.parseFmtp(raw);
          if ((p.get('profile-level-id') || '').toLowerCase() !== CONFIG.H264_HIGH) {
            p.set('profile-level-id', (st.h264Profile || CONFIG.H264_HIGH).toLowerCase());
          }
          p.set('packetization-mode', '1');
          p.set('level-asymmetry-allowed', '1');
          return `a=fmtp:${pt} ${this.serializeFmtp(p)}`;
        }
        return line;
      });
      this.logger.push('SDP', `Remote-only tuned Opus=[${[...opusPts]}] H264=[${[...h264Pts]}]`);
      return out.join('\r\n');
    }
  }

  class SenderHintEngine {
    constructor(store, logger) {
      this.store = store;
      this.logger = logger;
      this.lastSummary = 'idle';
    }
    async applyAll(pc, reason = 'sync') {
      const st = this.store.get();
      if (!st.senderHints || !pc?.getSenders) return;
      for (const sender of pc.getSenders()) {
        const track = sender.track;
        if (!track || !sender.getParameters || !sender.setParameters) continue;
        try {
          const params = sender.getParameters();
          if (!Array.isArray(params.encodings) || !params.encodings.length) params.encodings = [{}];
          if (track.kind === 'audio') {
            const bps = clamp(Math.round((Number(st.opusKbps) || 510) * 1000), 6000, CONFIG.OPUS_MAX_BPS);
            for (const enc of params.encodings) {
              enc.maxBitrate = bps;
              enc.priority = 'high';
              enc.networkPriority = 'high';
              if ('dtx' in enc) enc.dtx = st.disableDtx ? 'disabled' : 'enabled';
            }
          } else if (track.kind === 'video') {
            const bps = clamp(Math.round((Number(st.h264Mbps) || 12) * 1000000), 250000, CONFIG.H264_MAX_BPS);
            for (const enc of params.encodings) {
              enc.maxBitrate = bps;
              enc.priority = 'high';
              enc.networkPriority = 'high';
            }
            if (st.maintainFps) params.degradationPreference = 'maintain-framerate';
          }
          await sender.setParameters(params);
          this.lastSummary = `${reason}: ${track.kind} ${Math.round(params.encodings[0].maxBitrate / 1000)}kbps`;
        } catch (err) {
          this.logger.push('WARN', `setParameters ${track.kind}: ${err.message}`);
        }
      }
    }
  }

  class Controller {
    constructor(store, sdp, hints, injector, logger) {
      this.store = store;
      this.sdp = sdp;
      this.hints = hints;
      this.injector = injector;
      this.logger = logger;
      this.peers = new Set();
      this.prev = new Map();
      this.history = { opus: new Array(CONFIG.SPARK_LEN).fill(0), h264: new Array(CONFIG.SPARK_LEN).fill(0) };
      this.hook();
    }

    hook() {
      const NativePC = window.RTCPeerConnection;
      if (!NativePC) return;
      const self = this;

      const WrappedPC = function (...args) {
        const pc = new NativePC(...args);
        self.peers.add(pc);

        const origRemote = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = async function (desc, ...rest) {
          if (desc?.sdp) {
            desc = new RTCSessionDescription({ type: desc.type, sdp: self.sdp.tuneRemote(desc.sdp) });
          }
          const res = await origRemote(desc, ...rest);
          await self.syncPeer(pc, 'remote');
          return res;
        };

        const origLocal = pc.setLocalDescription.bind(pc);
        pc.setLocalDescription = async function (desc, ...rest) {
          const res = await origLocal(desc, ...rest);
          await self.syncPeer(pc, 'local');
          return res;
        };

        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = function (track, ...streams) {
          const sender = origAddTrack(track, ...streams);
          if (track?.kind === 'audio') self.injector.attachToSender(sender);
          self.hints.applyAll(pc, 'addTrack');
          return sender;
        };

        pc.addEventListener('connectionstatechange', () => {
          self.logger.push('PC', `state=${pc.connectionState}`);
          if (pc.connectionState === 'connected') self.syncPeer(pc, 'connected');
          if (pc.connectionState === 'closed') {
            if (self.store.get().autoResetOnClose) self.store.resetGain('pc-closed');
            self.peers.delete(pc);
          }
        });

        return pc;
      };
      WrappedPC.prototype = NativePC.prototype;
      Object.setPrototypeOf(WrappedPC, NativePC);
      window.RTCPeerConnection = WrappedPC;
    }

    async syncPeer(pc, reason) {
      for (const s of pc.getSenders()) {
        if (s.track?.kind === 'audio') await this.injector.attachToSender(s);
      }
      await this.hints.applyAll(pc, reason);
    }

    kbps(stat) {
      const bytes = stat.bytesSent ?? stat.bytesReceived ?? 0;
      const ts = stat.timestamp;
      const p = this.prev.get(stat.id);
      this.prev.set(stat.id, { bytes, ts });
      if (!p || ts <= p.ts) return 0;
      return Math.max(0, Math.round(((bytes - p.bytes) * 8) / ((ts - p.ts) / 1000) / 1000));
    }

    async poll() {
      const rows = [];
      let opusSum = 0;
      let h264Sum = 0;
      for (const pc of this.peers) {
        if (pc.signalingState === 'closed') { this.peers.delete(pc); continue; }
        for (const s of pc.getSenders()) {
          if (s.track?.kind === 'audio') await this.injector.attachToSender(s);
        }
        let report;
        try { report = await pc.getStats(); } catch (_) { continue; }
        const codecs = new Map();
        const rtp = [];
        report.forEach((st) => {
          if (st.type === 'codec') codecs.set(st.id, st);
          if (st.type === 'outbound-rtp' || st.type === 'inbound-rtp') rtp.push(st);
        });
        for (const st of rtp) {
          const c = codecs.get(st.codecId);
          if (!c) continue;
          const mime = String(c.mimeType || '').toLowerCase();
          const isOpus = mime.includes('opus');
          const isH264 = mime.includes('h264');
          if (!isOpus && !isH264) continue;
          const rate = this.kbps(st);
          if (isOpus) opusSum += rate;
          if (isH264) h264Sum += rate;
          rows.push({
            dir: st.type === 'outbound-rtp' ? 'TX' : 'RX',
            codec: isOpus ? 'OPUS' : 'H.264',
            pt: c.payloadType,
            clock: c.clockRate,
            ch: c.channels || (isOpus ? 2 : 1),
            kbps: rate,
            res: st.frameWidth && st.frameHeight ? `${st.frameWidth}x${st.frameHeight}` : null,
            fps: st.framesPerSecond ?? null,
            lost: st.packetsLost ?? 0,
            fmtp: c.sdpFmtpLine || ''
          });
        }
      }
      this.history.opus.push(opusSum); this.history.opus.shift();
      this.history.h264.push(h264Sum); this.history.h264.shift();
      return { peerCount: this.peers.size, rows };
    }
  }

  class HUD {
    constructor(store, ctrl, injector, logger) {
      this.store = store;
      this.ctrl = ctrl;
      this.injector = injector;
      this.logger = logger;
      this.mount();
      this.bind();
      this.loop();
    }

    mount() {
      const host = document.createElement('div');
      Object.assign(host.style, {
        position: 'fixed', right: '14px', bottom: '14px', zIndex: '2147483647',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
      });
      const shadow = host.attachShadow({ mode: 'closed' });
      shadow.innerHTML = `
        <style>
          * { box-sizing: border-box; }
          .panel { width: 396px; max-height: 82vh; display: flex; flex-direction: column; background: rgba(10,14,23,.96); color: #e2e8f0; border: 1px solid #1e293b; border-radius: 10px; overflow: hidden; font-size: 11px; }
          .bar { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; background: #111827; border-bottom: 1px solid #1e293b; cursor: grab; user-select: none; }
          .title { font-weight: 700; color: #38bdf8; }
          .pill { background: #0284c7; color: #fff; padding: 2px 6px; border-radius: 999px; font-size: 10px; font-weight: 700; }
          .btn { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 5px; padding: 3px 8px; cursor: pointer; font-size: 10px; font-weight: 700; }
          .reset { background: #059669; border-color: #10b981; color: #ecfdf5; }
          .preamp { padding: 9px 12px; background: #0b1220; border-bottom: 1px solid #1e293b; }
          .row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
          .clip { padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 700; background: #1e293b; color: #94a3b8; }
          .clip.hot { background: #991b1b; color: #fecaca; }
          .wheel-row { display: flex; gap: 8px; align-items: center; }
          input[type="range"] { flex: 1; accent-color: #38bdf8; }
          .tabs { display: flex; background: #0f172a; border-bottom: 1px solid #1e293b; }
          .tab { flex: 1; background: none; border: none; color: #94a3b8; padding: 7px 4px; cursor: pointer; font-size: 10px; font-weight: 700; }
          .tab.active { color: #38bdf8; border-bottom: 2px solid #38bdf8; }
          .body { padding: 10px 12px; overflow-y: auto; flex: 1; }
          .pane { display: none; } .pane.active { display: block; }
          canvas { width: 100%; height: 58px; background: #050811; border: 1px solid #1e293b; border-radius: 6px; margin-bottom: 8px; }
          .card { background: #111827; border: 1px solid #1f2937; border-radius: 6px; padding: 7px 9px; margin-bottom: 6px; }
          .badge { padding: 1px 5px; border-radius: 4px; font-size: 9px; font-weight: 700; }
          .opus { background: #064e3b; color: #6ee7b7; }
          .h264 { background: #1e3a8a; color: #93c5fd; }
          .fmtp { color: #94a3b8; font-size: 9px; word-break: break-all; margin-top: 3px; }
          .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 8px; }
          .chk { display: flex; gap: 5px; align-items: center; font-size: 10px; }
          .field { display: flex; flex-direction: column; gap: 3px; margin-bottom: 7px; font-size: 10px; color: #94a3b8; }
          .field input, .field select { background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 4px; padding: 4px 6px; font-size: 10px; }
          .log { font-size: 9.5px; padding: 3px 0; border-bottom: 1px solid #0f172a; }
          .collapsed .preamp, .collapsed .tabs, .collapsed .body { display: none; }
          .muted { color: #64748b; text-align: center; padding: 10px 0; }
        </style>
        <div class="panel">
          <div class="bar">
            <span class="title">WEBRTC V4 · TX GAIN INJECT</span>
            <div style="display:flex;gap:6px;align-items:center;">
              <span class="pill" id="pc">0 PC</span>
              <button class="btn" id="col">_</button>
            </div>
          </div>
          <div class="preamp">
            <div class="row">
              <span>GAIN (100=100000x): <strong id="glbl">1.00x</strong></span>
              <span class="clip" id="clbl">CLEAN</span>
            </div>
            <div class="wheel-row">
              <input type="range" id="wheel" min="0" max="100" step="0.5" value="1" />
              <button class="btn reset" id="rst">RESET</button>
            </div>
          </div>
          <div class="tabs">
            <button class="tab active" data-t="stats">STATS</button>
            <button class="tab" data-t="payloads">PAYLOADS</button>
            <button class="tab" data-t="hints">HINTS</button>
            <button class="tab" data-t="logs">LOGS</button>
          </div>
          <div class="body">
            <div class="pane active" data-p="stats">
              <canvas id="spark" width="368" height="58"></canvas>
              <div class="card" id="hstat" style="color:#93c5fd;">Hints: idle</div>
              <div id="streams"></div>
            </div>
            <div class="pane" data-p="payloads"><div id="cat"></div></div>
            <div class="pane" data-p="hints">
              <div class="grid">
                <label class="chk"><input type="checkbox" id="c-inj" /> Inject TX gain</label>
                <label class="chk"><input type="checkbox" id="c-rem" /> Remote-only SDP</label>
                <label class="chk"><input type="checkbox" id="c-sdp" /> SDP tuning</label>
                <label class="chk"><input type="checkbox" id="c-tx" /> Sender hints</label>
                <label class="chk"><input type="checkbox" id="c-fps" /> Maintain FPS</label>
                <label class="chk"><input type="checkbox" id="c-cbr" /> Opus CBR ON</label>
                <label class="chk"><input type="checkbox" id="c-fec" /> Disable FEC</label>
                <label class="chk"><input type="checkbox" id="c-dtx" /> Disable DTX</label>
                <label class="chk"><input type="checkbox" id="c-st" /> 48kHz stereo</label>
              </div>
              <div class="field"><span>Opus max bitrate (kbps)</span><input type="number" id="okbps" min="6" max="510" /></div>
              <div class="field"><span>H.264 max bitrate (Mbps)</span><input type="number" id="hmbps" min="0.25" max="12" step="0.25" /></div>
              <div class="field"><span>H.264 profile-level-id</span>
                <select id="hprof">
                  <option value="640034">640034 (High L5.2)</option>
                  <option value="42e034">42e034 (Baseline L5.2)</option>
                  <option value="4d002a">4d002a (Main L4.2)</option>
                </select>
              </div>
            </div>
            <div class="pane" data-p="logs">
              <div style="display:flex;justify-content:flex-end;margin-bottom:6px;"><button class="btn" id="clr">Clear</button></div>
              <div id="logs"></div>
            </div>
          </div>
        </div>
      `;
      const attach = () => { const r = document.body || document.documentElement; if (r && !host.isConnected) r.appendChild(host); };
      if (document.body) attach(); else window.addEventListener('DOMContentLoaded', attach, { once: true });
      this.host = host; this.shadow = shadow; this.q = (s) => shadow.querySelector(s);
      this.syncUI();
    }

    syncUI() {
      const s = this.store.get();
      this.q('#wheel').value = String(s.wheel);
      this.q('#glbl').textContent = `${Number(s.gain).toFixed(2)}x`;
      this.q('#c-inj').checked = !!s.injectOutboundGain;
      this.q('#c-rem').checked = !!s.remoteOnlySdp;
      this.q('#c-sdp').checked = !!s.sdpTuning;
      this.q('#c-tx').checked = !!s.senderHints;
      this.q('#c-fps').checked = !!s.maintainFps;
      this.q('#c-cbr').checked = !!s.opusCbr;
      this.q('#c-fec').checked = !!s.disableFec;
      this.q('#c-dtx').checked = !!s.disableDtx;
      this.q('#c-st').checked = !!s.stereo48k;
      this.q('#okbps').value = String(s.opusKbps);
      this.q('#hmbps').value = String(s.h264Mbps);
      this.q('#hprof').value = s.h264Profile;
      this.q('.panel').classList.toggle('collapsed', !!s.collapsed);
      if (s.posX != null && s.posY != null) {
        this.host.style.left = `${s.posX}px`; this.host.style.top = `${s.posY}px`;
        this.host.style.right = 'auto'; this.host.style.bottom = 'auto';
      }
    }

    bind() {
      this.q('#wheel').addEventListener('input', (e) => {
        const w = Number(e.target.value);
        const g = this.store.wheelToGain(w);
        this.store.patch({ wheel: w, gain: g });
        this.q('#glbl').textContent = `${g.toFixed(2)}x`;
      });
      this.q('#rst').addEventListener('click', () => { this.store.resetGain('button'); this.syncUI(); });
      this.q('#col').addEventListener('click', () => {
        const next = !this.store.get().collapsed;
        this.store.patch({ collapsed: next });
        this.q('.panel').classList.toggle('collapsed', next);
      });
      this.shadow.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
        const t = b.dataset.t;
        this.shadow.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
        this.shadow.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.dataset.p === t));
      }));
      const chk = (sel, key) => this.q(sel).addEventListener('change', (e) => {
        this.store.patch({ [key]: e.target.checked });
        this.ctrl.peers.forEach((pc) => this.ctrl.syncPeer(pc, 'ui-toggle'));
      });
      chk('#c-inj', 'injectOutboundGain'); chk('#c-rem', 'remoteOnlySdp'); chk('#c-sdp', 'sdpTuning');
      chk('#c-tx', 'senderHints'); chk('#c-fps', 'maintainFps'); chk('#c-cbr', 'opusCbr');
      chk('#c-fec', 'disableFec'); chk('#c-dtx', 'disableDtx'); chk('#c-st', 'stereo48k');

      this.q('#okbps').addEventListener('change', (e) => {
        this.store.patch({ opusKbps: clamp(Number(e.target.value) || 510, 6, 510) });
        this.ctrl.peers.forEach((pc) => this.ctrl.hints.applyAll(pc, 'opus-kbps'));
      });
      this.q('#hmbps').addEventListener('change', (e) => {
        this.store.patch({ h264Mbps: clamp(Number(e.target.value) || 12, 0.25, 12) });
        this.ctrl.peers.forEach((pc) => this.ctrl.hints.applyAll(pc, 'h264-mbps'));
      });
      this.q('#hprof').addEventListener('change', (e) => this.store.patch({ h264Profile: e.target.value }));
      this.q('#clr').addEventListener('click', () => { this.logger.clear(); this.q('#logs').innerHTML = ''; });
      this.logger.subscribe((e) => {
        if (!e) return;
        const d = document.createElement('div'); d.className = 'log'; d.textContent = `${e.ts} [${e.tag}] ${e.msg}`;
        this.q('#logs').prepend(d);
        while (this.q('#logs').children.length > 80) this.q('#logs').removeChild(this.q('#logs').lastChild);
      });

      let drag = false, sx = 0, sy = 0, ox = 0, oy = 0;
      this.q('.bar').addEventListener('mousedown', (e) => {
        if (e.target.closest('button')) return;
        drag = true; const r = this.host.getBoundingClientRect(); sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      });
      window.addEventListener('mousemove', (e) => {
        if (!drag) return;
        this.host.style.left = `${clamp(ox + e.clientX - sx, 0, window.innerWidth - 120)}px`;
        this.host.style.top = `${clamp(oy + e.clientY - sy, 0, window.innerHeight - 60)}px`;
        this.host.style.right = 'auto'; this.host.style.bottom = 'auto';
      });
      window.addEventListener('mouseup', () => {
        if (!drag) return; drag = false; const r = this.host.getBoundingClientRect();
        this.store.patch({ posX: Math.round(r.left), posY: Math.round(r.top) });
      });
    }

    drawSpark() {
      const c = this.q('#spark'), ctx = c.getContext('2d');
      ctx.clearRect(0, 0, c.width, c.height);
      const draw = (arr, color, max) => {
        ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 1.5;
        arr.forEach((v, i) => {
          const x = (i / (arr.length - 1)) * c.width;
          const y = c.height - clamp(v / max, 0, 1) * (c.height - 6) - 3;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        });
        ctx.stroke();
      };
      draw(this.ctrl.history.h264, '#60a5fa', 6000);
      draw(this.ctrl.history.opus, '#34d399', 510);
    }

    loop() {
      setInterval(async () => {
        const m = this.injector.sample();
        const cl = this.q('#clbl');
        cl.textContent = m.clipping ? 'CLIP' : `${m.rmsDb.toFixed(1)} dB`;
        cl.classList.toggle('hot', m.clipping || this.store.get().gain > 1);

        const { peerCount, rows } = await this.ctrl.poll();
        this.q('#pc').textContent = `${peerCount} PC`;
        this.q('#hstat').textContent = `Hints: ${this.ctrl.hints.lastSummary}`;
        this.drawSpark();

        this.q('#streams').innerHTML = rows.length
          ? rows.map((r) => `<div class="card"><div class="row" style="margin-bottom:2px;"><span><span class="badge ${r.codec === 'OPUS' ? 'opus' : 'h264'}">${r.codec}</span> <strong>${r.dir}</strong> PT:${r.pt} ${r.clock / 1000}kHz/${r.ch}ch</span><strong>${r.kbps} kbps</strong></div><div class="row" style="margin-bottom:0;color:#94a3b8;"><span>${r.res ? `${r.res} @ ${r.fps ?? 0}fps` : 'audio'}</span><span>lost: ${r.lost}</span></div>${r.fmtp ? `<div class="fmtp">${r.fmtp}</div>` : ''}</div>`).join('')
          : '<div class="muted">No active Opus / H.264 RTP</div>';

        const cat = this.ctrl.sdp.catalog;
        const p = [
          ...cat.opus.map((o) => `<div class="card"><span class="badge opus">OPUS</span> PT <strong>${o.pt}</strong> ${o.clock}Hz/${o.channels}ch<div class="fmtp">${o.fmtp || 'default'}</div></div>`),
          ...cat.h264.map((h) => `<div class="card"><span class="badge h264">H.264</span> PT <strong>${h.pt}</strong> ${h.clock}Hz<div class="fmtp">${h.fmtp || 'default'}</div></div>`)
        ];
        this.q('#cat').innerHTML = p.length ? p.join('') : '<div class="muted">No remote SDP payloads yet</div>';
      }, CONFIG.POLL_MS);
    }
  }

  const logger = new Logger();
  const store = new Store(logger);
  const injector = new OutboundAudioInjector(store, logger);
  const sdp = new RemoteSdpTuner(store, logger);
  const hints = new SenderHintEngine(store, logger);
  const ctrl = new Controller(store, sdp, hints, injector, logger);
  new HUD(store, ctrl, injector, logger);
})();
