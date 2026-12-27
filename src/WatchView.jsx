import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useEffectEvent } from 'react';
import { useSocket } from './context/SocketContext';
import { getDevice, resetDevice, socketRequest } from './lib/mediasoupClient';
import { createFmp4RelayPlayer } from './lib/fmp4RelayPlayer';
import {
    hasWebRtcReceiveCodec,
    isAv1PlaybackUnsupported,
    isDirectVideoUnlikely,
    shouldPreferRelayPlayback,
    RELAY_PLAYBACK_UNSUPPORTED_MESSAGE,
    canPlayRelayFormat,
    createRelayMediaSource,
    isRelayPlaybackUnsupported,
    prepareSourceBufferForGeneration,
} from './lib/watchPlaybackMode.mjs';
import { summarizeConnectionQuality } from './lib/connectionQuality.mjs';
import { createLifecycleController } from './lib/lifecycleController.mjs';
import { useViewerSessionController } from './hooks/useViewerSessionController';
import UserErrorAlert from './components/UserErrorAlert';
import StatusPill from './components/StatusPill';
import { describeViewerStatus } from './lib/viewerStatus.mjs';
import { normalizeRoomCode, extractRoomCode, formatRoomCode } from './lib/roomCode.mjs';
import { getLocalStorageSafely, isManualStartRequested, isMediaDebugEnabled } from './lib/mediaDebug.mjs';
import { getSessionStorageSafely, takeJoinIntent } from './lib/joinIntent.mjs';
import {
    assertAttemptCurrent,
    beginPlaybackAttempt,
    createRecoveryGuard,
    isAttemptCurrent,
    isSupersededAttemptError,
    recoverPlayback,
    SupersededAttemptError,
    waitForTransportConnected,
    withDeadline,
} from './lib/playbackAttempt.mjs';
import { createSubscriptionLedger, emitClaimedStart, releaseSubscription } from './lib/subscriptionLedger.mjs';
import { beginFallbackStart } from './lib/fallbackStart.mjs';
import { isSocketNotConnectedError } from './lib/timedAck.mjs';
import {
    createRelayAppendQueue,
    RELAY_QUEUE_MAX_BYTES as MAX_QUEUE_BYTES,
    RELAY_QUEUE_MAX_CHUNKS as MAX_QUEUE_CHUNKS,
} from './lib/relayAppendQueue.mjs';
import { abandonStaleJoin, createViewerSession, isStaleViewerSessionError } from './lib/viewerSession.mjs';

const MEDIA_DEBUG_LOGS = isMediaDebugEnabled(window.location, getLocalStorageSafely(window));
// `?manualStart`: Join Room only joins, and the viewer presses Watch Stream.
const MANUAL_START = isManualStartRequested(window.location);
// The control bar on the picture fades this long after the last pointer move,
// key press or touch on the stage.
const CONTROLS_REST_MS = 3000;

function mediaDebugLog(...args) {
    if (MEDIA_DEBUG_LOGS) {
        console.log(...args);
    }
}

function toUint8ArraySync(data) {
    if (!data) return null;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (Array.isArray(data)) {
        return Uint8Array.from(data);
    }
    if (data?.data instanceof ArrayBuffer) return new Uint8Array(data.data);
    if (ArrayBuffer.isView(data?.data)) {
        return new Uint8Array(data.data.buffer, data.data.byteOffset, data.data.byteLength);
    }
    if (Array.isArray(data?.data)) {
        return Uint8Array.from(data.data);
    }
    return null;
}

// What a recovery resumes: the viewer's playback before the first recovery of a
// chain reset it (see createRecoveryGuard).
function readResumeIntent(watchingRef, playbackModeRef, fallbackModeRef) {
    return {
        wasWatching: watchingRef.current,
        previousPlaybackMode: playbackModeRef.current,
        wasFallbackMode: fallbackModeRef.current,
    };
}

// The same failure an ack-based socketRequest gives for an unsuccessful answer.
function ackFailure(event, response) {
    if (!response) return new Error(`Request "${event}" failed (empty response)`);
    const error = new Error(response.error || response.message || 'Unknown error');
    Object.assign(error, response);
    return error;
}

const CONTROL_ICON_PATHS = {
    sound: ['M11 5 6 9H3v6h3l5 4V5z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M18.5 5.5a9 9 0 0 1 0 13'],
    muted: ['M11 5 6 9H3v6h3l5 4V5z', 'M16 9l6 6', 'M22 9l-6 6'],
    fit: ['M3 5h18v14H3z', 'M8 9h8v6H8z'],
    fill: ['M3 5h18v14H3z', 'M5 12h4M5 12l2-2M5 12l2 2', 'M19 12h-4M19 12l-2-2M19 12l-2 2'],
    fullscreen: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
    exitFullscreen: ['M9 4v5H4', 'M15 4v5h5', 'M9 20v-5H4', 'M15 20v-5h5'],
    leave: ['M15 17l5-5-5-5', 'M20 12H9', 'M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4'],
};

// The icons of the viewer's control bar. The button's own text is its name.
function ControlIcon({ name }) {
    return (
        <svg className="watch-icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            {CONTROL_ICON_PATHS[name].map((d) => (
                <path key={d} d={d} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            ))}
        </svg>
    );
}

