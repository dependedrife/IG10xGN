// ==UserScript==
// @name         Opus PT 111 Stereo Rack HUD (Android Chromium)
// @namespace    http://tampermonkey.net/
// @version      27.2
// @description  Android Chromium ES6+ stereo rack focused strictly on Opus Payload Type 111 with 2-channel local/remote stereo output, pan, wider, HPF, mirroring, and iframe-safe HUD.
// @match        *://*/*
// @grant        none
// @license      MIT
// @run-at       document-start
// ==/UserScript==

(() => {
    'use strict';

    const OPUS_PT = '111';

    let audioCtx = null;
    let leftGain = null;
    let rightGain = null;
    let leftHp = null;
    let rightHp = null;
    let pannerNode = null;
    let persistentMerger = null;
    let destinationNode = null;

    let remoteMerger = null;
    let remotePanner = null;
    let remoteGain = null;
    const wiredRemoteTracks = new WeakSet();

    // Wider All-Pass Filter Stages
    let leftAp1 = null;
    let leftAp2 = null;
    let rightAp1 = null;
    let rightAp2 = null;

    let currentGain = 1.0;
    let currentPan = 0.0;
    let highpassEnabled = false;
    let widerStereoEnabled = false;
    let audioMirroringEnabled = false;

    const FROZEN_OPUS_SPECS = Object.freeze({
        maxaveragebitrate: 384000,
        stereo: 1,
        'sprop-stereo': 1,
        usedtx: 0,
        useinbandfec: 0,
        maxplaybackrate: 48000,
        cbr: 1
    });

    const getFrozenFmtpString = () => Object.entries(FROZEN_OPUS_SPECS)
        .map(([key, val]) => `${key}=${val}`)
        .join('; ');

    const ensureAudioCtx = async () => {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) {
            return null;
        }

        if (!audioCtx || audioCtx.state === 'closed') {
            try {
                audioCtx = new AudioContextClass({
                    sampleRate: 48000,
                    latencyHint: 'interactive'
                });
            } catch (_) {
                audioCtx = new AudioContextClass();
            }
            setupRemoteOutputNodes();
        }

        if (audioCtx.state === 'suspended') {
            try {
                await audioCtx.resume();
            } catch (_) {
                // Will unlock on next Android touch/click event
            }
        }

        return audioCtx;
    };

    const setupRemoteOutputNodes = () => {
        if (!audioCtx) {
            return;
        }

        remoteMerger = audioCtx.createChannelMerger(2);
        remotePanner = typeof audioCtx.createStereoPanner === 'function' ? audioCtx.createStereoPanner() : null;
        if (remotePanner) {
            remotePanner.channelCount = 2;
            remotePanner.channelCountMode = 'explicit';
            remotePanner.pan.value = currentPan;
        }

        remoteGain = audioCtx.createGain();
        remoteGain.channelCount = 2;
        remoteGain.channelCountMode = 'explicit';
        remoteGain.gain.value = 1.0;

        if (remotePanner) {
            remoteMerger.connect(remotePanner);
            remotePanner.connect(remoteGain);
        } else {
            remoteMerger.connect(remoteGain);
        }

        remoteGain.connect(audioCtx.destination);
    };

    const connectRemoteAudioTrack = async (track, stream) => {
        if (!track || track.kind !== 'audio' || wiredRemoteTracks.has(track)) {
            return;
        }
        wiredRemoteTracks.add(track);
        track.enabled = true;

        const ctx = await ensureAudioCtx();
        if (!ctx || !remoteMerger) {
            return;
        }

        const targetStream = stream instanceof MediaStream && stream.getAudioTracks().includes(track)
            ? stream
            : new MediaStream([track]);

        const remoteSource = ctx.createMediaStreamSource(targetStream);
        remoteSource.channelCount = 2;
        remoteSource.channelCountMode = 'explicit';

        const remoteSplitter = ctx.createChannelSplitter(2);
        remoteSource.connect(remoteSplitter);
        remoteSplitter.connect(remoteMerger, 0, 0);
        remoteSplitter.connect(remoteMerger, 1, 1);
    };

    // Aggressive Android Chromium audio unlock on touch, tap, key, or visibility change
    const unlockAudio = () => {
        if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        } else if (!audioCtx) {
            ensureAudioCtx().catch(() => {});
        }
    };

    window.addEventListener('touchstart', unlockAudio, { passive: true });
    window.addEventListener('touchend', unlockAudio, { passive: true });
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('click', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
            unlockAudio();
        }
    });

    // Intercept getUserMedia for 2-channel local stereo routing on Android Chromium
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

        navigator.mediaDevices.getUserMedia = async (constraints) => {
            const nextConstraints = { ...(constraints || {}) };

            if (nextConstraints.audio) {
                const apoAudioSettings = {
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
                    googAudioMirroring: audioMirroringEnabled,
                    channelCount: { ideal: 2 },
                    sampleRate: { ideal: 48000 }
                };

                nextConstraints.audio = typeof nextConstraints.audio === 'object'
                    ? { ...nextConstraints.audio, ...apoAudioSettings }
                    : apoAudioSettings;
            }

            const stream = await originalGetUserMedia(nextConstraints);

            try {
                stream.getAudioTracks().forEach((track) => {
                    track.enabled = true;
                });

                const ctx = await ensureAudioCtx();
                if (!ctx) {
                    return stream;
                }

                const source = ctx.createMediaStreamSource(stream);
                source.channelCount = 2;
                source.channelCountMode = 'explicit';

                const splitter = ctx.createChannelSplitter(2);
                persistentMerger = ctx.createChannelMerger(2);
                destinationNode = ctx.createMediaStreamDestination();
                destinationNode.channelCount = 2;
                destinationNode.channelCountMode = 'explicit';

                // Highpass Filters (430Hz crisp punch, Q: 0.3333)
                leftHp = ctx.createBiquadFilter();
                leftHp.type = 'highpass';
                leftHp.frequency.value = highpassEnabled ? 430 : 1;
                leftHp.Q.value = 0.3333;

                rightHp = ctx.createBiquadFilter();
                rightHp.type = 'highpass';
                rightHp.frequency.value = highpassEnabled ? 430 : 1;
                rightHp.Q.value = 0.3333;

                // Polyverse Wider All-Pass Stages
                leftAp1 = ctx.createBiquadFilter();
                leftAp1.type = 'allpass';
                leftAp1.frequency.value = 350;
                leftAp1.Q.value = 0.707;

                leftAp2 = ctx.createBiquadFilter();
                leftAp2.type = 'allpass';
                leftAp2.frequency.value = 2200;
                leftAp2.Q.value = 0.707;

                rightAp1 = ctx.createBiquadFilter();
                rightAp1.type = 'allpass';
                rightAp1.frequency.value = 650;
                rightAp1.Q.value = 0.707;

                rightAp2 = ctx.createBiquadFilter();
                rightAp2.type = 'allpass';
                rightAp2.frequency.value = 4100;
                rightAp2.Q.value = 0.707;

                // Gain Nodes (Up to 20,000x Amplification)
                leftGain = ctx.createGain();
                leftGain.gain.value = currentGain;

                rightGain = ctx.createGain();
                rightGain.gain.value = currentGain;

                if (typeof ctx.createStereoPanner === 'function') {
                    pannerNode = ctx.createStereoPanner();
                    pannerNode.channelCount = 2;
                    pannerNode.channelCountMode = 'explicit';
                    pannerNode.pan.value = currentPan;
                } else {
                    pannerNode = null;
                }

                source.connect(splitter);

                if (audioMirroringEnabled) {
                    splitter.connect(leftHp, 1);
                    splitter.connect(rightHp, 0);
                } else {
                    splitter.connect(leftHp, 0);
                    splitter.connect(rightHp, 1);
                }

                leftHp.connect(leftGain);
                rightHp.connect(rightGain);

                updateRoutingGraph();

                destinationNode.stream.getAudioTracks().forEach((t) => {
                    t.enabled = true;
                });
                return destinationNode.stream;
            } catch (e) {
                console.error('Stereo audio pipeline routing failed:', e);
                return stream;
            }
        };
    }

    const updateRoutingGraph = () => {
        if (!leftGain || !rightGain || !persistentMerger || !audioCtx || !destinationNode) {
            return;
        }

        try {
            leftGain.disconnect();
            rightGain.disconnect();
            leftAp1.disconnect();
            leftAp2.disconnect();
            rightAp1.disconnect();
            rightAp2.disconnect();
            persistentMerger.disconnect();
            if (pannerNode) {
                pannerNode.disconnect();
            }
        } catch (_) {
            // Safe disconnect
        }

        if (widerStereoEnabled) {
            leftGain.connect(leftAp1);
            leftAp1.connect(leftAp2);
            leftAp2.connect(persistentMerger, 0, 0);

            rightGain.connect(rightAp1);
            rightAp1.connect(rightAp2);
            rightAp2.connect(persistentMerger, 0, 1);
        } else {
            leftGain.connect(persistentMerger, 0, 0);
            rightGain.connect(persistentMerger, 0, 1);
        }

        if (pannerNode) {
            persistentMerger.connect(pannerNode);
            pannerNode.connect(destinationNode);
        } else {
            persistentMerger.connect(destinationNode);
        }
    };

    // Strict Opus Payload Type 111 SDP filtering & parameterization (ignoring everything else)
    const modifySdpOpus = (sdp) => {
        if (typeof sdp !== 'string' || !sdp.includes('m=audio')) {
            return sdp;
        }

        const sep = sdp.includes('\r\n') ? '\r\n' : '\n';
        const lines = sdp.split(sep);
        const updatedLines = [];
        const frozenFmtpParams = getFrozenFmtpString();

        let inAudioMedia = false;
        let sawPt111Rtpmap = false;
        let sawPt111Fmtp = false;

        for (const line of lines) {
            if (line.startsWith('m=')) {
                if (inAudioMedia && sawPt111Rtpmap && !sawPt111Fmtp) {
                    const idx = updatedLines.findIndex((l) => l.startsWith(`a=rtpmap:${OPUS_PT} `));
                    if (idx !== -1) {
                        updatedLines.splice(idx + 1, 0, `a=fmtp:${OPUS_PT} ${frozenFmtpParams}`);
                    }
                }

                inAudioMedia = line.startsWith('m=audio ');
                sawPt111Rtpmap = false;
                sawPt111Fmtp = false;

                if (inAudioMedia) {
                    const tokens = line.split(' ');
                    if (tokens.length > 3) {
                        const header = tokens.slice(0, 3);
                        const pts = tokens.slice(3);
                        const only111 = pts.includes(OPUS_PT) ? [OPUS_PT] : pts;
                        updatedLines.push([...header, ...only111].join(' '));
                        continue;
                    }
                }

                updatedLines.push(line);
                continue;
            }

            if (!inAudioMedia) {
                updatedLines.push(line);
                continue;
            }

            const ptLineMatch = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|$)/);
            if (ptLineMatch) {
                const pt = ptLineMatch[1];
                if (pt !== OPUS_PT) {
                    continue;
                }

                if (line.startsWith(`a=rtpmap:${OPUS_PT}`)) {
                    sawPt111Rtpmap = true;
                    updatedLines.push(`a=rtpmap:${OPUS_PT} opus/48000/2`);
                    continue;
                }

                if (line.startsWith(`a=fmtp:${OPUS_PT}`)) {
                    sawPt111Fmtp = true;
                    updatedLines.push(`a=fmtp:${OPUS_PT} ${frozenFmtpParams}`);
                    continue;
                }
            }

            updatedLines.push(line);
        }

        if (inAudioMedia && sawPt111Rtpmap && !sawPt111Fmtp) {
            const idx = updatedLines.findIndex((l) => l.startsWith(`a=rtpmap:${OPUS_PT} `));
            if (idx !== -1) {
                updatedLines.splice(idx + 1, 0, `a=fmtp:${OPUS_PT} ${frozenFmtpParams}`);
            }
        }

        return updatedLines.join(sep);
    };

    if (typeof window.RTCPeerConnection === 'function') {
        const OriginalPC = window.RTCPeerConnection;
        const origSetLocalDescription = OriginalPC.prototype.setLocalDescription;
        const origSetRemoteDescription = OriginalPC.prototype.setRemoteDescription;

        OriginalPC.prototype.setLocalDescription = function (sessionDescription) {
            if (sessionDescription?.sdp) {
                sessionDescription = {
                    type: sessionDescription.type,
                    sdp: modifySdpOpus(sessionDescription.sdp)
                };
            }
            return origSetLocalDescription.call(this, sessionDescription);
        };

        OriginalPC.prototype.setRemoteDescription = function (sessionDescription) {
            if (sessionDescription?.sdp) {
                sessionDescription = {
                    type: sessionDescription.type,
                    sdp: modifySdpOpus(sessionDescription.sdp)
                };
            }
            return origSetRemoteDescription.call(this, sessionDescription);
        };

        window.RTCPeerConnection = new Proxy(OriginalPC, {
            construct(target, args) {
                const pc = new target(...args);

                pc.addEventListener('track', (event) => {
                    if (event.track?.kind === 'audio') {
                        const stream = event.streams?.[0] || null;
                        connectRemoteAudioTrack(event.track, stream);
                    }
                });

                pc.addEventListener('connectionstatechange', () => {
                    if (pc.connectionState === 'connected' || pc.connectionState === 'connecting') {
                        pc.getReceivers().forEach((receiver) => {
                            if (receiver.track?.kind === 'audio') {
                                connectRemoteAudioTrack(receiver.track, null);
                            }
                        });
                    }
                });

                return pc;
            }
        });
    }

    // Touch-friendly Android Chromium HUD UI Injection (top frame + any iframe)
    const createUI = () => {
        if (document.getElementById('discord-audio-hud')) {
            return;
        }

        const targetNode = document.body || document.documentElement;
        const headNode = document.head || targetNode;
        if (!targetNode || !headNode) {
            return;
        }

        const container = document.createElement('div');
        container.id = 'discord-audio-hud';
        container.innerHTML = `
            <div id="dah-header">
                <span>🎛️ OPUS PT 111 STEREO RACK</span>
                <button id="dah-minimize" type="button" aria-label="Minimize HUD">-</button>
            </div>
            <div id="dah-body">
                <div class="dah-section">
                    <div class="dah-row-between">
                        <span>Android Chromium Mode</span>
                        <span id="dah-pt-badge">PT 111 • 2CH STEREO</span>
                    </div>
                </div>

                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-gain-text">Gain Boost (Stereo)</label>
                        <input type="text" id="dah-gain-text" value="${currentGain}" inputmode="decimal">
                    </div>
                    <input type="range" id="dah-gain-range" min="1" max="20000" step="10" value="${currentGain}">
                    <div class="dah-presets">
                        <button class="dah-preset-btn active" type="button" data-val="1">1x</button>
                        <button class="dah-preset-btn" type="button" data-val="100">100x</button>
                        <button class="dah-preset-btn" type="button" data-val="1000">1k</button>
                        <button class="dah-preset-btn" type="button" data-val="5000">5k</button>
                        <button class="dah-preset-btn" type="button" data-val="10000">10k</button>
                        <button class="dah-preset-btn" type="button" data-val="20000">20k</button>
                    </div>
                </div>

                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-hp-toggle">430Hz Highpass Filter</label>
                        <input type="checkbox" id="dah-hp-toggle">
                    </div>
                </div>

                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-mirror-toggle">Audio Mirroring</label>
                        <input type="checkbox" id="dah-mirror-toggle">
                    </div>
                </div>

                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-wider-toggle">Polyverse Wider Effect</label>
                        <input type="checkbox" id="dah-wider-toggle">
                    </div>
                </div>

                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-pan-range">Stereo Balance Pan</label>
                        <span id="dah-pan-val">0.00</span>
                    </div>
                    <input type="range" id="dah-pan-range" min="-1" max="1" step="0.05" value="0">
                </div>

                <button id="dah-reset" type="button">RESET DEFAULTS</button>
            </div>
        `;

        const style = document.createElement('style');
        style.id = 'discord-audio-hud-style';
        style.textContent = `
            #discord-audio-hud {
                position: fixed !important;
                bottom: calc(12px + env(safe-area-inset-bottom, 0px)) !important;
                right: calc(10px + env(safe-area-inset-right, 0px)) !important;
                width: 315px !important;
                max-width: calc(100vw - 20px) !important;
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
                touch-action: manipulation !important;
                -webkit-tap-highlight-color: transparent !important;
            }
            #dah-header {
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
            #dah-minimize {
                background: #2f3136 !important;
                border: 1px solid #4f545c !important;
                color: #ffffff !important;
                width: 30px !important;
                height: 30px !important;
                border-radius: 6px !important;
                font-weight: bold !important;
                font-size: 16px !important;
                cursor: pointer !important;
                display: flex !important;
                align-items: center !important;
                justify-content: center !important;
                touch-action: manipulation !important;
            }
            #dah-body {
                padding: 10px !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 8px !important;
                max-height: 68vh !important;
                overflow-y: auto !important;
                -webkit-overflow-scrolling: touch !important;
                background: #12141c !important;
            }
            .dah-section {
                background: #181a22 !important;
                border: 1px solid #282b33 !important;
                border-radius: 6px !important;
                padding: 8px 10px !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 6px !important;
            }
            .dah-row-between {
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                font-size: 11px !important;
                font-weight: bold !important;
                color: #b9bbbe !important;
            }
            #dah-pt-badge {
                color: #00ffcc !important;
                font-size: 10px !important;
            }
            #discord-audio-hud input[type="range"] {
                width: 100% !important;
                height: 22px !important;
                background: transparent !important;
                accent-color: #5865F2 !important;
                outline: none !important;
                touch-action: pan-x !important;
            }
            #dah-gain-text {
                width: 64px !important;
                background: #0b0c10 !important;
                border: 1px solid #4f545c !important;
                color: #00ffcc !important;
                text-align: center !important;
                border-radius: 4px !important;
                padding: 4px !important;
                font-size: 12px !important;
                font-weight: bold !important;
            }
            .dah-presets {
                display: grid !important;
                grid-template-columns: repeat(6, 1fr) !important;
                gap: 4px !important;
                margin-top: 2px !important;
            }
            .dah-preset-btn {
                background: #202225 !important;
                border: 1px solid #36393f !important;
                color: #b9bbbe !important;
                padding: 7px 0 !important;
                font-size: 10px !important;
                font-weight: bold !important;
                border-radius: 4px !important;
                cursor: pointer !important;
                touch-action: manipulation !important;
            }
            .dah-preset-btn.active {
                background: #5865F2 !important;
                color: #ffffff !important;
                border-color: #7983f5 !important;
            }
            #discord-audio-hud input[type="checkbox"] {
                width: 22px !important;
                height: 22px !important;
                accent-color: #5865F2 !important;
                cursor: pointer !important;
                touch-action: manipulation !important;
            }
            #dah-reset {
                background: #ed4245 !important;
                color: #ffffff !important;
                border: none !important;
                padding: 10px !important;
                border-radius: 6px !important;
                font-weight: bold !important;
                font-size: 11px !important;
                cursor: pointer !important;
                letter-spacing: 0.5px !important;
                touch-action: manipulation !important;
            }
            #discord-audio-hud.minimized #dah-body {
                display: none !important;
            }
        `;

        if (!document.getElementById('discord-audio-hud-style')) {
            headNode.appendChild(style);
        }
        targetNode.appendChild(container);

        const gainRange = document.getElementById('dah-gain-range');
        const gainText = document.getElementById('dah-gain-text');
        const panRange = document.getElementById('dah-pan-range');
        const panVal = document.getElementById('dah-pan-val');
        const hpToggle = document.getElementById('dah-hp-toggle');
        const mirrorToggle = document.getElementById('dah-mirror-toggle');
        const widerToggle = document.getElementById('dah-wider-toggle');
        const resetBtn = document.getElementById('dah-reset');
        const minimizeBtn = document.getElementById('dah-minimize');
        const hud = document.getElementById('discord-audio-hud');
        const presetBtns = Array.from(document.querySelectorAll('.dah-preset-btn'));

        const updateGain = (val) => {
            let num = Number.parseFloat(val);
            if (Number.isNaN(num)) {
                num = 1.0;
            }
            num = Math.max(1, Math.min(20000, num));

            currentGain = num;
            gainRange.value = String(num);
            gainText.value = String(num);

            if (audioCtx) {
                leftGain?.gain.setTargetAtTime(currentGain, audioCtx.currentTime, 0.01);
                rightGain?.gain.setTargetAtTime(currentGain, audioCtx.currentTime, 0.01);
            }

            presetBtns.forEach((btn) => {
                btn.classList.toggle('active', Number.parseInt(btn.getAttribute('data-val'), 10) === num);
            });
        };

        const updatePan = (val) => {
            const parsed = Number.parseFloat(val);
            currentPan = Number.isNaN(parsed) ? 0.0 : Math.max(-1, Math.min(1, parsed));
            panRange.value = String(currentPan);
            panVal.textContent = currentPan.toFixed(2);

            if (audioCtx) {
                pannerNode?.pan.setTargetAtTime(currentPan, audioCtx.currentTime, 0.01);
                remotePanner?.pan.setTargetAtTime(currentPan, audioCtx.currentTime, 0.01);
            }
        };

        gainRange.addEventListener('input', (e) => updateGain(e.target.value));
        gainText.addEventListener('change', (e) => updateGain(e.target.value));
        panRange.addEventListener('input', (e) => updatePan(e.target.value));

        hpToggle.addEventListener('change', (e) => {
            highpassEnabled = Boolean(e.target.checked);
            if (audioCtx) {
                const targetFreq = highpassEnabled ? 430 : 1;
                leftHp?.frequency.setTargetAtTime(targetFreq, audioCtx.currentTime, 0.01);
                rightHp?.frequency.setTargetAtTime(targetFreq, audioCtx.currentTime, 0.01);
            }
        });

        mirrorToggle.addEventListener('change', (e) => {
            audioMirroringEnabled = Boolean(e.target.checked);
        });

        widerToggle.addEventListener('change', (e) => {
            widerStereoEnabled = Boolean(e.target.checked);
            updateRoutingGraph();
        });

        presetBtns.forEach((btn) => {
            btn.addEventListener('click', () => updateGain(btn.getAttribute('data-val')));
        });

        resetBtn.addEventListener('click', () => {
            updateGain(1.0);
            updatePan(0.0);
            hpToggle.checked = false;
            highpassEnabled = false;
            mirrorToggle.checked = false;
            audioMirroringEnabled = false;
            widerToggle.checked = false;
            widerStereoEnabled = false;
            if (audioCtx) {
                leftHp?.frequency.setTargetAtTime(1, audioCtx.currentTime, 0.01);
                rightHp?.frequency.setTargetAtTime(1, audioCtx.currentTime, 0.01);
            }
            updateRoutingGraph();
        });

        let minimized = false;
        minimizeBtn.addEventListener('click', () => {
            minimized = !minimized;
            hud.classList.toggle('minimized', minimized);
            minimizeBtn.textContent = minimized ? '+' : '-';
        });
    };

    // Watchdog mutation observer to maintain HUD injection across router/DOM updates and iframes
    createUI();
    const observer = new MutationObserver(() => {
        if (!document.getElementById('discord-audio-hud') && (document.body || document.documentElement)) {
            createUI();
        }
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
})();
