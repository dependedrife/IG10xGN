// ==UserScript==
// @name         IG WebRTC 1080p30 Gameplay Framerate-First (Dynamic H.264 + Opus Max)
// @namespace    https://instagram.com/
// @version      7.42.0
// @description  1080p30 gameplay-tuned WebRTC override prioritizing framerate first with dynamic H.264 and Opus payload overrides across all flows
// @match        https://www.instagram.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const CFG = Object.freeze({
    // SDP Munging Controls (all flows & directions)
    enableSdpMunge: true,
    mungeLocalOffer: true,
    mungeLocalAnswer: true,
    mungeRemoteOffer: true,
    mungeRemoteAnswer: true,
    applyBandwidthLines: true,
    applyVideoFmtp: true,
    applyH264Fmtp: true,
    applyOpusFmtp: true,

    // Strict Codec Lock (dynamic discovery of all H.264 & Opus payloads)
    forceH264OnlyVideo: true,
    forceOpusOnlyAudio: true,
    h264ProfileLevelId: '640028', // High profile level 4.0 (1080p30 / 720p60 capable)
    h264PacketizationMode: '1',

    // Scope control (all local/remote & audio/video flows)
    requireScreenShareForOverrides: false,
    applyOutboundVideo: true,
    applyOutboundAudio: true,

    // 1080p30 Gameplay Framerate-First Targets
    videoWidth: 1920,
    videoHeight: 1080,
    videoFps: 30,
    videoContentHint: 'motion', // Prioritizes smooth motion & frame cadence over static detail
    scaleResolutionDownBy: 1,
    degradationPreference: 'maintain-framerate',
    networkPriority: 'high',
    videoMaxBitrateBps: 18_000_000,
    videoMaxBitrateKbps: 18_000,
    videoStartBitrateKbps: 10_000,
    videoMinBitrateKbps: 5_000,
    h264MaxMbps: 245_000, // Macroblocks/sec headroom for 1080p30+ high-motion frames
    h264MaxFs: 8_160, // 1920x1080 = 8,160 macroblocks (120 * 68)
    enforceInitialTrackConstraints: true,
    reapplySenderGuardMs: 1_500,

    // Fallback (keeps 1080p30 framerate priority without reloading connection)
    enableLowFpsFallback: false,
    lowFpsThreshold: 20,
    fallbackVideoWidth: 1920,
    fallbackVideoHeight: 1080,
    fallbackVideoFps: 30,
    fallbackScaleResolutionDownBy: 1,
    fallbackVideoMaxBitrateBps: 14_000_000,
    fallbackVideoMaxBitrateKbps: 14_000,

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
  const peerQueues = new WeakMap();
  const peerFallbackDone = new WeakMap();
  const peerTimers = new WeakMap();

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
        return origGUM(next);
      };
    }
  };

  // --- Dynamic SDP Payload Discovery, Strict Codec Lock & fmtp / Bandwidth ---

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

  const findAssociatedRtxPayloadTypes = (sectionLines, keptPrimaryPts) => {
    const rtxPts = new Set();
    for (const line of sectionLines) {
      const match = line.match(/^a=fmtp:(\d+)\s+apt=(\d+)/i);
      if (match && keptPrimaryPts.has(match[2])) {
        rtxPts.add(match[1]);
      }
    }
    return rtxPts;
  };

  const filterMediaSectionToCodecs = (lines, allowedCodecNames, includeRtxForAllowed = true) => {
    if (!Array.isArray(lines) || lines.length === 0) return lines;
    const mLine = lines[0];
    const mParts = mLine.split(/\s+/);
    if (mParts.length < 4) return lines;

    const allowedLower = new Set(allowedCodecNames.map((c) => c.toLowerCase()));
    const keptPts = new Set();

    for (const line of lines) {
      const match = line.match(/^a=rtpmap:(\d+)\s+([^/\s]+)/i);
      if (match && allowedLower.has(match[2].toLowerCase())) {
        keptPts.add(match[1]);
      }
    }

    if (keptPts.size === 0) {
      return lines;
    }

    const finalPts = new Set(keptPts);
    if (includeRtxForAllowed) {
      for (const rtxPt of findAssociatedRtxPayloadTypes(lines, keptPts)) {
        finalPts.add(rtxPt);
      }
    }

    const header = mParts.slice(0, 3);
    const origPts = mParts.slice(3);
    const filteredPts = origPts.filter((pt) => finalPts.has(pt));
    if (filteredPts.length === 0) return lines;

    const nextLines = [[...header, ...filteredPts].join(' ')];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const ptMatch = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb|extmap):(\d+)(?:\s|\/|$)/i);
      if (ptMatch) {
        if (finalPts.has(ptMatch[1])) {
          nextLines.push(line);
        }
        continue;
      }
      nextLines.push(line);
    }

    return nextLines;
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
    if (!payloadTypes || payloadTypes.size === 0) return lines;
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
      if (CFG.forceOpusOnlyAudio) {
        lines = filterMediaSectionToCodecs(lines, [CFG.opusCodecName], false);
      }
      const opusPts = findCodecPayloadTypes(lines, CFG.opusCodecName);
      if (CFG.applyOpusFmtp && opusPts.size > 0) {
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
      if (CFG.forceH264OnlyVideo) {
        lines = filterMediaSectionToCodecs(lines, ['H264'], true);
      }

      const maxKbps = useFallbackVideo ? CFG.fallbackVideoMaxBitrateKbps : CFG.videoMaxBitrateKbps;
      const maxBps = useFallbackVideo ? CFG.fallbackVideoMaxBitrateBps : CFG.videoMaxBitrateBps;
      const h264Pts = findCodecPayloadTypes(lines, 'H264');

      if (CFG.applyVideoFmtp && h264Pts.size > 0) {
        lines = replaceSectionFmtp(lines, h264Pts, [
          ['x-google-start-bitrate', CFG.videoStartBitrateKbps],
          ['x-google-max-bitrate', maxKbps],
          ['x-google-min-bitrate', CFG.videoMinBitrateKbps],
        ]);
      }

      if (CFG.applyH264Fmtp && h264Pts.size > 0) {
        lines = replaceSectionFmtp(lines, h264Pts, [
          ['level-asymmetry-allowed', '1'],
          ['packetization-mode', CFG.h264PacketizationMode],
          ['profile-level-id', CFG.h264ProfileLevelId],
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

  // --- Dynamic Codec & Encoder Parameter Enforcement ---

  const lockSenderCodecPreferences = (pc, kind) => {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    if (typeof RTCRtpSender?.getCapabilities !== 'function') return;

    try {
      const caps = RTCRtpSender.getCapabilities(kind);
      if (!caps?.codecs?.length) return;

      const wantedMime =
        kind === 'video' ? 'video/H264' : `audio/${CFG.opusCodecName.toLowerCase()}`;
      const matchedCodecs = caps.codecs.filter((c) => {
        const mime = (c.mimeType || '').toLowerCase();
        if (kind === 'video') {
          return mime === wantedMime.toLowerCase();
        }
        return mime === `audio/${CFG.opusCodecName.toLowerCase()}`;
      });

      if (!matchedCodecs.length) return;

      for (const transceiver of pc.getTransceivers()) {
        if (transceiver?.sender?.track?.kind !== kind && transceiver?.receiver?.track?.kind !== kind) {
          continue;
        }
        if (typeof transceiver.setCodecPreferences === 'function') {
          transceiver.setCodecPreferences(matchedCodecs);
        }
      }
    } catch (err) {
      logWarn(`setCodecPreferences (${kind}) warning:`, err);
    }
  };

  const applySenderParams = async (pc, sender) => {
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

    lockSenderCodecPreferences(pc, kind);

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
      if (kind === 'video' && CFG.degradationPreference) {
        nextParams.degradationPreference = CFG.degradationPreference;
      }

      nextParams.encodings = params.encodings.map((enc) => {
        const copy = { ...enc };
        if (CFG.networkPriority) {
          copy.networkPriority = CFG.networkPriority;
        }
        if (kind === 'video') {
          copy.scaleResolutionDownBy = scale;
          copy.maxFramerate = fps;
          copy.maxBitrate = maxBitrate;
        } else if (kind === 'audio') {
          copy.maxBitrate = maxBitrate;
        }
        return copy;
      });

      await sender.setParameters(nextParams);
    } catch (err) {
      logWarn(`setParameters (${kind}) warning:`, err);
    }
  };

  const applyPeerSenders = async (pc) => {
    if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
    if (!hasActiveScreenShareOnPeer(pc)) return;

    const senders = pc.getSenders?.() ?? [];
    for (const sender of senders) {
      await applySenderParams(pc, sender);
    }
  };

  const schedulePeerGuard = (pc) => {
    if (!pc || CFG.reapplySenderGuardMs <= 0 || peerTimers.has(pc)) return;
    const timerId = window.setInterval(() => {
      if (!pc || pc.connectionState === 'closed' || pc.signalingState === 'closed') {
        window.clearInterval(timerId);
        peerTimers.delete(pc);
        return;
      }
      void enqueuePeerTask(pc, () => applyPeerSenders(pc));
    }, CFG.reapplySenderGuardMs);
    peerTimers.set(pc, timerId);
  };

  const maybeOneShotFramerateFallback = async (pc) => {
    if (!CFG.enableLowFpsFallback || peerFallbackDone.get(pc)) return;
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
          await applySenderParams(pc, videoSender);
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
    schedulePeerGuard(pc);

    const origSetLocal = pc.setLocalDescription?.bind(pc);
    const origSetRemote = pc.setRemoteDescription?.bind(pc);
    const origAddTrack = pc.addTrack?.bind(pc);
    const origAddTransceiver = pc.addTransceiver?.bind(pc);

    if (origAddTransceiver) {
      pc.addTransceiver = (trackOrKind, init) => {
        const transceiver = origAddTransceiver(trackOrKind, init);
        const kind = typeof trackOrKind === 'string' ? trackOrKind : trackOrKind?.kind;
        if (kind === 'video' || kind === 'audio') {
          lockSenderCodecPreferences(pc, kind);
        }
        return transceiver;
      };
    }

    if (origSetLocal) {
      pc.setLocalDescription = (desc) =>
        enqueuePeerTask(pc, async () => {
          const targetDesc = desc?.sdp ? maybeMungeDescription(desc, 'local', pc) : desc;
          try {
            const res = await origSetLocal(targetDesc);
            await applyPeerSenders(pc);
            void maybeOneShotFramerateFallback(pc);
            return res;
          } catch (err) {
            if (targetDesc !== desc && desc) {
              logWarn('setLocalDescription munged SDP fallback:', err);
              const res = await origSetLocal(desc);
              await applyPeerSenders(pc);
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
            await applyPeerSenders(pc);
            return res;
          } catch (err) {
            if (targetDesc !== desc && desc) {
              logWarn('setRemoteDescription munged SDP fallback:', err);
              const res = await origSetRemote(desc);
              await applyPeerSenders(pc);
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
        void enqueuePeerTask(pc, () => applySenderParams(pc, sender));
        return sender;
      };
    }

    pc.addEventListener?.('connectionstatechange', () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') {
        const timerId = peerTimers.get(pc);
        if (timerId) {
          window.clearInterval(timerId);
          peerTimers.delete(pc);
        }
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
