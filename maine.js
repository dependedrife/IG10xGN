// ==UserScript==
// @name         Chromium Opus PT 111 SDP Munger & 2CH Stereo Iframe HUD
// @namespace    http://tampermonkey.net/
// @version      28.0
// @description  Native ES6+ Chromium Tampermonkey userscript for Opus Payload Type 111 SDP munging (384kbps, stereo, sprop-stereo=1, sprop-maxcapturerate=48000, maxplaybackrate=48000, ptime=10, no DTX/FEC), 2-channel local/remote stereo output, and full HTML5 iframe PANEL UI without RTC stalls.
// @match        *://*/*
// @grant        none
// @license      MIT
// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';

    const OPUS_PT = '111';

    const MAX_OPUS_111_FMTP = Object.freeze({
        minptime: 10,
        maxptime: 10,
        useinbandfec: 0,
        usedtx: 0,
        maxaveragebitrate: 384000,
        maxplaybackrate: 48000,
        'sprop-maxcapturerate': 48000,
        stereo: 1,
        'sprop-stereo': 1,
        cbr: 1
    });

    const state = {
        gain: 1.0,
        pan: 0.0,
        highpassEnabled: false,
        widerEnabled: false,
        mirroringEnabled: false,
        minimized: false
    };

    const audioPipeline = {
        ctx: null,
        localSource: null,
        localSplitter: null,
        localLeftHp: null,
        localRightHp: null,
        localLeftAp1: null,
        localLeftAp2: null,
        localRightAp1: null,
        localRightAp2: null,
        localLeftGain: null,
        localRightGain: null,
        localMerger: null,
        localPanner: null,
        localDest: null,
        remoteMerger: null,
        remotePanner: null,
        remoteGain: null,
        remoteDest: null,
        attachedTracks: new WeakSet()
    };

    const formatPt111Fmtp = () =>
        Object.entries(MAX_OPUS_111_FMTP)
            .map(([k, v]) => `${k}=${v}`)
            .join(';');

    const ensureAudioCtx = async () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
            return null;
        }

        if (!audioPipeline.ctx || audioPipeline.ctx.state === 'closed') {
            audioPipeline.ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
            initStereoOutputNodes();
        }

        if (audioPipeline.ctx.state === 'suspended') {
            try {
                await audioPipeline.ctx.resume();
            } catch (_) {
                // Resumed on next gesture
            }
        }

        return audioPipeline.ctx;
    };

    const initStereoOutputNodes = () => {
        const ctx = audioPipeline.ctx;
        if (!ctx) {
            return;
        }

        // Local 2-channel processing nodes
        audioPipeline.localLeftHp = ctx.createBiquadFilter();
        audioPipeline.localLeftHp.type = 'highpass';
        audioPipeline.localLeftHp.frequency.value = state.highpassEnabled ? 430 : 1;
        audioPipeline.localLeftHp.Q.value = 0.3333;

        audioPipeline.localRightHp = ctx.createBiquadFilter();
        audioPipeline.localRightHp.type = 'highpass';
        audioPipeline.localRightHp.frequency.value = state.highpassEnabled ? 430 : 1;
        audioPipeline.localRightHp.Q.value = 0.3333;

        audioPipeline.localLeftAp1 = ctx.createBiquadFilter();
        audioPipeline.localLeftAp1.type = 'allpass';
        audioPipeline.localLeftAp1.frequency.value = 350;
        audioPipeline.localLeftAp1.Q.value = 0.707;

        audioPipeline.localLeftAp2 = ctx.createBiquadFilter();
        audioPipeline.localLeftAp2.type = 'allpass';
        audioPipeline.localLeftAp2.frequency.value = 2200;
        audioPipeline.localLeftAp2.Q.value = 0.707;

        audioPipeline.localRightAp1 = ctx.createBiquadFilter();
        audioPipeline.localRightAp1.type = 'allpass';
        audioPipeline.localRightAp1.frequency.value = 650;
        audioPipeline.localRightAp1.Q.value = 0.707;

        audioPipeline.localRightAp2 = ctx.createBiquadFilter();
        audioPipeline.localRightAp2.type = 'allpass';
        audioPipeline.localRightAp2.frequency.value = 4100;
        audioPipeline.localRightAp2.Q.value = 0.707;

        audioPipeline.localLeftGain = ctx.createGain();
        audioPipeline.localLeftGain.channelCount = 2;
        audioPipeline.localLeftGain.channelCountMode = 'explicit';
        audioPipeline.localLeftGain.gain.value = state.gain;

        audioPipeline.localRightGain = ctx.createGain();
        audioPipeline.localRightGain.channelCount = 2;
        audioPipeline.localRightGain.channelCountMode = 'explicit';
        audioPipeline.localRightGain.gain.value = state.gain;

        audioPipeline.localMerger = ctx.createChannelMerger(2);
        audioPipeline.localPanner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (audioPipeline.localPanner) {
            audioPipeline.localPanner.channelCount = 2;
            audioPipeline.localPanner.channelCountMode = 'explicit';
            audioPipeline.localPanner.pan.value = state.pan;
        }

        audioPipeline.localDest = ctx.createMediaStreamDestination();
        audioPipeline.localDest.channelCount = 2;
        audioPipeline.localDest.channelCountMode = 'explicit';

        // Remote 2-channel stereo output chain (preserves stereo pans to output)
        audioPipeline.remoteMerger = ctx.createChannelMerger(2);
        audioPipeline.remotePanner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (audioPipeline.remotePanner) {
            audioPipeline.remotePanner.channelCount = 2;
            audioPipeline.remotePanner.channelCountMode = 'explicit';
            audioPipeline.remotePanner.pan.value = state.pan;
        }

        audioPipeline.remoteGain = ctx.createGain();
        audioPipeline.remoteGain.channelCount = 2;
        audioPipeline.remoteGain.channelCountMode = 'explicit';
        audioPipeline.remoteGain.gain.value = 1.0;

        audioPipeline.remoteDest = ctx.createMediaStreamDestination();
        audioPipeline.remoteDest.channelCount = 2;
        audioPipeline.remoteDest.channelCountMode = 'explicit';

        if (audioPipeline.remotePanner) {
            audioPipeline.remoteMerger.connect(audioPipeline.remotePanner);
            audioPipeline.remotePanner.connect(audioPipeline.remoteGain);
        } else {
            audioPipeline.remoteMerger.connect(audioPipeline.remoteGain);
        }

        audioPipeline.remoteGain.connect(ctx.destination);
        audioPipeline.remoteGain.connect(audioPipeline.remoteDest);

        wireLocalGraph();
    };

    const wireLocalGraph = () => {
        if (
            !audioPipeline.ctx ||
            !audioPipeline.localLeftGain ||
            !audioPipeline.localRightGain ||
            !audioPipeline.localMerger ||
            !audioPipeline.localDest
        ) {
            return;
        }

        const nodes = [
            audioPipeline.localLeftGain,
            audioPipeline.localRightGain,
            audioPipeline.localLeftAp1,
            audioPipeline.localLeftAp2,
            audioPipeline.localRightAp1,
            audioPipeline.localRightAp2,
            audioPipeline.localMerger,
            audioPipeline.localPanner
        ];

        for (const node of nodes) {
            if (node) {
                try {
                    node.disconnect();
                } catch (_) {
                    // Ignore disconnected node
                }
            }
        }

        if (state.widerEnabled) {
            audioPipeline.localLeftGain.connect(audioPipeline.localLeftAp1);
            audioPipeline.localLeftAp1.connect(audioPipeline.localLeftAp2);
            audioPipeline.localLeftAp2.connect(audioPipeline.localMerger, 0, 0);

            audioPipeline.localRightGain.connect(audioPipeline.localRightAp1);
            audioPipeline.localRightAp1.connect(audioPipeline.localRightAp2);
            audioPipeline.localRightAp2.connect(audioPipeline.localMerger, 0, 1);
        } else {
            audioPipeline.localLeftGain.connect(audioPipeline.localMerger, 0, 0);
            audioPipeline.localRightGain.connect(audioPipeline.localMerger, 0, 1);
        }

        if (audioPipeline.localPanner) {
            audioPipeline.localMerger.connect(audioPipeline.localPanner);
            audioPipeline.localPanner.connect(audioPipeline.localDest);
        } else {
            audioPipeline.localMerger.connect(audioPipeline.localDest);
        }
    };

    const unlockOnGesture = () => {
        if (audioPipeline.ctx && audioPipeline.ctx.state === 'suspended') {
            audioPipeline.ctx.resume().catch(() => {});
        }
    };

    window.addEventListener('pointerdown', unlockOnGesture, { passive: true });
    window.addEventListener('touchstart', unlockOnGesture, { passive: true });
    window.addEventListener('keydown', unlockOnGesture, { passive: true });

    // Local 2-channel stereo capture via getUserMedia
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

        navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
            const nextConstraints = { ...constraints };

            if (nextConstraints.audio) {
                const stereoConstraints = {
                    echoCancellation: false,
                    googEchoCancellation: false,
                    googEchoCancellation2: false,
                    autoGainControl: false,
                    googAutoGainControl: false,
                    googAutoGainControl2: false,
                    noiseSuppression: false,
                    googNoiseSuppression: false,
                    googNoiseSuppression2: false,
                    googHighpassFilter: false,
                    googNullishAudioProcessing: false,
                    googExperimentalNoiseSuppression: false,
                    googExperimentalEchoCancellation: false,
                    googAudioMirroring: state.mirroringEnabled,
                    channelCount: { exact: 2 },
                    sampleRate: { ideal: 48000 },
                    sampleSize: { ideal: 16 }
                };

                nextConstraints.audio = typeof nextConstraints.audio === 'object'
                    ? { ...nextConstraints.audio, ...stereoConstraints }
                    : stereoConstraints;
            }

            const stream = await origGetUserMedia(nextConstraints);
            const audioTracks = stream.getAudioTracks();
            if (!audioTracks.length) {
                return stream;
            }

            const ctx = await ensureAudioCtx();
            if (!ctx) {
                return stream;
            }

            for (const track of audioTracks) {
                track.enabled = true;
            }

            audioPipeline.localSource = ctx.createMediaStreamSource(stream);
            audioPipeline.localSource.channelCount = 2;
            audioPipeline.localSource.channelCountMode = 'explicit';

            audioPipeline.localSplitter = ctx.createChannelSplitter(2);
            audioPipeline.localSource.connect(audioPipeline.localSplitter);

            if (state.mirroringEnabled) {
                audioPipeline.localSplitter.connect(audioPipeline.localLeftHp, 1);
                audioPipeline.localSplitter.connect(audioPipeline.localRightHp, 0);
            } else {
                audioPipeline.localSplitter.connect(audioPipeline.localLeftHp, 0);
                audioPipeline.localSplitter.connect(audioPipeline.localRightHp, 1);
            }

            audioPipeline.localLeftHp.connect(audioPipeline.localLeftGain);
            audioPipeline.localRightHp.connect(audioPipeline.localRightGain);

            wireLocalGraph();

            for (const outTrack of audioPipeline.localDest.stream.getAudioTracks()) {
                outTrack.enabled = true;
            }

            return audioPipeline.localDest.stream;
        };
    }

    // Remote 2-channel stereo routing so stereo pans from peers/streams are heard
    const routeRemoteAudioTrack = async (track, stream) => {
        if (!track || track.kind !== 'audio' || audioPipeline.attachedTracks.has(track)) {
            return;
        }
        audioPipeline.attachedTracks.add(track);
        track.enabled = true;

        const ctx = await ensureAudioCtx();
        if (!ctx || !audioPipeline.remoteMerger) {
            return;
        }

        const singleStream = stream instanceof MediaStream && stream.getAudioTracks().includes(track)
            ? stream
            : new MediaStream([track]);

        const remoteSource = ctx.createMediaStreamSource(singleStream);
        remoteSource.channelCount = 2;
        remoteSource.channelCountMode = 'explicit';

        const remoteSplitter = ctx.createChannelSplitter(2);
        remoteSource.connect(remoteSplitter);
        remoteSplitter.connect(audioPipeline.remoteMerger, 0, 0);
        remoteSplitter.connect(audioPipeline.remoteMerger, 1, 1);
    };

    // Strict Opus Payload Type 111 SDP munger (10ms ptime, 384kbps, stereo, sprop-stereo=1, sprop-maxcapturerate=48000, maxplaybackrate=48000, no DTX/FEC)
    const mungeSdpOpus111 = (sdp) => {
        if (typeof sdp !== 'string' || !sdp.includes('m=audio')) {
            return sdp;
        }

        const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
        const lines = sdp.split(eol);
        const result = [];
        const fmtpLine = `a=fmtp:${OPUS_PT} ${formatPt111Fmtp()}`;
        const rtpmapLine = `a=rtpmap:${OPUS_PT} opus/48000/2`;
        const ptimeLine = 'a=ptime:10';
        const maxptimeLine = 'a=maxptime:10';

        let inAudio = false;
        let hasRtpmap111 = false;
        let hasFmtp111 = false;
        let hasPtime = false;
        let hasMaxPtime = false;

        const finalizeAudioSection = () => {
            if (!hasRtpmap111) {
                return;
            }
            const rtpmapIdx = result.findIndex((l) => l.startsWith(`a=rtpmap:${OPUS_PT} `));
            if (rtpmapIdx !== -1) {
                if (!hasFmtp111) {
                    result.splice(rtpmapIdx + 1, 0, fmtpLine);
                }
                const insertAfterFmtp = result.findIndex((l) => l.startsWith(`a=fmtp:${OPUS_PT} `));
                const anchorIdx = insertAfterFmtp !== -1 ? insertAfterFmtp + 1 : rtpmapIdx + 1;
                if (!hasPtime) {
                    result.splice(anchorIdx, 0, ptimeLine);
                }
                if (!hasMaxPtime) {
                    result.splice(anchorIdx + (hasPtime ? 0 : 1), 0, maxptimeLine);
                }
            }
        };

        for (const line of lines) {
            if (line.startsWith('m=')) {
                if (inAudio) {
                    finalizeAudioSection();
                }

                inAudio = line.startsWith('m=audio ');
                hasRtpmap111 = false;
                hasFmtp111 = false;
                hasPtime = false;
                hasMaxPtime = false;

                if (inAudio) {
                    const parts = line.split(' ');
                    if (parts.length > 3) {
                        const header = parts.slice(0, 3);
                        const payloads = parts.slice(3);
                        const pt111Only = payloads.includes(OPUS_PT) ? [OPUS_PT] : payloads;
                        result.push([...header, ...pt111Only].join(' '));
                        continue;
                    }
                }

                result.push(line);
                continue;
            }

            if (!inAudio) {
                result.push(line);
                continue;
            }

            // Strip any non-111 codec attributes inside m=audio
            const ptMatch = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|$)/);
            if (ptMatch) {
                if (ptMatch[1] !== OPUS_PT) {
                    continue;
                }
                if (line.startsWith(`a=rtpmap:${OPUS_PT}`)) {
                    hasRtpmap111 = true;
                    result.push(rtpmapLine);
                    continue;
                }
                if (line.startsWith(`a=fmtp:${OPUS_PT}`)) {
                    hasFmtp111 = true;
                    result.push(fmtpLine);
                    continue;
                }
            }

            if (line.startsWith('a=ptime:')) {
                hasPtime = true;
                result.push(ptimeLine);
                continue;
            }

            if (line.startsWith('a=maxptime:')) {
                hasMaxPtime = true;
                result.push(maxptimeLine);
                continue;
            }

            result.push(line);
        }

        if (inAudio) {
            finalizeAudioSection();
        }

        return result.join(eol);
    };

    // Non-blocking RTCPeerConnection SDP munging & sender/receiver 10ms/2CH tuning without RTC stalls
    const applySenderOpus111Parameters = async (pc) => {
        if (!pc || typeof pc.getSenders !== 'function') {
            return;
        }
        for (const sender of pc.getSenders()) {
            if (!sender.track || sender.track.kind !== 'audio' || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
                continue;
            }
            try {
                const params = sender.getParameters();
                if (!Array.isArray(params.encodings) || params.encodings.length === 0) {
                    params.encodings = [{}];
                }
                for (const enc of params.encodings) {
                    enc.maxBitrate = 384000;
                    enc.dtx = 'disabled';
                    enc.ptime = 10;
                }
                await sender.setParameters(params);
            } catch (_) {
                // Avoid stalling connection if parameters are locked
            }
        }
    };

    if (typeof window.RTCPeerConnection === 'function') {
        const NativeRTCPeerConnection = window.RTCPeerConnection;
        const origSetLocalDescription = NativeRTCPeerConnection.prototype.setLocalDescription;
        const origSetRemoteDescription = NativeRTCPeerConnection.prototype.setRemoteDescription;
        const origCreateOffer = NativeRTCPeerConnection.prototype.createOffer;
        const origCreateAnswer = NativeRTCPeerConnection.prototype.createAnswer;

        NativeRTCPeerConnection.prototype.createOffer = function (...args) {
            return origCreateOffer.apply(this, args).then((desc) => {
                if (desc && typeof desc.sdp === 'string') {
                    return {
                        type: desc.type,
                        sdp: mungeSdpOpus111(desc.sdp)
                    };
                }
                return desc;
            });
        };

        NativeRTCPeerConnection.prototype.createAnswer = function (...args) {
            return origCreateAnswer.apply(this, args).then((desc) => {
                if (desc && typeof desc.sdp === 'string') {
                    return {
                        type: desc.type,
                        sdp: mungeSdpOpus111(desc.sdp)
                    };
                }
                return desc;
            });
        };

        NativeRTCPeerConnection.prototype.setLocalDescription = function (desc, ...rest) {
            let nextDesc = desc;
            if (desc && typeof desc.sdp === 'string') {
                nextDesc = {
                    type: desc.type,
                    sdp: mungeSdpOpus111(desc.sdp)
                };
            }
            const promise = origSetLocalDescription.call(this, nextDesc, ...rest);
            if (promise && typeof promise.then === 'function') {
                promise.then(() => applySenderOpus111Parameters(this)).catch(() => {});
            }
            return promise;
        };

        NativeRTCPeerConnection.prototype.setRemoteDescription = function (desc, ...rest) {
            let nextDesc = desc;
            if (desc && typeof desc.sdp === 'string') {
                nextDesc = {
                    type: desc.type,
                    sdp: mungeSdpOpus111(desc.sdp)
                };
            }
            return origSetRemoteDescription.call(this, nextDesc, ...rest);
        };

        window.RTCPeerConnection = new Proxy(NativeRTCPeerConnection, {
            construct(target, args) {
                const pc = new target(...args);

                pc.addEventListener('track', (event) => {
                    if (event.track && event.track.kind === 'audio') {
                        const stream = event.streams && event.streams[0] ? event.streams[0] : null;
                        routeRemoteAudioTrack(event.track, stream);
                    }
                });

                pc.addEventListener('connectionstatechange', () => {
                    if (pc.connectionState === 'connected' || pc.connectionState === 'connecting') {
                        applySenderOpus111Parameters(pc);
                        for (const receiver of pc.getReceivers()) {
                            if (receiver.track && receiver.track.kind === 'audio') {
                                routeRemoteAudioTrack(receiver.track, null);
                            }
                        }
                    }
                });

                return pc;
            }
        });
    }

    // Full HTML5 PANEL UI (renders in top document and inside any iframe)
    const createPanelUI = () => {
        if (document.getElementById('opus111-iframe-panel')) {
            return;
        }

        const root = document.body || document.documentElement;
        const head = document.head || root;
        if (!root || !head) {
            return;
        }

        const style = document.createElement('style');
        style.id = 'opus111-iframe-panel-style';
        style.textContent = `
            #opus111-iframe-panel {
                position: fixed !important;
                bottom: 16px !important;
                right: 12px !important;
                width: 326px !important;
                max-width: 94vw !important;
                background: #10131a !important;
                border: 1.5px solid #232734 !important;
                border-top: 3px solid #5865F2 !important;
                border-radius: 10px !important;
                color: #e6e8ee !important;
                font-family: Consolas, monaco, monospace, system-ui, sans-serif !important;
                z-index: 2147483647 !important;
                box-shadow: 0 14px 36px rgba(0, 0, 0, 0.92) !important;
                overflow: hidden !important;
                pointer-events: auto !important;
            }
            #o111p-header {
                background: #171b26 !important;
                padding: 10px 12px !important;
                font-weight: 700 !important;
                font-size: 12px !important;
                letter-spacing: 0.4px !important;
                color: #ffffff !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                border-bottom: 1px solid #292e3d !important;
            }
            #o111p-toggle-min {
                background: #252b3b !important;
                border: 1px solid #434c66 !important;
                color: #ffffff !important;
                width: 24px !important;
                height: 24px !important;
                border-radius: 5px !important;
                font-weight: 700 !important;
                font-size: 14px !important;
                line-height: 1 !important;
                cursor: pointer !important;
            }
            #o111p-body {
                padding: 10px !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 8px !important;
                max-height: 76vh !important;
                overflow-y: auto !important;
                background: #10131a !important;
            }
            .o111p-card {
                background: #161a24 !important;
                border: 1px solid #252b3b !important;
                border-radius: 7px !important;
                padding: 8px 10px !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 6px !important;
            }
            .o111p-row {
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                font-size: 11px !important;
                font-weight: 700 !important;
                color: #c5cad6 !important;
            }
            .o111p-pill {
                color: #00f5c4 !important;
                font-size: 10px !important;
                font-weight: 700 !important;
            }
            #opus111-iframe-panel input[type="range"] {
                width: 100% !important;
                height: 6px !important;
                background: #262c3d !important;
                border-radius: 3px !important;
                accent-color: #5865F2 !important;
                outline: none !important;
            }
            #o111p-gain-input {
                width: 68px !important;
                background: #0a0c12 !important;
                border: 1px solid #3f4863 !important;
                color: #00f5c4 !important;
                text-align: center !important;
                border-radius: 4px !important;
                padding: 3px !important;
                font-size: 12px !important;
                font-weight: 700 !important;
            }
            .o111p-presets {
                display: grid !important;
                grid-template-columns: repeat(6, 1fr) !important;
                gap: 4px !important;
                margin-top: 2px !important;
            }
            .o111p-preset {
                background: #1e2330 !important;
                border: 1px solid #32394f !important;
                color: #c5cad6 !important;
                padding: 5px 0 !important;
                font-size: 9px !important;
                font-weight: 700 !important;
                border-radius: 4px !important;
                cursor: pointer !important;
            }
            .o111p-preset.active {
                background: #5865F2 !important;
                border-color: #7d87f7 !important;
                color: #ffffff !important;
            }
            #opus111-iframe-panel input[type="checkbox"] {
                width: 18px !important;
                height: 18px !important;
                accent-color: #5865F2 !important;
                cursor: pointer !important;
            }
            #o111p-reset {
                background: #ed4245 !important;
                color: #ffffff !important;
                border: none !important;
                padding: 8px !important;
                border-radius: 6px !important;
                font-weight: 700 !important;
                font-size: 11px !important;
                letter-spacing: 0.5px !important;
                cursor: pointer !important;
            }
            #opus111-iframe-panel.minimized #o111p-body {
                display: none !important;
            }
        `;

        const panel = document.createElement('div');
        panel.id = 'opus111-iframe-panel';
        panel.innerHTML = `
            <div id="o111p-header">
                <span>🎛️ OPUS PT 111 • 10MS • 2CH PANEL</span>
                <button id="o111p-toggle-min" type="button" aria-label="Minimize Panel">-</button>
            </div>
            <div id="o111p-body">
                <div class="o111p-card">
                    <div class="o111p-row">
                        <span>PT 111 SDP Profile</span>
                        <span class="o111p-pill">384k • 48k • 10ms • 2CH</span>
                    </div>
                </div>

                <div class="o111p-card">
                    <div class="o111p-row">
                        <label for="o111p-gain-input">Gain Boost (2CH)</label>
                        <input id="o111p-gain-input" type="text" value="${state.gain}" inputmode="decimal">
                    </div>
                    <input id="o111p-gain-range" type="range" min="1" max="20000" step="10" value="${state.gain}">
                    <div class="o111p-presets">
                        <button class="o111p-preset active" type="button" data-val="1">1x</button>
                        <button class="o111p-preset" type="button" data-val="100">100x</button>
                        <button class="o111p-preset" type="button" data-val="1000">1k</button>
                        <button class="o111p-preset" type="button" data-val="5000">5k</button>
                        <button class="o111p-preset" type="button" data-val="10000">10k</button>
                        <button class="o111p-preset" type="button" data-val="20000">20k</button>
                    </div>
                </div>

                <div class="o111p-card">
                    <div class="o111p-row">
                        <label for="o111p-hp">430Hz Highpass Filter</label>
                        <input id="o111p-hp" type="checkbox">
                    </div>
                </div>

                <div class="o111p-card">
                    <div class="o111p-row">
                        <label for="o111p-mirror">Audio Mirroring</label>
                        <input id="o111p-mirror" type="checkbox">
                    </div>
                </div>

                <div class="o111p-card">
                    <div class="o111p-row">
                        <label for="o111p-wider">Polyverse Wider Effect</label>
                        <input id="o111p-wider" type="checkbox">
                    </div>
                </div>

                <div class="o111p-card">
                    <div class="o111p-row">
                        <label for="o111p-pan">Stereo Balance Pan (2CH)</label>
                        <span id="o111p-pan-val">0.00</span>
                    </div>
                    <input id="o111p-pan" type="range" min="-1" max="1" step="0.05" value="0">
                </div>

                <button id="o111p-reset" type="button">RESET DEFAULTS</button>
            </div>
        `;

        if (!document.getElementById('opus111-iframe-panel-style')) {
            head.appendChild(style);
        }
        root.appendChild(panel);

        const gainRange = document.getElementById('o111p-gain-range');
        const gainInput = document.getElementById('o111p-gain-input');
        const panRange = document.getElementById('o111p-pan');
        const panVal = document.getElementById('o111p-pan-val');
        const hpCheckbox = document.getElementById('o111p-hp');
        const mirrorCheckbox = document.getElementById('o111p-mirror');
        const widerCheckbox = document.getElementById('o111p-wider');
        const resetBtn = document.getElementById('o111p-reset');
        const minBtn = document.getElementById('o111p-toggle-min');
        const presetButtons = Array.from(document.querySelectorAll('.o111p-preset'));

        const setGain = (raw) => {
            let num = Number.parseFloat(raw);
            if (Number.isNaN(num)) {
                num = 1.0;
            }
            const clamped = Math.max(1, Math.min(20000, num));
            state.gain = clamped;

            gainRange.value = String(clamped);
            gainInput.value = String(clamped);

            if (audioPipeline.ctx) {
                const t = audioPipeline.ctx.currentTime;
                audioPipeline.localLeftGain?.gain.setTargetAtTime(clamped, t, 0.01);
                audioPipeline.localRightGain?.gain.setTargetAtTime(clamped, t, 0.01);
            }

            for (const btn of presetButtons) {
                const preset = Number.parseInt(btn.getAttribute('data-val'), 10);
                btn.classList.toggle('active', preset === clamped);
            }
        };

        const setPan = (raw) => {
            const parsed = Number.parseFloat(raw);
            const clamped = Number.isNaN(parsed) ? 0.0 : Math.max(-1, Math.min(1, parsed));
            state.pan = clamped;

            panRange.value = String(clamped);
            panVal.textContent = clamped.toFixed(2);

            if (audioPipeline.ctx) {
                const t = audioPipeline.ctx.currentTime;
                audioPipeline.localPanner?.pan.setTargetAtTime(clamped, t, 0.01);
                audioPipeline.remotePanner?.pan.setTargetAtTime(clamped, t, 0.01);
            }
        };

        gainRange.addEventListener('input', (e) => setGain(e.target.value));
        gainInput.addEventListener('change', (e) => setGain(e.target.value));
        panRange.addEventListener('input', (e) => setPan(e.target.value));

        hpCheckbox.addEventListener('change', (e) => {
            state.highpassEnabled = Boolean(e.target.checked);
            if (audioPipeline.ctx) {
                const freq = state.highpassEnabled ? 430 : 1;
                const t = audioPipeline.ctx.currentTime;
                audioPipeline.localLeftHp?.frequency.setTargetAtTime(freq, t, 0.01);
                audioPipeline.localRightHp?.frequency.setTargetAtTime(freq, t, 0.01);
            }
        });

        mirrorCheckbox.addEventListener('change', (e) => {
            state.mirroringEnabled = Boolean(e.target.checked);
        });

        widerCheckbox.addEventListener('change', (e) => {
            state.widerEnabled = Boolean(e.target.checked);
            wireLocalGraph();
        });

        for (const btn of presetButtons) {
            btn.addEventListener('click', () => setGain(btn.getAttribute('data-val')));
        }

        resetBtn.addEventListener('click', () => {
            setGain(1.0);
            setPan(0.0);
            hpCheckbox.checked = false;
            mirrorCheckbox.checked = false;
            widerCheckbox.checked = false;
            state.highpassEnabled = false;
            state.mirroringEnabled = false;
            state.widerEnabled = false;

            if (audioPipeline.ctx) {
                const t = audioPipeline.ctx.currentTime;
                audioPipeline.localLeftHp?.frequency.setTargetAtTime(1, t, 0.01);
                audioPipeline.localRightHp?.frequency.setTargetAtTime(1, t, 0.01);
            }
            wireLocalGraph();
        });

        minBtn.addEventListener('click', () => {
            state.minimized = !state.minimized;
            panel.classList.toggle('minimized', state.minimized);
            minBtn.textContent = state.minimized ? '+' : '-';
        });
    };

    createPanelUI();
    const observer = new MutationObserver(() => {
        if (!document.getElementById('opus111-iframe-panel') && (document.body || document.documentElement)) {
            createPanelUI();
        }
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
})();