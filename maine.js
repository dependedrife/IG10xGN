// ==UserScript==
// @name         Chromium Opus PT 111 Max SDP & 2CH Stereo Panel
// @namespace    https://tampermonkey.net/
// @version      28.0
// @description  Native ES6+ Chromium Tampermonkey userscript for Opus PT 111 SDP munging, 2-channel local/remote stereo output, and full HTML5 iframe panel UI.
// @match        *://*/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';

    const OPUS_PT = '111';

    const MAX_OPUS_111_FMTP = Object.freeze({
        maxaveragebitrate: 384000,
        stereo: 1,
        'sprop-stereo': 2,
        usedtx: 0,
        useinbandfec: 0,
        maxplaybackrate: 48000,
        'sprop-maxplaybackrate': 48000,
        cbr: 1
    });

    const serializeOpus111Fmtp = () =>
        `a=fmtp:${OPUS_PT} ${Object.entries(MAX_OPUS_111_FMTP)
            .map(([key, value]) => `${key}=${value}`)
            .join(';')}`;

    const state = {
        gain: 1.0,
        pan: 0.0,
        highpassEnabled: false,
        widerEnabled: false,
        mirroringEnabled: false,
        collapsed: false
    };

    const audio = {
        ctx: null,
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
        wiredRemoteTracks: new WeakSet()
    };

    const ensureAudioContext = async () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
            return null;
        }

        if (!audio.ctx || audio.ctx.state === 'closed') {
            audio.ctx = new AudioCtx({ sampleRate: 48000 });
            initAudioGraph();
        }

        if (audio.ctx.state === 'suspended') {
            try {
                await audio.ctx.resume();
            } catch (_) {
                // Resumes on next user gesture
            }
        }

        return audio.ctx;
    };

    const initAudioGraph = () => {
        const ctx = audio.ctx;
        if (!ctx) {
            return;
        }

        audio.localLeftHp = ctx.createBiquadFilter();
        audio.localLeftHp.type = 'highpass';
        audio.localLeftHp.frequency.value = state.highpassEnabled ? 430 : 1;
        audio.localLeftHp.Q.value = 0.3333;

        audio.localRightHp = ctx.createBiquadFilter();
        audio.localRightHp.type = 'highpass';
        audio.localRightHp.frequency.value = state.highpassEnabled ? 430 : 1;
        audio.localRightHp.Q.value = 0.3333;

        audio.localLeftAp1 = ctx.createBiquadFilter();
        audio.localLeftAp1.type = 'allpass';
        audio.localLeftAp1.frequency.value = 350;
        audio.localLeftAp1.Q.value = 0.707;

        audio.localLeftAp2 = ctx.createBiquadFilter();
        audio.localLeftAp2.type = 'allpass';
        audio.localLeftAp2.frequency.value = 2200;
        audio.localLeftAp2.Q.value = 0.707;

        audio.localRightAp1 = ctx.createBiquadFilter();
        audio.localRightAp1.type = 'allpass';
        audio.localRightAp1.frequency.value = 650;
        audio.localRightAp1.Q.value = 0.707;

        audio.localRightAp2 = ctx.createBiquadFilter();
        audio.localRightAp2.type = 'allpass';
        audio.localRightAp2.frequency.value = 4100;
        audio.localRightAp2.Q.value = 0.707;

        audio.localLeftGain = ctx.createGain();
        audio.localLeftGain.gain.value = state.gain;

        audio.localRightGain = ctx.createGain();
        audio.localRightGain.gain.value = state.gain;

        audio.localMerger = ctx.createChannelMerger(2);

        audio.localPanner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (audio.localPanner) {
            audio.localPanner.channelCount = 2;
            audio.localPanner.channelCountMode = 'explicit';
            audio.localPanner.pan.value = state.pan;
        }

        audio.localDest = ctx.createMediaStreamDestination();
        audio.localDest.channelCount = 2;
        audio.localDest.channelCountMode = 'explicit';

        // 2-channel remote stereo output path (preserves remote stereo panning)
        audio.remoteMerger = ctx.createChannelMerger(2);

        audio.remotePanner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
        if (audio.remotePanner) {
            audio.remotePanner.channelCount = 2;
            audio.remotePanner.channelCountMode = 'explicit';
            audio.remotePanner.pan.value = state.pan;
        }

        audio.remoteGain = ctx.createGain();
        audio.remoteGain.channelCount = 2;
        audio.remoteGain.channelCountMode = 'explicit';
        audio.remoteGain.gain.value = 1.0;

        if (audio.remotePanner) {
            audio.remoteMerger.connect(audio.remotePanner);
            audio.remotePanner.connect(audio.remoteGain);
        } else {
            audio.remoteMerger.connect(audio.remoteGain);
        }

        audio.remoteGain.connect(ctx.destination);

        reconnectLocalChain();
    };

    const reconnectLocalChain = () => {
        if (!audio.localLeftGain || !audio.localRightGain || !audio.localMerger || !audio.localDest) {
            return;
        }

        const chainNodes = [
            audio.localLeftGain,
            audio.localRightGain,
            audio.localLeftAp1,
            audio.localLeftAp2,
            audio.localRightAp1,
            audio.localRightAp2,
            audio.localMerger,
            audio.localPanner
        ];

        for (const node of chainNodes) {
            if (node) {
                try {
                    node.disconnect();
                } catch (_) {
                    // Ignore already disconnected node
                }
            }
        }

        if (state.widerEnabled) {
            audio.localLeftGain.connect(audio.localLeftAp1);
            audio.localLeftAp1.connect(audio.localLeftAp2);
            audio.localLeftAp2.connect(audio.localMerger, 0, 0);

            audio.localRightGain.connect(audio.localRightAp1);
            audio.localRightAp1.connect(audio.localRightAp2);
            audio.localRightAp2.connect(audio.localMerger, 0, 1);
        } else {
            audio.localLeftGain.connect(audio.localMerger, 0, 0);
            audio.localRightGain.connect(audio.localMerger, 0, 1);
        }

        if (audio.localPanner) {
            audio.localMerger.connect(audio.localPanner);
            audio.localPanner.connect(audio.localDest);
        } else {
            audio.localMerger.connect(audio.localDest);
        }
    };

    const resumeOnGesture = () => {
        if (audio.ctx && audio.ctx.state === 'suspended') {
            audio.ctx.resume().catch(() => {});
        }
    };

    window.addEventListener('pointerdown', resumeOnGesture, { passive: true });
    window.addEventListener('touchstart', resumeOnGesture, { passive: true });
    window.addEventListener('keydown', resumeOnGesture, { passive: true });

    // Local 2-channel getUserMedia interception
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

        navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
            const nextConstraints = { ...constraints };

            if (nextConstraints.audio) {
                const stereoSettings = {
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
                    sampleRate: { ideal: 48000 }
                };

                nextConstraints.audio = typeof nextConstraints.audio === 'object'
                    ? { ...nextConstraints.audio, ...stereoSettings }
                    : stereoSettings;
            }

            const rawStream = await origGetUserMedia(nextConstraints);
            const audioTracks = rawStream.getAudioTracks();
            if (!audioTracks.length) {
                return rawStream;
            }

            const ctx = await ensureAudioContext();
            if (!ctx) {
                return rawStream;
            }

            for (const track of audioTracks) {
                track.enabled = true;
            }

            const source = ctx.createMediaStreamSource(rawStream);
            source.channelCount = 2;
            source.channelCountMode = 'explicit';

            const splitter = ctx.createChannelSplitter(2);
            source.connect(splitter);

            if (state.mirroringEnabled) {
                splitter.connect(audio.localLeftHp, 1);
                splitter.connect(audio.localRightHp, 0);
            } else {
                splitter.connect(audio.localLeftHp, 0);
                splitter.connect(audio.localRightHp, 1);
            }

            audio.localLeftHp.connect(audio.localLeftGain);
            audio.localRightHp.connect(audio.localRightGain);

            reconnectLocalChain();

            for (const outTrack of audio.localDest.stream.getAudioTracks()) {
                outTrack.enabled = true;
            }

            return audio.localDest.stream;
        };
    }

    // Route incoming remote WebRTC audio tracks through a 2-channel stereo path
    const wireRemoteTrack = async (track, stream) => {
        if (!track || track.kind !== 'audio' || audio.wiredRemoteTracks.has(track)) {
            return;
        }
        audio.wiredRemoteTracks.add(track);
        track.enabled = true;

        const ctx = await ensureAudioContext();
        if (!ctx || !audio.remoteMerger) {
            return;
        }

        const remoteStream = stream instanceof MediaStream && stream.getAudioTracks().includes(track)
            ? stream
            : new MediaStream([track]);

        const source = ctx.createMediaStreamSource(remoteStream);
        source.channelCount = 2;
        source.channelCountMode = 'explicit';

        const splitter = ctx.createChannelSplitter(2);
        source.connect(splitter);
        splitter.connect(audio.remoteMerger, 0, 0);
        splitter.connect(audio.remoteMerger, 1, 1);
    };

    // Strict Opus Payload Type 111 SDP munging (ignores all other payload types)
    const mungeSdpOpus111 = (sdp) => {
        if (typeof sdp !== 'string' || !sdp.includes('m=audio')) {
            return sdp;
        }

        const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
        const lines = sdp.split(eol);
        const result = [];
        const fmtpLine = serializeOpus111Fmtp();

        let inAudio = false;
        let saw111Rtpmap = false;
        let saw111Fmtp = false;

        for (const line of lines) {
            if (line.startsWith('m=')) {
                if (inAudio && saw111Rtpmap && !saw111Fmtp) {
                    const idx = result.findIndex((entry) => entry.startsWith(`a=rtpmap:${OPUS_PT} `));
                    if (idx !== -1) {
                        result.splice(idx + 1, 0, fmtpLine);
                    }
                }

                inAudio = line.startsWith('m=audio ');
                saw111Rtpmap = false;
                saw111Fmtp = false;

                if (inAudio) {
                    const parts = line.split(' ');
                    if (parts.length > 3) {
                        const header = parts.slice(0, 3);
                        const pts = parts.slice(3);
                        const pt111Only = pts.includes(OPUS_PT) ? [OPUS_PT] : pts;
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

            const ptAttrMatch = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|$)/);
            if (ptAttrMatch) {
                const pt = ptAttrMatch[1];
                if (pt !== OPUS_PT) {
                    continue;
                }

                if (line.startsWith(`a=rtpmap:${OPUS_PT}`)) {
                    saw111Rtpmap = true;
                    result.push(`a=rtpmap:${OPUS_PT} opus/48000/2`);
                    continue;
                }

                if (line.startsWith(`a=fmtp:${OPUS_PT}`)) {
                    saw111Fmtp = true;
                    result.push(fmtpLine);
                    continue;
                }
            }

            result.push(line);
        }

        if (inAudio && saw111Rtpmap && !saw111Fmtp) {
            const idx = result.findIndex((entry) => entry.startsWith(`a=rtpmap:${OPUS_PT} `));
            if (idx !== -1) {
                result.splice(idx + 1, 0, fmtpLine);
            }
        }

        return result.join(eol);
    };

    if (typeof window.RTCPeerConnection === 'function') {
        const NativeRTCPeerConnection = window.RTCPeerConnection;
        const origSetLocal = NativeRTCPeerConnection.prototype.setLocalDescription;
        const origSetRemote = NativeRTCPeerConnection.prototype.setRemoteDescription;

        NativeRTCPeerConnection.prototype.setLocalDescription = function (desc) {
            if (desc && typeof desc.sdp === 'string') {
                desc = {
                    type: desc.type,
                    sdp: mungeSdpOpus111(desc.sdp)
                };
            }
            return origSetLocal.call(this, desc);
        };

        NativeRTCPeerConnection.prototype.setRemoteDescription = function (desc) {
            if (desc && typeof desc.sdp === 'string') {
                desc = {
                    type: desc.type,
                    sdp: mungeSdpOpus111(desc.sdp)
                };
            }
            return origSetRemote.call(this, desc);
        };

        window.RTCPeerConnection = new Proxy(NativeRTCPeerConnection, {
            construct(target, args) {
                const pc = new target(...args);

                pc.addEventListener('track', (event) => {
                    if (event.track && event.track.kind === 'audio') {
                        const stream = event.streams && event.streams[0] ? event.streams[0] : null;
                        wireRemoteTrack(event.track, stream);
                    }
                });

                pc.addEventListener('connectionstatechange', () => {
                    if (pc.connectionState === 'connected' || pc.connectionState === 'connecting') {
                        for (const receiver of pc.getReceivers()) {
                            if (receiver.track && receiver.track.kind === 'audio') {
                                wireRemoteTrack(receiver.track, null);
                            }
                        }
                    }
                });

                return pc;
            }
        });
    }

    // Full HTML5 Panel UI (renders in top window and any iframe)
    const mountPanelUI = () => {
        if (document.getElementById('opus111-html5-panel')) {
            return;
        }

        const mountRoot = document.body || document.documentElement;
        const styleRoot = document.head || mountRoot;
        if (!mountRoot || !styleRoot) {
            return;
        }

        if (!document.getElementById('opus111-html5-panel-style')) {
            const style = document.createElement('style');
            style.id = 'opus111-html5-panel-style';
            style.textContent = `
                #opus111-html5-panel {
                    position: fixed !important;
                    bottom: 16px !important;
                    right: 12px !important;
                    width: 324px !important;
                    max-width: 92vw !important;
                    background: #12141c !important;
                    border: 1.5px solid #202225 !important;
                    border-top: 3px solid #5865F2 !important;
                    border-radius: 10px !important;
                    color: #e3e5e8 !important;
                    font-family: Consolas, monaco, monospace, system-ui, sans-serif !important;
                    z-index: 2147483647 !important;
                    box-shadow: 0 12px 35px rgba(0, 0, 0, 0.95) !important;
                    overflow: hidden !important;
                    pointer-events: auto !important;
                }
                #o111-panel-header {
                    background: #1a1c23 !important;
                    padding: 10px 12px !important;
                    font-weight: bold !important;
                    font-size: 12px !important;
                    letter-spacing: 0.5px !important;
                    color: #ffffff !important;
                    display: flex !important;
                    justify-content: space-between !important;
                    align-items: center !important;
                    border-bottom: 1px solid #2f3136 !important;
                }
                #o111-panel-toggle {
                    background: #2f3136 !important;
                    border: 1px solid #4f545c !important;
                    color: #ffffff !important;
                    width: 24px !important;
                    height: 24px !important;
                    border-radius: 4px !important;
                    font-weight: bold !important;
                    font-size: 14px !important;
                    cursor: pointer !important;
                    display: flex !important;
                    align-items: center !important;
                    justify-content: center !important;
                }
                #o111-panel-body {
                    padding: 10px !important;
                    display: flex !important;
                    flex-direction: column !important;
                    gap: 8px !important;
                    max-height: 75vh !important;
                    overflow-y: auto !important;
                    background: #12141c !important;
                }
                .o111-panel-card {
                    background: #181a22 !important;
                    border: 1px solid #282b33 !important;
                    border-radius: 6px !important;
                    padding: 8px 10px !important;
                    display: flex !important;
                    flex-direction: column !important;
                    gap: 6px !important;
                }
                .o111-panel-row {
                    display: flex !important;
                    justify-content: space-between !important;
                    align-items: center !important;
                    font-size: 11px !important;
                    font-weight: bold !important;
                    color: #b9bbbe !important;
                }
                .o111-panel-meta {
                    font-size: 10px !important;
                    color: #00ffcc !important;
                    line-height: 1.4 !important;
                    word-break: break-word !important;
                }
                #opus111-html5-panel input[type="range"] {
                    width: 100% !important;
                    height: 6px !important;
                    background: #2f3136 !important;
                    border-radius: 3px !important;
                    accent-color: #5865F2 !important;
                    outline: none !important;
                }
                #o111-gain-input {
                    width: 64px !important;
                    background: #0b0c10 !important;
                    border: 1px solid #4f545c !important;
                    color: #00ffcc !important;
                    text-align: center !important;
                    border-radius: 4px !important;
                    padding: 3px !important;
                    font-size: 12px !important;
                    font-weight: bold !important;
                }
                .o111-presets-grid {
                    display: grid !important;
                    grid-template-columns: repeat(6, 1fr) !important;
                    gap: 3px !important;
                    margin-top: 2px !important;
                }
                .o111-preset-btn {
                    background: #202225 !important;
                    border: 1px solid #36393f !important;
                    color: #b9bbbe !important;
                    padding: 5px 0 !important;
                    font-size: 9px !important;
                    font-weight: bold !important;
                    border-radius: 4px !important;
                    cursor: pointer !important;
                }
                .o111-preset-btn.active {
                    background: #5865F2 !important;
                    color: #ffffff !important;
                    border-color: #7983f5 !important;
                }
                #opus111-html5-panel input[type="checkbox"] {
                    width: 18px !important;
                    height: 18px !important;
                    accent-color: #5865F2 !important;
                    cursor: pointer !important;
                }
                #o111-reset-btn {
                    background: #ed4245 !important;
                    color: #ffffff !important;
                    border: none !important;
                    padding: 8px !important;
                    border-radius: 6px !important;
                    font-weight: bold !important;
                    font-size: 11px !important;
                    cursor: pointer !important;
                    letter-spacing: 0.5px !important;
                }
                #opus111-html5-panel.collapsed #o111-panel-body {
                    display: none !important;
                }
            `;
            styleRoot.appendChild(style);
        }

        const panel = document.createElement('div');
        panel.id = 'opus111-html5-panel';
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', 'Opus Payload Type 111 Stereo Panel');
        panel.innerHTML = `
            <div id="o111-panel-header">
                <span>🎛️ OPUS PT 111 STEREO PANEL</span>
                <button id="o111-panel-toggle" type="button" aria-label="Toggle Panel">-</button>
            </div>
            <div id="o111-panel-body">
                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <span>Opus PT 111 Max Profile</span>
                        <span class="o111-panel-meta">384k • CBR • 2CH</span>
                    </div>
                    <div class="o111-panel-meta">sprop-stereo=2 • maxplaybackrate=48000 • sprop-maxplaybackrate=48000 • usedtx=0 • useinbandfec=0</div>
                </div>

                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <label for="o111-gain-input">Local Stereo Gain</label>
                        <input type="text" id="o111-gain-input" value="${state.gain}" inputmode="decimal">
                    </div>
                    <input type="range" id="o111-gain-slider" min="1" max="20000" step="10" value="${state.gain}">
                    <div class="o111-presets-grid">
                        <button class="o111-preset-btn active" type="button" data-gain="1">1x</button>
                        <button class="o111-preset-btn" type="button" data-gain="100">100x</button>
                        <button class="o111-preset-btn" type="button" data-gain="1000">1k</button>
                        <button class="o111-preset-btn" type="button" data-gain="5000">5k</button>
                        <button class="o111-preset-btn" type="button" data-gain="10000">10k</button>
                        <button class="o111-preset-btn" type="button" data-gain="20000">20k</button>
                    </div>
                </div>

                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <label for="o111-hp-check">430Hz Highpass Filter</label>
                        <input type="checkbox" id="o111-hp-check">
                    </div>
                </div>

                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <label for="o111-mirror-check">Audio Mirroring</label>
                        <input type="checkbox" id="o111-mirror-check">
                    </div>
                </div>

                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <label for="o111-wider-check">Polyverse Wider Effect</label>
                        <input type="checkbox" id="o111-wider-check">
                    </div>
                </div>

                <div class="o111-panel-card">
                    <div class="o111-panel-row">
                        <label for="o111-pan-slider">2CH Stereo Pan</label>
                        <span id="o111-pan-readout">0.00</span>
                    </div>
                    <input type="range" id="o111-pan-slider" min="-1" max="1" step="0.05" value="0">
                </div>

                <button id="o111-reset-btn" type="button">RESET DEFAULTS</button>
            </div>
        `;

        mountRoot.appendChild(panel);

        const gainSlider = document.getElementById('o111-gain-slider');
        const gainInput = document.getElementById('o111-gain-input');
        const panSlider = document.getElementById('o111-pan-slider');
        const panReadout = document.getElementById('o111-pan-readout');
        const hpCheck = document.getElementById('o111-hp-check');
        const mirrorCheck = document.getElementById('o111-mirror-check');
        const widerCheck = document.getElementById('o111-wider-check');
        const resetBtn = document.getElementById('o111-reset-btn');
        const toggleBtn = document.getElementById('o111-panel-toggle');
        const presetButtons = Array.from(document.querySelectorAll('.o111-preset-btn'));

        const setGain = (rawVal) => {
            const parsed = Number.parseFloat(rawVal);
            const clamped = Number.isNaN(parsed) ? 1.0 : Math.max(1, Math.min(20000, parsed));
            state.gain = clamped;

            gainSlider.value = String(clamped);
            gainInput.value = String(clamped);

            if (audio.ctx) {
                const now = audio.ctx.currentTime;
                audio.localLeftGain?.gain.setTargetAtTime(clamped, now, 0.01);
                audio.localRightGain?.gain.setTargetAtTime(clamped, now, 0.01);
            }

            for (const btn of presetButtons) {
                const val = Number.parseInt(btn.getAttribute('data-gain'), 10);
                btn.classList.toggle('active', val === clamped);
            }
        };

        const setPan = (rawVal) => {
            const parsed = Number.parseFloat(rawVal);
            const clamped = Number.isNaN(parsed) ? 0.0 : Math.max(-1, Math.min(1, parsed));
            state.pan = clamped;

            panSlider.value = String(clamped);
            panReadout.textContent = clamped.toFixed(2);

            if (audio.ctx) {
                const now = audio.ctx.currentTime;
                audio.localPanner?.pan.setTargetAtTime(clamped, now, 0.01);
                audio.remotePanner?.pan.setTargetAtTime(clamped, now, 0.01);
            }
        };

        gainSlider.addEventListener('input', (e) => setGain(e.target.value));
        gainInput.addEventListener('change', (e) => setGain(e.target.value));
        panSlider.addEventListener('input', (e) => setPan(e.target.value));

        hpCheck.addEventListener('change', (e) => {
            state.highpassEnabled = Boolean(e.target.checked);
            if (audio.ctx) {
                const now = audio.ctx.currentTime;
                const hz = state.highpassEnabled ? 430 : 1;
                audio.localLeftHp?.frequency.setTargetAtTime(hz, now, 0.01);
                audio.localRightHp?.frequency.setTargetAtTime(hz, now, 0.01);
            }
        });

        mirrorCheck.addEventListener('change', (e) => {
            state.mirroringEnabled = Boolean(e.target.checked);
        });

        widerCheck.addEventListener('change', (e) => {
            state.widerEnabled = Boolean(e.target.checked);
            reconnectLocalChain();
        });

        for (const btn of presetButtons) {
            btn.addEventListener('click', () => setGain(btn.getAttribute('data-gain')));
        }

        resetBtn.addEventListener('click', () => {
            setGain(1.0);
            setPan(0.0);
            hpCheck.checked = false;
            mirrorCheck.checked = false;
            widerCheck.checked = false;
            state.highpassEnabled = false;
            state.mirroringEnabled = false;
            state.widerEnabled = false;
            if (audio.ctx) {
                const now = audio.ctx.currentTime;
                audio.localLeftHp?.frequency.setTargetAtTime(1, now, 0.01);
                audio.localRightHp?.frequency.setTargetAtTime(1, now, 0.01);
            }
            reconnectLocalChain();
        });

        toggleBtn.addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            panel.classList.toggle('collapsed', state.collapsed);
            toggleBtn.textContent = state.collapsed ? '+' : '-';
        });
    };

    mountPanelUI();
    const domObserver = new MutationObserver(() => {
        if (!document.getElementById('opus111-html5-panel') && (document.body || document.documentElement)) {
            mountPanelUI();
        }
    });
    domObserver.observe(document.documentElement || document, { childList: true, subtree: true });
})();