// ==UserScript==
// @name         IG WebRTC 720p30 Framerate-First & Maxed Opus Guard
// @namespace    https://instagram.com/
// @version      7.41.0
// @description  Framerate-first (maintain-framerate + motion hint) WebRTC 720p30 & maxed Opus override across all flows
// @match        https://www.instagram.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const CFG = Object.freeze({
    // SDP Munging Controls (all local/remote offers & answers)
    enableSdpMunge: true,
    mungeLocalOffer: true,
    mungeLocalAnswer: true,
    mungeRemoteOffer: true,
    mungeRemoteAnswer: true,
    applyBandwidthLines: true,
    applyVideoFmtp: true,
    applyH264Fmtp: true,
    applyOpusFmtp: true,

    // Scope control (all local/remote & audio/video flows)
    requireScreenShareForOverrides: false,
    applyOutboundVideo: true,
    applyOutboundAudio: true,

    // 720p30 Framerate-First & High-Quality Targets
    videoWidth: 1280,
    videoHeight: 720,
    videoFps: 30,
    videoContentHint: 'motion', // Framerate-first hint for capture & encoder
    scaleResolutionDownBy: 1,
    degradationPreference: 'maintain-framerate',
    videoMaxBitrateBps: 15_000_000,
    videoMaxBitrateKbps: 15_000,
    videoStartBitrateKbps: 7_500,
    videoMinBitrateKbps: 3_500,
    h264MaxMbps: 108_000, // 1280x720 @ 30 fps macroblocks/sec (3600 MB * 30 fps)
    h264MaxFs: 3_600, // 1280x720 / 256 macroblocks
    enforceInitialTrackConstraints: true,

    // Fallback disabled by default so 720p30 framerate-first stays primary
    enableLowFps720pFallback: false,
    lowFpsThreshold: 12,
    fallbackVideoWidth: 1280,
    fallbackVideoHeight: 720,
    fallbackVideoFps: 30,
    fallbackScaleResolutionDownBy: 1,
    fallbackVideoMaxBitrateBps: 10_000_000,
    fallbackVideoMaxBitrateKbps: 10_000,

    // Opus Audio Targets (48 kHz, stereo, CBR, no DTX, 510 kbps)
    opusCodecName: 'opus',
    opusSampleRateIdeal: 48_000,
    opusChannelsIdeal: 2,
    opusStereo: '1',
    opusSpropStereo: '1',
    opusCbr: '1',
    opusUseDtx: '0',
    opusUseInbandFec: '0',
    audioMaxBitrateBps: 510_000,
    audioMaxBitrateKbps: 510,

    // Debug
    debugLogging: false,
    exposePeersGlobal: false,
  });

  const peers = new Set();
  const activeScreenTrackIds = new Set();
  const constrainedTracks = new WeakSet();
  const senderTrackApplied = new WeakMap();
  const peerQueues = new WeakMap();
  const peerFallbackDone = new WeakMap();

  if (CFG.exposePeersGlobal) {
    window.__IG_PEERS__ = peers;
  }

  const logInfo = (...args) => {
    if (CFG.debugLogging) {
      console.info('[IG-WebRTC]', ...args);
    }
  };

  const logWarn = (...args) => {
    if (CFG.debugLogging) {
      console.warn('[IG-WebRTC]', ...args);
    }
  };

  const enqueuePeerTask = (pc, fn) => {
    const prev = peerQueues.get(pc) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => {
        if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') {
          return undefined;
        }
        return fn();
      });
    peerQueues.set(pc, next);
    return next;
  };

  const isScreenShareTrack = (track) => {
    if (!track || track.kind !== 'video') return false;
    if (activeScreenTrackIds.has(track.id)) return true;
    try {
      const surface = track.getSettings?.()?.displaySurface;
      if (surface) return true;
    } catch {
      // Ignore settings inspection errors
    }
    const label = (track.label || '').toLowerCase();
    return /\b(screen|window|tab|monitor|display|entire screen|browser)\b/.test(label);
  };

  const registerScreenStream = (stream) => {
    if (!stream?.getVideoTracks) return stream;
    for (const track of stream.getVideoTracks()) {
      activeScreenTrackIds.add(track.id);
      track.addEventListener(
        'ended',
        () => {
          activeScreenTrackIds.delete(track.id);
        },
        { once: true }
      );
    }
    return stream;
  };

  const hasActiveScreenShareOnPeer = (pc) => {
    if (!CFG.requireScreenShareForOverrides) return true;
    try {
      const hasScreenSender = Boolean(
        pc?.getSenders?.().some(
          (s) => s?.track && s.track.readyState !== 'ended' && isScreenShareTrack(s.track)
        )
      );
      if (hasScreenSender) return true;
    } catch {
      // Fallback check below
    }
    return activeScreenTrackIds.size > 0;
  };

  const stripMinBound = (constraintObj, fallbackIdeal) => {
    if (constraintObj && typeof constraintObj === 'object') {
      const { min: _ignoredMin, exact: _ignoredExact, ...rest } = constraintObj;
      return {
        ...rest,
        ideal: rest.ideal ?? fallbackIdeal,
      };
    }
    return { ideal: fallbackIdeal };
  };

  const normalizeVideoConstraint = (videoConstraint) => {
    if (videoConstraint === false) return false;
    const base =
      videoConstraint && typeof videoConstraint === 'object' ? { ...videoConstraint } : {};
    return {
      ...base,
      width: stripMinBound(base.width, CFG.videoWidth),
      height: stripMinBound(base.height, CFG.videoHeight),
      frameRate: stripMinBound(base.frameRate, CFG.videoFps),
    };
  };

  const normalizeAudioConstraint = (audioConstraint) => {
    if (audioConstraint === false) return false;
    const base =
      audioConstraint && typeof audioConstraint === 'object' ? { ...audioConstraint } : {};
    return {
      ...base,
      sampleRate: stripMinBound(base.sampleRate, CFG.opusSampleRateIdeal),
      channelCount: stripMinBound(base.channelCount, CFG.opusChannelsIdeal),
    };
  };

  const applyContentHint = (track) => {
    if (!track || track.kind !== 'video' || !CFG.videoContentHint) return;
    if (!('contentHint' in track)) return;
    try {
      if (track.contentHint !== CFG.videoContentHint) {
        track.contentHint = CFG.videoContentHint;
      }
    } catch (err) {
      logWarn('track.contentHint warning:', err);
    }
  };

  const applyTrackResolutionConstraints = async (track, width, height, fps, force = false) => {
    if (!track || track.kind !== 'video' || track.readyState === 'ended') return;
    applyContentHint(track);

    if (typeof track.applyConstraints !== 'function') return;
    if (!force && (!CFG.enforceInitialTrackConstraints || constrainedTracks.has(track))) {
      return;
    }
    constrainedTracks.add(track);

    try {
      await track.applyConstraints({
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: fps },
      });
    } catch (err) {
      logWarn('track.applyConstraints warning:', err);
    }
  };

  const patchMediaDevices = () => {
    const md = navigator.mediaDevices;
    if (!md) return;

    if (typeof md.getDisplayMedia === 'function') {
      const origGDM = md.getDisplayMedia.bind(md);
      md.getDisplayMedia = async (constraints = {}) => {
        const next = {
          ...(constraints ?? {}),
          video: normalizeVideoConstraint(constraints?.video),
        };
        if (constraints?.audio !== false) {
          next.audio = normalizeAudioConstraint(constraints?.audio ?? true);
        }

        const stream = await origGDM(next);
        registerScreenStream(stream);
        await Promise.all(
          stream
            .getVideoTracks()
            .map((track) =>
              applyTrackResolutionConstraints(track, CFG.videoWidth, CFG.videoHeight, CFG.videoFps, false)
            )
        );
        return stream;
      };
    }

    if (typeof md.getUserMedia === 'function') {
      const origGUM = md.getUserMedia.bind(md);
      md.getUserMedia = async (constraints = {}) => {
        const next = { ...(constraints ?? {}) };
        if (next.video) next.video = normalizeVideoConstraint(next.video);
        if (next.audio) next.audio = normalizeAudioConstraint(next.audio);
        const stream = await origGUM(next);
        await Promise.all(
          stream
            .getVideoTracks()
            .map((track) =>
              applyTrackResolutionConstraints(track, CFG.videoWidth, CFG.videoHeight, CFG.videoFps, false)
            )
        );
        return stream;
      };
    }
  };

  // --- Direct SDP fmtp & Bandwidth Replacement ---

  const splitSdpSections = (sdp) => {
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(/\r?\n/);
    const sections = [];
    let current = { kind: 'session', lines: [] };

    for (const line of lines) {
      if (line === '') continue;
      const mMatch = line.match(/^m=(audio|video|application|\S+)\s+/i);
      if (mMatch) {
        sections.push(current);
        current = {
          kind: mMatch[1].toLowerCase(),
          lines: [line],
        };
      } else {
        current.lines.push(line);
      }
    }
    sections.push(current);
    return { eol, sections };
  };

  const findVideoPayloadTypes = (sectionLines) => {
    const pts = new Set();
    for (const line of sectionLines) {
      const match = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
      if (match && !/^(red|ulpfec|flexfec|rtx|cn)$/i.test(match[2])) {
        pts.add(match[1]);
      }
    }
    return pts;
  };

  const findCodecPayloadTypes = (sectionLines, codecName) => {
    const pts = new Set();
    const target = codecName.toLowerCase();
    for (const line of sectionLines) {
      const match = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
      if (match && match[2].toLowerCase() === target) {
        pts.add(match[1]);
      }
    }
    return pts;
  };

  const replaceFmtpParams = (line, entries) => {
    const match = line.match(/^(a=fmtp:\d+\s+)(.*)$/);
    if (!match) return line;

    const [, prefix, rawParams] = match;
    const map = new Map();
    const order = [];

    for (const token of rawParams.split(';')) {
      const trimmed = token.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) {
        const key = trimmed;
        const lower = key.toLowerCase();
        if (!map.has(lower)) order.push(lower);
        map.set(lower, { key, value: null });
      } else {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        const lower = key.toLowerCase();
        if (!map.has(lower)) order.push(lower);
        map.set(lower, { key, value: val });
      }
    }

    for (const [key, value] of entries) {
      const lower = key.toLowerCase();
      if (!map.has(lower)) order.push(lower);
      map.set(lower, { key, value: String(value) });
    }

    const formatted = order
      .map((lower) => {
        const item = map.get(lower);
        return item.value === null ? item.key : `${item.key}=${item.value}`;
      })
      .join(';');

    return `${prefix}${formatted}`;
  };

  const replaceSectionFmtp = (lines, payloadTypes, entries) => {
    if (payloadTypes.size === 0) return lines;
    const seenPts = new Set();
    const updated = lines.map((line) => {
      const m = line.match(/^a=fmtp:(\d+)\s+/);
      if (m && payloadTypes.has(m[1])) {
        seenPts.add(m[1]);
        return replaceFmtpParams(line, entries);
      }
      return line;
    });

    const paramString = entries.map(([k, v]) => `${k}=${v}`).join(';');
    for (const pt of payloadTypes) {
      if (!seenPts.has(pt)) {
        updated.push(`a=fmtp:${pt} ${paramString}`);
      }
    }
    return updated;
  };

  const replaceBandwidthLines = (lines, kbps, bps) => {
    const out = [];
    let sawAs = false;
    let sawTias = false;
    let insertIdx = 1;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^c=/i.test(line)) {
        insertIdx = Math.max(insertIdx, i + 1);
      }
      if (/^b=AS:/i.test(line)) {
        out.push(`b=AS:${kbps}`);
        sawAs = true;
      } else if (/^b=TIAS:/i.test(line)) {
        out.push(`b=TIAS:${bps}`);
        sawTias = true;
      } else {
        out.push(line);
      }
    }

    if (!sawAs || !sawTias) {
      const additions = [];
      if (!sawAs) additions.push(`b=AS:${kbps}`);
      if (!sawTias) additions.push(`b=TIAS:${bps}`);
      out.splice(Math.min(insertIdx, out.length), 0, ...additions);
    }

    return out;
  };

  const mungeSectionLines = (section, useFallbackVideo) => {
    if (section.kind === 'audio' && CFG.applyOutboundAudio) {
      let lines = [...section.lines];
      if (CFG.applyOpusFmtp) {
        const opusPts = findCodecPayloadTypes(lines, CFG.opusCodecName);
        lines = replaceSectionFmtp(lines, opusPts, [
          ['maxaveragebitrate', CFG.audioMaxBitrateBps],
          ['maxplaybackrate', CFG.opusSampleRateIdeal],
          ['sprop-maxcapturerate', CFG.opusSampleRateIdeal],
          ['stereo', CFG.opusStereo],
          ['sprop-stereo', CFG.opusSpropStereo],
          ['cbr', CFG.opusCbr],
          ['usedtx', CFG.opusUseDtx],
          ['useinbandfec', CFG.opusUseInbandFec],
        ]);
      }
      if (CFG.applyBandwidthLines) {
        lines = replaceBandwidthLines(lines, CFG.audioMaxBitrateKbps, CFG.audioMaxBitrateBps);
      }
      return lines;
    }

    if (section.kind === 'video' && CFG.applyOutboundVideo) {
      let lines = [...section.lines];
      const maxKbps = useFallbackVideo ? CFG.fallbackVideoMaxBitrateKbps : CFG.videoMaxBitrateKbps;
      const maxBps = useFallbackVideo ? CFG.fallbackVideoMaxBitrateBps : CFG.videoMaxBitrateBps;

      if (CFG.applyVideoFmtp) {
        const videoPts = findVideoPayloadTypes(lines);
        lines = replaceSectionFmtp(lines, videoPts, [
          ['x-google-start-bitrate', CFG.videoStartBitrateKbps],
          ['x-google-max-bitrate', maxKbps],
          ['x-google-min-bitrate', CFG.videoMinBitrateKbps],
        ]);
      }

      if (CFG.applyH264Fmtp) {
        const h264Pts = findCodecPayloadTypes(lines, 'H264');
        lines = replaceSectionFmtp(lines, h264Pts, [
          ['max-br', maxKbps],
          ['max-mbps', CFG.h264MaxMbps],
          ['max-fs', CFG.h264MaxFs],
        ]);
      }

      if (CFG.applyBandwidthLines) {
        lines = replaceBandwidthLines(lines, maxKbps, maxBps);
      }
      return lines;
    }

    return section.lines;
  };

  const shouldMungeDirection = (origin, type) => {
    const t = (type || '').toLowerCase();
    if (origin === 'local') {
      if (t === 'offer') return CFG.mungeLocalOffer;
      if (t === 'answer' || t === 'pranswer') return CFG.mungeLocalAnswer;
      return CFG.mungeLocalOffer || CFG.mungeLocalAnswer;
    }
    if (origin === 'remote') {
      if (t === 'offer') return CFG.mungeRemoteOffer;
      if (t === 'answer' || t === 'pranswer') return CFG.mungeRemoteAnswer;
      return CFG.mungeRemoteOffer || CFG.mungeRemoteAnswer;
    }
    return false;
  };

  const maybeMungeDescription = (desc, origin, pc) => {
    if (!CFG.enableSdpMunge || !desc?.sdp) return desc;
    if (!shouldMungeDirection(origin, desc.type)) return desc;

    try {
      const useFallback = Boolean(pc && peerFallbackDone.get(pc));
      const { eol, sections } = splitSdpSections(desc.sdp);
      const mungedSdp = sections.flatMap((sec) => mungeSectionLines(sec, useFallback)).join(eol) + eol;
      if (!mungedSdp || mungedSdp === desc.sdp) return desc;

      if (typeof RTCSessionDescription === 'function') {
        return new RTCSessionDescription({ type: desc.type, sdp: mungedSdp });
      }
      return { type: desc.type, sdp: mungedSdp };
    } catch (err) {
      logWarn(`SDP munge (${origin}/${desc.type}) skipped:`, err);
      return desc;
    }
  };

  // --- Sender Encoding Setup (Framerate-First) ---

  const applySenderParams = async (pc, sender, force = false) => {
    const track = sender?.track;
    if (
      !sender ||
      !track ||
      track.readyState === 'ended' ||
      typeof sender.getParameters !== 'function' ||
      typeof sender.setParameters !== 'function'
    ) {
      return;
    }

    const kind = track.kind;
    if (kind === 'video' && !CFG.applyOutboundVideo) return;
    if (kind === 'audio' && !CFG.applyOutboundAudio) return;
    if (kind === 'video' && CFG.requireScreenShareForOverrides && !isScreenShareTrack(track)) {
      return;
    }

    if (!force && senderTrackApplied.get(sender) === track) {
      return;
    }

    if (kind === 'video') {
      applyContentHint(track);
    }

    const useFallback = Boolean(peerFallbackDone.get(pc));
    const scale =
      kind === 'video' && useFallback
        ? Math.max(CFG.scaleResolutionDownBy, CFG.fallbackScaleResolutionDownBy)
        : CFG.scaleResolutionDownBy;
    const fps = kind === 'video' && useFallback ? CFG.fallbackVideoFps : CFG.videoFps;
    const maxBitrate =
      kind === 'video'
        ? useFallback
          ? CFG.fallbackVideoMaxBitrateBps
          : CFG.videoMaxBitrateBps
        : CFG.audioMaxBitrateBps;

    try {
      const params = sender.getParameters();
      if (!params || !Array.isArray(params.encodings) || params.encodings.length === 0) return;

      const nextParams = { ...params };
      if (kind === 'video' && CFG.degradationPreference && 'degradationPreference' in nextParams) {
        nextParams.degradationPreference = CFG.degradationPreference;
      }

      let changed =
        kind === 'video' &&
        CFG.degradationPreference &&
        'degradationPreference' in params &&
        params.degradationPreference !== CFG.degradationPreference;

      nextParams.encodings = params.encodings.map((enc) => {
        const copy = { ...enc };
        if (kind === 'video') {
          if (copy.scaleResolutionDownBy !== scale) {
            copy.scaleResolutionDownBy = scale;
            changed = true;
          }
          if (copy.maxFramerate !== fps) {
            copy.maxFramerate = fps;
            changed = true;
          }
          if (copy.maxBitrate !== maxBitrate) {
            copy.maxBitrate = maxBitrate;
            changed = true;
          }
          if ('networkPriority' in copy && copy.networkPriority !== 'high') {
            copy.networkPriority = 'high';
            changed = true;
          }
        } else if (kind === 'audio') {
          if (copy.maxBitrate !== maxBitrate) {
            copy.maxBitrate = maxBitrate;
            changed = true;
          }
        }
        return copy;
      });

      if (changed || force) {
        await sender.setParameters(nextParams);
      }
      senderTrackApplied.set(sender, track);
      logInfo('Applied sender parameters:', { kind, fps, maxBitrate, degradationPreference: nextParams.degradationPreference });
    } catch (err) {
      logWarn(`setParameters (${kind}) warning:`, err);
    }
  };

  const applyPeerSenders = async (pc, force = false) => {
    if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
    if (!hasActiveScreenShareOnPeer(pc)) return;

    const senders = pc.getSenders?.() ?? [];
    for (const sender of senders) {
      await applySenderParams(pc, sender, force);
    }
  };

  const maybeOneShot720pFallback = async (pc) => {
    if (!CFG.enableLowFps720pFallback || peerFallbackDone.get(pc)) return;
    if (typeof pc?.getStats !== 'function') return;

    const videoSender = (pc.getSenders?.() ?? []).find(
      (s) => s?.track?.kind === 'video' && s.track.readyState !== 'ended'
    );
    if (!videoSender?.track) return;

    try {
      const report = await pc.getStats(videoSender.track);
      for (const item of report.values()) {
        if (
          item?.type === 'outbound-rtp' &&
          (item.kind === 'video' || item.mediaType === 'video') &&
          typeof item.framesPerSecond === 'number' &&
          item.framesPerSecond > 0 &&
          item.framesPerSecond < CFG.lowFpsThreshold
        ) {
          peerFallbackDone.set(pc, true);
          await applyTrackResolutionConstraints(
            videoSender.track,
            CFG.fallbackVideoWidth,
            CFG.fallbackVideoHeight,
            CFG.fallbackVideoFps,
            true
          );
          await applySenderParams(pc, videoSender, true);
          break;
        }
      }
    } catch {
      // Ignore transient stats failure
    }
  };

  // --- Peer Connection Instrumentation ---

  const attachPeer = (pc) => {
    if (!pc || peers.has(pc)) return;
    peers.add(pc);

    const origSetLocal = pc.setLocalDescription?.bind(pc);
    const origSetRemote = pc.setRemoteDescription?.bind(pc);
    const origAddTrack = pc.addTrack?.bind(pc);

    if (origSetLocal) {
      pc.setLocalDescription = (desc) =>
        enqueuePeerTask(pc, async () => {
          const targetDesc = desc?.sdp ? maybeMungeDescription(desc, 'local', pc) : desc;
          try {
            const res = await origSetLocal(targetDesc);
            await applyPeerSenders(pc, false);
            void maybeOneShot720pFallback(pc);
            return res;
          } catch (err) {
            if (targetDesc !== desc && desc) {
              logWarn('setLocalDescription munged SDP fallback:', err);
              const res = await origSetLocal(desc);
              await applyPeerSenders(pc, false);
              return res;
            }
            throw err;
          }
        });
    }

    if (origSetRemote) {
      pc.setRemoteDescription = (desc) =>
        enqueuePeerTask(pc, async () => {
          const targetDesc = desc?.sdp ? maybeMungeDescription(desc, 'remote', pc) : desc;
          try {
            const res = await origSetRemote(targetDesc);
            await applyPeerSenders(pc, false);
            return res;
          } catch (err) {
            if (targetDesc !== desc && desc) {
              logWarn('setRemoteDescription munged SDP fallback:', err);
              const res = await origSetRemote(desc);
              await applyPeerSenders(pc, false);
              return res;
            }
            throw err;
          }
        });
    }

    if (origAddTrack) {
      pc.addTrack = (track, ...streams) => {
        const sender = origAddTrack(track, ...streams);
        if (
          track?.kind === 'video' &&
          (isScreenShareTrack(track) || !CFG.requireScreenShareForOverrides)
        ) {
          void applyTrackResolutionConstraints(
            track,
            CFG.videoWidth,
            CFG.videoHeight,
            CFG.videoFps,
            false
          );
        }
        void enqueuePeerTask(pc, () => applySenderParams(pc, sender, false));
        return sender;
      };
    }

    pc.addEventListener?.('connectionstatechange', () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        peers.delete(pc);
      }
    });
  };

  patchMediaDevices();

  const NativePC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
  if (NativePC) {
    const WrappedPC = new Proxy(NativePC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        attachPeer(pc);
        return pc;
      },
      get(target, prop, receiver) {
        return Reflect.get(target, prop, receiver);
      },
    });
    window.RTCPeerConnection = WrappedPC;
    if (window.webkitRTCPeerConnection) {
      window.webkitRTCPeerConnection = WrappedPC;
    }
  }
})();