// Copies the frame the <video> shows now onto the stage's last-frame canvas, so
// the picture stays, dimmed, behind "The host dropped out" once its track is
// gone. A <video> with no frame leaves an earlier copy as it is. Never throws:
// it runs inside the socket handlers.
function drawLastFrame(video, canvas) {
    try {
        if (!video || !canvas || !(video.videoWidth > 0) || !(video.videoHeight > 0)) return;
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch (err) {
        console.warn('[Nextra] Could not keep the last picture:', err?.message);
        clearLastFrame(canvas);
    }
}

// A canvas 0 wide holds no frame and is not shown (see .watch-last-frame).
function clearLastFrame(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
}

export default function WatchView({ initialCode = '' }) {
    const socket = useSocket();
    const [codeInput, setCodeInput] = useState(formatRoomCode(extractRoomCode(initialCode)));
    const [joined, setJoined] = useState(false);
    const [joinedRoomCode, setJoinedRoomCode] = useState(normalizeRoomCode(initialCode));
    const [watching, setWatching] = useState(false);
    const [pictureShown, setPictureShown] = useState(false);
    const [error, setError] = useState('');
    const [codeError, setCodeError] = useState(false);
    const [unknownRoom, setUnknownRoom] = useState(false);
    const codeInputRef = useRef(null);
    const [hostDisconnected, setHostDisconnected] = useState(false);
    // The server's reason the room ended, or '' when it gave none.
    const [roomEndedReason, setRoomEndedReason] = useState('');
    const [hostReconnectingReason, setHostReconnectingReason] = useState('');
    const [pictureInterrupted, setPictureInterrupted] = useState(false); // WebRTC viewer whose video producer closed
    const [mediaControlStatus, setMediaControlStatus] = useState('');
    const [hasProducer, setHasProducer] = useState(false);
    const [allowMediaControl, setAllowMediaControl] = useState(false);
    const [isMuted, setIsMuted] = useState(false);
    // The picture's volume, 0 to 1, as the slider beside the sound button shows it.
    const [volume, setVolume] = useState(1);
    const [joining, setJoining] = useState(false);
    const [passphrase, setPassphrase] = useState('');
    const [passphraseRequired, setPassphraseRequired] = useState(false);
    const [passphraseRejected, setPassphraseRejected] = useState(false);
    const [watchLoading, setWatchLoading] = useState(false);
    // A Join Room press asked for the picture: it starts by itself once (see the
    // effect before handleLeave). Off with ?manualStart.
    const [autoStartArmed, setAutoStartArmed] = useState(false);
    const [playbackMode, setPlaybackMode] = useState('');
    const [hasTurnServer, setHasTurnServer] = useState(false);
    const [roomHasTurnServer, setRoomHasTurnServer] = useState(false);
    // What the server says about its video ports for this viewer.
    const [videoPorts, setVideoPorts] = useState('unknown');
    const [ingestMode, setIngestMode] = useState('browser');
    const [relayAllowed, setRelayAllowed] = useState(true);
    const [obsVideoCodec, setObsVideoCodec] = useState(null);
    const [fallbackMode, setFallbackMode] = useState(false); // true when using fMP4 fallback
    const [fallbackState, setFallbackState] = useState(null); // 'connecting'|'buffering'|'playing'|'error'|'stopped'
    const [fallbackCodec, setFallbackCodec] = useState(null);
    const [codecUnsupported, setCodecUnsupported] = useState(false);
    const [whipReconnecting, setWhipReconnecting] = useState(false);
    const [connectionQuality, setConnectionQuality] = useState(null);
    const [isFullscreen, setIsFullscreen] = useState(false);
    // The control bar on the picture: whether the viewer used the stage in the
    // last CONTROLS_REST_MS, "Fit to page", the status chip's panel, and a muted
    // start the browser forced (playVideoElement), which shows "Tap for sound".
    const [controlsAwake, setControlsAwake] = useState(true);
    const [isFitToPage, setIsFitToPage] = useState(false);
    const [statusPanelOpen, setStatusPanelOpen] = useState(false);
    const [soundBlocked, setSoundBlocked] = useState(false);

    const videoRef = useRef(null);
    const lastFrameRef = useRef(null);
    const stageRef = useRef(null);
    const controlsTimerRef = useRef(null);
    const statusChipRef = useRef(null);
    const statusPanelRef = useRef(null);
    const passphraseInputRef = useRef(null);
    const deviceRef = useRef(null);
    const recvTransportRef = useRef(null);
    const consumersRef = useRef([]);
    const objectUrlRef = useRef(null);
    const mediaSourceRef = useRef(null);
    const sourceBufferRef = useRef(null);
    const userPausedRef = useRef(false);
    // The attempt whose relay start is on its way, if one is.
    const [relayStartingId, setRelayStartingId] = useState(null);
    const relayCleanupRef = useRef(null);
    const relaySubscribedRef = useRef(false);
    // The ledger claim of the relay-consume-start whose subscription cleanupPlayback releases.
    const relayClaimRef = useRef(null);
    const relayUnsupportedWarnedRef = useRef(false);
    const mediaStreamRef = useRef(null);
    const fmp4PlayerRef = useRef(null);
    // True from the fallback-consume-start emit until its answer, its timeout or
    // whatever drops the start settles it; enterFallbackMode does not start twice.
    const isEnteringFallbackRef = useRef(false);
    // The ledger claim of the fallback-consume-start this viewer waits for or
    // holds. Its subscription is released by exitFallbackMode; the resets that
    // end the server's side of it (Leave Room, a room that ended, a new
    // connection) drop it without a stop (dropFallbackClaim).
    const fallbackClaimRef = useRef(null);
    // The connection dropped while the fallback start was unanswered; the
    // reconnect asks for the relay again.
    const fallbackResumeRef = useRef(false);
    const activePlaybackAttemptRef = useRef(0);
    // Producers announced while a WebRTC start ran, after it may have read the
    // producer list; consumed once that start plays (see onNewProducer).
    const announcedDuringStartRef = useRef([]);
    const joinedRef = useRef(false);
    const joinedRoomCodeRef = useRef(normalizeRoomCode(initialCode));
    const watchingRef = useRef(false);
    const playbackModeRef = useRef('');
    const fallbackModeRef = useRef(false);
    // Which subscription start this viewer sent last, per kind, with its socket.id.
    const [subscriptionLedger] = useState(createSubscriptionLedger);
    // transport-failed and reconnect recoveries run one at a time.
    const [recoveryGuard] = useState(createRecoveryGuard);
    // Which room join is the viewer's current session. Leave Room and the other
    // resets that end the session move it on at once, so a join or rejoin still
    // on its way commits nothing and starts no playback (see viewerSession.mjs).
    const [viewerSession] = useState(createViewerSession);
    const joiningRef = useRef(false);
    const terminalRoomEndedRef = useRef(false);
    // Latches a rejected fallback-consume-start so the auto-enter effect stops
    // retrying. The rejection clears fallbackMode, which would otherwise satisfy
    // the effect's guard again and spin as fast as the socket can round-trip.
    const fallbackStartRejectedRef = useRef(false);

    // Lets go of the fallback start without a stop, for the resets after which the
    // server no longer holds the subscription: leave-room removed the viewer, the
    // room is gone, or the connection the start used has closed. A start still
    // waiting for its answer finds its claim gone, does nothing when the answer
    // comes, and the ledger lets no stop out for it.
    const dropFallbackClaim = useCallback(() => {
        const claim = fallbackClaimRef.current;
        fallbackClaimRef.current = null;
        isEnteringFallbackRef.current = false;
        if (claim) subscriptionLedger.release('fallback', claim);
    }, [subscriptionLedger]);

    useEffect(() => {
        if (passphraseRequired) passphraseInputRef.current?.focus();
    }, [passphraseRequired, passphraseRejected]);

    // The stage is what goes full screen, so the control bar stays with the
    // picture; the <video> itself only where the stage cannot (see
    // handleToggleFullscreen).
    useEffect(() => {
        const syncFullscreen = () => {
            const fullscreenElement = document.fullscreenElement || document.webkitFullscreenElement;
            setIsFullscreen(Boolean(fullscreenElement)
                && (fullscreenElement === stageRef.current || fullscreenElement === videoRef.current));
        };
        document.addEventListener('fullscreenchange', syncFullscreen);
        document.addEventListener('webkitfullscreenchange', syncFullscreen);
        return () => {
            document.removeEventListener('fullscreenchange', syncFullscreen);
            document.removeEventListener('webkitfullscreenchange', syncFullscreen);
        };
    }, []);

    const handleToggleFullscreen = useCallback(async () => {
        const stage = stageRef.current;
        const player = videoRef.current;
        if (!stage || !player) return;
        try {
            if (isFullscreen) {
                if (document.exitFullscreen) await document.exitFullscreen();
                else if (document.webkitExitFullscreen) await document.webkitExitFullscreen();
            } else if (stage.requestFullscreen) await stage.requestFullscreen();
            else if (stage.webkitRequestFullscreen) await stage.webkitRequestFullscreen();
            else if (player.requestFullscreen) await player.requestFullscreen();
            else if (player.webkitRequestFullscreen) await player.webkitRequestFullscreen();
            else if (player.msRequestFullscreen) await player.msRequestFullscreen();
        } catch (err) {
            setError(err);
        }
    }, [isFullscreen]);

    // A pointer move, key press or touch on the stage shows the control bar for
    // CONTROLS_REST_MS. Only the first one after a rest re-renders.
    const wakeControls = useCallback(() => {
        setControlsAwake(true);
        clearTimeout(controlsTimerRef.current);
        controlsTimerRef.current = setTimeout(() => setControlsAwake(false), CONTROLS_REST_MS);
    }, []);

    useEffect(() => () => clearTimeout(controlsTimerRef.current), []);

    // The status chip's panel closes on Escape and on a press anywhere else.
    useEffect(() => {
        if (!statusPanelOpen) return undefined;
        const onPointerDown = (evt) => {
            if (statusPanelRef.current?.contains(evt.target) || statusChipRef.current?.contains(evt.target)) return;
            setStatusPanelOpen(false);
        };
        const onKeyDown = (evt) => {
            if (evt.key !== 'Escape') return;
            setStatusPanelOpen(false);
            statusChipRef.current?.focus();
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [statusPanelOpen]);

    const cleanupPlayback = useViewerSessionController({
        socket,
        setPlaybackMode,
        subscriptionLedger,
        refs: {
            activePlaybackAttemptRef,
            fmp4PlayerRef,
            relaySubscribedRef,
            relayClaimRef,
            relayCleanupRef,
            consumersRef,
            recvTransportRef,
            objectUrlRef,
            videoRef,
            mediaStreamRef,
            mediaSourceRef,
            sourceBufferRef,
            userPausedRef,
            relayUnsupportedWarnedRef,
        },
    });

    // Whether the <video> has shown a picture of what it plays now. It gets one
    // some time after the connection stands, and starts over with new media.
    // Sound alone is no picture: only a decoded frame has a size.
    const syncPictureShown = useCallback((evt) => setPictureShown(evt.currentTarget.videoWidth > 0), []);

    const syncMutedState = useCallback((muted) => {
        if (videoRef.current) {
            videoRef.current.muted = muted;
        }
        setIsMuted(muted);
    }, []);

    // The slider sets the volume; at 0 the picture is muted, and any other
    // value turns the sound back on.
    const handleVolumeInput = useCallback((evt) => {
        const video = videoRef.current;
        if (!video) return;
        const next = Math.min(1, Math.max(0, Number(evt.target.value) / 100));
        video.volume = next;
        setVolume(next);
        setSoundBlocked(false);
        syncMutedState(next === 0);
    }, [syncMutedState]);

    // The sound button. Turning the sound on from a volume of 0 would stay
    // silent, so it comes back at half.
    const handleToggleMuted = useCallback(() => {
        const video = videoRef.current;
        if (!video) return;
        setSoundBlocked(false);
        if (video.muted && video.volume === 0) {
            video.volume = 0.5;
            setVolume(0.5);
        }
        syncMutedState(!video.muted);
    }, [syncMutedState]);

    // isCurrent tells a superseded attempt's autoplay retry to leave the shared
    // video element alone.
    const playVideoElement = useCallback(async (stream, isCurrent = () => true) => {
        if (!videoRef.current) throw new Error('Video element not found');

        if (stream) {
            if (videoRef.current.srcObject !== stream) {
                videoRef.current.srcObject = stream;
            }
        }

        if (videoRef.current.volume === 0) {
            videoRef.current.volume = 1;
        }

        try {
            await videoRef.current.play();
        } catch (err) {
            if (err?.name === 'NotAllowedError' && isCurrent() && videoRef.current) {
                syncMutedState(true);
                setSoundBlocked(true);
                try {
                    await videoRef.current.play();
                } catch {
                    // Playback may still require an explicit user action.
                }
            }
        }
    }, [syncMutedState]);

    // Each await is followed by an attempt check: a superseded attempt closes the
    // consumer it made and throws SupersededAttemptError instead of writing
    // consumersRef, mediaStreamRef or the video element.
    const consumeProducer = useCallback(async (producerId, attemptId) => {
        const device = deviceRef.current;
        const recvTransport = recvTransportRef.current;
        if (!device || !device.loaded || !recvTransport) return;
        assertAttemptCurrent(attemptId, activePlaybackAttemptRef);

        console.log(`[Nextra] Consuming remote producer ${producerId}...`);
        const response = await socketRequest(socket, 'consume', {
            transportId: recvTransport.id,
            producerId,
            rtpCapabilities: device.rtpCapabilities,
        });
        assertAttemptCurrent(attemptId, activePlaybackAttemptRef);
        const consumerParams = response.params || response;

        const consumer = await recvTransport.consume({
            id: consumerParams.id,
            producerId: consumerParams.producerId,
            kind: consumerParams.kind,
            rtpParameters: consumerParams.rtpParameters,
        });
        const closeIfSuperseded = () => {
            if (isAttemptCurrent(attemptId, activePlaybackAttemptRef)) return;
            try { consumer.close(); } catch { }
            throw new SupersededAttemptError();
        };
        closeIfSuperseded();

        try {
            await socketRequest(socket, 'consumer-resume', { consumerId: consumer.id });
        } catch (err) {
            try { consumer.close(); } catch { }
            throw err;
        }
        closeIfSuperseded();

        // Replace the prior consumer/track of the same kind atomically. OBS may
        // reconnect with a new producer before the old close event arrives.
        const replaced = consumersRef.current.filter((item) => item.kind === consumer.kind);
        replaced.forEach((item) => {
            try { item.close(); } catch { }
            try { item.track?.stop(); } catch { }
        });
        consumersRef.current = consumersRef.current.filter((item) => item.kind !== consumer.kind);
        consumersRef.current.push(consumer);
        if (consumer.kind === 'video') setPictureInterrupted(false);

        const existingTracks = mediaStreamRef.current
            ? mediaStreamRef.current.getTracks().filter((track) => track.kind !== consumer.kind && track.readyState !== 'ended')
            : [];
        const newStream = new MediaStream([...existingTracks, consumer.track]);
        mediaStreamRef.current = newStream;
        if (!videoRef.current) throw new Error('Video element not found');
        // Do not await here: play() on a MediaStream stays pending until media
        // arrives, and with an unreachable connection that is never. The start
        // path's ICE wait must not sit behind it. playVideoElement handles an
        // autoplay denial (muted retry) on its own.
        void playVideoElement(newStream, () => isAttemptCurrent(attemptId, activePlaybackAttemptRef)).catch(() => { });
    }, [socket, playVideoElement]);

    const isTunnelOrigin = /\.trycloudflare\.com$/i.test(window.location.hostname)
        || /\.cloudflare/i.test(window.location.hostname);
    const effectiveTurnAvailability = roomHasTurnServer || hasTurnServer;
    const directVideoUnlikely = isDirectVideoUnlikely({ videoPorts, isTunnelOrigin });
    const preferRelayFirst = shouldPreferRelayPlayback({
        directVideoUnlikely,
        hasTurnServer: effectiveTurnAvailability,
        relayAllowed,
    });

    useEffect(() => {
        const onServerConfig = (data = {}) => {
            if (typeof data.hasTurnServer === 'boolean') {
                setHasTurnServer(data.hasTurnServer);
            }
            if (typeof data.videoPorts === 'string') setVideoPorts(data.videoPorts);
        };

        socket.on('server-config', onServerConfig);
        socket.emit('request-server-config');
        return () => socket.off('server-config', onServerConfig);
    }, [socket]);

    useEffect(() => {
        joinedRef.current = joined;
    }, [joined]);

    useEffect(() => {
        watchingRef.current = watching;
    }, [watching]);

    useEffect(() => {
        playbackModeRef.current = playbackMode;
    }, [playbackMode]);

    useEffect(() => {
        if (!watching || playbackMode !== 'mediasoup') {
            const reset = setTimeout(() => setConnectionQuality(null), 0);
            return () => clearTimeout(reset);
        }
        let active = true;
        const lifecycle = createLifecycleController();
        const sample = async () => {
            try {
                const report = await recvTransportRef.current?.getStats();
                if (!active || !report) return;
                const values = typeof report.values === 'function' ? report.values() : report;
                setConnectionQuality(summarizeConnectionQuality(values));
            } catch {
                if (active) setConnectionQuality(null);
            }
        };
        void sample();
        const interval = setInterval(sample, 5000);
        lifecycle.own('stats-interval', () => clearInterval(interval));
        lifecycle.own('stats-sampler', () => { active = false; });
        return () => lifecycle.close();
    }, [watching, playbackMode]);

    useEffect(() => {
        fallbackModeRef.current = fallbackMode;
    }, [fallbackMode]);

    // `attempt` is the attempt this start runs as when withDeadline began it for
    // the caller; otherwise the start begins its own.
    const startMediasoupPlayback = useCallback(async ({
        forceProbe = false,
        relayAllowedOverride,
        turnAvailableOverride,
        attempt = beginPlaybackAttempt(activePlaybackAttemptRef),
    } = {}) => {
        const canUseRelay = typeof relayAllowedOverride === 'boolean'
            ? relayAllowedOverride
            : relayAllowed;
        const turnAvailable = typeof turnAvailableOverride === 'boolean'
            ? turnAvailableOverride
            : effectiveTurnAvailability;

        const device = deviceRef.current;
        if (!device || !device.loaded) {
            throw new Error('Viewer is not ready yet. Rejoin room and try again.');
        }

        try {
            const { params, iceServers } = await socketRequest(socket, 'create-recv-transport');
            if (!attempt.isCurrent()) {
                // The server made this transport for an attempt nobody owns now, and no
                // ref holds it; close it by id (the server ignores an id it no longer has).
                if (params?.id && socket.connected) socket.emit('close-viewer-transport', { transportId: params.id });
                throw new SupersededAttemptError();
            }
            const recvTransport = device.createRecvTransport({
                ...params,
                iceServers,
            });
            attempt.own(() => recvTransport.close());
            recvTransportRef.current = recvTransport;

            recvTransport.on('connect', async ({ dtlsParameters }, callback, errback) => {
                try {
                    await socketRequest(socket, 'connect-transport', {
                        transportId: recvTransport.id,
                        dtlsParameters,
                    });
                    callback();
                } catch (err) {
                    errback(err);
                }
            });

            const { producers = [] } = await socketRequest(socket, 'get-producers');
            attempt.assertCurrent();
            if (!producers.length) {
                throw new Error('Host stream is not ready yet. Try again in a moment.');
            }

            for (const producer of producers) {
                await consumeProducer(producer.producerId, attempt.id);
                attempt.assertCurrent();
            }

            // Wait for the ICE/DTLS connection to actually establish, with a timeout.
            // Viewers who cannot reach the video ports get a very short timeout (2s):
            // a Cloudflare tunnel, for one, carries no UDP. Fail fast and fall back
            // to relay playback instead of wasting time on unreachable candidates.
            const shouldFailFast = directVideoUnlikely && !turnAvailable && !forceProbe;
            const iceTimeoutMs = shouldFailFast ? 2000 : 8000;
            await waitForTransportConnected(recvTransport, {
                timeoutMs: iceTimeoutMs,
                timeoutMessage: shouldFailFast
                    ? canUseRelay
                        ? 'WebRTC cannot reach the server from here (a tunnel, or its video ports are closed). A TURN server is required, or use Relay mode instead.'
                        : 'WebRTC cannot reach the server from here (a tunnel, or its video ports are closed). A TURN server is required for this room.'
                    : 'WebRTC connection timed out (ICE could not connect). Try refreshing or check firewall settings.',
                onStateChange: (state) => console.log(`[Nextra] ICE connection state: ${state}`),
            });

            attempt.assertCurrent();

            setPlaybackMode('mediasoup');
            setWatching(true);
            setHostDisconnected(false);
            setHasProducer(true);
        } catch (err) {
            // A superseded attempt closes its own transport and reports only that it
            // was superseded; the refs belong to whoever superseded it.
            throw attempt.settleFailure(err);
        }
    }, [socket, consumeProducer, directVideoUnlikely, effectiveTurnAvailability, relayAllowed]);

    // Every await below is followed by an attempt check before the next shared
    // write. The attempt owns its relay claim from the emit of
    // relay-consume-start until it commits the claim to relayClaimRef (after the
    // acknowledgement, while still current); from then on cleanupPlayback's
    // relay-subscription owner releases it. A superseded attempt revokes its own
    // object URL, never touches the video element or the shared refs, and
    // stops the subscription only if it still owns a claim the ledger lets it
    // release.
    //
    // A relay failure (the append queue falling behind, an append the
    // SourceBuffer refuses or cannot parse, the MediaSource ending or closing, a
    // recorder generation it cannot follow) goes through failRelayGeneration.
    // Before playback is established the start rejects with that failure, so
    // its caller can fall back or report it; afterwards playback ends there, the
    // viewer sees why and gets Watch Stream back.
    const startRelayPlayback = useCallback(async ({
        attempt = beginPlaybackAttempt(activePlaybackAttemptRef),
    } = {}) => {
        if (!videoRef.current) throw new Error('Video element not found');
        setRelayStartingId(attempt.id);

        let mimeType = 'video/webm;codecs=vp8,opus';
        let initResultData;
        let liveInitPayload = null;
        let selectedGeneration = null;
        // This attempt's SourceBuffer, once made.
        let relaySourceBuffer = null;
        let resolveLiveInit = null;
        let firstBufferedSettled = false;
        let resolveFirstBuffered = null;
        let rejectFirstBuffered = null;
        // The relay claim while this attempt, not cleanupPlayback, answers for it.
        let ownedClaim = null;
        // The claim this attempt committed to relayClaimRef.
        let committedClaim = null;

        const firstBufferedPromise = new Promise((resolve, reject) => {
            resolveFirstBuffered = resolve;
            rejectFirstBuffered = reject;
        });
        // Cleanup can settle it before anything awaits it.
        firstBufferedPromise.catch(() => { });

        // Rejects the attempt's own waits (live media-init, sourceopen) as soon as
        // the attempt is cleaned up, instead of leaving them to their timers.
        let rejectCleanedUp = null;
        const cleanedUp = new Promise((_, reject) => { rejectCleanedUp = reject; });
        cleanedUp.catch(() => { });
        const untilCleanedUp = (promise) => {
            // Its own timer may still reject it after the race is over.
            promise.catch(() => { });
            return Promise.race([promise, cleanedUp]);
        };

        const settleFirstBuffered = (err = null) => {
            if (firstBufferedSettled) return;
            firstBufferedSettled = true;
            if (err) rejectFirstBuffered?.(err);
            else resolveFirstBuffered?.();
        };

        let enqueueCount = 0;
        let failRelayGeneration = null;
        let relayCleanupDone = false;
        // Set once the viewer is watching this relay; a failure before that is
        // the start's to report, after it failRelayGeneration ends playback.
        let relayEstablished = false;
        // The failure that ended this attempt.
        let relayFailure = null;
        // The listeners below write the queue and the video element; a cleaned-up
        // or superseded attempt leaves them to the newer owner.
        const ownsPlayback = () => !relayCleanupDone && attempt.isCurrent();
        // After an await: a superseded attempt stops as such, a failed one with its failure.
        const assertRelayRunning = () => {
            attempt.assertCurrent();
            if (relayFailure) throw relayFailure;
        };
        // This attempt's chunks, each kept until the SourceBuffer has taken it.
        const appendQueue = createRelayAppendQueue({
            maxChunks: MAX_QUEUE_CHUNKS,
            maxBytes: MAX_QUEUE_BYTES,
            isActive: ownsPlayback,
            getCurrentTime: () => videoRef.current?.currentTime ?? 0,
            onUpdateEnd: () => {
                const video = videoRef.current;
                if (!video || !relaySourceBuffer || relaySourceBuffer.buffered.length === 0) return;
                settleFirstBuffered();
                const bufferedEnd = relaySourceBuffer.buffered.end(relaySourceBuffer.buffered.length - 1);
                if (!userPausedRef.current && bufferedEnd - video.currentTime > 2.5) {
                    video.currentTime = bufferedEnd - 0.35;
                }
                if (video.paused && !userPausedRef.current) {
                    video.play().catch(() => { });
                }
            },
            onFailure: (failure) => failRelayGeneration?.(failure),
        });
        const enqueueChunk = (buf) => {
            if (!ownsPlayback()) return;
            const uint = toUint8ArraySync(buf);
            if (!uint?.byteLength) {
                if (!relayUnsupportedWarnedRef.current) {
                    relayUnsupportedWarnedRef.current = true;
                    console.warn('[Nextra] Ignoring unsupported relay chunk payload. buf type:', typeof buf, buf?.constructor?.name);
                }
                return;
            }
            enqueueCount += 1;
            if (enqueueCount <= 3) {
                mediaDebugLog(`[Nextra] enqueueChunk #${enqueueCount}: ${uint.byteLength} bytes, queue=${appendQueue.length}`);
            }
            // Past MAX_QUEUE_CHUNKS or MAX_QUEUE_BYTES the queue fails this attempt.
            appendQueue.enqueue(uint);
        };

        let chunkArrivalCount = 0;
        const onChunk = (payload = {}) => {
            if (payload.generation !== selectedGeneration) return;
            const data = payload.chunk;
            chunkArrivalCount += 1;
            if (chunkArrivalCount <= 3 || chunkArrivalCount % 20 === 0) {
                mediaDebugLog(`[Nextra] media-chunk #${chunkArrivalCount} arrived, type=${typeof data}, constructor=${data?.constructor?.name}, size=${data?.size ?? data?.byteLength ?? '?'}`);
            }
            if (data instanceof Blob) {
                // Not reached with this client (binaryType is arraybuffer); if it ever
                // is, a media-init that arrives meanwhile moves the generation on.
                const chunkGeneration = payload.generation;
                data.arrayBuffer()
                    .then((buffer) => {
                        if (chunkGeneration === selectedGeneration) enqueueChunk(buffer);
                    })
                    .catch((err) => {
                        console.warn('[Nextra] Failed to convert relay blob chunk:', err?.message || err);
                    });
            } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data) || data?.data) {
                enqueueChunk(data);
            } else {
                console.warn('[Nextra] media-chunk: unrecognized data format', typeof data, data?.constructor?.name);
            }
        };

        const onMediaInit = (payload = {}) => {
            if (!ownsPlayback()) return;
            if (!payload?.mimeType || !Number.isSafeInteger(payload.generation) || payload.generation <= 0) return;
            // A new recorder session started — discard any stale chunks from
            // the previous session so the fresh init segment is appended first.
            if (appendQueue.length > 0) {
                mediaDebugLog(`[Nextra] media-init received, flushing ${appendQueue.length} stale chunks`);
            }
            appendQueue.clear();
            // Playing already: the SourceBuffer must start over at the new init.
            if (relaySourceBuffer && !prepareSourceBufferForGeneration(relaySourceBuffer, mediaSourceRef.current, {
                fromMimeType: mimeType,
                toMimeType: payload.mimeType,
            })) {
                failRelayGeneration?.(new Error(canPlayRelayFormat(payload.mimeType)
                    ? 'Relay playback could not follow the new stream and must be restarted.'
                    : RELAY_PLAYBACK_UNSUPPORTED_MESSAGE));
                return;
            }
            selectedGeneration = payload.generation;
            liveInitPayload = payload;
            mimeType = payload.mimeType;
            if (resolveLiveInit) {
                resolveLiveInit(payload);
                resolveLiveInit = null;
            }
        };

        socket.on('media-init', onMediaInit);
        socket.on('media-chunk', onChunk);

        let safetyInterval = null;
        // Without a failure (cleanupPlayback, the start's catch) the attempt's
        // waits end with the generic cleanup errors; a failure ends them with itself.
        const cleanupRelayAttempt = (failure = null) => {
            if (relayCleanupDone) return;
            relayCleanupDone = true;
            socket.off('media-init', onMediaInit);
            socket.off('media-chunk', onChunk);
            if (safetyInterval) {
                clearInterval(safetyInterval);
                safetyInterval = null;
            }
            // Before the MediaSource is torn down, so its sourceclose reports nothing.
            appendQueue.close();
            settleFirstBuffered(failure || new Error('Relay playback was cleaned up before media buffered.'));
            rejectCleanedUp(failure || new Error('Relay playback was cleaned up.'));
        };
        // Stops this attempt's subscription, through the ledger, if this attempt
        // still answers for it: the claim it owns, or the one it committed while
        // relayClaimRef still holds it.
        const releaseOwnRelayClaim = () => {
            if (ownedClaim) {
                releaseSubscription(subscriptionLedger, 'relay', ownedClaim, socket, 'relay-consume-stop');
                ownedClaim = null;
            } else if (committedClaim && relayClaimRef.current === committedClaim) {
                relayClaimRef.current = null;
                relaySubscribedRef.current = false;
                releaseSubscription(subscriptionLedger, 'relay', committedClaim, socket, 'relay-consume-stop');
            }
        };
        failRelayGeneration = (failure) => {
            if (relayCleanupDone) return;
            relayFailure = failure;
            // First, so the start's first-buffered wait ends with this failure and
            // not with the cleanup's generic one.
            settleFirstBuffered(failure);
            cleanupRelayAttempt(failure);
            // A superseded attempt reports nothing; its claim is released in its catch.
            if (!attempt.isCurrent()) return;
            console.warn('[Nextra] Relay playback failed:', failure.message, failure.cause ?? '');
            releaseOwnRelayClaim();
            // Still starting: startRelayPlayback rejects with the failure, and its
            // caller (handleWatch's fallback, a recovery) decides what the viewer sees.
            if (!relayEstablished) return;
            // Playing: tear the relay down and say why; Watch Stream starts it again.
            cleanupPlayback();
            setWatching(false);
            setPlaybackMode('');
            setError(failure.message);
        };
        relayCleanupRef.current = cleanupRelayAttempt;

        try {
            console.log('[Nextra] relay-consume-start…');
            // The claim is recorded in the same synchronous block as the emit; a
            // disconnected socket refuses (the start would go out on the next connection).
            const relayRequest = emitClaimedStart(subscriptionLedger, 'relay', attempt.id, socket, 'relay-consume-start');
            ownedClaim = relayRequest.claim;
            // From its answer on, the server sends this viewer every live chunk, and
            // they continue the bootstrap the answer carries (chunks before it are in
            // that bootstrap, or belong to an earlier start). The answer's generation
            // is selected in the answer's own dispatch: the chunks that follow it in
            // the same transport frame are dispatched before an await of it resumes,
            // and get-media-init answers a round trip later still, so waiting for
            // either dropped them and left a hole after the bootstrap.
            relayRequest.acknowledged.onAnswer((answer) => {
                if (!answer?.success || selectedGeneration !== null || !ownsPlayback()) return;
                if (Number.isSafeInteger(answer.generation) && answer.generation > 0) {
                    selectedGeneration = answer.generation;
                }
            });
            const relayStart = await relayRequest.acknowledged;
            if (!relayStart?.success) {
                // The server refused: this start subscribed nothing, so there is nothing to stop.
                subscriptionLedger.release('relay', ownedClaim);
                ownedClaim = null;
                throw ackFailure('relay-consume-start', relayStart);
            }
            assertRelayRunning();
            console.log('[Nextra] relay-consume-start OK');
            committedClaim = ownedClaim;
            ownedClaim = null;
            relayClaimRef.current = committedClaim;
            relaySubscribedRef.current = true;

            if (relayStart.relayViewerCount > 1 && relayStart.bootstrapComplete === false) {
                throw new Error('Relay playback has been active too long for a safe late join. Rejoin after the current relay viewers leave.');
            }

            try {
                initResultData = await socketRequest(socket, 'get-media-init');
            } catch {
                initResultData = null;
            }
            assertRelayRunning();
            if (initResultData) {
                mediaDebugLog('[Nextra] get-media-init OK:', initResultData?.init?.mimeType || 'no mime');
                if (initResultData.init?.mimeType) {
                    mimeType = initResultData.init.mimeType;
                    selectedGeneration = initResultData.init.generation;
                }
            } else {
                mediaDebugLog('[Nextra] get-media-init not cached yet, waiting for live media-init...');
            }

            // The first relay viewer is what makes the host start its recorder
            // (or restart the one it kept for an earlier audience). We MUST wait for the live
            // media-init event before creating the MediaSource — that event
            // flushes stale chunks from the old recorder so the first thing
            // appended to the SourceBuffer is the fresh WebM init segment.
            // Even when get-media-init already returned a mimeType, we still
            // need the live event to synchronise the queue.
            const needsLiveInit = !initResultData?.init?.mimeType
                || !Number.isSafeInteger(initResultData?.init?.generation)
                || ((isTunnelOrigin || directVideoUnlikely) && relayStart.relayViewerCount === 1);

            if (needsLiveInit) {
                const liveInit = liveInitPayload || await untilCleanedUp(new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => {
                        cleanupWait();
                        reject(new Error('Relay stream is not ready yet. Try again in a moment.'));
                    }, 7000);

                    const cleanupWait = () => {
                        clearTimeout(timeout);
                        resolveLiveInit = null;
                    };

                    resolveLiveInit = (payload) => {
                        cleanupWait();
                        resolve(payload);
                    };
                }));
                assertRelayRunning();

                if (liveInit?.mimeType) {
                    mimeType = liveInit.mimeType;
                }
                mediaDebugLog('[Nextra] Got live media-init:', mimeType);
            }

            mediaDebugLog('[Nextra] Setting up MediaSource with mime:', mimeType);
            if (!canPlayRelayFormat(mimeType)) {
                throw new Error(RELAY_PLAYBACK_UNSUPPORTED_MESSAGE);
            }

            const mediaSource = createRelayMediaSource(videoRef.current);
            const objectUrl = URL.createObjectURL(mediaSource);
            attempt.own(() => URL.revokeObjectURL(objectUrl));
            mediaSourceRef.current = mediaSource;
            objectUrlRef.current = objectUrl;
            videoRef.current.src = objectUrl;
            videoRef.current.srcObject = null;

            await untilCleanedUp(new Promise((resolve, reject) => {
                mediaSource.addEventListener('sourceopen', resolve, { once: true });
                setTimeout(() => reject(new Error('MediaSource did not open')), 5000);
            }));
            assertRelayRunning();

            const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
            sourceBufferRef.current = sourceBuffer;
            relaySourceBuffer = sourceBuffer;
            try {
                if (sourceBuffer.mode === 'segments') {
                    sourceBuffer.mode = 'sequence';
                }
            } catch (err) {
                console.warn('[Nextra] Could not switch SourceBuffer to sequence mode:', err.message);
            }

            // From here on the SourceBuffer's 'error' and the MediaSource's
            // 'sourceended'/'sourceclose' fail this attempt (see relayAppendQueue.mjs).
            appendQueue.attach(sourceBuffer, mediaSource);

            // The relay-start acknowledgement is ordered before subsequent live
            // chunks. Prepend its bounded snapshot so a later viewer sees the
            // active WebM generation from byte zero without restarting it. Only
            // while that generation is still the selected one: after a media-init
            // of a newer generation the queue starts at that generation's init.
            if (relayStart.relayViewerCount > 1 && relayStart.bootstrapChunks?.length
                && relayStart.generation === selectedGeneration) {
                appendQueue.prepend(relayStart.bootstrapChunks
                    .map(toUint8ArraySync)
                    .filter((chunk) => chunk?.byteLength));
            }

            safetyInterval = setInterval(() => appendQueue.pump(), 200);

            mediaDebugLog('[Nextra] MediaSource ready, waiting for first buffered media...');
            appendQueue.pump();
            // Do not await here: with MSE the play() promise can stay pending
            // until enough media is buffered, which races the outer watch timeout.
            void playVideoElement(null, attempt.isCurrent).catch(() => { });
            await Promise.race([
                firstBufferedPromise,
                new Promise((_, reject) => {
                    setTimeout(() => reject(new Error('Relay connected but no playable media buffered.')), 18000);
                }),
            ]);
            // The updateend that buffered the first media can fail the next append
            // before this runs.
            assertRelayRunning();

            relayEstablished = true;
            setPlaybackMode('relay');
            setWatching(true);
            setHostDisconnected(false);
        } catch (err) {
            cleanupRelayAttempt();
            if (relayCleanupRef.current === cleanupRelayAttempt) {
                relayCleanupRef.current = null;
            }
            // A claim this attempt still owns was never committed: stop it now if the
            // ledger allows (no newer start, same connected socket.id). A committed
            // claim is cleanupPlayback's to release.
            if (ownedClaim) {
                releaseSubscription(subscriptionLedger, 'relay', ownedClaim, socket, 'relay-consume-stop');
                ownedClaim = null;
            }
            throw attempt.settleFailure(err);
        } finally {
            setRelayStartingId((id) => (id === attempt.id ? null : id));
        }
    }, [socket, playVideoElement, isTunnelOrigin, directVideoUnlikely, subscriptionLedger, cleanupPlayback]);

    useEffect(() => {
        if (!joined) return undefined;
        const interval = setInterval(() => socket.emit('heartbeat'), 30000);
        return () => clearInterval(interval);
    }, [joined, socket]);

    useEffect(() => {
        // The producers onNewProducer kept while a WebRTC start ran: once that start
        // plays, each one it has no consumer for is consumed in its attempt. With
        // no start running, or the relay playing, they are let go.
        if (watching || !watchLoading) {
            const announced = announcedDuringStartRef.current;
            announcedDuringStartRef.current = [];
            if (watching && playbackMode === 'mediasoup' && announced.length) {
                const attemptId = activePlaybackAttemptRef.current;
                void (async () => {
                    for (const producerId of announced) {
                        if (consumersRef.current.some((consumer) => consumer.producerId === producerId)) continue;
                        try {
                            await consumeProducer(producerId, attemptId);
                        } catch (err) {
                            if (isSupersededAttemptError(err)) return;
                            console.warn('[Nextra] Failed to consume new producer:', err.message);
                        }
                    }
                })();
            }
        }

        const onRoomEnded = ({ reason } = {}) => {
            terminalRoomEndedRef.current = true;
            // A join still on its way must not bring the ended room back, and no
            // queued recovery may resume it.
            viewerSession.invalidate();
            recoveryGuard.clearFollowUp();
            // The room is gone with the subscription: a fallback start still waiting
            // for its answer finds the room ended and does nothing.
            dropFallbackClaim();
            fallbackResumeRef.current = false;
            setHostReconnectingReason('');
            setPictureInterrupted(false);
            cleanupPlayback();
            setWatching(false);
            setWatchLoading(false);
            setFallbackMode(false);
            setFallbackState(null);
            setWhipReconnecting(false);
            setHostDisconnected(true);
            setRoomEndedReason(reason || '');
            setError(reason || 'This room ended. Leave it and join a new room to continue.');
        };

        const onHostDisconnected = ({ reason, recoverable } = {}) => {
            if (recoverable) {
                drawLastFrame(videoRef.current, lastFrameRef.current);
                setHostReconnectingReason(reason || 'Host reconnecting...');
                return;
            }
            onRoomEnded({ reason });
        };

        const onHostReconnected = () => {
            terminalRoomEndedRef.current = false;
            fallbackStartRejectedRef.current = false;
            setHostReconnectingReason('');
            setHostDisconnected(false);
            setError('');
        };

        const onNewProducer = async ({ producerId } = {}) => {
            setHasProducer(true);
            setHostDisconnected(false);

            // A start that is running may have read the producer list before this
            // one existed (the host produces audio a moment after video); it is
            // consumed when that start plays.
            if (!watching && watchLoading) {
                if (producerId) announcedDuringStartRef.current.push(producerId);
                return;
            }
            if (!watching || playbackMode !== 'mediasoup') return;

            // The playback that is current now; a newer one after an await is not ours to feed.
            const attemptId = activePlaybackAttemptRef.current;
            try {
                if (producerId) {
                    await consumeProducer(producerId, attemptId);
                } else {
                    const { producers = [] } = await socketRequest(socket, 'get-producers');
                    for (const producer of producers) {
                        await consumeProducer(producer.producerId, attemptId);
                    }
                }
            } catch (err) {
                if (isSupersededAttemptError(err)) return;
                console.warn('[Nextra] Failed to consume new producer:', err.message);
            }
        };

        const onProducerClosed = ({ consumerId }) => {
            console.log('Producer closed for consumer:', consumerId);
            const closed = consumersRef.current.find((consumer) => consumer.id === consumerId);
            if (!closed) return;
            // Before the track goes: the stream rebuilt without it has no frame.
            if (closed.kind === 'video') drawLastFrame(videoRef.current, lastFrameRef.current);
            try { closed.close(); } catch { }
            try { closed.track?.stop(); } catch { }
            consumersRef.current = consumersRef.current.filter((consumer) => consumer.id !== consumerId);
            if (mediaStreamRef.current) {
                const remainingTracks = mediaStreamRef.current.getTracks().filter((track) => track !== closed.track && track.readyState !== 'ended');
                mediaStreamRef.current = new MediaStream(remainingTracks);
                if (videoRef.current) videoRef.current.srcObject = mediaStreamRef.current;
            }
            // The room stays open but has no picture (the host reloaded and has
            // not resumed yet): say so instead of an endless spinner.
            if (watching && playbackMode === 'mediasoup' && !consumersRef.current.some((consumer) => consumer.kind === 'video')) {
                setPictureInterrupted(true);
            }
        };
        const onWhipStatus = ({ reconnecting }) => setWhipReconnecting(!!reconnecting);
        const onFallbackError = ({ message }) => {
            console.error('[WatchView] Fallback worker failed:', message);
            setFallbackState('error');
        };
        socket.on('host-disconnected', onHostDisconnected);
        socket.on('host-reconnected', onHostReconnected);
        socket.on('new-producer', onNewProducer);
        socket.on('producer-closed', onProducerClosed);
        socket.on('whip-status', onWhipStatus);
        socket.on('fallback-error', onFallbackError);
        socket.on('room-ended', onRoomEnded);
        socket.on('server-restarting', onRoomEnded);

        return () => {
            socket.off('host-disconnected', onHostDisconnected);
            socket.off('host-reconnected', onHostReconnected);
            socket.off('new-producer', onNewProducer);
            socket.off('producer-closed', onProducerClosed);
            socket.off('whip-status', onWhipStatus);
            socket.off('fallback-error', onFallbackError);
            socket.off('room-ended', onRoomEnded);
            socket.off('server-restarting', onRoomEnded);
        };
    }, [socket, watching, watchLoading, playbackMode, consumeProducer, cleanupPlayback, dropFallbackClaim, recoveryGuard, viewerSession]);

    // Joins the room as the viewer session `session` (see viewerSession.mjs) and
    // loads the mediasoup device. The session is checked after every await and
    // before anything is committed to a ref or to state: once it has ended (Leave
    // Room, a room that ended, a newer join) the join commits nothing and throws
    // a StaleViewerSessionError, after undoing its join-room on the server where
    // that is safe (abandonStaleJoin).
    const joinRoomAndLoadDevice = useCallback(async (roomCode, session) => {
        const cleanCode = normalizeRoomCode(roomCode);
        // From the moment join-room is sent the server may hold this viewer in the room.
        let mayBeInRoom = true;
        try {
            let response;
            try {
                response = await socketRequest(socket, 'join-room', { code: cleanCode, passphrase });
            } catch (err) {
                // An answer that refuses the join, or a request that never left, put no viewer in the room.
                if (err?.phase === 'server' || err?.phase === 'connect') mayBeInRoom = false;
                throw err;
            }
            session.assertCurrent();
            const { rtpCapabilities } = await socketRequest(socket, 'get-rtp-capabilities');
            session.assertCurrent();
            const device = await getDevice();
            session.assertCurrent();
            if (!device.loaded) {
                await device.load({ routerRtpCapabilities: rtpCapabilities });
                session.assertCurrent();
            }

            // Nothing below awaits: the session cannot end between the last check and the commit.
            deviceRef.current = device;
            const av1ReceiveSupported = hasWebRtcReceiveCodec(device.rtpCapabilities, 'video/AV1');
            const av1Unsupported = isAv1PlaybackUnsupported({
                obsVideoCodec: response.obsVideoCodec,
                receiveCapabilitiesLoaded: device.loaded,
                av1ReceiveSupported,
            });
            if (av1Unsupported) {
                console.warn('[WatchView] WebRTC receive capabilities do not include video/AV1');
            }
            setCodecUnsupported(av1Unsupported);

            joinedRoomCodeRef.current = cleanCode;
            setJoinedRoomCode(cleanCode);
            terminalRoomEndedRef.current = false;
            fallbackStartRejectedRef.current = false;
            setJoined(true);
            setHasProducer(response.hasProducer || false);
            setAllowMediaControl(response.allowMediaControl === true);
            if (response.ingestMode) setIngestMode(response.ingestMode);
            if (typeof response.relayAllowed === 'boolean') setRelayAllowed(response.relayAllowed);
            if (typeof response.hasRoomTurnServer === 'boolean') setRoomHasTurnServer(response.hasRoomTurnServer);
            if (typeof response.obsVideoCodec === 'string') setObsVideoCodec(response.obsVideoCodec);
            if (response.fallbackCodec) setFallbackCodec(response.fallbackCodec);
            setWhipReconnecting(!!response.whipReconnecting);
            return response;
        } catch (err) {
            // Whatever went wrong, a join whose session has ended reports only that.
            if (session.isCurrent()) throw err;
            // The device module keeps what a stale join loaded; the session's end
            // reset it (unless a newer join is using it).
            if (!session.hasNewerJoin()) resetDevice();
            throw abandonStaleJoin(session, {
                mayBeInRoom,
                leaveRoom: () => { if (socket.connected) socket.emit('leave-room', {}, () => { }); },
            });
        }
    }, [socket, passphrase]);

    const handleJoin = useCallback(async () => {
        terminalRoomEndedRef.current = false;
        if (joiningRef.current) return;
        setError('');
        setCodeError(false);
        setUnknownRoom(false);
        setPassphraseRejected(false);
        // A passphrase sent to a room already known to need one is a real try, not the first prompt.
        const passphraseWasTried = passphraseRequired && passphrase.length > 0;
        setHostDisconnected(false);
        setHostReconnectingReason('');
        setIngestMode('browser');
        setRelayAllowed(true);
        setObsVideoCodec(null);
        setRoomHasTurnServer(false);
        setFallbackMode(false);
        setFallbackState(null);
        setFallbackCodec(null);
        setCodecUnsupported(false);
        setWhipReconnecting(false);

        const code = normalizeRoomCode(codeInput);
        if (code.length !== 6) {
            setCodeError(true);
            setError(code ? 'Enter the full 6-character room code.' : 'Please enter a room code.');
            return;
        }

        // Guard against double-submit (button double-click or Enter+click): a second
        // join-room while the first is in flight previously surfaced a misleading
        // "Already in a room" error. joinRoomAndLoadDevice is async (join + device
        // load); joiningRef (checked at the top of this callback) latches it
        // synchronously, while the joining state drives the disabled/label UI.
        joiningRef.current = true;
        setJoining(true);
        // After the double-submit guard: a second click must not end the join in flight.
        const session = viewerSession.begin();
        try {
            await joinRoomAndLoadDevice(code, session);
            setPassphraseRejected(false);
            // The press that joined also asks for the picture.
            if (!MANUAL_START) setAutoStartArmed(true);
        } catch (err) {
            // The session ended while the join ran (a room that ended, a transport
            // failure, the view unmounting): whatever ended it has reset the view.
            if (isStaleViewerSessionError(err) || !session.isCurrent()) return;
            viewerSession.invalidate();
            try {
                await socketRequest(socket, 'leave-room', {}, { timeoutMs: 3000, maxAttempts: 1 });
            } catch { }
            joinedRoomCodeRef.current = '';
            setJoinedRoomCode('');
            setJoined(false);
            if (err.requiresPassphrase) {
                setPassphraseRequired(true);
                setPassphraseRejected(passphraseWasTried);
                setError('');
            } else if (/^room not found/i.test(String(err?.message || err))) {
                setCodeError(true);
                setUnknownRoom(true);
                setError('No room has this code. Codes change each time the host starts sharing, so ask them for the new one.');
            } else {
                setError(err);
            }
        } finally {
            joiningRef.current = false;
            setJoining(false);
        }
    }, [codeInput, joinRoomAndLoadDevice, socket, viewerSession, passphraseRequired, passphrase]);

    // A viewer who pressed Join on the home page for this code joins here
    // without pressing Join Room. The note is taken once (see joinIntent.mjs).
    const joinFromHomePage = useEffectEvent(() => {
        if (takeJoinIntent(normalizeRoomCode(initialCode), getSessionStorageSafely(window))) void handleJoin();
    });
    useEffect(() => {
        if (MANUAL_START) return undefined;
        // After the mount has settled: StrictMode's trial unmount in development
        // ends any join it began, and would take the note with it.
        const timer = setTimeout(joinFromHomePage, 0);
        return () => clearTimeout(timer);
    }, []);

    // Asks the server for the fMP4 relay (fallback-consume-start) and, once it
    // answers, plays it. The start is sent once with a 10 s answer timeout and
    // owned through the subscription ledger (see fallbackStart.mjs): an answer
    // that comes after the viewer left, the room ended, the session was replaced
    // or the start was given up changes nothing, and stops the subscription only
    // while no newer start has replaced it on this connection.
    const enterFallbackMode = useCallback(() => {
        if (fmp4PlayerRef.current || isEnteringFallbackRef.current) return;
        // The room this viewer joined, never what the code box holds.
        const roomCode = joinedRoomCodeRef.current;
        const session = viewerSession.current();
        if (!joinedRef.current || !roomCode || !session || terminalRoomEndedRef.current) return;

        let start;
        try {
            start = beginFallbackStart({
                ledger: subscriptionLedger,
                socket,
                token: session.generation,
                // Whether the viewer that asked still wants the answer.
                isCurrent: (claim) => fallbackClaimRef.current === claim
                    && session.isCurrent()
                    && joinedRef.current
                    && joinedRoomCodeRef.current === roomCode
                    && !terminalRoomEndedRef.current,
            });
        } catch (err) {
            if (!isSocketNotConnectedError(err)) throw err;
            // Nothing was sent, so nothing is buffered into a later connection; the
            // reconnect asks again.
            fallbackResumeRef.current = true;
            setError('Connection interrupted. Reconnecting...');
            return;
        }
        const { claim, settled } = start;
        fallbackClaimRef.current = claim;
        isEnteringFallbackRef.current = true;
        setError('');
        setFallbackMode(true);
        setFallbackState('connecting');

        void (async () => {
            // Whether this start still owned the view when it settled: only then are
            // the entering flag, the claim and the screen its to change.
            let owned = false;
            try {
                const outcome = await settled;
                owned = fallbackClaimRef.current === claim;
                // fallbackStart.mjs has compensated for everything but a start that went through.
                if (owned && outcome.status !== 'started') fallbackClaimRef.current = null;
                if (!owned || outcome.status === 'stale') return;

                if (outcome.status === 'rejected') {
                    console.error('[WatchView] Fallback start error:', outcome.error);
                    fallbackStartRejectedRef.current = true;
                    setFallbackMode(false);
                    setFallbackState(null);
                    setError(outcome.error);
                    return;
                }
                if (outcome.status === 'timeout') {
                    // Latched, like a refusal, so the auto-enter effect does not ask again in a loop.
                    console.warn('[WatchView] Fallback start was not answered:', outcome.error.message);
                    fallbackStartRejectedRef.current = true;
                    setFallbackMode(false);
                    setFallbackState(null);
                    setError('Relay mode did not respond in time. Try again in a moment.');
                    return;
                }
                if (outcome.status === 'disconnected') {
                    // Not latched: the reconnect asks again on the new connection.
                    console.warn('[WatchView] Fallback start interrupted:', outcome.error.message);
                    fallbackResumeRef.current = true;
                    setFallbackMode(false);
                    setFallbackState(null);
                    setError('Connection interrupted. Reconnecting...');
                    return;
                }

                fallbackStartRejectedRef.current = false;

                cleanupPlayback(); // Tear down WebRTC only after the server knows this viewer is switching
                setPlaybackMode('');
                setWatching(false);

                // Provide closure state validity
                if (!videoRef.current) {
                    // Nothing can play it: give the subscription back.
                    fallbackClaimRef.current = null;
                    releaseSubscription(subscriptionLedger, 'fallback', claim, socket, 'fallback-consume-stop');
                    setFallbackMode(false);
                    setFallbackState(null);
                    return;
                }

                const player = createFmp4RelayPlayer({
                    videoElement: videoRef.current,
                    socket,
                    roomCode,
                    onStateChange: (state) => {
                        setFallbackState(state);
                        // A stale connection error contradicts visibly-playing video.
                        if (state === 'playing') setError('');
                    },
                    onError: (msg, err) => {
                        console.error('[WatchView] Fallback error:', msg, err);
                        if (isRelayPlaybackUnsupported(msg)) setError(msg);
                    },
                });

                fmp4PlayerRef.current = player;
                player.start();
            } finally {
                // A start that lost the view to a newer owner leaves the flag to it.
                if (owned || fallbackClaimRef.current === claim) isEnteringFallbackRef.current = false;
            }
        })();
    }, [socket, cleanupPlayback, subscriptionLedger, viewerSession]);

    // Auto-enter fallback mode for OBS rooms only when media is actually ready.
    useEffect(() => {
        if (joined && ingestMode === 'obs' && !fallbackMode && !fmp4PlayerRef.current
            && preferRelayFirst && hasProducer && !whipReconnecting && !watching && !watchLoading
            && !terminalRoomEndedRef.current && !fallbackStartRejectedRef.current) {
            enterFallbackMode();
        }
    }, [joined, ingestMode, fallbackMode, enterFallbackMode, preferRelayFirst, hasProducer, whipReconnecting, watching, watchLoading]);

    const exitFallbackMode = useCallback(() => {
        if (fmp4PlayerRef.current) {
            fmp4PlayerRef.current.stop();
            fmp4PlayerRef.current = null;
        }
        // The subscription held or still being asked for goes back, and only while
        // it is the latest fallback start on this connection. A late answer to a
        // start given up here finds its claim gone and sends nothing.
        const claim = fallbackClaimRef.current;
        fallbackClaimRef.current = null;
        isEnteringFallbackRef.current = false;
        fallbackResumeRef.current = false;
        releaseSubscription(subscriptionLedger, 'fallback', claim, socket, 'fallback-consume-stop');
        setFallbackMode(false);
        setFallbackState(null);
        cleanupPlayback(); // Ensure everything from relay is gone before returning
    }, [socket, cleanupPlayback, subscriptionLedger]);


    const handleTryMediasoup = useCallback(async () => {
        // Nothing starts once the session has ended (Leave Room is waiting for its
        // answer, ...): whatever ended it resets the view.
        const session = viewerSession.current();
        if (!session) return;
        setError('');
        setWatchLoading(true);
        exitFallbackMode();

        try {
            // Unlike handleWatch, nothing else bounds this start.
            await withDeadline(activePlaybackAttemptRef, (attempt) => startMediasoupPlayback({
                forceProbe: true,
                attempt,
            }));
        } catch (err) {
            // Superseded by a cleanup or a newer start, or the session ended: whoever
            // did that owns the view now.
            if (isSupersededAttemptError(err) || !session.isCurrent()) return;
            console.warn('[Nextra] Mediasoup override failed:', err.message);
            setError(err.message || 'WebRTC connection failed.');
            cleanupPlayback();
            setWatching(false);
            setPlaybackMode('');
        } finally {
            setWatchLoading(false);
        }
    }, [startMediasoupPlayback, cleanupPlayback, exitFallbackMode, viewerSession]);


    const handleWatch = useCallback(async () => {
        // Nothing starts once the session has ended (Leave Room is waiting for its
        // answer, ...), and a start that fails after it ended tries no other mode.
        const session = viewerSession.current();
        if (!session) return;
        setError('');
        setPictureInterrupted(false);
        setWatchLoading(true);
        cleanupPlayback();

        // Safety net: never stay in "Connecting..." state for more than 40s total.
        // A browser that cannot play the relay at all is the real cause for a
        // tunnel viewer whose WebRTC fallback then stalls, so keep that message.
        let watchTimedOut = false;
        let relayUnsupportedError = null;
        const watchTimeout = setTimeout(() => {
            watchTimedOut = true;
            cleanupPlayback();
            setWatching(false);
            setWatchLoading(false);
            setError(relayUnsupportedError?.message || 'Connection timed out. Check your network or try again.');
        }, 40000);

        if (preferRelayFirst) {
            try {
                console.log('[Nextra] Starting relay playback first: direct video is not expected to reach this viewer.');
                await startRelayPlayback();
                if (watchTimedOut) return;
                console.log('[Nextra] Relay playback connected.');
            } catch (primaryErr) {
                // A superseded attempt leaves the session to whoever superseded it.
                if (watchTimedOut || isSupersededAttemptError(primaryErr) || !session.isCurrent()) return;
                console.warn('[Nextra] Relay-first playback failed; trying WebRTC fallback:', primaryErr.message);
                if (isRelayPlaybackUnsupported(primaryErr)) relayUnsupportedError = primaryErr;
                cleanupPlayback();

                try {
                    console.log('[Nextra] Trying mediasoup fallback.');
                    await startMediasoupPlayback();
                    if (watchTimedOut) return;
                    console.log('[Nextra] Mediasoup fallback connected.');
                } catch (fallbackErr) {
                    if (watchTimedOut || isSupersededAttemptError(fallbackErr) || !session.isCurrent()) return;
                    cleanupPlayback();
                    setWatching(false);
                    console.error('[Nextra] Secondary playback attempt failed:', fallbackErr.message);
                    setError(relayUnsupportedError?.message || fallbackErr.message || primaryErr.message || 'Failed to start watching.');
                }
            } finally {
                clearTimeout(watchTimeout);
                if (!watchTimedOut) {
                    setWatchLoading(false);
                }
            }
            return;
        }

        try {
            console.log('[Nextra] Starting mediasoup playback…');
            await startMediasoupPlayback();
            if (watchTimedOut) return;
            console.log('[Nextra] Mediasoup playback connected.');
        } catch (primaryErr) {
            if (watchTimedOut || isSupersededAttemptError(primaryErr) || !session.isCurrent()) return;
            if (!relayAllowed) {
                cleanupPlayback();
                setWatching(false);
                setError(primaryErr.message || 'Failed to start watching.');
                return;
            }
            console.warn('[Nextra] Primary playback failed; trying relay fallback:', primaryErr.message);
            cleanupPlayback();

            try {
                console.log('[Nextra] Starting relay playback…');
                await startRelayPlayback();
                if (watchTimedOut) return;
                console.log('[Nextra] Relay playback connected.');
            } catch (fallbackErr) {
                if (watchTimedOut || isSupersededAttemptError(fallbackErr) || !session.isCurrent()) return;
                cleanupPlayback();
                setWatching(false);
                console.error('[Nextra] Relay fallback also failed:', fallbackErr.message);
                setError(fallbackErr.message || primaryErr.message || 'Failed to start watching.');
            }
        } finally {
            clearTimeout(watchTimeout);
            if (!watchTimedOut) {
                setWatchLoading(false);
            }
        }
    }, [cleanupPlayback, preferRelayFirst, relayAllowed, startMediasoupPlayback, startRelayPlayback, viewerSession]);

    const handleToggleMedia = useCallback(async () => {
        setMediaControlStatus('');
        try {
            await socketRequest(socket, 'toggle_media');
            setMediaControlStatus('Media command sent.');
        } catch (err) {
            setMediaControlStatus(err.message);
        }
        setTimeout(() => setMediaControlStatus(''), 3500);
    }, [socket]);

    // The start a Join Room press asked for, once: as soon as the host's media is
    // there (at once, or when the host starts) and nothing is starting or playing.
    // The request is spent as soon as a start runs, playback plays, the viewer
    // left (or the join failed) or the room ended; a failed start is not tried
    // again, Watch Stream is. An OBS room that prefers the relay is started by
    // the "Auto-enter fallback mode" effect, so this one spends it unused.
    const autoStartSpent = !joined || hostDisconnected || watching || watchLoading || fallbackMode
        || (hasProducer && ingestMode === 'obs' && preferRelayFirst);
    if (autoStartArmed && autoStartSpent) setAutoStartArmed(false);
    useEffect(() => {
        if (!autoStartArmed || !hasProducer || autoStartSpent) return undefined;
        // One task later, like the other state this view changes from an effect.
        const start = setTimeout(() => {
            setAutoStartArmed(false);
            void handleWatch();
        }, 0);
        return () => clearTimeout(start);
    }, [autoStartArmed, hasProducer, autoStartSpent, handleWatch]);

    const handleLeave = useCallback(async () => {
        // Before the first await: a join or rejoin still on its way (a reconnect
        // can be rejoining while this view stays usable) must find its session
        // over when it finishes, not restore the room this leaves, and no queued
        // recovery may resume it either.
        viewerSession.invalidate();
        recoveryGuard.clearFollowUp();
        // leave-room takes the viewer's fallback subscription with it, and a start
        // still waiting for its answer must find the viewer gone, not start a
        // player in whichever room joins next.
        dropFallbackClaim();
        fallbackResumeRef.current = false;
        // Playback ends with the session, before the wait for the server's answer
        // (up to 5 s): a start, its fallback to the other mode or a recovery still
        // on its way is superseded now, so none of them sends a request into the
        // room being left.
        cleanupPlayback();
        try {
            await socketRequest(socket, 'leave-room', {}, { timeoutMs: 5000, maxAttempts: 1 });
        } catch (err) {
            console.warn('[Nextra] leave-room failed:', err.message);
        }

        terminalRoomEndedRef.current = false;
        resetDevice();
        joinedRoomCodeRef.current = '';
        setJoinedRoomCode('');
        setJoined(false);
        setWatching(false);
        // A rejoin that this leave outlived sets it and, being stale, never clears it.
        setWatchLoading(false);
        setHasProducer(false);
        setHostDisconnected(false);
        setHostReconnectingReason('');
        setError('');
        setPlaybackMode('');
        setIsMuted(false);
        setRoomHasTurnServer(false);
        setIngestMode('browser');
        setRelayAllowed(true);
        setObsVideoCodec(null);
        setFallbackMode(false);
        setFallbackState(null);
        setFallbackCodec(null);
        setCodecUnsupported(false);
        setWhipReconnecting(false);
    }, [cleanupPlayback, recoveryGuard, dropFallbackClaim, socket, viewerSession]);

    useEffect(() => {
        const recoverTransport = async (reason, { wasWatching, previousPlaybackMode, wasFallbackMode }) => {
            // The session has ended (Leave Room is waiting for its answer, ...):
            // whatever ended it resets the view, and nothing starts in the room left.
            const session = viewerSession.current();
            if (!session) return;
            // The fMP4 relay is given up the way Try WebRTC gives it up: its player
            // stops, and the subscription it holds or a start still waiting for its
            // answer goes back through the ledger, so a late answer starts nothing.
            exitFallbackMode();
            setWatching(false);
            setHostDisconnected(false);
            setHostReconnectingReason('');
            setPlaybackMode('');
            setError(reason || 'Stream connection interrupted. Reconnecting...');

            // In relay mode or entering it: the viewer asked for the relay, which the
            // failed WebRTC transport has no part in. Ask for it again.
            if (wasFallbackMode) {
                enterFallbackMode();
                return;
            }
            if (!wasWatching) return;

            setWatchLoading(true);
            try {
                await recoverPlayback(activePlaybackAttemptRef, {
                    startWebRtc: previousPlaybackMode === 'relay' ? null : (attempt) => startMediasoupPlayback({
                        relayAllowedOverride: relayAllowed,
                        turnAvailableOverride: roomHasTurnServer || hasTurnServer,
                        attempt,
                    }),
                    startRelay: previousPlaybackMode === 'relay' || relayAllowed !== false
                        ? (attempt) => startRelayPlayback({ attempt })
                        : null,
                    onWebRtcFailed: (err) => {
                        console.warn('[Nextra] Recovered WebRTC transport failed; trying relay:', err.message);
                        cleanupPlayback();
                    },
                    isSessionCurrent: () => session.isCurrent(),
                });
                setError('');
            } catch (err) {
                // Whoever superseded the attempt, or ended the session, owns the view now.
                if (isSupersededAttemptError(err) || !session.isCurrent()) return;
                console.warn('[Nextra] Failed to recover viewer transport:', err.message);
                cleanupPlayback();
                setWatching(false);
                setPlaybackMode('');
                setFallbackMode(false);
                setFallbackState(null);
                setError(err.message || 'Stream connection was interrupted. Click Watch Stream to reconnect.');
            } finally {
                setWatchLoading(false);
            }
        };

        const onTransportFailed = ({ reason, recoverable } = {}) => {
            if (recoverable && joinedRef.current) {
                // A transport failure reported while a recovery runs is dropped: that
                // recovery replaces the transport anyway.
                void recoveryGuard.run('transport-failed', (intent) => recoverTransport(reason, intent), {
                    captureIntent: () => readResumeIntent(watchingRef, playbackModeRef, fallbackModeRef),
                });
                return;
            }

            // The session ends here: a join still on its way must not restore it.
            viewerSession.invalidate();
            recoveryGuard.clearFollowUp();
            dropFallbackClaim();
            fallbackResumeRef.current = false;
            cleanupPlayback();
            resetDevice();
            joinedRoomCodeRef.current = '';
            setJoinedRoomCode('');
            setJoined(false);
            setWatching(false);
            setWatchLoading(false);
            setHasProducer(false);
            setHostDisconnected(false);
            setHostReconnectingReason('');
            setPlaybackMode('');
            setIsMuted(false);
            setRoomHasTurnServer(false);
            setIngestMode('browser');
            setRelayAllowed(true);
            setObsVideoCodec(null);
            setFallbackMode(false);
            setFallbackState(null);
            setFallbackCodec(null);
            setCodecUnsupported(false);
            setWhipReconnecting(false);
            setError(reason || 'Stream connection failed. Please rejoin the room.');
        };

        socket.on('transport-failed', onTransportFailed);
        return () => socket.off('transport-failed', onTransportFailed);
    }, [
        socket,
        cleanupPlayback,
        dropFallbackClaim,
        enterFallbackMode,
        exitFallbackMode,
        hasTurnServer,
        recoveryGuard,
        relayAllowed,
        roomHasTurnServer,
        startMediasoupPlayback,
        startRelayPlayback,
        viewerSession,
    ]);

    useEffect(() => {
        const rejoinAfterReconnect = async ({ wasWatching, previousPlaybackMode, wasFallbackMode: wasInFallbackMode }) => {
            // A fallback start the drop interrupted is resumed like fallback mode itself.
            const wasFallbackMode = wasInFallbackMode || fallbackResumeRef.current;
            fallbackResumeRef.current = false;
            if (!joinedRef.current || terminalRoomEndedRef.current) return;
            // The session was ended (Leave Room is waiting for its answer, ...):
            // there is nothing left to rejoin.
            if (!viewerSession.active) return;
            const roomCode = joinedRoomCodeRef.current || normalizeRoomCode(codeInput);
            if (!roomCode) return;

            console.warn('[Nextra] Socket reconnected while in a room - rejoining viewer session.');
            const session = viewerSession.begin();

            cleanupPlayback();
            resetDevice();
            setWatching(false);
            setHostDisconnected(false);
            setHostReconnectingReason('');
            setPlaybackMode('');
            setFallbackMode(false);
            setFallbackState(null);
            setWhipReconnecting(false);
            if (wasWatching || wasFallbackMode) {
                setWatchLoading(true);
                setError('Connection interrupted. Reconnecting...');
            }

            try {
                // Throws a StaleViewerSessionError, with nothing committed, when the
                // session ended meanwhile; then there is nothing to resume.
                const response = await joinRoomAndLoadDevice(roomCode, session);
                setError('');

                if ((wasWatching || wasFallbackMode) && response.hasProducer) {
                    try {
                        if (wasFallbackMode) {
                            enterFallbackMode();
                        } else {
                            await recoverPlayback(activePlaybackAttemptRef, {
                                startWebRtc: previousPlaybackMode === 'relay' ? null : (attempt) => startMediasoupPlayback({
                                    relayAllowedOverride: response.relayAllowed,
                                    turnAvailableOverride: !!response.hasRoomTurnServer || hasTurnServer,
                                    attempt,
                                }),
                                startRelay: previousPlaybackMode === 'relay' || response.relayAllowed !== false
                                    ? (attempt) => startRelayPlayback({ attempt })
                                    : null,
                                onWebRtcFailed: (err) => {
                                    console.warn('[Nextra] Reconnected WebRTC playback failed; trying relay:', err.message);
                                    cleanupPlayback();
                                },
                                isSessionCurrent: () => session.isCurrent(),
                            });
                        }
                    } catch (err) {
                        // Whoever superseded the attempt, or ended the session, owns the view now.
                        if (isSupersededAttemptError(err) || !session.isCurrent()) return;
                        console.warn('[Nextra] Rejoined room but could not resume playback:', err.message);
                        cleanupPlayback();
                        setWatching(false);
                        setPlaybackMode('');
                        setFallbackMode(false);
                        setFallbackState(null);
                        setError(err.message || 'Reconnected. Click Watch Stream to resume playback.');
                    }
                }
            } catch (err) {
                // The session ended while the join ran (Leave Room, a room that
                // ended, ...): whatever ended it has reset the view, and a newer
                // join may be using it now.
                if (isStaleViewerSessionError(err) || !session.isCurrent()) return;
                console.warn('[Nextra] Failed to rejoin viewer session after reconnect:', err.message);
                viewerSession.invalidate();
                cleanupPlayback();
                resetDevice();
                joinedRoomCodeRef.current = '';
                setJoinedRoomCode('');
                setJoined(false);
                setWatching(false);
                setWatchLoading(false);
                setHasProducer(false);
                setHostDisconnected(false);
                setHostReconnectingReason('');
                setPlaybackMode('');
                setIsMuted(false);
                setRoomHasTurnServer(false);
                setIngestMode('browser');
                setRelayAllowed(true);
                setObsVideoCodec(null);
                setFallbackMode(false);
                setFallbackState(null);
                setFallbackCodec(null);
                setCodecUnsupported(false);
                setWhipReconnecting(false);
                setError('Connection was lost. Please rejoin the room.');
            } finally {
                // A session that ended meanwhile cleared this itself.
                if (session.isCurrent()) setWatchLoading(false);
            }
        };

        const onReconnect = () => {
            // The fallback subscription (and a start that was waiting for its answer)
            // belonged to the connection that is gone: the server dropped it, so no
            // stop, and the entering flag no longer blocks the next start.
            dropFallbackClaim();
            // A reconnect during a recovery is not dropped: the new socket.id must
            // rejoin the room. It runs once, after the recovery in progress.
            void recoveryGuard.run('reconnect', rejoinAfterReconnect, {
                followUp: true,
                captureIntent: () => readResumeIntent(watchingRef, playbackModeRef, fallbackModeRef),
            });
        };

        socket.on('connect', onReconnect);
        return () => socket.off('connect', onReconnect);
    }, [
        socket,
        codeInput,
        cleanupPlayback,
        dropFallbackClaim,
        enterFallbackMode,
        hasTurnServer,
        joinRoomAndLoadDevice,
        recoveryGuard,
        startMediasoupPlayback,
        startRelayPlayback,
        viewerSession,
    ]);

    useEffect(() => () => {
        // Closed, not just ended: the socket belongs to whichever view comes next,
        // so a join still on its way must not send a leave for it afterwards.
        viewerSession.close();
        dropFallbackClaim();
        fallbackResumeRef.current = false;
        if (fmp4PlayerRef.current) {
            fmp4PlayerRef.current.stop();
            fmp4PlayerRef.current = null;
        }
        socket.emit('leave-room');
        cleanupPlayback();
        resetDevice();
    }, [cleanupPlayback, dropFallbackClaim, socket, viewerSession]);

    // Only while a WebRTC playback is running; Leave Room or a relay start ends it.
    const hostPictureStopped = pictureInterrupted && watching && playbackMode === 'mediasoup' && !fallbackMode;
    // The connection stands, and no frame has come over it yet.
    const waitingForPicture = watching && playbackMode === 'mediasoup' && !fallbackMode && !pictureShown;
    const playbackStatus = fallbackMode
        ? `Relay Mode (${fallbackCodec || 'unknown'}) - ${fallbackState || 'initializing'}`
        : watching && playbackMode === 'relay'
            ? 'Compatibility relay mode active (higher latency).'
            : hostPictureStopped
                ? 'Waiting for the host\'s picture to come back.'
                : waitingForPicture
                    ? 'Connected. Waiting for the first picture.'
                    : watching
                        ? ingestMode === 'obs'
                            ? 'OBS WebRTC mode active (lowest latency).'
                            : 'WebRTC mode active (lowest latency).'
                        : '';
    // A picture is on the screen: the LIVE badge shows, and the control bar may rest.
    const pictureLive = (watching && !waitingForPicture && !hostPictureStopped && !hostReconnectingReason)
        || (fallbackMode && fallbackState === 'playing');
    const viewerStatus = describeViewerStatus({
        watching,
        playbackMode,
        fallbackMode,
        fallbackState,
        quality: connectionQuality?.quality,
        pictureInterrupted: hostPictureStopped,
        pictureShown,
    });
    const statusPanelShown = statusPanelOpen && Boolean(viewerStatus);
    const controlsShown = !pictureLive || controlsAwake || statusPanelShown;
    const playing = watching || fallbackMode;
    const showSoundChip = soundBlocked && isMuted && playing;
    // What the volume slider shows: nothing while muted.
    const shownVolume = isMuted ? 0 : Math.round(volume * 100);
    // An ended room says why in its own overlay, so the notice stack leaves it out.
    const hasStageNotice = (Boolean(error) && !hostDisconnected) || whipReconnecting
        || (ingestMode === 'obs' && obsVideoCodec === 'av1' && codecUnsupported);
    const pictureStarting = hasProducer && !MANUAL_START && (autoStartArmed || watchLoading);
    // Either "The host dropped out" overlay is on screen, over the last picture.
    const hostDroppedOut = !hostDisconnected && (Boolean(hostReconnectingReason) || hostPictureStopped);

    // The last picture goes once neither overlay is up: the picture is back,
    // the room ended or playback stopped. In the commit, not after it: a
    // reconnected host's producer-closed often follows within milliseconds and
    // draws again, which a passive effect still pending would wipe.
    useLayoutEffect(() => {
        if (!hostDroppedOut) clearLastFrame(lastFrameRef.current);
    }, [hostDroppedOut]);

    // Once a picture shows, the bar rests CONTROLS_REST_MS after the last input.
    useEffect(() => {
        if (!pictureLive) return undefined;
        const wake = setTimeout(wakeControls, 0);
        return () => clearTimeout(wake);
    }, [pictureLive, wakeControls]);

    return (
        <div className={joined ? 'view-container watch-live' : 'view-container'}>
            {!joined ? (
                <div className="join-form join-card">
                    <h1>{passphraseRequired ? 'This room has a passphrase' : 'Join a stream'}</h1>
                    <p className="join-hint" id="joinHint" role="status">
                        {(() => {
                            if (passphraseRequired) return 'Enter the passphrase the host gave you.';
                            const codeLength = normalizeRoomCode(codeInput).length;
                            return codeLength > 0 && codeLength < 6
                                ? `${codeLength}/6 characters`
                                : 'Enter the 6-character room code from the host.';
                        })()}
                    </p>
                    <div className="join-field">
                        <label className="input-label" htmlFor="roomCode">Room code</label>
                        <div className="code-entry">
                            <div className="code-boxes" aria-hidden="true">
                                {Array.from({ length: 6 }, (_, index) => {
                                    const typed = normalizeRoomCode(codeInput);
                                    return (
                                        <span
                                            key={index}
                                            className="code-box"
                                            data-active={index === Math.min(typed.length, 5) || undefined}
                                        >
                                            {typed[index] || ''}
                                        </span>
                                    );
                                })}
                            </div>
                            <input
                                ref={codeInputRef}
                                id="roomCode"
                                type="text"
                                className="input-code"
                                value={codeInput}
                                onChange={(evt) => {
                                    setCodeError(false);
                                    setUnknownRoom(false);
                                    setPassphraseRequired(false);
                                    setPassphraseRejected(false);
                                    setPassphrase('');
                                    setCodeInput(formatRoomCode(extractRoomCode(evt.target.value)));
                                }}
                                onKeyDown={(evt) => evt.key === 'Enter' && !joining && handleJoin()}
                                autoFocus
                                inputMode="text"
                                autoCapitalize="characters"
                                autoComplete="off"
                                spellCheck={false}
                                maxLength={64}
                                aria-describedby={error ? 'joinHint watchError' : 'joinHint'}
                                aria-invalid={codeError || undefined}
                                aria-busy={joining || undefined}
                                disabled={joining}
                            />
                        </div>
                    </div>
                    <UserErrorAlert error={error} id="watchError" variant="inline" />
                    {passphraseRequired && (
                        <div className="join-field">
                            <p className="join-step-note" role="status">
                                This room requires a passphrase. The room code has been kept; enter the passphrase to continue.
                            </p>
                            <label className="input-label" htmlFor="roomPassphrase">Room passphrase</label>
                            <input
                                ref={passphraseInputRef}
                                id="roomPassphrase"
                                type="password"
                                className="select-input join-passphrase"
                                value={passphrase}
                                onChange={(evt) => {
                                    setPassphraseRejected(false);
                                    setPassphrase(evt.target.value);
                                }}
                                onKeyDown={(evt) => evt.key === 'Enter' && !joining && handleJoin()}
                                autoComplete="current-password"
                                disabled={joining}
                                aria-busy={joining || undefined}
                                aria-invalid={passphraseRejected || undefined}
                                aria-describedby={passphraseRejected ? 'passphraseError' : undefined}
                            />
                            {passphraseRejected && (
                                <p className="field-error" id="passphraseError" role="alert">
                                    That passphrase didn't match. Check it and try again.
                                </p>
                            )}
                        </div>
                    )}
                    <button
                        className="btn btn-primary btn-main"
                        onClick={handleJoin}
                        disabled={joining}
                        aria-busy={joining || undefined}
                    >
                        {joining ? 'Joining...' : 'Join Room'}
                    </button>
                    {unknownRoom && (
                        <button
                            type="button"
                            className="join-link"
                            onClick={() => {
                                setCodeInput('');
                                setError('');
                                setCodeError(false);
                                setUnknownRoom(false);
                                codeInputRef.current?.focus();
                            }}
                        >
                            Try another code
                        </button>
                    )}
                    <p className="join-paste-hint">Or paste the link you were sent.</p>
                </div>
            ) : (
                <>
                    <div
                        ref={stageRef}
                        className={[
                            'video-container watch-video',
                            isFitToPage && 'is-fit',
                            controlsShown && 'controls-shown',
                        ].filter(Boolean).join(' ')}
                        onPointerMove={wakeControls}
                        onPointerDown={wakeControls}
                        onKeyDown={wakeControls}
                    >
                        <div className="watch-picture">
                            <video
                                ref={videoRef}
                                className="video-player"
                                autoPlay
                                playsInline
                                muted={isMuted}
                                onPlay={() => { userPausedRef.current = false; }}
                                onPause={() => { userPausedRef.current = true; }}
                                onEmptied={() => setPictureShown(false)}
                                onLoadedData={syncPictureShown}
                                onResize={syncPictureShown}
                                onVolumeChange={(evt) => {
                                    setIsMuted(evt.target.muted);
                                    setVolume(evt.target.volume);
                                }}
                            />

                            {/* The last picture behind "The host dropped out"; drawn by
                                drawLastFrame, empty (0 wide) otherwise. */}
                            <canvas
                                ref={lastFrameRef}
                                className="watch-last-frame"
                                aria-hidden="true"
                                width={0}
                                height={0}
                                hidden={!hostDroppedOut}
                            />

                            {!watching && !hostDisconnected && !fallbackMode && (
                                <div
                                    className="video-overlay watch-state"
                                    role={hasProducer && !pictureStarting ? undefined : 'status'}
                                >
                                    {pictureStarting ? (
                                        <>
                                            <p className="video-overlay-status watch-state-title">
                                                <span className="spinner" aria-hidden="true" />
                                                Starting the picture…
                                            </p>
                                            {relayStartingId !== null && (
                                                <p className="watch-state-sub">
                                                    Direct video is not available here, so the backup connection is starting.
                                                    This can take a few seconds.
                                                </p>
                                            )}
                                        </>
                                    ) : hasProducer ? (
                                        <button
                                            className="btn btn-primary btn-main"
                                            onClick={handleWatch}
                                            disabled={watchLoading}
                                        >
                                            {watchLoading ? 'Connecting...' : 'Watch Stream'}
                                        </button>
                                    ) : MANUAL_START ? (
                                        <>
                                            <p className="watch-state-title">Waiting for the host</p>
                                            <p className="watch-state-sub">
                                                You&apos;re in room {formatRoomCode(joinedRoomCode)}.
                                                A <strong>Watch Stream</strong> button appears here once the host&apos;s media starts.
                                            </p>
                                        </>
                                    ) : (
                                        <>
                                            <p className="watch-state-title">Waiting for the host</p>
                                            <p className="watch-state-sub">
                                                You&apos;re in room {formatRoomCode(joinedRoomCode)}. The stream starts here by itself.
                                            </p>
                                        </>
                                    )}
                                </div>
                            )}

                            {hostReconnectingReason && !hostDisconnected && (
                                <div className="video-overlay watch-state" role="status">
                                    <p className="watch-state-title">The host dropped out</p>
                                    <p className="watch-state-sub">
                                        Trying to reconnect. You don&apos;t need to do anything.
                                    </p>
                                </div>
                            )}

                            {hostPictureStopped && !hostReconnectingReason && !hostDisconnected && (
                                <div className="video-overlay watch-state" role="status">
                                    <p className="watch-state-title">The host dropped out</p>
                                    <p className="watch-state-sub">
                                        Waiting for the picture to come back. You don&apos;t need to do anything.
                                    </p>
                                </div>
                            )}

                            {/* Ending is normal: no red, and two ways forward. The title is
                                the page's one alert, with the server's reason. */}
                            {hostDisconnected && (
                                <div className="video-overlay watch-state">
                                    <p className="watch-state-title" role="alert" id="watchError">
                                        {roomEndedReason || 'This room has ended'}
                                    </p>
                                    {roomEndedReason && (
                                        <p className="watch-state-sub">This room has ended.</p>
                                    )}
                                    <div className="watch-state-actions">
                                        <button className="btn btn-primary btn-main" type="button" onClick={handleLeave}>
                                            Join another room
                                        </button>
                                        <a href="#" className="btn btn-outline">Home</a>
                                    </div>
                                </div>
                            )}

                            {(hasStageNotice || mediaControlStatus || showSoundChip) && (
                                <div className="watch-top">
                                    {hasStageNotice && (
                                        <div className="watch-notices">
                                            {!hostDisconnected && <UserErrorAlert error={error} id="watchError" />}

                                            {whipReconnecting && (
                                                <div className="alert alert-warning" role="status">
                                                    OBS disconnected — waiting for reconnection...
                                                </div>
                                            )}

                                            {ingestMode === 'obs' && obsVideoCodec === 'av1' && codecUnsupported && (
                                                <div className="alert alert-error" role="alert">
                                                    This browser&apos;s WebRTC receive capabilities do not include video/AV1. This AV1 room has no relay fallback.
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {mediaControlStatus && (
                                        <div className="media-status watch-control-status" role="status">{mediaControlStatus}</div>
                                    )}

                                    {showSoundChip && (
                                        <button
                                            type="button"
                                            className="watch-sound-chip"
                                            onClick={() => {
                                                setSoundBlocked(false);
                                                syncMutedState(false);
                                            }}
                                        >
                                            <ControlIcon name="sound" />
                                            Tap for sound
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>

                        <div className="watch-controls">
                            <div className="watch-controls-info">
                                {pictureLive && <span className="watch-live-badge">LIVE</span>}
                                <span className="watch-room-code" title="Room code">{formatRoomCode(joinedRoomCode)}</span>
                                {viewerStatus && (
                                    <div className="watch-status">
                                        <button
                                            ref={statusChipRef}
                                            type="button"
                                            className="watch-status-chip"
                                            aria-expanded={statusPanelShown}
                                            aria-controls="watchStatusPanel"
                                            onClick={() => setStatusPanelOpen(!statusPanelShown)}
                                        >
                                            <StatusPill tone={viewerStatus.tone}>{viewerStatus.label}</StatusPill>
                                        </button>
                                        <div
                                            ref={statusPanelRef}
                                            id="watchStatusPanel"
                                            className="watch-status-panel"
                                            hidden={!statusPanelShown}
                                        >
                                            {statusPanelShown && (
                                                <>
                                                    {connectionQuality && (
                                                        <dl className="watch-status-numbers">
                                                            <div>
                                                                <dt>RTT</dt>
                                                                <dd>{connectionQuality.rttMs == null ? 'n/a' : `${connectionQuality.rttMs.toFixed(0)} ms`}</dd>
                                                            </div>
                                                            <div>
                                                                <dt>Jitter</dt>
                                                                <dd>{connectionQuality.jitterMs == null ? 'n/a' : `${connectionQuality.jitterMs.toFixed(1)} ms`}</dd>
                                                            </div>
                                                            <div>
                                                                <dt>Packets lost</dt>
                                                                <dd>{connectionQuality.packetsLost}</dd>
                                                            </div>
                                                        </dl>
                                                    )}
                                                    {playbackStatus && <p className="watch-status-sentence">{playbackStatus}</p>}
                                                </>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div className="watch-controls-actions">
                                {playing && allowMediaControl && (
                                    <button className="btn btn-secondary watch-btn" type="button" onClick={handleToggleMedia}>
                                        Play/Pause Host Media
                                    </button>
                                )}

                                {watching && !fallbackMode && playbackMode === 'mediasoup' && ingestMode === 'obs' && relayAllowed && !codecUnsupported && (
                                    <button className="btn btn-secondary watch-btn" type="button" onClick={enterFallbackMode}>
                                        Switch to Relay Mode
                                    </button>
                                )}
                                {fallbackMode && (
                                    <button className="btn btn-secondary watch-btn" type="button" onClick={handleTryMediasoup} disabled={watchLoading}>
                                        Try WebRTC
                                    </button>
                                )}

                                {playing && (
                                    <div className="watch-volume">
                                        <button
                                            className="btn btn-secondary watch-btn watch-btn-icon watch-btn-main"
                                            type="button"
                                            title={isMuted ? 'Unmute Audio' : 'Mute Audio'}
                                            onClick={handleToggleMuted}
                                        >
                                            <ControlIcon name={isMuted ? 'muted' : 'sound'} />
                                            <span className="watch-btn-text">{isMuted ? 'Unmute Audio' : 'Mute Audio'}</span>
                                        </button>
                                        <input
                                            type="range"
                                            className="watch-volume-slider"
                                            min="0"
                                            max="100"
                                            step="1"
                                            value={shownVolume}
                                            aria-label="Volume"
                                            aria-valuetext={`${shownVolume}%`}
                                            title={`Volume ${shownVolume}%`}
                                            style={{ '--volume-fill': `${shownVolume}%` }}
                                            onChange={handleVolumeInput}
                                        />
                                    </div>
                                )}

                                <button
                                    className="btn btn-secondary watch-btn watch-btn-icon watch-btn-fit"
                                    type="button"
                                    aria-pressed={isFitToPage}
                                    title={isFitToPage ? 'Fill window' : 'Fit to page'}
                                    onClick={() => setIsFitToPage(!isFitToPage)}
                                >
                                    <ControlIcon name={isFitToPage ? 'fill' : 'fit'} />
                                    <span className="watch-btn-text">{isFitToPage ? 'Fill window' : 'Fit to page'}</span>
                                </button>

                                {playing && (
                                    <button
                                        className="btn btn-secondary watch-btn watch-btn-icon watch-btn-main"
                                        type="button"
                                        aria-pressed={isFullscreen}
                                        title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                                        onClick={handleToggleFullscreen}
                                    >
                                        <ControlIcon name={isFullscreen ? 'exitFullscreen' : 'fullscreen'} />
                                        <span className="watch-btn-text">{isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}</span>
                                    </button>
                                )}

                                <button className="btn btn-secondary watch-btn watch-btn-main" type="button" onClick={handleLeave}>
                                    <ControlIcon name="leave" />
                                    <span>Leave Room</span>
                                </button>
                            </div>

                            <p className="watch-turn-hint">
                                Turn your phone sideways, or press Fullscreen, for a bigger picture.
                            </p>
                        </div>
                    </div>

                    {playbackStatus && <div className="media-status visually-hidden" role="status">{playbackStatus}</div>}
                </>
            )}
        </div>
    );
}
