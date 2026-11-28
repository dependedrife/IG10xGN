// ==UserScript==
// @name         IG WebRTC Full Config Guard (1920x1080 Canvas Pre-Processor, Raw H264 42e034 & 48kHz Stereo CBR Opus)
// @namespace    https://instagram.com/
// @version      7.12.1
// @description  Syntax-checked 1920x1080 canvas pre-processor for getDisplayMedia with ready-frame guard, raw H.264 fmtp (42e034), scaleResolutionDownBy=1, maintain-framerate, 8 Mbps video cap, and 48kHz stereo CBR Opus across all flows
// @match        https://www.instagram.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CFG = {
    // Flow Scope Switches (All Enabled)
    applyLocal: true,
    applyRemote: true,
    applyOutbound: true,
    applyInbound: true,
    skipInactiveBlocks: true,

    // Video Capture, Canvas Pre-Processor & Sender Encoding Parameters
    videoWidth: 1920,
    videoHeight: 1080,
    videoFps: 15,
    videoContentHint: 'text',
    canvasPreprocess: true,
    canvasSmoothingEnabled: true,
    canvasSmoothingQuality: 'high',
    scaleResolutionDownBy: 1,
    degradationPreference: 'maintain-framerate',
    videoMaxBitrateBps: 8000000, // 8 Mbps video sender cap
    videoMaxBitrateKbps: 8000,
    enforceTrackConstraints: true,
    senderGuardIntervalMs: 2000,

    // H.264 Raw SDP & fmtp Parameters (PTs 108 & 102 only)
    h264Pts: ['108', '102'],
    preferredH264Pt: '108',
    fallbackH264Pt: '102',
    h264ClockRate: '90000',
    h264ProfileLevelId: '42e034', // Constrained Baseline (42e0) Level 5.2 (34)
    h264PacketizationMode: '1',
    h264MaxBr: '8000', // ~8 Mbps in max-br units
    h264MaxMbps: '244800',
    h264MaxFs: '8160', // 1920x1080 in 16x16 macroblocks
    h264RawFmtp:
      'profile-level-id=42e034;packetization-mode=1;max-br=8000;max-mbps=244800;max-fs=8160',

    // Opus Audio Capture, Sender & SDP Parameters (Strict 48kHz Stereo CBR, DTX/FEC Off)
    opusPt: '111',
    opusSampleRate: '48000',
    opusChannels: '2',
    opusMinPtime: '10',
    opusPtime: '20',
    opusStereo: '1',
    opusSpropStereo: '1',
    opusCbr: '1',
    opusUseDtx: '0',
    opusUseInbandFec: '0',
    audioMaxBitrateBps: 510000, // 510 kbps max for audio
    audioMaxBitrateKbps: 510,
    audioSampleRateIdeal: 48000,
    audioChannelsIdeal: 2,

    // Logging & Debug Exposure
    debugLogging: true,
    exposePeersGlobal: true,
  };

  const peers = new Set();
  if (CFG.exposePeersGlobal) {
    window.__IG_PEERS__ = peers;
  }

  function logWarn(...args) {
    if (CFG.debugLogging) {
      console.warn('[IG-WebRTC]', ...args);
    }
  }

  function classifyDirection(block, source /* 'local' | 'remote' */) {
    let dir = 'sendrecv';
    for (const line of block) {
      const m = line.match(/^a=(sendonly|recvonly|sendrecv|inactive)\b/i);
      if (m) {
        dir = m[1].toLowerCase();
        break;
      }
    }
    if (dir === 'inactive') return 'inactive';
    if (dir === 'sendrecv') return 'bidirectional';

    if (source === 'local') {
      return dir === 'sendonly' ? 'outbound' : 'inbound';
    }
    return dir === 'sendonly' ? 'inbound' : 'outbound';
  }

  function shouldTouch(source, flow) {
    if (CFG.skipInactiveBlocks && flow === 'inactive') return false;
    if (source === 'local' && !CFG.applyLocal) return false;
    if (source === 'remote' && !CFG.applyRemote) return false;
    if (flow === 'outbound') return CFG.applyOutbound;
    if (flow === 'inbound') return CFG.applyInbound;
    if (flow === 'bidirectional') return CFG.applyOutbound || CFG.applyInbound;
    return false;
  }

  function upsertFmtp(line, key, value) {
    const m = line.match(/^(a=fmtp:\d+\s+)(.*)$/);
    if (!m) return line;
    const head = m[1];
    const parts = m[2]
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    let found = false;
    const next = parts.map((part) => {
      const eq = part.indexOf('=');
      const k = eq === -1 ? part : part.slice(0, eq).trim();
      if (k.toLowerCase() === key.toLowerCase()) {
        found = true;
        return `${k}=${value}`;
      }
      return part;
    });
    if (!found) next.push(`${key}=${value}`);
    return `${head}${next.join(';')}`;
  }

  function buildRawH264FmtpString() {
    if (CFG.h264RawFmtp && typeof CFG.h264RawFmtp === 'string') {
      return CFG.h264RawFmtp;
    }
    return [
      `profile-level-id=${CFG.h264ProfileLevelId}`,
      `packetization-mode=${CFG.h264PacketizationMode}`,
      `max-br=${CFG.h264MaxBr}`,
      `max-mbps=${CFG.h264MaxMbps}`,
      `max-fs=${CFG.h264MaxFs}`,
    ].join(';');
  }

  function applyRawH264Fmtp(line, pt) {
    const rawParams = buildRawH264FmtpString()
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    let next = `a=fmtp:${pt} ${line.replace(/^a=fmtp:\d+\s+/i, '')}`;
    for (const param of rawParams) {
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const k = param.slice(0, eq).trim();
      const v = param.slice(eq + 1).trim();
      next = upsertFmtp(next, k, v);
    }
    return next;
  }

  function filterAndOrderVideoPts(mLine, allowedPts, preferredPt, fallbackPt) {
    const tokens = mLine.trim().split(/\s+/);
    if (tokens.length <= 3) return mLine;
    const head = tokens.slice(0, 3);
    const pts = tokens.slice(3);
    const allowedSet = new Set(allowedPts);
    const filtered = pts.filter((pt) => allowedSet.has(pt));
    const finalPts = filtered.length ? filtered : pts;

    const ordered = [];
    if (preferredPt && finalPts.includes(preferredPt)) ordered.push(preferredPt);
    if (fallbackPt && finalPts.includes(fallbackPt) && !ordered.includes(fallbackPt)) {
      ordered.push(fallbackPt);
    }
    for (const pt of finalPts) {
      if (!ordered.includes(pt)) ordered.push(pt);
    }
    return `${head.join(' ')} ${ordered.join(' ')}`;
  }

  function reorderAudioPt(mLine, opusPt) {
    const tokens = mLine.trim().split(/\s+/);
    if (tokens.length <= 3) return mLine;
    const head = tokens.slice(0, 3);
    const pts = tokens.slice(3);
    if (!pts.includes(opusPt)) return mLine;
    return `${head.join(' ')} ${[opusPt, ...pts.filter((p) => p !== opusPt)].join(' ')}`;
  }

  function mungeBlock(block, source) {
    if (!block.length) return block;
    const mLine = block[0];
    const isAudio = mLine.startsWith('m=audio ');
    const isVideo = mLine.startsWith('m=video ');
    if (!isAudio && !isVideo) return block;

    const flow = classifyDirection(block, source);
    if (!shouldTouch(source, flow)) return block;

    const allowedH264 = new Set(CFG.h264Pts);
    const opusPts = new Set([CFG.opusPt]);

    for (const line of block) {
      const am = line.match(/^a=rtpmap:(\d+)\s+opus\/\d+/i);
      if (am) opusPts.add(am[1]);
    }

    const rtxToDrop = new Set();
    for (const line of block) {
      const rm = line.match(/^a=fmtp:(\d+)\s+apt=(\d+)/i);
      if (rm && isVideo && !allowedH264.has(rm[2])) {
        rtxToDrop.add(rm[1]);
      }
    }

    const videoPtsWithFmtp = new Set();
    for (const line of block) {
      const fm = line.match(/^a=fmtp:(\d+)\s+/i);
      if (fm && isVideo && allowedH264.has(fm[1]) && !rtxToDrop.has(fm[1])) {
        videoPtsWithFmtp.add(fm[1]);
      }
    }

    const activeVideoPts = new Set(
      (isVideo ? mLine.trim().split(/\s+/).slice(3) : []).filter(
        (pt) => allowedH264.has(pt) && !rtxToDrop.has(pt)
      )
    );

    const out = [];
    for (const line of block) {
      if (isAudio && line.startsWith('m=audio ')) {
        out.push(reorderAudioPt(line, CFG.opusPt));
        continue;
      }
      if (isVideo && line.startsWith('m=video ')) {
        out.push(
          filterAndOrderVideoPts(line, CFG.h264Pts, CFG.preferredH264Pt, CFG.fallbackH264Pt)
        );
        continue;
      }

      if (isVideo) {
        const rtpmapMatch = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
        if (rtpmapMatch) {
          const pt = rtpmapMatch[1];
          const codec = rtpmapMatch[2].toLowerCase();
          if (rtxToDrop.has(pt)) continue;
          if (!allowedH264.has(pt)) continue;
          if (codec === 'h264' || allowedH264.has(pt)) {
            out.push(`a=rtpmap:${pt} H264/${CFG.h264ClockRate}`);
            if (!videoPtsWithFmtp.has(pt)) {
              out.push(`a=fmtp:${pt} ${buildRawH264FmtpString()}`);
            }
            continue;
          }
        }
        const fmtpMatch = line.match(/^a=fmtp:(\d+)\s+/i);
        if (fmtpMatch) {
          const pt = fmtpMatch[1];
          if (rtxToDrop.has(pt)) continue;
          if (!allowedH264.has(pt) && !activeVideoPts.has(pt)) continue;
          if (allowedH264.has(pt)) {
            out.push(applyRawH264Fmtp(line, pt));
            continue;
          }
        }
        const rtcpFbMatch = line.match(/^a=rtcp-fb:(\d+)\b/i);
        if (rtcpFbMatch) {
          const pt = rtcpFbMatch[1];
          if (pt !== '*' && (rtxToDrop.has(pt) || !allowedH264.has(pt))) continue;
        }
      }

      if (isAudio) {
        const amap = line.match(/^a=rtpmap:(\d+)\s+opus\/\d+(?:\/(\d+))?/i);
        if (amap && opusPts.has(amap[1])) {
          out.push(
            `a=rtpmap:${amap[1]} opus/${CFG.opusSampleRate}/${CFG.opusChannels}`
          );
          continue;
        }

        const afmtp = line.match(/^a=fmtp:(\d+)\s+/i);
        if (afmtp && opusPts.has(afmtp[1])) {
          let next = line;
          next = upsertFmtp(next, 'minptime', CFG.opusMinPtime);
          next = upsertFmtp(next, 'ptime', CFG.opusPtime);
          next = upsertFmtp(next, 'maxaveragebitrate', String(CFG.audioMaxBitrateBps));
          next = upsertFmtp(next, 'maxplaybackrate', CFG.opusSampleRate);
          next = upsertFmtp(next, 'sprop-maxcapturerate', CFG.opusSampleRate);
          next = upsertFmtp(next, 'stereo', CFG.opusStereo);
          next = upsertFmtp(next, 'sprop-stereo', CFG.opusSpropStereo);
          next = upsertFmtp(next, 'cbr', CFG.opusCbr);
          next = upsertFmtp(next, 'usedtx', CFG.opusUseDtx);
          next = upsertFmtp(next, 'useinbandfec', CFG.opusUseInbandFec);
          out.push(next);
          continue;
        }
      }

      if (/^b=AS:/i.test(line)) {
        out.push(`b=AS:${isVideo ? CFG.videoMaxBitrateKbps : CFG.audioMaxBitrateKbps}`);
        continue;
      }
      if (/^b=TIAS:/i.test(line)) {
        out.push(`b=TIAS:${isVideo ? CFG.videoMaxBitrateBps : CFG.audioMaxBitrateBps}`);
        continue;
      }

      out.push(line);
    }

    return out;
  }

  function mungeSdp(sdp, source) {
    if (!sdp || typeof sdp !== 'string') return sdp;
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    const mIndices = [];
    lines.forEach((line, idx) => {
      if (line.startsWith('m=')) mIndices.push(idx);
    });
    if (!mIndices.length) return sdp;

    const result = lines.slice(0, mIndices[0]);
    for (let i = 0; i < mIndices.length; i++) {
      const start = mIndices[i];
      const end = i + 1 < mIndices.length ? mIndices[i + 1] : lines.length;
      result.push(...mungeBlock(lines.slice(start, end), source));
    }
    return result.join(eol);
  }

  function buildSessionDescription(desc, source) {
    if (!desc || !desc.sdp) return desc;
    const sdp = mungeSdp(desc.sdp, source);
    if (typeof RTCSessionDescription === 'function') {
      return new RTCSessionDescription({ type: desc.type, sdp });
    }
    return { type: desc.type, sdp };
  }

  function normalizeVideoConstraint(videoConstraint) {
    const base =
      videoConstraint && typeof videoConstraint === 'object' ? { ...videoConstraint } : {};

    if (typeof base.width === 'object' && base.width !== null) {
      base.width = {
        ...base.width,
        ideal: CFG.videoWidth,
        max: CFG.videoWidth,
      };
    } else {
      base.width = { ideal: CFG.videoWidth, max: CFG.videoWidth };
    }

    if (typeof base.height === 'object' && base.height !== null) {
      base.height = {
        ...base.height,
        ideal: CFG.videoHeight,
        max: CFG.videoHeight,
      };
    } else {
      base.height = { ideal: CFG.videoHeight, max: CFG.videoHeight };
    }

    if (typeof base.frameRate === 'object' && base.frameRate !== null) {
      base.frameRate = {
        ...base.frameRate,
        ideal: CFG.videoFps,
        max: CFG.videoFps,
      };
    } else {
      base.frameRate = { ideal: CFG.videoFps, max: CFG.videoFps };
    }

    return base;
  }

  function normalizeAudioConstraint(audioConstraint) {
    if (audioConstraint === false) return false;
    if (audioConstraint && typeof audioConstraint === 'object') {
      return {
        ...audioConstraint,
        sampleRate: { ideal: CFG.audioSampleRateIdeal },
        channelCount: { ideal: CFG.audioChannelsIdeal },
      };
    }
    return {
      sampleRate: { ideal: CFG.audioSampleRateIdeal },
      channelCount: { ideal: CFG.audioChannelsIdeal },
    };
  }

  async function enforceVideoTrack(track) {
    if (!track || track.kind !== 'video') return;

    if (CFG.videoContentHint && 'contentHint' in track) {
      try {
        if (track.contentHint !== CFG.videoContentHint) {
          track.contentHint = CFG.videoContentHint;
        }
      } catch (err) {
        logWarn('track.contentHint warning:', err);
      }
    }

    if (!CFG.enforceTrackConstraints || typeof track.applyConstraints !== 'function') {
      return;
    }
    try {
      await track.applyConstraints({
        width: { ideal: CFG.videoWidth, max: CFG.videoWidth },
        height: { ideal: CFG.videoHeight, max: CFG.videoHeight },
        frameRate: { ideal: CFG.videoFps, max: CFG.videoFps },
      });
    } catch (err) {
      logWarn('track.applyConstraints warning:', err);
    }
  }

  async function enforceVideoStream(stream) {
    if (!stream || typeof stream.getVideoTracks !== 'function') return stream;
    for (const track of stream.getVideoTracks()) {
      await enforceVideoTrack(track);
    }
    return stream;
  }

  function wrapDisplayStreamWithCanvas(sourceStream) {
    if (!CFG.canvasPreprocess || typeof sourceStream?.getVideoTracks !== 'function') {
      return sourceStream;
    }
    if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') {
      return sourceStream;
    }

    const videoTracks = sourceStream.getVideoTracks();
    const srcVideoTrack = videoTracks[0];
    if (!srcVideoTrack || typeof HTMLCanvasElement.prototype.captureStream !== 'function') {
      return sourceStream;
    }

    try {
      const videoEl = document.createElement('video');
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.autoplay = true;
      videoEl.srcObject = new MediaStream([srcVideoTrack]);

      const canvas = document.createElement('canvas');
      canvas.width = CFG.videoWidth;
      canvas.height = CFG.videoHeight;

      const ctx = canvas.getContext('2d', {
        alpha: false,
        desynchronized: true,
      });
      if (!ctx) return sourceStream;

      ctx.imageSmoothingEnabled = Boolean(CFG.canvasSmoothingEnabled);
      if ('imageSmoothingQuality' in ctx && CFG.canvasSmoothingQuality) {
        ctx.imageSmoothingQuality = CFG.canvasSmoothingQuality;
      }

      // Fill initial black frame so captureStream immediately has a valid frame
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const capturedStream = canvas.captureStream(CFG.videoFps);
      const outStream = new MediaStream();
      const capVideoTrack = capturedStream.getVideoTracks()[0];

      if (capVideoTrack) {
        outStream.addTrack(capVideoTrack);
        if (typeof capVideoTrack.requestFrame === 'function') {
          try {
            capVideoTrack.requestFrame();
          } catch (_) {}
        }
      }

      for (const extraVt of videoTracks.slice(1)) {
        try {
          extraVt.stop();
        } catch (_) {}
      }
      if (typeof sourceStream.getAudioTracks === 'function') {
        for (const at of sourceStream.getAudioTracks()) {
          outStream.addTrack(at);
        }
      }

      let rafId = 0;
      let stopped = false;

      const paintOnce = () => {
        if (stopped) return false;
        if (videoEl.readyState >= 2 && videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
          if (capVideoTrack && typeof capVideoTrack.requestFrame === 'function') {
            try {
              capVideoTrack.requestFrame();
            } catch (_) {}
          }
          return true;
        }
        return false;
      };

      const drawFrame = () => {
        if (stopped) return;
        paintOnce();
        rafId = requestAnimationFrame(drawFrame);
      };

      videoEl.addEventListener(
        'loadedmetadata',
        () => {
          videoEl.play().catch((err) => logWarn('canvas videoEl.play() warning:', err));
          paintOnce();
        },
        { once: true }
      );
      videoEl.addEventListener('canplay', paintOnce, { once: true });
      videoEl.play().catch(() => {});
      rafId = requestAnimationFrame(drawFrame);

      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        if (rafId) cancelAnimationFrame(rafId);
        try {
          videoEl.pause();
          videoEl.srcObject = null;
        } catch (_) {}
        for (const t of outStream.getTracks()) {
          try {
            t.stop();
          } catch (_) {}
        }
        try {
          srcVideoTrack.stop();
        } catch (_) {}
      };

      srcVideoTrack.addEventListener('ended', cleanup, { once: true });
      for (const outVt of outStream.getVideoTracks()) {
        outVt.addEventListener('ended', cleanup, { once: true });
      }

      return outStream;
    } catch (err) {
      logWarn('canvas pre-processor fallback to raw display stream:', err);
      return sourceStream;
    }
  }

  function patchMediaDevices() {
    const md = navigator.mediaDevices;
    if (!md) return;

    if (typeof md.getUserMedia === 'function') {
      const origGUM = md.getUserMedia.bind(md);
      md.getUserMedia = async (constraints = {}) => {
        const next = { ...(constraints || {}) };
        if (next.video) {
          next.video = normalizeVideoConstraint(next.video);
        }
        if (next.audio) {
          next.audio = normalizeAudioConstraint(next.audio);
        }
        const stream = await origGUM(next);
        return enforceVideoStream(stream);
      };
    }

    if (typeof md.getDisplayMedia === 'function') {
      const origGDM = md.getDisplayMedia.bind(md);
      md.getDisplayMedia = async (constraints = {}) => {
        const next = { ...(constraints || {}) };
        next.video = normalizeVideoConstraint(next.video);
        if (next.audio !== false) {
          next.audio = normalizeAudioConstraint(next.audio ?? true);
        }
        const rawStream = await origGDM(next);
        const processedStream = wrapDisplayStreamWithCanvas(rawStream);
        return enforceVideoStream(processedStream);
      };
    }
  }

  async function enforceSenderParameters(pc) {
    if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
    if (!CFG.applyOutbound) return;

    const senders = typeof pc.getSenders === 'function' ? pc.getSenders() : [];
    for (const sender of senders) {
      if (
        !sender ||
        !sender.track ||
        typeof sender.getParameters !== 'function' ||
        typeof sender.setParameters !== 'function'
      ) {
        continue;
      }

      if (sender.track.kind === 'video') {
        await enforceVideoTrack(sender.track);
      }

      try {
        const params = sender.getParameters();
        if (!params || !Array.isArray(params.encodings) || !params.encodings.length) continue;

        let changed = false;

        if (
          sender.track.kind === 'video' &&
          params.degradationPreference !== CFG.degradationPreference
        ) {
          params.degradationPreference = CFG.degradationPreference;
          changed = true;
        }

        params.encodings = params.encodings.map((enc) => {
          const copy = { ...enc };
          if (sender.track.kind === 'video') {
            if (copy.scaleResolutionDownBy !== CFG.scaleResolutionDownBy) {
              copy.scaleResolutionDownBy = CFG.scaleResolutionDownBy;
              changed = true;
            }
            if (copy.maxFramerate !== CFG.videoFps) {
              copy.maxFramerate = CFG.videoFps;
              changed = true;
            }
            if (copy.maxBitrate !== CFG.videoMaxBitrateBps) {
              copy.maxBitrate = CFG.videoMaxBitrateBps;
              changed = true;
            }
          } else if (sender.track.kind === 'audio') {
            if (copy.maxBitrate !== CFG.audioMaxBitrateBps) {
              copy.maxBitrate = CFG.audioMaxBitrateBps;
              changed = true;
            }
          }
          return copy;
        });

        if (changed) {
          await sender.setParameters(params);
        }
      } catch (err) {
        logWarn('setParameters warning:', err);
      }
    }
  }

  function attachPeer(pc) {
    if (!pc || peers.has(pc)) return;
    peers.add(pc);

    const origCreateOffer = pc.createOffer.bind(pc);
    const origCreateAnswer = pc.createAnswer.bind(pc);
    const origSetLocal = pc.setLocalDescription.bind(pc);
    const origSetRemote = pc.setRemoteDescription.bind(pc);
    const origAddTrack = typeof pc.addTrack === 'function' ? pc.addTrack.bind(pc) : null;
    const origAddTransceiver =
      typeof pc.addTransceiver === 'function' ? pc.addTransceiver.bind(pc) : null;

    pc.createOffer = async (opts) => {
      const offer = await origCreateOffer(opts);
      return CFG.applyLocal ? buildSessionDescription(offer, 'local') : offer;
    };

    pc.createAnswer = async (opts) => {
      const answer = await origCreateAnswer(opts);
      return CFG.applyLocal ? buildSessionDescription(answer, 'local') : answer;
    };

    pc.setLocalDescription = async (desc) => {
      if (!desc || !desc.sdp) return origSetLocal(desc);
      if (!CFG.applyLocal) {
        const res = await origSetLocal(desc);
        await enforceSenderParameters(pc);
        return res;
      }
      try {
        const res = await origSetLocal(buildSessionDescription(desc, 'local'));
        await enforceSenderParameters(pc);
        return res;
      } catch (err) {
        logWarn('setLocalDescription munged SDP failed, falling back:', err);
        const res = await origSetLocal(desc);
        await enforceSenderParameters(pc);
        return res;
      }
    };

    pc.setRemoteDescription = async (desc) => {
      if (!desc || !desc.sdp) return origSetRemote(desc);
      if (!CFG.applyRemote) {
        const res = await origSetRemote(desc);
        await enforceSenderParameters(pc);
        return res;
      }
      try {
        const res = await origSetRemote(buildSessionDescription(desc, 'remote'));
        await enforceSenderParameters(pc);
        return res;
      } catch (err) {
        logWarn('setRemoteDescription munged SDP failed, falling back:', err);
        const res = await origSetRemote(desc);
        await enforceSenderParameters(pc);
        return res;
      }
    };

    if (origAddTrack) {
      pc.addTrack = (track, ...streams) => {
        const sender = origAddTrack(track, ...streams);
        queueMicrotask(() => {
          enforceSenderParameters(pc);
        });
        return sender;
      };
    }

    if (origAddTransceiver) {
      pc.addTransceiver = (trackOrKind, init) => {
        const transceiver = origAddTransceiver(trackOrKind, init);
        queueMicrotask(() => {
          enforceSenderParameters(pc);
        });
        return transceiver;
      };
    }
  }

  patchMediaDevices();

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
    if (window.webkitRTCPeerConnection) {
      window.webkitRTCPeerConnection = WrappedPC;
    }
  }

  setInterval(() => {
    for (const pc of peers) {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
        peers.delete(pc);
        continue;
      }
      enforceSenderParameters(pc);
    }
  }, CFG.senderGuardIntervalMs);
})();
