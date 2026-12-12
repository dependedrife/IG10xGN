// ==UserScript==
// @name         Discord Mobile View - EQ-APO Polyverse Wider Loudmic HUD (Opus PT 111 Stereo)
// @namespace    http://tampermonkey.net/
// @version      26.3
// @description  Opus PT 111 focused stereo audio controller with local mic DSP, 2-channel remote stereo output, and full HTML5 HUD.
// @match        https://discord.com/*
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

    const processedRemoteTracks = new WeakSet();
    const routedMediaElements = new WeakSet();

    const ensureStereoContext = async () => {
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!audioCtx || audioCtx.state === 'closed') {
            audioCtx = new AudioContextCtor({ sampleRate: 48000, latencyHint: 'interactive' });
        }

        try {
            const maxCh = audioCtx.destination.maxChannelCount || 2;
            audioCtx.destination.channelCount = Math.min(2, maxCh);
            audioCtx.destination.channelCountMode = 'explicit';
            audioCtx.destination.channelInterpretation = 'speakers';
        } catch (_) {}

        if (audioCtx.state === 'suspended') {
            await audioCtx.resume();
        }

        return audioCtx;
    };

    const unlockAudio = () => {
        if (audioCtx && audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }
    };
    window.addEventListener('touchstart', unlockAudio, { passive: true });
    window.addEventListener('click', unlockAudio, { passive: true });

    const updateRoutingGraph = () => {
        if (!leftGain || !rightGain || !persistentMerger || !audioCtx || !destinationNode) return;

        try {
            leftGain.disconnect();
            rightGain.disconnect();
            leftAp1?.disconnect();
            leftAp2?.disconnect();
            rightAp1?.disconnect();
            rightAp2?.disconnect();
            persistentMerger.disconnect();
            pannerNode?.disconnect();
        } catch (_) {}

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

    // Local microphone interception (2-channel stereo processing)
    const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
        const nextConstraints = constraints ? { ...constraints } : {};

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

            const ctx = await ensureStereoContext();

            const source = ctx.createMediaStreamSource(stream);
            source.channelCount = 2;
            source.channelCountMode = 'explicit';
            source.channelInterpretation = 'speakers';

            const splitter = ctx.createChannelSplitter(2);
            persistentMerger = ctx.createChannelMerger(2);
            destinationNode = ctx.createMediaStreamDestination();
            destinationNode.channelCount = 2;
            destinationNode.channelCountMode = 'explicit';
            destinationNode.channelInterpretation = 'speakers';

            leftHp = ctx.createBiquadFilter();
            leftHp.type = 'highpass';
            leftHp.frequency.value = highpassEnabled ? 430 : 1;
            leftHp.Q.value = 0.3333;

            rightHp = ctx.createBiquadFilter();
            rightHp.type = 'highpass';
            rightHp.frequency.value = highpassEnabled ? 430 : 1;
            rightHp.Q.value = 0.3333;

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

            leftGain = ctx.createGain();
            leftGain.gain.value = currentGain;

            rightGain = ctx.createGain();
            rightGain.gain.value = currentGain;

            pannerNode = typeof ctx.createStereoPanner === 'function'
                ? ctx.createStereoPanner()
                : null;
            if (pannerNode) {
                pannerNode.pan.value = currentPan;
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
        } catch (err) {
            console.error('Stereo audio pipeline routing failed:', err);
            return stream;
        }
    };

    // Route incoming remote audio tracks explicitly as 2-channel stereo to speakers
    const routeRemoteTrackToStereoOutput = async (track, streams = []) => {
        if (!track || track.kind !== 'audio' || processedRemoteTracks.has(track)) return;
        processedRemoteTracks.add(track);
        track.enabled = true;

        try {
            const ctx = await ensureStereoContext();
            const stream = streams[0] instanceof MediaStream ? streams[0] : new MediaStream([track]);
            const remoteSource = ctx.createMediaStreamSource(stream);
            remoteSource.channelCount = 2;
            remoteSource.channelCountMode = 'explicit';
            remoteSource.channelInterpretation = 'speakers';

            const splitter = ctx.createChannelSplitter(2);
            const merger = ctx.createChannelMerger(2);

            remoteSource.connect(splitter);
            // Preserve L->L and R->R stereo separation so remote pans stay intact
            splitter.connect(merger, 0, 0);
            splitter.connect(merger, 1, 1);
            merger.connect(ctx.destination);
        } catch (err) {
            console.error('Remote stereo routing failed:', err);
        }
    };

    // Ensure HTML5 media elements playing remote audio output 2 channels cleanly
    const enforceTwoChannelMediaElement = async (el) => {
        if (!(el instanceof HTMLMediaElement) || routedMediaElements.has(el)) return;
        routedMediaElements.add(el);

        try {
            if (typeof el.setSinkId === 'function') {
                // Keep default speaker output device if selectable
            }
            const ctx = await ensureStereoContext();
            const mediaSource = ctx.createMediaElementSource(el);
            mediaSource.channelCount = 2;
            mediaSource.channelCountMode = 'explicit';
            mediaSource.channelInterpretation = 'speakers';

            const splitter = ctx.createChannelSplitter(2);
            const merger = ctx.createChannelMerger(2);

            mediaSource.connect(splitter);
            splitter.connect(merger, 0, 0);
            splitter.connect(merger, 1, 1);
            merger.connect(ctx.destination);
        } catch (_) {
            // Fallback if element is already captured or cross-origin restricted
        }
    };

    // Frozen Opus PT 111 parameters
    const FROZEN_OPUS_111_SPECS = Object.freeze({
        maxaveragebitrate: 384000,
        stereo: 1,
        'sprop-stereo': 1,
        usedtx: 0,
        useinbandfec: 0,
        maxplaybackrate: 48000,
        cbr: 1
    });

    const getFrozenFmtp111String = () => Object.entries(FROZEN_OPUS_111_SPECS)
        .map(([key, val]) => `${key}=${val}`)
        .join('; ');

    // Strict SDP filter: keep/enforce Opus Payload Type 111 only, strip other audio PTs
    const enforceOpusPt111Only = (sdp) => {
        if (typeof sdp !== 'string' || !sdp.includes('m=audio')) return sdp;

        const lines = sdp.split('\r\n');
        const audioPayloadTypes = new Set();
        let hasPt111 = false;
        let inAudioSection = false;

        for (const line of lines) {
            if (line.startsWith('m=')) {
                inAudioSection = line.startsWith('m=audio ');
                if (inAudioSection) {
                    const parts = line.split(' ');
                    const pts = parts.slice(3);
                    for (const pt of pts) {
                        audioPayloadTypes.add(pt);
                        if (pt === OPUS_PT) {
                            hasPt111 = true;
                        }
                    }
                }
            }
        }

        if (!hasPt111) {
            return sdp;
        }

        const non111AudioPts = new Set(
            [...audioPayloadTypes].filter((pt) => pt !== OPUS_PT)
        );

        const frozenFmtp = getFrozenFmtp111String();
        const filteredLines = [];
        inAudioSection = false;
        let hasRtpmap111 = false;
        let hasFmtp111 = false;

        for (const line of lines) {
            if (line.startsWith('m=')) {
                inAudioSection = line.startsWith('m=audio ');
                if (inAudioSection) {
                    const parts = line.split(' ');
                    const header = parts.slice(0, 3);
                    const keptPts = parts.slice(3).filter((pt) => pt === OPUS_PT);
                    filteredLines.push([...header, ...keptPts].join(' '));
                    continue;
                }
            }

            if (inAudioSection) {
                const ptMatch = line.match(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|;|$)/);
                if (ptMatch && non111AudioPts.has(ptMatch[1])) {
                    continue;
                }

                if (line.startsWith(`a=rtpmap:${OPUS_PT}`)) {
                    hasRtpmap111 = true;
                    filteredLines.push(`a=rtpmap:${OPUS_PT} opus/48000/2`);
                    continue;
                }

                if (line.startsWith(`a=fmtp:${OPUS_PT}`)) {
                    hasFmtp111 = true;
                    filteredLines.push(`a=fmtp:${OPUS_PT} ${frozenFmtp}`);
                    continue;
                }
            }

            filteredLines.push(line);
        }

        if (!hasRtpmap111 || !hasFmtp111) {
            const finalLines = [];
            inAudioSection = false;
            for (const line of filteredLines) {
                if (line.startsWith('m=')) {
                    if (inAudioSection) {
                        if (!hasRtpmap111) finalLines.push(`a=rtpmap:${OPUS_PT} opus/48000/2`);
                        if (!hasFmtp111) finalLines.push(`a=fmtp:${OPUS_PT} ${frozenFmtp}`);
                    }
                    inAudioSection = line.startsWith('m=audio ');
                }
                finalLines.push(line);
            }
            if (inAudioSection) {
                if (!hasRtpmap111) finalLines.push(`a=rtpmap:${OPUS_PT} opus/48000/2`);
                if (!hasFmtp111) finalLines.push(`a=fmtp:${OPUS_PT} ${frozenFmtp}`);
            }
            return finalLines.join('\r\n');
        }

        return filteredLines.join('\r\n');
    };

    const origSetLocalDescription = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = function (sessionDescription) {
        if (sessionDescription?.sdp) {
            sessionDescription = {
                ...sessionDescription,
                sdp: enforceOpusPt111Only(sessionDescription.sdp)
            };
        }
        return origSetLocalDescription.call(this, sessionDescription);
    };

    const origSetRemoteDescription = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (sessionDescription) {
        if (sessionDescription?.sdp) {
            sessionDescription = {
                ...sessionDescription,
                sdp: enforceOpusPt111Only(sessionDescription.sdp)
            };
        }
        return origSetRemoteDescription.call(this, sessionDescription);
    };

    const origPeerConnection = window.RTCPeerConnection;
    if (origPeerConnection) {
        const WrappedPeerConnection = function (...args) {
            const pc = new origPeerConnection(...args);
            pc.addEventListener('track', (event) => {
                if (event.track?.kind === 'audio') {
                    routeRemoteTrackToStereoOutput(event.track, event.streams);
                }
            });
            return pc;
        };
        WrappedPeerConnection.prototype = origPeerConnection.prototype;
        Object.setPrototypeOf(WrappedPeerConnection, origPeerConnection);
        window.RTCPeerConnection = WrappedPeerConnection;
    }

    document.addEventListener('play', (event) => {
        if (event.target instanceof HTMLMediaElement) {
            enforceTwoChannelMediaElement(event.target);
        }
    }, true);

    // Full HTML5 HUD UI
    const createUI = () => {
        if (document.getElementById('discord-audio-hud')) return;

        const container = document.createElement('div');
        container.id = 'discord-audio-hud';
        container.innerHTML = `
            <div id="dah-header">
                <span>🎛️ EQ-APO STEREO RACK (PT 111 • 2CH)</span>
                <button id="dah-minimize" type="button" aria-label="Minimize HUD">-</button>
            </div>
            <div id="dah-body">
                <div class="dah-section">
                    <div class="dah-row-between">
                        <label for="dah-gain-text">Gain Boost (Stereo)</label>
                        <input type="text" id="dah-gain-text" value="1" inputmode="decimal">
                    </div>
                    <input type="range" id="dah-gain-range" min="1" max="20000" step="10" value="1">
                    <div class="dah-presets">
                        <button type="button" class="dah-preset-btn active" data-val="1">1x</button>
                        <button type="button" class="dah-preset-btn" data-val="100">100x</button>
                        <button type="button" class="dah-preset-btn" data-val="1000">1k</button>
                        <button type="button" class="dah-preset-btn" data-val="5000">5k</button>
                        <button type="button" class="dah-preset-btn" data-val="10000">10k</button>
                        <button type="button" class="dah-preset-btn" data-val="20000">20k</button>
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

                <button type="button" id="dah-reset">RESET DEFAULTS</button>
            </div>
        `;

        const style = document.createElement('style');
        style.textContent = `
            #discord-audio-hud {
                position: fixed !important;
                bottom: 16px !important;
                right: 12px !important;
                width: 315px !important;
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
            }
            #dah-header {
                background: #1a1c23 !important;
                padding: 10px 12px !important;
                font-weight: bold !important;
                font-size: 12px !important;
                letter-spacing: 0.5px;
                color: #ffffff !important;
                display: flex !important;
                justify-content: space-between !important;
                align-items: center !important;
                border-bottom: 1px solid #2f3136 !important;
            }
            #dah-minimize {
                background: #2f3136 !important;
                border: 1px solid #4f545c !important;
                color: white !important;
                width: 24px !important;
                height: 24px !important;
                border-radius: 4px !important;
                font-weight: bold !important;
                font-size: 14px !important;
                cursor: pointer !important;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            #dah-body {
                padding: 10px !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 8px !important;
                max-height: 72vh !important;
                overflow-y: auto !important;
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
            input[type="range"] {
                width: 100% !important;
                height: 6px !important;
                background: #2f3136 !important;
                border-radius: 3px !important;
                accent-color: #5865F2 !important;
                outline: none !important;
            }
            #dah-gain-text {
                width: 60px !important;
                background: #0b0c10 !important;
                border: 1px solid #4f545c !important;
                color: #00ffcc !important;
                text-align: center !important;
                border-radius: 4px !important;
                padding: 3px !important;
                font-size: 12px !important;
                font-weight: bold !important;
            }
            .dah-presets {
                display: grid !important;
                grid-template-columns: repeat(6, 1fr) !important;
                gap: 3px !important;
                margin-top: 2px;
            }
            .dah-preset-btn {
                background: #202225 !important;
                border: 1px solid #36393f !important;
                color: #b9bbbe !important;
                padding: 5px 0 !important;
                font-size: 9px !important;
                font-weight: bold !important;
                border-radius: 4px !important;
                cursor: pointer !important;
            }
            .dah-preset-btn.active {
                background: #5865F2 !important;
                color: white !important;
                border-color: #7983f5 !important;
            }
            input[type="checkbox"] {
                width: 18px !important;
                height: 18px !important;
                accent-color: #5865F2 !important;
                cursor: pointer !important;
            }
            #dah-reset {
                background: #ed4245 !important;
                color: white !important;
                border: none !important;
                padding: 8px !important;
                border-radius: 6px !important;
                font-weight: bold !important;
                font-size: 11px !important;
                cursor: pointer !important;
                letter-spacing: 0.5px;
            }
            .minimized #dah-body {
                display: none !important;
            }
        `;

        const targetNode = document.body || document.documentElement;
        if (targetNode) {
            document.head.appendChild(style);
            targetNode.appendChild(container);
        }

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
        const presetBtns = document.querySelectorAll('.dah-preset-btn');

        const updateGain = (val) => {
            let num = Number.parseFloat(val);
            if (Number.isNaN(num)) num = 1.0;
            num = Math.max(1, Math.min(20000, num));

            currentGain = num;
            gainRange.value = num;
            gainText.value = num;

            if (audioCtx) {
                leftGain?.gain.setTargetAtTime(currentGain, audioCtx.currentTime, 0.01);
                rightGain?.gain.setTargetAtTime(currentGain, audioCtx.currentTime, 0.01);
            }

            presetBtns.forEach((btn) => {
                const presetVal = Number.parseInt(btn.getAttribute('data-val'), 10);
                btn.classList.toggle('active', presetVal === num);
            });
        };

        const updatePan = (val) => {
            currentPan = Number.parseFloat(val);
            panRange.value = currentPan;
            panVal.innerText = currentPan.toFixed(2);

            if (pannerNode?.pan && audioCtx) {
                pannerNode.pan.setTargetAtTime(currentPan, audioCtx.currentTime, 0.01);
            }
        };

        gainRange.addEventListener('input', (e) => updateGain(e.target.value));
        gainText.addEventListener('change', (e) => updateGain(e.target.value));
        panRange.addEventListener('input', (e) => updatePan(e.target.value));

        hpToggle.addEventListener('change', (e) => {
            highpassEnabled = e.target.checked;
            if (audioCtx) {
                const targetFreq = highpassEnabled ? 430 : 1;
                leftHp?.frequency.setTargetAtTime(targetFreq, audioCtx.currentTime, 0.01);
                rightHp?.frequency.setTargetAtTime(targetFreq, audioCtx.currentTime, 0.01);
            }
        });

        mirrorToggle.addEventListener('change', (e) => {
            audioMirroringEnabled = e.target.checked;
        });

        widerToggle.addEventListener('change', (e) => {
            widerStereoEnabled = e.target.checked;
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
            updateRoutingGraph();
        });

        let minimized = false;
        minimizeBtn.addEventListener('click', () => {
            minimized = !minimized;
            hud.classList.toggle('minimized', minimized);
            minimizeBtn.innerText = minimized ? '+' : '-';
        });
    };

    const observer = new MutationObserver(() => {
        if (!document.getElementById('discord-audio-hud') && document.body) {
            createUI();
        }
    });
    observer.observe(document, { childList: true, subtree: true });
})();
