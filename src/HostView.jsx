import React, { useState, useRef, useEffect, useCallback, useContext } from 'react';
import { SocketContext } from './context/SocketContext';
import { getDevice, resetDevice, socketRequest } from './lib/mediasoupClient';
import { configureObsStream, openObsControlChannel, stopObsStream, stopObsThroughChannel } from './lib/obsWebSocket';
import { getAv1EncoderCandidates } from './lib/obsOutputModel.mjs';
import CopyField from './components/CopyField';
import Modal from './components/Modal';
import HostDiagnostics from './components/HostDiagnostics';
import UserErrorAlert from './components/UserErrorAlert';
import RoomSharePanel from './components/RoomSharePanel';
import HostSignInPanel from './components/HostSignInPanel';
import { useHostSessionController } from './hooks/useHostSessionController';
import { getLocalStorageSafely, isMediaDebugEnabled } from './lib/mediaDebug.mjs';
import { evaluateHostPreflight, deviceCannotShare } from './lib/hostPreflight.mjs';
import { buildDiagnosticBundle, downloadDiagnosticBundle } from './lib/diagnosticBundle.mjs';
import { setNavigationGuard } from './lib/navigationGuard.mjs';
import { ASSUMED_OPERATOR_ACCESS, fetchHostConfig, readOperatorAccess, signOutHost } from './lib/hostSignIn.mjs';
import { RELOAD_PRESERVE, createStartAttempt, startOperationGuardFor } from './lib/startOperationGuard.mjs';
import { obsOperationQueue } from './lib/obsOperationQueue.mjs';
import { obsSetupSteps } from './lib/obsSetupSteps.mjs';
import { publicLinkNote } from './lib/inviteLinks.mjs';
import { buildWhipBroadcastUrl as buildWhipUrl } from './lib/whipUrl.mjs';
import {
    START_PHASES,
    createCancellableWait,
    hostStoppedPayload,
    isIngestModeMismatch,
    reclaimAfterReconnect,
    reclaimWithRetry,
    recoveredRoomIngestMode,
    rememberSocketId,
    shouldStopObsAfterFailedReclaim,
    shouldTeardownAfterStartFailure,
} from './lib/hostRecovery.mjs';
import {
    RELAY_BITRATE_STEP_UP_AFTER_MS,
    RELAY_MP4_MIME_TYPE,
    RELAY_RECORDER_RESTART_BUDGET,
    createRelayRecorderRestartBudget,
    decideRelayRecorderAction,
    lowerRelayBitrate,
    raiseRelayBitrate,
    selectRelayRecorderFormat,
} from './lib/relayRecorderFormat.mjs';

const VIDEO_CODEC_OPTIONS = { videoGoogleStartBitrate: 5_000 };
const OBS_MAX_BITRATE_KBPS = 45_000;
// Nextra asks OBS for a keyframe every second. Keyframes this far apart mean OBS
// is streaming on its own defaults instead.
const OBS_SLOW_KEYFRAME_MS = 2500;
const AUDIO_CODEC_OPTIONS = {
    opusStereo: 1,
    opusFec: 1,
    opusDtx: 0,
};
const OBS_TUNING_PROFILES = {
    balanced: {
        label: 'Balanced',
        bitrateMultiplier: 1,
        x264Preset: 'veryfast',
        nvencPreset: 'p5',
        nvencMultipass: 'fullres',
    },
    crisp: {
        label: 'Crisp',
        bitrateMultiplier: 1.15,
        x264Preset: 'faster',
        nvencPreset: 'p6',
        nvencMultipass: 'fullres',
    },
    max: {
        label: 'Max',
        bitrateMultiplier: 1.3,
        x264Preset: 'fast',
        nvencPreset: 'p6',
        nvencMultipass: 'fullres',
    },
};
const OBS_WS_PASSWORD_STORAGE_KEY = 'nextra.obsWsPassword.v1';
const OBS_CONNECTING_MESSAGE = 'Connecting to OBS...';
// OBS requests from this page run one at a time (src/lib/obsOperationQueue.mjs).
const OBS_WAITING_MESSAGE = 'Waiting for the previous OBS setup to finish...';
const BYOK_TURN_SESSION_STORAGE_KEY = 'nextra.byokTurnSession.v1';
const HOST_RECOVERY_SESSION_STORAGE_KEY = 'nextra.hostRecovery.v1';
const CAPTURE_PREFS_STORAGE_KEY = 'nextra.capturePrefs.v1';
// The longest a start's room request can stay unsettled as socketRequest runs
// it: leave-room (one 5 s attempt after up to 10 s waiting for the connection)
// and create-room (two 15 s attempts, each after up to 10 s of connecting). A
// newer start waits at most this long for an older one's request.
const ROOM_REQUEST_SETTLE_TIMEOUT_MS = (10_000 + 5_000) + 2 * (10_000 + 15_000);
const MEDIA_DEBUG_LOGS = isMediaDebugEnabled(window.location, getLocalStorageSafely(window));

function mediaDebugLog(...args) {
    if (MEDIA_DEBUG_LOGS) {
        console.log(...args);
    }
}

async function fetchDiagnosticJson(path, { acceptErrorStatus = false } = {}) {
    try {
        const response = await fetch(path, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
        });
        if (!response.ok && !acceptErrorStatus) return null;
        return await response.json();
    } catch {
        return null;
    }
}

const QUALITY_PROFILES = {
    '4k': {
        label: '4K',
        maxSpatialLayer: 2,
        capture: { width: 3840, height: 2160 },
        relayBitsPerSecond: { 30: 26_000_000, 60: 36_000_000 },
        obsBitrateKbps: { 30: 30_000, 60: 40_000 },
    },
    '1440p': {
        label: '1440p',
        maxSpatialLayer: 2,
        capture: { width: 2560, height: 1440 },
        relayBitsPerSecond: { 30: 14_000_000, 60: 21_000_000 },
        obsBitrateKbps: { 30: 18_000, 60: 24_000 },
    },
    '1080p': {
        label: '1080p',
        maxSpatialLayer: 2,
        capture: { width: 1920, height: 1080 },
        relayBitsPerSecond: { 30: 8_000_000, 60: 12_000_000 },
        obsBitrateKbps: { 30: 12_000, 60: 15_000 },
    },
};

function getQualityProfile(profileKey) {
    return QUALITY_PROFILES[profileKey] || QUALITY_PROFILES['1440p'];
}

function loadStoredCapturePrefs() {
    try {
        const parsed = JSON.parse(window.localStorage.getItem(CAPTURE_PREFS_STORAGE_KEY) || 'null');
        if (!parsed || typeof parsed !== 'object') return null;
        return {
            qualityProfile: QUALITY_PROFILES[parsed.qualityProfile] ? parsed.qualityProfile : null,
            frameRate: parsed.frameRate === 30 || parsed.frameRate === 60 ? parsed.frameRate : null,
        };
    } catch {
        return null;
    }
}

function persistCapturePrefs(prefs) {
    try {
        window.localStorage.setItem(CAPTURE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
        // Ignore storage write failures.
    }
}

function getProfileRelayBitsPerSecond(profileKey, fps) {
    const profile = getQualityProfile(profileKey);
    return fps >= 60 ? profile.relayBitsPerSecond[60] : profile.relayBitsPerSecond[30];
}

function getSimulcastEncodings(profileKey, fps) {
    const topBitrate = getProfileRelayBitsPerSecond(profileKey, fps);
    return [
        { rid: 'r0', maxBitrate: Math.max(900_000, Math.round(topBitrate * 0.12)), scaleResolutionDownBy: 4 },
        { rid: 'r1', maxBitrate: Math.max(3_000_000, Math.round(topBitrate * 0.4)), scaleResolutionDownBy: 2 },
        { rid: 'r2', maxBitrate: topBitrate },
    ];
}

async function applyProducerBitrateProfile(videoProducer, profileKey, fps) {
    const sender = videoProducer?.rtpSender;
    if (!sender?.getParameters || !sender?.setParameters) return;

    const params = sender.getParameters();
    if (!Array.isArray(params.encodings) || params.encodings.length === 0) return;

    const targetEncodings = getSimulcastEncodings(profileKey, fps);
    params.encodings = params.encodings.map((encoding, index) => {
        const target = targetEncodings[index] || targetEncodings[targetEncodings.length - 1];
        return {
            ...encoding,
            maxBitrate: target.maxBitrate,
        };
    });

    await sender.setParameters(params);
}

function createGpuCapability(overrides = {}) {
    return {
        gpu: 'unknown',
        h264EncoderIds: ['obs_x264'],
        h264Label: 'x264',
        av1EncoderIds: getAv1EncoderCandidates(),
        av1Label: 'AV1',
        ...overrides,
    };
}

/**
 * Detect the host GPU only to order OBS encoder attempts. OBS set-and-verify is
 * authoritative because WebGL renderers may be masked or misleading.
 */
function detectGpuCapability() {
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return createGpuCapability();

        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        if (!debugInfo) return createGpuCapability();

        const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '';
        canvas.remove();
        const av1EncoderIds = getAv1EncoderCandidates(renderer);

        if (/GTX|NVIDIA|GeForce/i.test(renderer)) {
            return createGpuCapability({
                gpu: renderer,
                h264EncoderIds: ['obs_nvenc_h264_tex', 'jim_nvenc', 'obs_x264'],
                h264Label: 'NVENC',
                av1EncoderIds,
                av1Label: 'NVENC AV1',
            });
        }

        if (/AMD|Radeon/i.test(renderer)) {
            return createGpuCapability({
                gpu: renderer,
                h264EncoderIds: ['h264_texture_amf', 'obs_amf_h264', 'obs_x264'],
                h264Label: 'AMF',
                av1EncoderIds,
                av1Label: 'AMF AV1',
            });
        }

        if (/Intel/i.test(renderer)) {
            return createGpuCapability({
                gpu: renderer,
                h264EncoderIds: ['obs_qsv11', 'obs_x264'],
                h264Label: 'QSV',
                av1EncoderIds,
                av1Label: 'QSV AV1',
            });
        }

        return createGpuCapability({ gpu: renderer, av1EncoderIds });
    } catch {
        return createGpuCapability();
    }
}

const gpuInfo = detectGpuCapability();

function getObsEncoderSelectionConfig(gpuCapability, { preferAv1 = false } = {}) {
    if (preferAv1) {
        return {
            videoCodec: 'av1',
            preset: 'p5',
            obsEncoderIds: gpuCapability.av1EncoderIds,
            label: gpuCapability.av1Label || 'AV1',
        };
    }

    return {
        videoCodec: 'h264',
        preset: 'veryfast',
        obsEncoderIds: gpuCapability.h264EncoderIds,
        label: gpuCapability.h264Label || 'H.264',
    };
}

function getObsBitrateKbps(profile, fps) {
    const fpsKey = fps >= 60 ? 60 : 30;
    return profile.obsBitrateKbps[fpsKey];
}

function getObsTuningProfile(profileKey) {
    return OBS_TUNING_PROFILES[profileKey] || OBS_TUNING_PROFILES.balanced;
}

function scaleObsBitrateKbps(bitrateKbps, profileKey) {
    const tuning = getObsTuningProfile(profileKey);
    return Math.min(
        OBS_MAX_BITRATE_KBPS,
        Math.max(1000, Math.round((bitrateKbps * tuning.bitrateMultiplier) / 500) * 500),
    );
}

function isLikelyLocalOrigin(origin) {
    try {
        const parsed = new URL(origin);
        const host = parsed.hostname.toLowerCase();
        return (
            host === 'localhost'
            || host === '127.0.0.1'
            || host === '::1'
            || host === '[::1]'
            || /^192\.168\./.test(host)
            || /^10\./.test(host)
            || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
        );
    } catch {
        return true;
    }
}

function parseTurnUrlInput(value) {
    return String(value || '')
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter(Boolean);
}

function buildByokTurnConfig({ urlsInput, authType, secret, username, credential }) {
    const urls = parseTurnUrlInput(urlsInput);
    if (urls.length === 0) {
        throw new Error('AV1 mode requires at least one TURN URL.');
    }

    if (authType === 'static') {
        if (!String(username || '').trim() || !String(credential || '').trim()) {
            throw new Error('AV1 mode requires a TURN username and credential.');
        }
        return {
            urls,
            authType: 'static',
            username: String(username || '').trim(),
            credential: String(credential || '').trim(),
        };
    }

    if (!String(secret || '').trim()) {
        throw new Error('AV1 mode requires a TURN shared secret.');
    }

    return {
        urls,
        authType: 'secret',
        secret: String(secret || '').trim(),
    };
}

function loadStoredObsPassword() {
    try {
        // Session-only: clear any legacy long-lived localStorage copy, then read
        // from sessionStorage (survives reloads, cleared when the tab closes).
        window.localStorage.removeItem(OBS_WS_PASSWORD_STORAGE_KEY);
        return window.sessionStorage.getItem(OBS_WS_PASSWORD_STORAGE_KEY) || '';
    } catch {
        return '';
    }
}

function persistObsPassword(value) {
    try {
        const normalized = String(value || '');
        if (normalized) {
            window.sessionStorage.setItem(OBS_WS_PASSWORD_STORAGE_KEY, normalized);
        } else {
            window.sessionStorage.removeItem(OBS_WS_PASSWORD_STORAGE_KEY);
        }
    } catch {
        // Ignore storage write failures.
    }
}

function loadStoredByokTurnSession() {
    try {
        const raw = window.sessionStorage.getItem(BYOK_TURN_SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return {
            urls: String(parsed.urls || ''),
            authType: parsed.authType === 'static' ? 'static' : 'secret',
            secret: String(parsed.secret || ''),
            username: String(parsed.username || ''),
            credential: String(parsed.credential || ''),
        };
    } catch {
        return null;
    }
}

function clearStoredByokTurnSession() {
    try {
        window.sessionStorage.removeItem(BYOK_TURN_SESSION_STORAGE_KEY);
    } catch {
        // Ignore storage write failures.
    }
}

function persistByokTurnSession({ urls, authType, secret, username, credential }) {
    try {
        window.sessionStorage.setItem(BYOK_TURN_SESSION_STORAGE_KEY, JSON.stringify({
            urls: String(urls || ''),
            authType: authType === 'static' ? 'static' : 'secret',
            secret: String(secret || ''),
            username: String(username || ''),
            credential: String(credential || ''),
        }));
    } catch {
        // Ignore storage write failures.
    }
}

function loadHostRecoverySession() {
    try {
        const parsed = JSON.parse(window.sessionStorage.getItem(HOST_RECOVERY_SESSION_STORAGE_KEY) || 'null');
        if (parsed?.code && parsed?.hostToken) return parsed;
    } catch { }
    return null;
}

function persistHostRecoverySession(session) {
    try { window.sessionStorage.setItem(HOST_RECOVERY_SESSION_STORAGE_KEY, JSON.stringify(session)); } catch { }
}

function clearHostRecoverySession() {
    try { window.sessionStorage.removeItem(HOST_RECOVERY_SESSION_STORAGE_KEY); } catch { }
}

// Clears the record only while it still names the room it was loaded for: a room
// the host has started since may have written its own over it.
function forgetHostRecoverySession(stored) {
    const current = loadHostRecoverySession();
    if (current?.code === stored.code && current?.hostToken === stored.hostToken) {
        clearHostRecoverySession();
    }
}

// One switch row of the host settings panel. The checkbox is the switch itself
// (styled in index.css) and sits inside its label, so the whole row is the click
// target. The long hint is not shown: it is the label's title and a visually
// hidden description. A note is shown, for the one thing the host must see.
// The icon of a capture source: a screen for this browser, a ring for OBS. The
// tab and the Start button show the same one, so the two capture modes look
// alike. CSS sets the size in the button.
function CaptureSourceIcon({ obs = false, className }) {
    return (
        <svg
            className={className}
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
        >
            {obs
                ? (
                    <>
                        <circle cx="12" cy="12" r="9" />
                        <circle cx="12" cy="12" r="3" />
                    </>
                )
                : (
                    <>
                        <rect x="3" y="4" width="18" height="13" rx="2" />
                        <path d="M8 21h8M12 17v4" />
                    </>
                )}
        </svg>
    );
}

function SettingSwitch({ id, label, hint, note, checked, disabled = false, onChange }) {
    const describedBy = note || hint ? `${id}Hint` : undefined;
    return (
        <div className="setting-row setting-row-switch">
            <label htmlFor={id} className="setting-switch" title={hint || note || undefined}>
                <span>{label}</span>
                <input
                    type="checkbox"
                    id={id}
                    checked={checked}
                    disabled={disabled}
                    aria-describedby={describedBy}
                    onChange={onChange}
                />
            </label>
            {note && <span className="setting-note" id={describedBy}>{note}</span>}
            {!note && hint && <span className="visually-hidden" id={describedBy}>{hint}</span>}
        </div>
    );
}

// m:ss since the room went live, h:mm:ss from one hour.
function formatLiveTime(totalSeconds) {
    const seconds = totalSeconds % 60;
    const minutes = Math.floor(totalSeconds / 60) % 60;
    const hours = Math.floor(totalSeconds / 3600);
    const ss = String(seconds).padStart(2, '0');
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, '0')}:${ss}`
        : `${minutes}:${ss}`;
}

// The running time of the live status line. It owns its once-a-second state so
// the host page does not render every second; it mounts when sharing starts.
// Hidden from assistive technology so it is not announced every second.
function LiveTimer() {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const startedAt = Date.now();
        const timer = setInterval(() => {
            setSeconds(Math.floor((Date.now() - startedAt) / 1000));
        }, 1000);
        return () => clearInterval(timer);
    }, []);
    return <span className="live-timer" aria-hidden="true">{formatLiveTime(seconds)}</span>;
}

const OBS_STEP_STATE_WORDS = {
    done: 'Done',
    working: 'Working\u2026',
    waiting: 'Waiting',
    attention: 'Needs attention',
};

// The round marker of an OBS setup step: its number until it has a state that
// says more (a check mark, a spinner, an exclamation mark).
function ObsStepMarker({ state, number }) {
    if (state === 'done') {
        return (
            <svg className="obs-step-marker" viewBox="0 0 22 22" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="10" />
                <path d="M6.75 11.25 9.6 14l5.65-6" />
            </svg>
        );
    }
    if (state === 'working') {
        return (
            <svg className="obs-step-marker obs-step-spinner" viewBox="0 0 22 22" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="10" opacity="0.3" />
                <path d="M11 1a10 10 0 0 1 10 10" />
            </svg>
        );
    }
    if (state === 'attention') {
        return (
            <svg className="obs-step-marker" viewBox="0 0 22 22" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <circle cx="11" cy="11" r="10" />
                <path d="M11 6.25v6" />
                <path d="M11 15.75v.01" strokeWidth="2.2" />
            </svg>
        );
    }
    return <span className="obs-step-marker obs-step-number" aria-hidden="true">{number}</span>;
}

// The three OBS setup steps (src/lib/obsSetupSteps.mjs). Before sharing they
// are a plain numbered list; from Start Sharing each row has its state word.
function ObsSetupStepList({ steps }) {
    return (
        <ol className="obs-steps">
            {steps.map((step, index) => (
                <li key={step.id} className={`obs-step is-${step.state}`}>
                    <ObsStepMarker state={step.state} number={index + 1} />
                    <span className="obs-step-text">
                        <span className="obs-step-label">{step.label}</span>
                        {step.hint && <span className="obs-step-hint">{step.hint}</span>}
                    </span>
                    {OBS_STEP_STATE_WORDS[step.state] && (
                        <span className="obs-step-state">{OBS_STEP_STATE_WORDS[step.state]}</span>
                    )}
                </li>
            ))}
        </ol>
    );
}

export default function HostView() {
    const socket = useContext(SocketContext);
    const [storedByokTurnSession] = useState(() => loadStoredByokTurnSession());
    const [roomCode, setRoomCode] = useState(null);
    const [isSharing, setIsSharing] = useState(false);
    const [viewerCount, setViewerCount] = useState(0);
    // The quality menu behind the status line's button while sharing.
    const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
    const qualityControlRef = useRef(null);
    const qualityButtonRef = useRef(null);
    const obsManualDetailsRef = useRef(null);
    const contentMode = 'motion';
    const [allowMediaControl, setAllowMediaControl] = useState(false);
    const [roomPassphrase, setRoomPassphrase] = useState('');
    const [reloadRecoveryEnabled, setReloadRecoveryEnabled] = useState(false);
    const [resumePending, setResumePending] = useState(false);
    const [remoteMediaControlEnabled, setRemoteMediaControlEnabled] = useState(false);
    const [hostUploadMbps, setHostUploadMbps] = useState(20);
    const [lanBaseUrl, setLanBaseUrl] = useState(window.location.origin);
    const [shareBaseUrl, setShareBaseUrl] = useState('');
    const [publicShareStatus, setPublicShareStatus] = useState('disabled');
    const [publicShareError, setPublicShareError] = useState('');
    const [publicAv1Supported, setPublicAv1Supported] = useState(false);
    const [hasTurnServer, setHasTurnServer] = useState(false);
    const [whipHttpHost, setWhipHttpHost] = useState('127.0.0.1');
    const [whipHttpPort, setWhipHttpPort] = useState(3001);
    const [publicWhipEnabled, setPublicWhipEnabled] = useState(false);
    const [whipHttpStatus, setWhipHttpStatus] = useState('starting');
    const [whipHttpError, setWhipHttpError] = useState('');
    const [relayFlushIntervalMs, setRelayFlushIntervalMs] = useState(300);
    // Latched when this browser's MP4 relay recorder fails, so the relay falls
    // back to VP8 for the rest of the page session.
    const [relayMp4Failed, setRelayMp4Failed] = useState(false);
    // Bumped when the current relay recorder errors or stops by itself, so the
    // membership effect runs again and starts a new one.
    const [relayRecorderRestartToken, setRelayRecorderRestartToken] = useState(0);
    // Lowered when the server reports that every relay viewer is falling behind
    // (the host uplink cannot carry the recording); null means no limit.
    const [relayBitrateLimit, setRelayBitrateLimit] = useState(null);
    const [relayVideoBitsPerSecond, setRelayVideoBitsPerSecond] = useState(45_000_000);
    const [relayMaxChunkSize, setRelayMaxChunkSize] = useState(4 * 1024 * 1024);
    const [relayViewerCount, setRelayViewerCount] = useState(0);
    const [error, setError] = useState('');
    const [preflightWarnings, setPreflightWarnings] = useState([]);
    const [diagnosticDownloading, setDiagnosticDownloading] = useState(false);
    const [diagnosticDownloadStatus, setDiagnosticDownloadStatus] = useState('');
    const [status, setStatus] = useState('idle');
    const [terminalRoomEnded, setTerminalRoomEnded] = useState(false);
    const [showStopConfirm, setShowStopConfirm] = useState(false);
    const [pendingNavRoute, setPendingNavRoute] = useState(null);
    const [whepEnabled, setWhepEnabled] = useState(false);
    const [qualityProfile, setQualityProfile] = useState(() => {
        const stored = loadStoredCapturePrefs();
        if (stored?.qualityProfile) return stored.qualityProfile;
        const h = window.screen.height * (window.devicePixelRatio || 1);
        if (h >= 2160) return '4k';
        if (h >= 1440) return '1440p';
        return '1080p';
    });
    const [frameRate, setFrameRate] = useState(() => loadStoredCapturePrefs()?.frameRate || 60);
    const [roomMetrics, setRoomMetrics] = useState(null);
    const [ingestMode, setIngestMode] = useState('browser');
    const [whipConnected, setWhipConnected] = useState(false);
    const [fallbackViewerCount, setFallbackViewerCount] = useState(0);
    const [obsVideoCodec, setObsVideoCodec] = useState(null);
    const [fallbackAvailable, setFallbackAvailable] = useState(false);
    const [roomHasTurnServer, setRoomHasTurnServer] = useState(false);
    const [whepViewerCount, setWhepViewerCount] = useState(0);
    const [cloudflareTurnAutofillAvailable, setCloudflareTurnAutofillAvailable] = useState(false);
    const [cloudflareTurnAutofillLoading, setCloudflareTurnAutofillLoading] = useState(false);
    const [obsAutoStatus, setObsAutoStatus] = useState(''); // '' | 'configuring' | 'success' | 'error'
    const [obsAutoMessage, setObsAutoMessage] = useState('');
    // How far the current configure has got: '' | 'connected' | 'configured'.
    const [obsSetupProgress, setObsSetupProgress] = useState('');
    const [obsPassword, setObsPassword] = useState(() => loadStoredObsPassword());
    const [obsAutoStart, setObsAutoStart] = useState(true);
    const [obsApplySettings, setObsApplySettings] = useState(true);
    const [obsTryAv1, setObsTryAv1] = useState(false);
    const [obsTuningProfile, setObsTuningProfile] = useState('balanced');
    const [byokTurnUrls, setByokTurnUrls] = useState(() => storedByokTurnSession?.urls || '');
    const [byokTurnAuthType, setByokTurnAuthType] = useState(() => storedByokTurnSession?.authType || 'secret');
    const [byokTurnSecret, setByokTurnSecret] = useState(() => storedByokTurnSession?.secret || '');
    const [byokTurnUsername, setByokTurnUsername] = useState(() => storedByokTurnSession?.username || '');
    const [byokTurnCredential, setByokTurnCredential] = useState(() => storedByokTurnSession?.credential || '');
    const [saveByokTurnForSession, setSaveByokTurnForSession] = useState(() => storedByokTurnSession != null);
    const [showByokTurnModal, setShowByokTurnModal] = useState(false);
    const [hostToken, setHostToken] = useState('');
    // Read once: a touch device whose browser cannot capture a screen is told so
    // up front instead of being shown host controls that cannot work.
    const [cannotShare] = useState(() => deviceCannotShare({
        captureApiAvailable: typeof navigator.mediaDevices?.getDisplayMedia === 'function',
        coarsePointer: typeof window.matchMedia === 'function'
            && window.matchMedia('(pointer: coarse)').matches,
    }));
    // Whether this browser may host, as /api/config reports it. A host on the machine running Nextra (or a trusted
    // LAN) always may; a host on another computer signs in with the host password first (HostSignInPanel).
    const [operatorAccess, setOperatorAccess] = useState(ASSUMED_OPERATOR_ACCESS);
    const [hostSigningOut, setHostSigningOut] = useState(false);
    // Where focus went last when the start controls and the sign-in panel swapped places: 'start' (the Start
    // Sharing button, after a sign-in) or 'password' (the panel's field, after a sign-out). Null until then, so a
    // page load moves no focus.
    const [operatorFocusTarget, setOperatorFocusTarget] = useState(null);

    const videoRef = useRef(null);
    const streamRef = useRef(null);
    const mediaRecorderRef = useRef(null);
    const videoProducerRef = useRef(null);
    const audioProducerRef = useRef(null);
    const sendTransportRef = useRef(null);
    const heartbeatRef = useRef(null);
    const safetyFlushIntervalRef = useRef(null);
    const audioCtxRef = useRef(null);
    const silentAudioTrackRef = useRef(null);
    const hostTokenRef = useRef(null);
    const roomCodeRef = useRef(null);
    const reloadRecoveryEnabledRef = useRef(false);
    const ingestModeRef = useRef('browser');
    const resumeRoomRef = useRef(null);
    // The AbortController of onReconnect's reclaim for the room being shared.
    const reconnectReclaimRef = useRef(null);
    // The ids of this page's latest Socket.IO connections (rememberSocketId).
    const socketIdsRef = useRef([]);
    const pageHidingRef = useRef(false);
    const isSharingRef = useRef(false);
    const releaseNavGuardRef = useRef(null);
    const hostUnmountTimerRef = useRef(null);
    const prevRelayViewerCountRef = useRef(0);
    const relayGenerationRef = useRef(0);
    const relayRestartBudgetRef = useRef(null);
    if (relayRestartBudgetRef.current === null) {
        relayRestartBudgetRef.current = createRelayRecorderRestartBudget();
    }
    // Waits for the restart budget to have room again.
    const relayRestartTimerRef = useRef(null);
    // The settings the relay recorder effect saw last.
    const relayRecorderSettingsRef = useRef([]);
    const obsPasswordRef = useRef('');
    const obsControlChannelRef = useRef(null);
    const obsAutoStatusRef = useRef('');
    const startButtonRef = useRef(null);
    // One per socket, so a start left pending by an unmounted host view still
    // orders its room request and compensation before the next view's start.
    const startGuardRef = useRef(startOperationGuardFor(socket, {
        settleTimeoutMs: ROOM_REQUEST_SETTLE_TIMEOUT_MS,
    }));

    const bitratePerViewer = viewerCount > 0 ? hostUploadMbps / viewerCount : hostUploadMbps;
    const bandwidthWarning = viewerCount >= 3 && bitratePerViewer < 7
        // 1080p at 30 fps is the lowest profile Nextra offers; never recommend a
        // resolution that is not in QUALITY_PROFILES.
        ? `${viewerCount} viewers x ~${bitratePerViewer.toFixed(1)} Mbps each. Consider 1080p at 30 fps.`
        : '';
    const selectedProfile = getQualityProfile(qualityProfile);
    const profileRelayBits = getProfileRelayBitsPerSecond(qualityProfile, frameRate);
    const targetRelayBitsPerSecond = Math.min(relayVideoBitsPerSecond, profileRelayBits);
    const effectiveRelayBitsPerSecond = relayBitrateLimit === null
        ? targetRelayBitsPerSecond
        : Math.min(targetRelayBitsPerSecond, relayBitrateLimit);
    const relayChunkEmitSize = Math.max(256 * 1024, relayMaxChunkSize - (64 * 1024));
    const estimatedMaxChunkDurationMs = Math.max(
        250,
        Math.floor((relayChunkEmitSize * 8 * 1000) / Math.max(effectiveRelayBitsPerSecond, 1)),
    );
    const relayFlushThresholdMs = Math.max(
        250,
        Math.min(relayFlushIntervalMs * 2, Math.floor(estimatedMaxChunkDurationMs * 0.45)),
    );
    const relayFlushPollIntervalMs = Math.max(
        150,
        Math.min(relayFlushIntervalMs, Math.floor(relayFlushThresholdMs / 2)),
    );
    const obsAv1Mode = ingestMode === 'obs' && obsTryAv1;
    const hasRemoteShareLink = !!shareBaseUrl && !isLikelyLocalOrigin(shareBaseUrl);
    const effectiveTurnAvailability = obsAv1Mode ? roomHasTurnServer : hasTurnServer;
    const shouldPrewarmRelay = ingestMode !== 'obs' && hasRemoteShareLink && !effectiveTurnAvailability;
    const byokTurnSessionHint = 'Keeps TURN credentials in session storage so they survive reloads and are cleared when the tab or window closes.';
    const resumeModeLockHint = 'Locked while the recovered room waits for Resume Sharing: it keeps the ingest mode it was created with.';
    const buildWhipBroadcastUrl = useCallback((code) => buildWhipUrl(code, {
        publicWhipEnabled,
        pageOrigin: window.location.origin,
        whipHttpHost,
        whipHttpPort,
    }), [publicWhipEnabled, whipHttpHost, whipHttpPort]);

    const buildObsAutoConfig = useCallback((whipUrl, bearerToken) => {
        const obsOpts = {
            whipUrl,
            bearerToken,
            password: obsPassword,
            autoStart: obsAutoStart,
        };

        if (!obsApplySettings) {
            return obsOpts;
        }

        const profile = getQualityProfile(qualityProfile);
        const encoderConfig = getObsEncoderSelectionConfig(gpuInfo, { preferAv1: obsAv1Mode });
        const tuningProfile = getObsTuningProfile(obsTuningProfile);
        const bitrateKbps = scaleObsBitrateKbps(
            getObsBitrateKbps(profile, frameRate),
            obsTuningProfile,
        );

        obsOpts.videoSettings = {
            outputWidth: profile.capture.width,
            outputHeight: profile.capture.height,
            fpsNumerator: frameRate,
            fpsDenominator: 1,
        };
        // The server writes the encoder's settings into OBS's profile (OBS's own
        // WebSocket cannot set them).
        obsOpts.writeEncoderSettings = (payload) => socketRequest(
            socket,
            'obs-encoder-settings',
            payload,
            { timeoutMs: 5000, maxAttempts: 1 },
        );
        // The server also knows which encoders OBS has; this page can only
        // guess the GPU, and some browsers hide it.
        obsOpts.listEncoders = () => socketRequest(socket, 'obs-encoders', {}, { timeoutMs: 5000, maxAttempts: 1 })
            .then((response) => response.encoders || null);
        obsOpts.encoderSettings = {
            bitrateKbps,
            // OBS ignores keyframe requests, so this is how long a viewer who
            // joins, or a relay that restarts, waits for a picture.
            keyframeIntervalSec: 1,
            preset: encoderConfig.videoCodec === 'h264' ? tuningProfile.x264Preset : encoderConfig.preset,
            encoder: encoderConfig.videoCodec,
            obsEncoderIds: encoderConfig.obsEncoderIds,
            nvencPreset: tuningProfile.nvencPreset,
            nvencMultipass: tuningProfile.nvencMultipass,
            tuningLabel: tuningProfile.label,
        };

        return obsOpts;
    }, [socket, frameRate, obsApplySettings, obsAutoStart, obsAv1Mode, obsPassword, qualityProfile, obsTuningProfile]);

    useEffect(() => {
        obsPasswordRef.current = obsPassword;
        persistObsPassword(obsPassword);
    }, [obsPassword]);

    // The stop on a connection of its own. When OBS is there but does not
    // confirm it, the host is told, unless they are sharing again by then.
    const stopObsOnFreshConnection = useCallback(async (password) => {
        const result = await stopObsStream({ password });
        if (result.unconfirmed && startGuardRef.current.activeOperation === null) setError(result.message);
        return result;
    }, []);

    // Every teardown path routes through here so OBS is never left streaming at
    // a room that is gone. `token` names the session being torn down (its start
    // operation, or null for a reclaimed room that has none). The stop runs in
    // the page's OBS queue, after anything already sent to OBS: through the
    // open control channel, or else (no channel — e.g. after a reload-recovery
    // reclaim) through a fresh connection. While the session's own configure is
    // still queued or running, that configure sends the stop once it has
    // finished with OBS, since a stop sent now could land before its
    // start-stream step. Only an unloading page, which cannot wait, writes the
    // stop frame on the open channel at once. A page that was reloaded starts
    // in 'browser' until a reclaim succeeds, so a teardown after a failed
    // reclaim names the stored room's mode instead.
    const stopObsIngest = useCallback((token, { ingestMode: ingestModeOverride, unloading = false } = {}) => {
        if ((ingestModeOverride ?? ingestModeRef.current) !== 'obs') return;
        const channel = obsControlChannelRef.current;
        obsControlChannelRef.current = null;
        if (unloading && channel) {
            // OBS drops a request whose connection closes right behind it, and
            // then keeps retrying a room that is gone. Close only once OBS has
            // answered; a page that is unloading never gets that far, and its
            // connection ends with the page.
            channel.stopStream().finally(() => channel.close());
            return;
        }
        if (obsOperationQueue.deferStopToConfigure(token)) {
            channel?.close();
            return;
        }
        const guard = startGuardRef.current;
        const password = obsPasswordRef.current;
        obsOperationQueue.stop({
            token,
            isCurrent: (session) => guard.isCurrent(session),
            // A channel that opened and later lost OBS answers false; the
            // stop then goes out on a fresh connection.
            stop: () => stopObsThroughChannel(channel, () => stopObsOnFreshConnection(password)),
        }).finally(() => channel?.close());
    }, [stopObsOnFreshConnection]);

    // Start Sharing and Retry Auto-Configure configure OBS through here: in the
    // page's OBS queue, after anything sent to OBS before, for the session
    // `token`. The result comes back only while that session is current. A
    // stale one never reaches the caller; the queued operation has stopped OBS
    // instead, if the session still owned it and the configure may have left
    // it streaming at the dead room, or if its teardown left the stop to it.
    // A page that kept its room for reload recovery keeps OBS streaming to it.
    const runObsConfigure = useCallback((token, options) => {
        const guard = startGuardRef.current;
        setObsAutoMessage(obsOperationQueue.pending > 0 ? OBS_WAITING_MESSAGE : OBS_CONNECTING_MESSAGE);
        setObsSetupProgress('');
        return obsOperationQueue.configure({
            token,
            isCurrent: (session) => guard.isCurrent(session),
            // Progress from a session that is no longer current never reaches the page.
            configure: () => configureObsStream({
                ...options,
                onProgress: (stage) => { if (guard.isCurrent(token)) setObsSetupProgress(stage); },
            }),
            shouldCompensate: (result) => guard.staleReason(token) !== RELOAD_PRESERVE
                && (options.autoStart === true || result?.success === true),
            stop: () => stopObsOnFreshConnection(options.password),
            onStart: () => setObsAutoMessage(OBS_CONNECTING_MESSAGE),
        });
    }, [stopObsOnFreshConnection]);

    // The one place a control channel is opened, by the start and by Retry
    // Auto-Configure. An operation that is no longer current opens none and
    // leaves the ref alone, since a successor may own it. A channel whose
    // connection fails is dropped from the ref so that stopObsIngest uses the
    // stopObsStream fallback instead of a dead channel.
    const establishObsControlChannel = useCallback((op) => {
        if (!startGuardRef.current.isCurrent(op)) return null;
        obsControlChannelRef.current?.close();
        const control = openObsControlChannel({ password: obsPasswordRef.current });
        obsControlChannelRef.current = control;
        control.ready.then((state) => {
            if (state.success) return;
            console.warn('[Nextra-Host] OBS control channel unavailable:', state.message);
            if (obsControlChannelRef.current === control) {
                obsControlChannelRef.current = null;
            }
            control.close();
        });
        return control;
    }, []);

    useEffect(() => {
        persistCapturePrefs({ qualityProfile, frameRate });
    }, [qualityProfile, frameRate]);

    useEffect(() => {
        roomCodeRef.current = roomCode;
        reloadRecoveryEnabledRef.current = reloadRecoveryEnabled;
        ingestModeRef.current = ingestMode;
        isSharingRef.current = isSharing;
        obsAutoStatusRef.current = obsAutoStatus;
        if (isSharing && reloadRecoveryEnabled && roomCode && hostToken) {
            persistHostRecoverySession({ code: roomCode, hostToken, ingestMode });
        }
    }, [roomCode, hostToken, ingestMode, isSharing, reloadRecoveryEnabled, obsAutoStatus]);

    useEffect(() => {
        if (!saveByokTurnForSession) {
            clearStoredByokTurnSession();
            return;
        }
        persistByokTurnSession({
            urls: byokTurnUrls,
            authType: byokTurnAuthType,
            secret: byokTurnSecret,
            username: byokTurnUsername,
            credential: byokTurnCredential,
        });
    }, [
        saveByokTurnForSession,
        byokTurnUrls,
        byokTurnAuthType,
        byokTurnSecret,
        byokTurnUsername,
        byokTurnCredential,
    ]);

    // WHEP enablement and this browser's operator rights are only exposed via
    // the HTTP config endpoint (the socket server-config payload does not
    // include them), so probe it once, and again whenever the rights may have
    // changed. Everything else here also arrives over 'server-config'.
    // Returns the operator rights it applied, or null when the config could
    // not be read (the rights shown stay as they were).
    const applyHostConfig = useCallback((data) => {
        if (!data) return null;
        if (typeof data.whepEnabled === 'boolean') setWhepEnabled(data.whepEnabled);
        const access = readOperatorAccess(data);
        setOperatorAccess(access);
        return access;
    }, []);

    const refreshHostConfig = useCallback(async () => applyHostConfig(await fetchHostConfig()), [applyHostConfig]);

    useEffect(() => {
        const controller = new AbortController();
        fetchHostConfig({ signal: controller.signal }).then((data) => {
            if (!controller.signal.aborted) applyHostConfig(data);
        });
        return () => controller.abort();
    }, [applyHostConfig]);

    // After a sign-in or sign-out the socket's handshake is out of date: the
    // server reads the session cookie from it. A new connection carries the
    // cookie as it is now. Never called while a room is shared.
    const reconnectSocketForOperatorChange = useCallback(() => {
        socket.disconnect();
        socket.connect();
    }, [socket]);

    // The sign-in panel calls this once the server has set the session
    // cookie. Resolves to whether this browser now has operator rights.
    const handleHostSignedIn = useCallback(async () => {
        const access = await refreshHostConfig();
        if (!access?.authorized) return false;
        setError('');
        setOperatorFocusTarget('start');
        reconnectSocketForOperatorChange();
        return true;
    }, [refreshHostConfig, reconnectSocketForOperatorChange]);

    const handleHostSignOut = useCallback(async () => {
        setHostSigningOut(true);
        const result = await signOutHost();
        if (!result.ok) {
            setHostSigningOut(false);
            setError(result.message);
            return;
        }
        setError('');
        const access = await refreshHostConfig();
        setHostSigningOut(false);
        if (access && !access.authorized) setOperatorFocusTarget('password');
        reconnectSocketForOperatorChange();
    }, [refreshHostConfig, reconnectSocketForOperatorChange]);

    // The start controls appear when a sign-in removes the panel; put focus
    // on them, since the field it was in is gone. (The panel focuses its own
    // field when a sign-out brings it back.)
    useEffect(() => {
        if (operatorFocusTarget === 'start' && operatorAccess.authorized) {
            startButtonRef.current?.focus();
        }
    }, [operatorFocusTarget, operatorAccess.authorized]);

    useEffect(() => {
        if (!roomCode) return undefined;
        heartbeatRef.current = setInterval(() => {
            socket.emit('heartbeat');
        }, 30000);
        return () => {
            if (heartbeatRef.current) {
                clearInterval(heartbeatRef.current);
                heartbeatRef.current = null;
            }
        };
    }, [socket, roomCode]);

    useEffect(() => {
        const onViewerCount = ({ count }) => {
            const nextCount = Math.max(0, Number(count) || 0);
            setViewerCount(nextCount);
        };
        socket.on('viewer-count', onViewerCount);
        return () => socket.off('viewer-count', onViewerCount);
    }, [socket]);

    const stopRelayRecorder = useCallback(() => {
        if (safetyFlushIntervalRef.current) {
            clearInterval(safetyFlushIntervalRef.current);
            safetyFlushIntervalRef.current = null;
        }

        // The ref is cleared before the stop: the recorder's own onstop then
        // sees it is no longer the current one and does not restart it.
        const recorder = mediaRecorderRef.current;
        mediaRecorderRef.current = null;
        if (recorder) {
            try {
                if (recorder.state !== 'inactive') {
                    recorder.stop();
                }
            } catch { }
        }

        if (silentAudioTrackRef.current) {
            try {
                if (streamRef.current) {
                    streamRef.current.removeTrack(silentAudioTrackRef.current);
                }
                silentAudioTrackRef.current.stop();
            } catch { }
            silentAudioTrackRef.current = null;
        }

        if (audioCtxRef.current) {
            try { audioCtxRef.current.close(); } catch { }
            audioCtxRef.current = null;
        }
    }, []);

    const emitRelayChunk = useCallback((blob, generation) => {
        if (!blob || blob.size <= 0) return;

        if (blob.size <= relayMaxChunkSize) {
            socket.emit('media-chunk', { generation, chunk: blob });
            return;
        }

        let emittedParts = 0;
        for (let offset = 0; offset < blob.size; offset += relayChunkEmitSize) {
            const part = blob.slice(offset, Math.min(offset + relayChunkEmitSize, blob.size));
            if (part.size > 0) {
                socket.emit('media-chunk', { generation, chunk: part });
                emittedParts += 1;
            }
        }

        console.warn(
            `[Nextra-Host] Split oversized relay chunk (${blob.size} bytes) into ${emittedParts} parts of up to ${relayChunkEmitSize} bytes.`,
        );
    }, [socket, relayMaxChunkSize, relayChunkEmitSize]);

    const startRelayRecorder = useCallback(() => {
        if (mediaRecorderRef.current || !streamRef.current) return;
        if (typeof MediaRecorder !== 'function') {
            console.warn('[Nextra-Host] MediaRecorder unavailable; relay fallback cannot start.');
            return;
        }

        const stream = streamRef.current;

        if (stream.getAudioTracks().length === 0) {
            try {
                const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
                audioCtxRef.current = audioCtx;
                const oscillator = audioCtx.createOscillator();
                const gainNode = audioCtx.createGain();
                gainNode.gain.value = 0;
                const dst = audioCtx.createMediaStreamDestination();
                oscillator.connect(gainNode);
                gainNode.connect(dst);
                oscillator.start();

                const silentAudioTrack = dst.stream.getAudioTracks()[0];
                if (silentAudioTrack) {
                    silentAudioTrackRef.current = silentAudioTrack;
                    stream.addTrack(silentAudioTrack);
                }
            } catch (err) {
                console.warn('[Nextra-Host] Could not create silent audio track for relay:', err.message);
            }
        }

        const { mimeType, options: formatOptions } = selectRelayRecorderFormat(
            (type) => MediaRecorder.isTypeSupported(type),
            { allowMp4: !relayMp4Failed },
        );
        const isMp4 = mimeType === RELAY_MP4_MIME_TYPE;

        let recorder;
        try {
            recorder = new MediaRecorder(stream, {
                mimeType,
                videoBitsPerSecond: effectiveRelayBitsPerSecond,
                ...formatOptions,
            });
        } catch (err) {
            console.error('[Nextra-Host] Failed to create relay recorder:', err.message);
            if (isMp4) setRelayMp4Failed(true);
            return;
        }
        const generation = ++relayGenerationRef.current;
        mediaRecorderRef.current = recorder;

        let chunkCount = 0;
        let lastChunkAt = 0;
        recorder.onstart = () => {
            lastChunkAt = Date.now();
            // Chrome reports the exact H.264 profile/level it chose here; viewers
            // need that string for MediaSource.isTypeSupported.
            socket.emit('media-init', { mimeType: recorder.mimeType || mimeType, generation });
        };
        recorder.ondataavailable = (evt) => {
            if (evt.data && evt.data.size > 0) {
                lastChunkAt = Date.now();
                chunkCount += 1;
                if (chunkCount % 20 === 0) {
                    mediaDebugLog(`[Nextra-Host] Emitted ${chunkCount} relay chunks. Latest size: ${evt.data.size}`);
                }
                emitRelayChunk(evt.data, generation);
            }
        };
        // An error or stop that nobody asked for. stopRelayRecorder clears the
        // ref before it stops a recorder, so a recorder that is still the current
        // one here ended by itself; one the host replaced is not acted on.
        const isCurrentRecorder = () => (
            mediaRecorderRef.current === recorder && relayGenerationRef.current === generation
        );
        const restartEndedRecorder = () => {
            // Same release as an intentional stop: safety-flush interval, silent
            // audio track and context. The new recorder makes its own.
            stopRelayRecorder();
            const hasLiveCapture = streamRef.current?.getVideoTracks?.()
                .some((track) => track.readyState === 'live');
            // A capture that has ended is torn down by its own handler.
            if (!hasLiveCapture) return;
            const decision = relayRestartBudgetRef.current.request();
            if (decision === 'exhausted') {
                console.warn(
                    `[Nextra-Host] Relay recorder restart budget exhausted (${RELAY_RECORDER_RESTART_BUDGET.max} in ${RELAY_RECORDER_RESTART_BUDGET.windowMs / 1000} s); the next try is when that time is over.`,
                );
            }
            if (decision !== 'restart' && relayRestartTimerRef.current === null) {
                relayRestartTimerRef.current = setTimeout(() => {
                    relayRestartTimerRef.current = null;
                    // Relay viewers changing may have started one meanwhile.
                    if (mediaRecorderRef.current) return;
                    if (relayRestartBudgetRef.current.request() !== 'restart') return;
                    setRelayRecorderRestartToken((token) => token + 1);
                }, relayRestartBudgetRef.current.retryInMs());
            }
            if (decision !== 'restart') return;
            setRelayRecorderRestartToken((token) => token + 1);
        };
        recorder.onerror = (evt) => {
            const message = evt?.error?.message || evt?.error?.name || 'unknown recorder error';
            if (!isCurrentRecorder()) {
                mediaDebugLog('[Nextra-Host] Ignored an error from a replaced relay recorder:', message);
                return;
            }
            console.error('[Nextra-Host] Relay recorder error:', message);
            if (isMp4) setRelayMp4Failed(true);
            restartEndedRecorder();
        };
        recorder.onstop = () => {
            if (!isCurrentRecorder()) return;
            console.warn('[Nextra-Host] Relay recorder stopped unexpectedly.');
            restartEndedRecorder();
        };

        try {
            recorder.start(relayFlushIntervalMs);
        } catch (err) {
            mediaRecorderRef.current = null;
            console.error('[Nextra-Host] Failed to start relay recorder:', err.message);
            if (isMp4) setRelayMp4Failed(true);
            return;
        }

        if (safetyFlushIntervalRef.current) {
            clearInterval(safetyFlushIntervalRef.current);
        }
        safetyFlushIntervalRef.current = setInterval(() => {
            if (
                recorder.state === 'recording'
                && lastChunkAt > 0
                && (Date.now() - lastChunkAt) > relayFlushThresholdMs
            ) {
                recorder.requestData();
            }
        }, relayFlushPollIntervalMs);
    }, [
        socket,
        emitRelayChunk,
        stopRelayRecorder,
        effectiveRelayBitsPerSecond,
        relayMp4Failed,
        relayFlushPollIntervalMs,
        relayFlushThresholdMs,
        relayFlushIntervalMs,
    ]);

    const resetHostSessionState = useCallback(() => {
        setIsSharing(false);
        setRoomCode(null);
        setHostToken('');
        hostTokenRef.current = null;
        roomCodeRef.current = null;
        resumeRoomRef.current = null;
        // With no reclaimed room left, nothing waits for Resume Sharing and the
        // ingest-mode lock that guards it is released.
        setResumePending(false);
        clearHostRecoverySession();
        setViewerCount(0);
        setWhepViewerCount(0);
        setRelayViewerCount(0);
        setRelayBitrateLimit(null);
        setRoomMetrics(null);
        setPreflightWarnings([]);
        setWhipConnected(false);
        setFallbackViewerCount(0);
        setObsVideoCodec(null);
        setFallbackAvailable(false);
        setRoomHasTurnServer(false);
        setObsAutoStatus('');
        setObsAutoMessage('');
        setObsSetupProgress('');
        setShowByokTurnModal(false);
        setStatus('idle');
        setTerminalRoomEnded(false);
        resetDevice();
    }, []);

    const releaseHostSession = useHostSessionController({
        stopRelayRecorder,
        videoProducerRef,
        audioProducerRef,
        sendTransportRef,
        streamRef,
        videoRef,
        audioCtxRef,
        silentAudioTrackRef,
        resetState: resetHostSessionState,
    });

    // Every teardown ends the start operation that owns the session, so a
    // continuation still pending inside handleStartSharing only releases what
    // it acquired itself. It also cancels onReconnect's reclaim in the same
    // task as the host-stopped it follows: the effect cleanup that does so
    // too can run later.
    const cleanup = useCallback(() => {
        startGuardRef.current.invalidate('cleanup');
        reconnectReclaimRef.current?.abort();
        releaseHostSession();
    }, [releaseHostSession]);

    useEffect(() => {
        const remember = () => {
            socketIdsRef.current = rememberSocketId(socketIdsRef.current, socket.id);
        };
        remember();
        socket.on('connect', remember);
        return () => socket.off('connect', remember);
    }, [socket]);

    // The host's stop of the room this page holds; call it before cleanup(),
    // which forgets the room. A stop made while the socket is down goes out on
    // the next connection, which the server does not know as the room's host,
    // so it names the room, its host token and this page's connections
    // (hostStoppedPayload). A start that was overtaken stops the room it created
    // itself, which this page may hold no longer or not yet: it passes `room`.
    const sendHostStopped = useCallback((room) => {
        const payload = hostStoppedPayload({
            code: room ? room.code : roomCodeRef.current,
            hostToken: room ? room.hostToken : hostTokenRef.current,
            socketIds: socketIdsRef.current,
        });
        if (payload) socket.emit('host-stopped', payload);
        else socket.emit('host-stopped');
    }, [socket]);

    // Ends the start operation that owns the session and returns it, the
    // token of the session the caller tears down.
    const endStartOperation = useCallback((reason) => {
        const guard = startGuardRef.current;
        const token = guard.activeOperation;
        guard.invalidate(reason);
        return token;
    }, []);

    // An operation for a session that has its room already: no room request
    // follows, so a later start has none to wait for.
    const beginSessionOperation = useCallback(() => {
        const guard = startGuardRef.current;
        const op = guard.begin();
        guard.settleRoom(op);
        return op;
    }, []);

    const terminateHostSession = useCallback((reason, { ingestMode: storedIngestMode } = {}) => {
        const token = endStartOperation('terminate');
        // Covers a graceful server shutdown: the room-ended broadcast is the
        // only warning OBS will ever get, since WHIP has no server-initiated
        // stop and OBS keeps pushing RTP at a closed transport otherwise.
        stopObsIngest(token, { ingestMode: storedIngestMode });
        cleanup();
        setResumePending(false);
        setTerminalRoomEnded(true);
        setError(reason || 'This room ended. Create a new room to share again.');
    }, [cleanup, endStartOperation, stopObsIngest]);

    // Leaving #host unmounts this view, which stops the stream and retires the
    // room code, so hold the route change until the host confirms.
    useEffect(() => {
        if (!isSharing) return undefined;
        const release = setNavigationGuard((targetRoute) => {
            // Re-check at call time: a stop that lands in the same task as the
            // navigation has not flushed through React state yet, and a room
            // that is already torn down has nothing left to warn about.
            if (!isSharingRef.current) return true;
            setPendingNavRoute(targetRoute);
            return false;
        });
        releaseNavGuardRef.current = release;
        return () => {
            releaseNavGuardRef.current = null;
            release();
            // Capture can end outside this view (the browser's own stop bar),
            // which drops the guard while the prompt is still open.
            setPendingNavRoute(null);
        };
    }, [isSharing]);

    useEffect(() => {
        if (hostUnmountTimerRef.current) {
            clearTimeout(hostUnmountTimerRef.current);
            hostUnmountTimerRef.current = null;
        }
        const startGuard = startGuardRef.current;
        const closeHostSession = () => {
            pageHidingRef.current = true;
            if (reloadRecoveryEnabledRef.current && roomCodeRef.current && hostTokenRef.current) {
                // The room outlives this page for reload recovery, so a start
                // still pending here must not compensate by stopping it.
                startGuard.invalidate(RELOAD_PRESERVE);
                persistHostRecoverySession({
                    code: roomCodeRef.current,
                    hostToken: hostTokenRef.current,
                    ingestMode: ingestModeRef.current,
                });
                return;
            }
            const token = startGuard.activeOperation;
            startGuard.invalidate('pagehide');
            stopObsIngest(token, { unloading: true });
            sendHostStopped();
            cleanup();
        };
        // Prompt only; tearing the room down here would strand the host on a
        // cancelled prompt with no stream. pagehide does the teardown once the
        // page is actually going away. Reload recovery makes the room
        // reclaimable, so an opted-in host is not warned.
        const confirmUnload = (event) => {
            if (isSharingRef.current && !reloadRecoveryEnabledRef.current) {
                // Leave pageHidingRef alone: a cancelled prompt would strand it
                // set and suppress the unmount teardown on a later in-app exit.
                event.preventDefault();
                event.returnValue = '';
                return;
            }
            // Unwarned paths keep the original early flag. Chromium ends
            // display-capture tracks while unloading, and the track 'ended'
            // handler must not destroy a room reload recovery will reclaim.
            pageHidingRef.current = true;
        };
        const onPageShow = () => {
            pageHidingRef.current = false;
            // The browser can bring this page back as it was (its back/forward
            // cache). The pagehide that kept the room ended the start operation,
            // so an OBS setup that was running then reports to nobody and would
            // show as running for good. Offer Retry instead.
            if (obsAutoStatusRef.current === 'configuring' && startGuard.activeOperation === null) {
                setObsAutoStatus('error');
                setObsAutoMessage('The page was left while OBS was being set up. Retry the OBS setup.');
            }
        };
        window.addEventListener('beforeunload', confirmUnload);
        window.addEventListener('pagehide', closeHostSession);
        window.addEventListener('pageshow', onPageShow);
        return () => {
            window.removeEventListener('beforeunload', confirmUnload);
            window.removeEventListener('pagehide', closeHostSession);
            window.removeEventListener('pageshow', onPageShow);
            // Defer non-pagehide teardown by one task so React StrictMode's
            // development-only effect setup/cleanup replay can cancel it.
            hostUnmountTimerRef.current = setTimeout(() => {
                hostUnmountTimerRef.current = null;
                if (!pageHidingRef.current) {
                    const token = startGuard.activeOperation;
                    startGuard.invalidate('unmount');
                    stopObsIngest(token);
                    sendHostStopped();
                    cleanup();
                }
            }, 0);
        };
    }, [socket, cleanup, sendHostStopped, stopObsIngest]);

    useEffect(() => {
        // Lasts while this room is shared. Aborted by this cleanup (Stop
        // Sharing and every other teardown change isSharing; leaving the host
        // view unmounts) and at once by cleanup(), so a reclaim still waiting
        // for the socket is never sent after the teardown's host-stopped.
        const sharingRun = new AbortController();
        reconnectReclaimRef.current = sharingRun;
        const onReconnect = async () => {
            if (!isSharing || !roomCode || !hostTokenRef.current) return;
            const { signal } = sharingRun;
            try {
                await reclaimAfterReconnect({
                    request: (event, data, options) => socketRequest(socket, event, data, options),
                    code: roomCode,
                    hostToken: hostTokenRef.current,
                    signal,
                });
                socket.emit('request-server-config');
                const { metrics } = await socketRequest(socket, 'get-room-metrics', {}, { signal });
                setRoomMetrics(metrics || null);
            } catch (err) {
                if (err?.phase === 'cancelled') return;
                console.warn('[Nextra] Failed to reclaim host room after reconnect:', err.message);
                if (err.terminal === true) {
                    terminateHostSession(err.reason || err.message);
                }
            }
        };

        socket.on('connect', onReconnect);
        return () => {
            socket.off('connect', onReconnect);
            sharingRun.abort();
            if (reconnectReclaimRef.current === sharingRun) reconnectReclaimRef.current = null;
        };
    }, [socket, isSharing, roomCode, terminateHostSession]);

    // After a reload, reclaim the room kept in sessionStorage. A transient
    // failure (a timeout, a connection that dropped, a socket that is not up
    // yet) is retried inside the recovery window with the stored record intact;
    // only a terminal rejection or the end of the window ends the session.
    useEffect(() => {
        const stored = loadHostRecoverySession();
        if (!stored) return undefined;
        // Aborted by the cleanup (leaving the host view, or StrictMode's replay):
        // it ends the retry loop and stops an attempt that is still waiting for
        // the socket from sending once the socket is back.
        const effectRun = new AbortController();
        const retryWait = createCancellableWait();
        const startGuard = startGuardRef.current;

        const adoptReclaimedRoom = (response) => {
            if (response.reloadRecoveryEnabled !== true) {
                clearHostRecoverySession();
                return;
            }
            setRoomCode(stored.code);
            roomCodeRef.current = stored.code;
            setHostToken(stored.hostToken);
            hostTokenRef.current = stored.hostToken;
            setReloadRecoveryEnabled(true);
            reloadRecoveryEnabledRef.current = true;
            setIngestMode(recoveredRoomIngestMode(response));
            setObsVideoCodec(response.obsVideoCodec || null);
            setRoomHasTurnServer(!!response.hasRoomTurnServer);
            // Room-state responses also carry a stable `code` describing the
            // transition (for example `host-reconnected`). Preserve the room
            // identity from the authenticated recovery session explicitly.
            resumeRoomRef.current = {
                ...response,
                code: stored.code,
                hostToken: stored.hostToken,
            };
            if (response.ingestMode === 'obs') {
                setIsSharing(true);
                setStatus('streaming');
                setResumePending(false);
            } else {
                setResumePending(true);
                setStatus('idle');
            }
        };

        const reclaimStoredRoom = async () => {
            const outcome = await reclaimWithRetry({
                request: (attempt) => socketRequest(socket, 'reclaim-host', {
                    ...stored,
                    reloadRecovery: true,
                }, attempt),
                isCancelled: () => effectRun.signal.aborted,
                signal: effectRun.signal,
                // A room the host started on this page since the reload owns the
                // session; the old room is no longer worth retrying for.
                shouldGiveUp: () => startGuard.activeOperation !== null,
                wait: retryWait.wait,
                onRetry: (attempts, err) => {
                    console.warn(`[Nextra] Reclaiming the previous room failed (attempt ${attempts}), trying again:`, err?.message);
                },
            });
            if (outcome.status === 'cancelled') return;
            if (outcome.status === 'reclaimed') {
                adoptReclaimedRoom(outcome.response);
                return;
            }
            // The host has started a room of their own: the old room's failure must
            // neither tear that one down nor stop an OBS output it may be using.
            if (outcome.status === 'gave-up' || startGuard.activeOperation !== null) {
                forgetHostRecoverySession(stored);
                return;
            }
            const err = outcome.error;
            const reason = outcome.terminal
                ? (err?.reason || err?.message || 'The previous room ended. Create a new room to continue.')
                : 'Could not reconnect to the previous room in time. Create a new room to continue.';
            if (!outcome.terminal) {
                console.warn(`[Nextra] Gave up reclaiming the previous room after ${outcome.attempts} attempts:`, err?.message);
            }
            terminateHostSession(reason, {
                ingestMode: shouldStopObsAfterFailedReclaim(stored) ? 'obs' : undefined,
            });
        };

        reclaimStoredRoom();
        return () => {
            effectRun.abort();
            retryWait.cancel();
        };
    }, [socket, terminateHostSession]);

    useEffect(() => {
        const onRoomEnded = ({ reason } = {}) => terminateHostSession(reason);
        socket.on('room-ended', onRoomEnded);
        // Older servers used this event for process replacement. In-memory
        // rooms cannot survive either signal, so it is terminal as well.
        socket.on('server-restarting', onRoomEnded);
        return () => {
            socket.off('room-ended', onRoomEnded);
            socket.off('server-restarting', onRoomEnded);
        };
    }, [socket, terminateHostSession]);

    useEffect(() => {
        const onRoomMetrics = (data) => {
            setRoomMetrics(data || null);
            if (data) {
                setRelayViewerCount(Math.max(0, Number(data.relayViewerCount) || 0));
                setWhepViewerCount(Math.max(0, Number(data.whepViewerCount) || 0));
                if (data.whipConnected !== undefined) setWhipConnected(data.whipConnected);
                if (data.fallbackViewerCount !== undefined) setFallbackViewerCount(data.fallbackViewerCount);
                if (typeof data.obsVideoCodec === 'string') setObsVideoCodec(data.obsVideoCodec);
                if (data.fallbackAvailable !== undefined) setFallbackAvailable(data.fallbackAvailable);
                if (typeof data.hasRoomTurnServer === 'boolean') setRoomHasTurnServer(data.hasRoomTurnServer);
            }
        };

        socket.on('room-metrics', onRoomMetrics);
        return () => socket.off('room-metrics', onRoomMetrics);
    }, [socket]);

    useEffect(() => {
        const onTransportFailed = ({ reason } = {}) => {
            cleanup();
            setError(reason || 'Host media connection failed. Please start sharing again.');
        };

        socket.on('transport-failed', onTransportFailed);
        return () => socket.off('transport-failed', onTransportFailed);
    }, [socket, cleanup]);

    useEffect(() => {
        const onConnect = () => socket.emit('request-server-config');
        socket.on('connect', onConnect);
        return () => socket.off('connect', onConnect);
    }, [socket]);

    useEffect(() => {
        if (!roomCode) return;
        socketRequest(socket, 'get-room-metrics', {}, { timeoutMs: 8000, maxAttempts: 1 })
            .then(({ metrics }) => {
                setRoomMetrics(metrics || null);
                if (metrics) {
                    setRelayViewerCount(Math.max(0, Number(metrics.relayViewerCount) || 0));
                    setWhepViewerCount(Math.max(0, Number(metrics.whepViewerCount) || 0));
                    if (metrics.whipConnected !== undefined) setWhipConnected(metrics.whipConnected);
                    if (metrics.fallbackViewerCount !== undefined) setFallbackViewerCount(metrics.fallbackViewerCount);
                    if (typeof metrics.obsVideoCodec === 'string') setObsVideoCodec(metrics.obsVideoCodec);
                    if (metrics.fallbackAvailable !== undefined) setFallbackAvailable(metrics.fallbackAvailable);
                    if (typeof metrics.hasRoomTurnServer === 'boolean') setRoomHasTurnServer(metrics.hasRoomTurnServer);
                }
            })
            .catch(() => { });
    }, [socket, roomCode]);

    useEffect(() => {
        if (!isSharing) return undefined;

        const onRelayDemandChanged = ({ count } = {}) => {
            const nextCount = Math.max(0, Number(count) || 0);
            setRelayViewerCount(nextCount);
        };

        socket.on('relay-demand-changed', onRelayDemandChanged);
        return () => socket.off('relay-demand-changed', onRelayDemandChanged);
    }, [socket, isSharing]);

    // Drop fast on congestion; the recorder restarts at the new bitrate through
    // the parameter-change effect below.
    useEffect(() => {
        if (!isSharing) return undefined;
        const onRelayCongestion = () => {
            const next = lowerRelayBitrate(effectiveRelayBitsPerSecond);
            if (next >= effectiveRelayBitsPerSecond) return;
            console.warn(`[Nextra-Host] Relay viewers are falling behind; lowering relay bitrate to ${(next / 1_000_000).toFixed(1)} Mbps.`);
            setRelayBitrateLimit(next);
        };
        socket.on('relay-congestion', onRelayCongestion);
        return () => socket.off('relay-congestion', onRelayCongestion);
    }, [socket, isSharing, effectiveRelayBitsPerSecond]);

    // The server could not frame this browser's MP4 recording; the VP8 recorder
    // takes over for the rest of the page session.
    useEffect(() => {
        if (!isSharing) return undefined;
        const onRelayMp4Failed = () => {
            console.warn('[Nextra-Host] Server could not relay the MP4 recording; switching the relay to VP8.');
            setRelayMp4Failed(true);
        };
        socket.on('relay-mp4-failed', onRelayMp4Failed);
        return () => socket.off('relay-mp4-failed', onRelayMp4Failed);
    }, [socket, isSharing]);

    // Recover gradually: every 30 quiet seconds raise the limit 25% until the
    // profile target is reached. A new congestion signal re-arms the timer.
    useEffect(() => {
        if (relayBitrateLimit === null) return undefined;
        const timer = setTimeout(() => {
            setRelayBitrateLimit((limit) => (limit === null ? null : raiseRelayBitrate(limit, targetRelayBitsPerSecond)));
        }, RELAY_BITRATE_STEP_UP_AFTER_MS);
        return () => clearTimeout(timer);
    }, [relayBitrateLimit, targetRelayBitsPerSecond]);

    const applyQualityProfileToLiveStream = useCallback(async (profileKey, fps) => {
        const profile = getQualityProfile(profileKey);
        const videoProducer = videoProducerRef.current;
        if (videoProducer) {
            try {
                await videoProducer.setMaxSpatialLayer(profile.maxSpatialLayer);
            } catch (err) {
                console.warn('[Nextra-Host] Failed to apply producer layer profile:', err.message);
            }
            try {
                await applyProducerBitrateProfile(videoProducer, profileKey, fps);
            } catch (err) {
                console.warn('[Nextra-Host] Failed to apply producer bitrate profile:', err.message);
            }
        }

        const stream = streamRef.current;
        const track = stream?.getVideoTracks?.()[0];
        if (track?.applyConstraints) {
            try {
                await track.applyConstraints({
                    width: { ideal: profile.capture.width },
                    height: { ideal: profile.capture.height },
                    frameRate: { ideal: fps },
                });
            } catch (err) {
                console.warn('[Nextra-Host] Failed to apply capture profile constraints:', err.message);
            }
        }
    }, []);

    // Apply capture/producer quality changes to the live stream.
    useEffect(() => {
        if (!isSharing) return;
        void applyQualityProfileToLiveStream(qualityProfile, frameRate);
    }, [isSharing, qualityProfile, frameRate, applyQualityProfileToLiveStream]);

    // Keep one recorder generation alive while relay is needed. The server caches
    // initialization/media for late joiners, so viewer churn does not restart the
    // encoder or disrupt viewers already watching. A recorder that errors or stops
    // by itself bumps relayRecorderRestartToken, which runs this effect again with
    // no recorder, so it starts a new one. New recording settings (quality tier,
    // fps, flush interval, bitrate, format) restart a running recorder once.
    useEffect(() => {
        if (!isSharing) {
            prevRelayViewerCountRef.current = 0;
            relayRestartBudgetRef.current.reset();
            clearTimeout(relayRestartTimerRef.current);
            relayRestartTimerRef.current = null;
            return;
        }

        const previousRelayViewerCount = prevRelayViewerCountRef.current;
        prevRelayViewerCountRef.current = relayViewerCount;
        // startRelayRecorder is a new function whenever a setting it records with changes.
        const settings = [qualityProfile, frameRate, startRelayRecorder];
        const settingsChanged = settings.some((value, i) => value !== relayRecorderSettingsRef.current[i]);
        relayRecorderSettingsRef.current = settings;

        const action = decideRelayRecorderAction({
            relayViewerCount,
            previousRelayViewerCount,
            prewarm: shouldPrewarmRelay,
            running: !!mediaRecorderRef.current,
            settingsChanged,
        });
        if (action === 'stop' || action === 'restart') stopRelayRecorder();
        if (action === 'start' || action === 'restart') startRelayRecorder();
    }, [
        isSharing,
        relayViewerCount,
        shouldPrewarmRelay,
        relayRecorderRestartToken,
        qualityProfile,
        frameRate,
        startRelayRecorder,
        stopRelayRecorder,
    ]);

    useEffect(() => () => {
        clearTimeout(relayRestartTimerRef.current);
        relayRestartTimerRef.current = null;
    }, []);

    const handleStartSharing = useCallback(async () => {
        // A reclaimed room keeps the ingest mode it was created with, and
        // resuming it sends no create-room, so the server would never hear of
        // another mode. The settings lock the mode while the room waits; should
        // the two still differ, refuse without touching the room and put the
        // setting back to the room's mode.
        const waitingRoom = resumeRoomRef.current;
        if (isIngestModeMismatch({ recoveredRoom: waitingRoom, ingestMode })) {
            const roomMode = recoveredRoomIngestMode(waitingRoom);
            setIngestMode(roomMode);
            if (roomMode !== 'obs') setShowByokTurnModal(false);
            setError(`This recovered room streams from ${roomMode === 'obs' ? 'OBS' : 'browser capture'} and keeps that mode, so the setting was switched back. Press Resume Sharing to continue.`);
            return;
        }

        // This start is an operation that a teardown (stop, terminate, unmount,
        // pagehide, cleanup) or a newer start can overtake at any await below.
        // After each one it checks it is still current; a stale one releases
        // only what it acquired, sets no state, and compensates on the socket's
        // room only when no other start owns the session. Its OBS configure
        // runs in the page's OBS queue, which compensates on OBS's output
        // itself (runObsConfigure).
        const guard = startGuardRef.current;
        const attempt = createStartAttempt(guard, {
            emitHostStopped: sendHostStopped,
            escalate: (message) => console.error(`[Nextra-Host] ${message}`),
        });
        const { op } = attempt;
        setError('');
        setPreflightWarnings([]);
        setTerminalRoomEnded(false);
        setStatus('connecting');
        const resumedRoom = waitingRoom;
        let stream = null;
        // The step a failure happens in decides whether it ends the room.
        let phase = START_PHASES.PREFLIGHT;
        // Gives back the capture this start acquired and nothing else: the
        // room, its token and the stored recovery record stay as they are.
        const releaseCaptureOnly = () => {
            for (const capture of new Set([stream, streamRef.current])) {
                capture?.getTracks().forEach((track) => {
                    try { track.stop(); } catch { }
                });
            }
            if (videoRef.current) videoRef.current.srcObject = null;
            streamRef.current = null;
        };

        try {
            let roomTurnConfig = null;
            let turnConfigError = '';
            if (obsAv1Mode) {
                try {
                    roomTurnConfig = buildByokTurnConfig({
                        urlsInput: byokTurnUrls,
                        authType: byokTurnAuthType,
                        secret: byokTurnSecret,
                        username: byokTurnUsername,
                        credential: byokTurnCredential,
                    });
                } catch (turnError) {
                    setShowByokTurnModal(true);
                    turnConfigError = turnError.message;
                }
            }

            const isChromiumBrand = !!navigator.userAgentData?.brands?.some((b) => /Chrom/i.test(b.brand));
            const isChromium = isChromiumBrand || /Chrome|Chromium|Edg\//i.test(navigator.userAgent || '');
            const preflight = evaluateHostPreflight({
                ingestMode,
                captureApiAvailable: typeof navigator.mediaDevices?.getDisplayMedia === 'function',
                secureContext: window.isSecureContext === true,
                chromium: isChromium,
                whipHttpStatus,
                whipHttpError,
                obsAv1Mode,
                obsApplySettings,
                turnConfigValid: !obsAv1Mode || roomTurnConfig != null,
                turnConfigError,
                publicShareStatus,
                publicShareError,
                publicAv1Supported,
                webSocketAvailable: typeof WebSocket === 'function',
            });
            setPreflightWarnings(preflight.warnings.map(({ message }) => message));
            if (preflight.blockers.length > 0) {
                throw new Error(preflight.blockers.map(({ message }) => message).join(' '));
            }

            if (ingestMode !== 'obs') {
                phase = START_PHASES.CAPTURE;
                // `systemAudio: 'include'` is a Chromium-only getDisplayMedia
                // option with no feature-detection API, so this probe brands the
                // capture option only. It never gates whether hosting is allowed.
                const displayMediaOptions = {
                    video: {
                        width: selectedProfile.capture.width,
                        height: selectedProfile.capture.height,
                        frameRate: frameRate,
                    },
                    audio: isChromium ? { channelCount: 2 } : false,
                };
                if (isChromium) {
                    displayMediaOptions.systemAudio = 'include';
                }

                stream = attempt.ownStream(await navigator.mediaDevices.getDisplayMedia(displayMediaOptions));
                // The picker can outlast the view or the session; a capture
                // that arrives for a torn-down start is stopped, not installed.
                if (attempt.abandonIfStale()) return;
                streamRef.current = stream;

                const videoTrack = stream.getVideoTracks()[0];
                videoTrack.contentHint = contentMode;

                if (videoRef.current) {
                    videoRef.current.srcObject = stream;
                }

                videoTrack.addEventListener('ended', () => {
                    // A capture left over from a stale start must not end the
                    // session that replaced it; its start releases it.
                    if (!guard.isCurrent(op)) return;
                    // Reload recovery deliberately keeps the server-side room
                    // alive across pagehide. Chromium ends display-capture tracks
                    // while unloading; treating that teardown as a user stop
                    // would immediately destroy the room before the new page can
                    // reclaim it.
                    if (pageHidingRef.current && reloadRecoveryEnabledRef.current) return;
                    isSharingRef.current = false;
                    sendHostStopped();
                    cleanup();
                });
            }

            // From here on the start takes the room over (a reclaimed one
            // included), and a failure ends it.
            phase = START_PHASES.ROOM;
            // Room requests go out in start order: this one waits until an
            // earlier start's request has settled and any host-stopped it owed
            // is on the socket, so that host-stopped cannot end this room.
            const roomStep = await attempt.requestRoom(resumedRoom ? {} : {
                // Best effort cleanup for stale socket room state before creating a fresh room.
                leave: () => socketRequest(socket, 'leave-room', {}, { timeoutMs: 5000, maxAttempts: 1 }),
                create: () => socketRequest(socket, 'create-room', {
                    allowMediaControl,
                    ingestMode,
                    obsAv1Mode,
                    turnConfig: roomTurnConfig,
                    frameRate,
                    passphrase: roomPassphrase,
                    reloadRecoveryEnabled,
                    // The relay's ceiling. For an OBS room that is what OBS itself
                    // sends: on a connection that carries it, the relay then costs
                    // no bitrate. For browser capture it is the tier's own cap.
                    relayVideoKbps: ingestMode === 'obs'
                        ? scaleObsBitrateKbps(getObsBitrateKbps(getQualityProfile(qualityProfile), frameRate), obsTuningProfile)
                        : Math.round(getProfileRelayBitsPerSecond(qualityProfile, frameRate) / 1000),
                }),
            });
            if (roomStep.stale) return;
            const createdRoom = resumedRoom || roomStep.room;
            const code = createdRoom.code;
            const hostToken = createdRoom.hostToken;
            const createdObsVideoCodec = createdRoom.obsVideoCodec;
            const createdRoomHasTurnServer = createdRoom.hasRoomTurnServer;
            setRoomCode(code);
            setHostToken(hostToken || '');
            hostTokenRef.current = hostToken || null;
            // Now, not with the next render: a failure before that ends this room.
            roomCodeRef.current = code;
            setObsVideoCodec(createdObsVideoCodec || null);
            setRoomHasTurnServer(!!createdRoomHasTurnServer);
            resumeRoomRef.current = null;
            setResumePending(false);

            phase = START_PHASES.MEDIA;
            if (ingestMode !== 'obs') {
                const { rtpCapabilities } = await socketRequest(socket, 'get-rtp-capabilities');
                if (attempt.abandonIfStale()) return;
                const device = await getDevice();
                if (attempt.abandonIfStale()) return;
                if (!device.loaded) {
                    await device.load({ routerRtpCapabilities: rtpCapabilities });
                    if (attempt.abandonIfStale()) return;
                }

                const { params, iceServers } = await socketRequest(socket, 'create-send-transport');
                if (attempt.abandonIfStale()) return;
                const sendTransport = attempt.own(device.createSendTransport({
                    ...params,
                    iceServers,
                }));
                sendTransportRef.current = sendTransport;

                // These run inside produce(); a start that went stale meanwhile
                // sends no connect-transport or produce request.
                sendTransport.on('connect', async ({ dtlsParameters }, callback, errback) => {
                    if (!guard.isCurrent(op)) {
                        errback(new Error('This start is no longer current.'));
                        return;
                    }
                    try {
                        await socketRequest(socket, 'connect-transport', {
                            transportId: sendTransport.id,
                            dtlsParameters,
                        });
                        callback();
                    } catch (err) {
                        errback(err);
                    }
                });

                sendTransport.on('produce', async ({ kind, rtpParameters, appData }, callback, errback) => {
                    if (!guard.isCurrent(op)) {
                        errback(new Error('This start is no longer current.'));
                        return;
                    }
                    try {
                        const { producerId } = await socketRequest(socket, 'produce', {
                            kind,
                            rtpParameters,
                            appData,
                        });
                        callback({ id: producerId });
                    } catch (err) {
                        errback(err);
                    }
                });

                const videoProducer = attempt.own(await sendTransport.produce({
                    track: stream.getVideoTracks()[0],
                    encodings: getSimulcastEncodings(qualityProfile, frameRate),
                    codecOptions: VIDEO_CODEC_OPTIONS,
                }));
                if (attempt.abandonIfStale()) return;
                videoProducerRef.current = videoProducer;
                try {
                    await videoProducer.setMaxSpatialLayer(selectedProfile.maxSpatialLayer);
                } catch (err) {
                    console.warn('[Nextra-Host] Could not apply initial profile layer:', err.message);
                }
                if (attempt.abandonIfStale()) return;

                const audioTracks = stream.getAudioTracks();
                if (audioTracks.length > 0) {
                    const audioProducer = attempt.own(await sendTransport.produce({
                        track: audioTracks[0],
                        codecOptions: AUDIO_CODEC_OPTIONS,
                    }));
                    if (attempt.abandonIfStale()) return;
                    audioProducerRef.current = audioProducer;
                }
            }

            setRelayViewerCount(0);
            setIsSharing(true);
            setStatus('streaming');

            phase = START_PHASES.OBS;
            // Auto-configure OBS via WebSocket when in OBS mode
            if (ingestMode === 'obs' && code && hostToken) {
                const whipUrl = buildWhipBroadcastUrl(code);
                if (whipHttpStatus !== 'ready') {
                    const message = whipHttpStatus === 'error'
                        ? `OBS WHIP endpoint is unavailable: ${whipHttpError || 'HTTP listener failed.'}`
                        : 'OBS WHIP endpoint is still starting. Retry OBS auto-configuration in a moment.';
                    setObsAutoStatus('error');
                    setObsAutoMessage(message);
                    if (obsAv1Mode) {
                        throw new Error(message);
                    }
                } else {
                    setObsAutoStatus('configuring');
                    // Waits for any OBS request sent before it (an earlier
                    // session's configure or stop).
                    const { result } = await runObsConfigure(op, buildObsAutoConfig(whipUrl, hostToken));
                    // Stop is live during configuration. After a teardown the
                    // result belongs to no session: no state and no channel.
                    // The queued configure has stopped OBS if this session
                    // still owned it.
                    if (attempt.abandonIfStale()) return;
                    setObsAutoStatus(result.success ? 'success' : 'error');
                    setObsAutoMessage(result.message);
                    if (obsAv1Mode && !result.success) {
                        throw new Error(result.message);
                    }
                    // Open regardless of the configure result: a failed run can
                    // still leave OBS streaming (rollback restarts it), and that
                    // is exactly the stream that must not outlive this page.
                    establishObsControlChannel(op);
                }
            }
        } catch (err) {
            // A stale start's request failed (often because the teardown closed
            // its transport): release its own resources and report nothing.
            if (attempt.abandonIfStale()) return;
            console.error('Start sharing failed:', err);
            const cancelled = err?.name === 'NotAllowedError';
            if (!shouldTeardownAfterStartFailure({ resumed: resumedRoom != null, phase })) {
                // A preflight blocker or a cancelled or failed picker on Resume
                // Sharing: the reclaimed room viewers wait in is not in use yet.
                // Give back the capture only, end this start, and leave the
                // room, its token, the stored record and Resume Sharing as they
                // were for another try.
                releaseCaptureOnly();
                guard.invalidate('start-failed');
                setStatus('idle');
                if (cancelled) {
                    setError('Screen sharing was cancelled. Press Resume Sharing to try again.');
                } else {
                    const reason = String(err?.message || 'unknown error');
                    setError(`Failed to start sharing: ${reason}${/[.!?]$/.test(reason) ? '' : '.'} Press Resume Sharing to try again.`);
                }
                return;
            }
            if (cancelled) {
                setError('Screen sharing was cancelled.');
            } else {
                setError(`Failed to start sharing: ${err.message}`);
            }
            // The server refused the room for lack of operator rights: a
            // sign-in session that ended since the page read them, or a start
            // pressed before it had. Read them again so the page offers the
            // sign-in instead of a start button that cannot work.
            if (/operator authorization/i.test(String(err?.message || ''))) {
                refreshHostConfig().then((access) => {
                    if (access && !access.authorized) setOperatorFocusTarget('password');
                });
            }
            // A failure after OBS auto-configuration can leave OBS streaming at
            // the room this catch is about to destroy.
            stopObsIngest(endStartOperation('start-failed'));
            sendHostStopped();
            cleanup();
        } finally {
            // Every exit settles the room step, so a newer start never waits on
            // this one; after a host-stopped above, never before it.
            attempt.settleRoom();
        }
    }, [
        socket,
        allowMediaControl,
        roomPassphrase,
        reloadRecoveryEnabled,
        ingestMode,
        cleanup,
        endStartOperation,
        sendHostStopped,
        stopObsIngest,
        refreshHostConfig,
        runObsConfigure,
        establishObsControlChannel,
        selectedProfile,
        qualityProfile,
        frameRate,
        buildObsAutoConfig,
        buildWhipBroadcastUrl,
        byokTurnUrls,
        byokTurnAuthType,
        byokTurnSecret,
        byokTurnUsername,
        byokTurnCredential,
        obsApplySettings,
        obsAv1Mode,
        obsTuningProfile,
        publicShareStatus,
        publicShareError,
        publicAv1Supported,
        whipHttpStatus,
        whipHttpError,
    ]);

    const handleAutofillCloudflareTurn = useCallback(async () => {
        setError('');
        setCloudflareTurnAutofillLoading(true);
        try {
            const response = await fetch('/api/cloudflare-turn-credentials', {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                },
                credentials: 'same-origin',
            });

            let payload = null;
            try {
                payload = await response.json();
            } catch {
                payload = null;
            }

            if (!response.ok) {
                throw new Error(payload?.error || 'Cloudflare TURN autofill request failed.');
            }

            const turnConfig = payload?.turnConfig;
            if (!turnConfig || !Array.isArray(turnConfig.urls) || !turnConfig.username || !turnConfig.credential) {
                throw new Error('Server returned an invalid TURN credential payload.');
            }

            setByokTurnAuthType('static');
            setByokTurnUrls(turnConfig.urls.join('\n'));
            setByokTurnUsername(turnConfig.username);
            setByokTurnCredential(turnConfig.credential);
            setByokTurnSecret('');
        } catch (err) {
            setError(`Failed to autofill Cloudflare TURN: ${err.message}`);
        } finally {
            setCloudflareTurnAutofillLoading(false);
        }
    }, []);

    const applyServerConfig = useCallback((data = {}) => {
        if (typeof data.hostUploadMbps === 'number') {
            setHostUploadMbps(data.hostUploadMbps);
        }
        if (typeof data.remoteMediaControlEnabled === 'boolean') {
            setRemoteMediaControlEnabled(data.remoteMediaControlEnabled);
            if (!data.remoteMediaControlEnabled) setAllowMediaControl(false);
        }
        if (typeof data.publicAv1Supported === 'boolean') {
            setPublicAv1Supported(data.publicAv1Supported);
        }
        if (typeof data.lanUrl === 'string' && data.lanUrl) {
            setLanBaseUrl(data.lanUrl.replace(/\/$/, ''));
        }
        if (typeof data.shareBaseUrl === 'string') {
            setShareBaseUrl(data.shareBaseUrl.replace(/\/$/, ''));
        } else if (!isLikelyLocalOrigin(window.location.origin)) {
            setShareBaseUrl(window.location.origin.replace(/\/$/, ''));
        }
        if (typeof data.publicShareStatus === 'string') {
            setPublicShareStatus(data.publicShareStatus);
        }
        if (typeof data.publicShareError === 'string') {
            setPublicShareError(data.publicShareError);
        }
        if (typeof data.hasTurnServer === 'boolean') {
            setHasTurnServer(data.hasTurnServer);
        }
        if (typeof data.whipHttpHost === 'string' && data.whipHttpHost) {
            setWhipHttpHost(data.whipHttpHost);
        }
        if (typeof data.whipHttpPort === 'number' && data.whipHttpPort > 0) {
            setWhipHttpPort(data.whipHttpPort);
        }
        if (typeof data.whipHttpStatus === 'string') {
            setWhipHttpStatus(data.whipHttpStatus);
        }
        if (typeof data.publicWhipEnabled === 'boolean') {
            setPublicWhipEnabled(data.publicWhipEnabled);
        }
        if (typeof data.whipHttpError === 'string') {
            setWhipHttpError(data.whipHttpError);
        }
        if (typeof data.cloudflareTurnAutofillAvailable === 'boolean') {
            setCloudflareTurnAutofillAvailable(data.cloudflareTurnAutofillAvailable);
        }
        if (typeof data.relayFlushIntervalMs === 'number' && data.relayFlushIntervalMs >= 100) {
            setRelayFlushIntervalMs(data.relayFlushIntervalMs);
        }
        if (typeof data.relayVideoBitsPerSecond === 'number' && data.relayVideoBitsPerSecond > 0) {
            setRelayVideoBitsPerSecond(data.relayVideoBitsPerSecond);
        }
        if (typeof data.mediaMaxChunkSize === 'number' && data.mediaMaxChunkSize > 0) {
            setRelayMaxChunkSize(data.mediaMaxChunkSize);
        }
    }, []);

    useEffect(() => {
        const onServerConfig = (data) => applyServerConfig(data);
        socket.on('server-config', onServerConfig);
        socket.emit('request-server-config');

        return () => socket.off('server-config', onServerConfig);
    }, [socket, applyServerConfig]);

    const handleDownloadDiagnostics = useCallback(async () => {
        setDiagnosticDownloading(true);
        setDiagnosticDownloadStatus('');
        try {
            const [packageInfo, readiness, publicConfig, globalMetrics] = await Promise.all([
                fetchDiagnosticJson('/api/package-info'),
                fetchDiagnosticJson('/readyz', { acceptErrorStatus: true }),
                fetchDiagnosticJson('/api/config'),
                fetchDiagnosticJson('/api/metrics'),
            ]);
            const bundle = buildDiagnosticBundle({
                packageInfo,
                readiness,
                publicConfig,
                globalMetrics,
                roomMetrics,
                hostState: {
                    ingestMode,
                    obsAv1Mode,
                    qualityProfile,
                    frameRate,
                    publicShareStatus,
                    hasTurnServer,
                    roomHasTurnServer,
                    whipHttpStatus,
                    reloadRecoveryEnabled,
                },
                clientRuntime: {
                    userAgent: navigator.userAgent || '',
                    platform: navigator.userAgentData?.platform || navigator.platform || '',
                    language: navigator.language || '',
                    secureContext: window.isSecureContext === true,
                },
                errors: [
                    error,
                    publicShareError,
                    whipHttpError,
                    obsAutoStatus === 'error' ? obsAutoMessage : '',
                    roomMetrics?.fallbackLastError,
                    ...preflightWarnings,
                ],
            });
            const filename = downloadDiagnosticBundle(bundle);
            setDiagnosticDownloadStatus(`Downloaded ${filename}.`);
        } catch (downloadError) {
            setDiagnosticDownloadStatus(`Could not prepare diagnostics: ${downloadError.message}`);
        } finally {
            setDiagnosticDownloading(false);
        }
    }, [
        roomMetrics,
        ingestMode,
        obsAv1Mode,
        qualityProfile,
        frameRate,
        publicShareStatus,
        hasTurnServer,
        roomHasTurnServer,
        whipHttpStatus,
        reloadRecoveryEnabled,
        error,
        publicShareError,
        whipHttpError,
        obsAutoStatus,
        obsAutoMessage,
        preflightWarnings,
    ]);

    const handleStopSharing = useCallback((confirmed = false) => {
        // Guard against a misclick ending everyone's session: stopping tears down
        // the room and disconnects every viewer, and the next share gets a NEW code.
        const connectedViewers = viewerCount + whepViewerCount;
        if (connectedViewers > 0 && !confirmed) {
            setShowStopConfirm(true);
            return;
        }
        stopObsIngest(endStartOperation('stop'));
        // Drop the nav guard now rather than waiting for the isSharing effect, so
        // a navigation issued in this same task is not warned about a room that
        // is already gone.
        isSharingRef.current = false;
        sendHostStopped();
        cleanup();
    }, [cleanup, endStartOperation, sendHostStopped, stopObsIngest, viewerCount, whepViewerCount]);

    const handleObsTryAv1Change = useCallback((enabled) => {
        setObsTryAv1(enabled);
        if (enabled) {
            setObsApplySettings(true);
            setShowByokTurnModal(true);
            return;
        }
        setShowByokTurnModal(false);
    }, []);

    const handleIngestModeChange = useCallback((mode) => {
        // A reclaimed room waiting for Resume Sharing keeps the mode it was
        // created with (the toggle is disabled then; this covers any other way in).
        if (isIngestModeMismatch({ recoveredRoom: resumeRoomRef.current, ingestMode: mode })) return;
        setIngestMode(mode);
        if (mode !== 'obs') {
            setShowByokTurnModal(false);
        }
    }, []);

    // The quality menu closes when sharing stops, on a press outside it and on
    // Escape (focus goes back to its button). It stays open across a resize.
    const [qualityMenuSharing, setQualityMenuSharing] = useState(isSharing);
    if (qualityMenuSharing !== isSharing) {
        setQualityMenuSharing(isSharing);
        if (!isSharing) setQualityMenuOpen(false);
    }
    useEffect(() => {
        if (!qualityMenuOpen) return undefined;
        const onPointerDown = (evt) => {
            if (qualityControlRef.current?.contains(evt.target)) return;
            setQualityMenuOpen(false);
        };
        const onKeyDown = (evt) => {
            if (evt.key !== 'Escape') return;
            setQualityMenuOpen(false);
            qualityButtonRef.current?.focus();
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [qualityMenuOpen]);

    const localWatchLink = roomCode ? `${lanBaseUrl}/#watch/${roomCode}` : '';
    const publicWatchLink = roomCode && shareBaseUrl ? `${shareBaseUrl}/#watch/${roomCode}` : '';
    const showPublicLink = !!publicWatchLink && publicWatchLink !== localWatchLink;
    const publicLinkHint = publicLinkNote({ showPublicLink, publicShareStatus, publicShareError, localWatchLink });
    const whepBaseUrl = shareBaseUrl || lanBaseUrl;
    const whepPlaybackUrl = whepEnabled && roomCode && whepBaseUrl
        ? `${whepBaseUrl}/whep/watch/${roomCode}`
        : '';
    const totalViewers = viewerCount + whepViewerCount;
    // A browser without operator rights gets the sign-in panel in place of
    // the start controls and the room settings. Only while nothing is going
    // on: a room being shared, or one reclaimed after a reload and waiting for
    // Resume Sharing, belongs to its host token and stays usable.
    const showHostSignIn = !operatorAccess.authorized && status === 'idle' && !resumePending;
    const obsIdleSteps = obsSetupSteps({ autoStatus: '', progress: '', whipConnected: false, autoStart: obsAutoStart });
    const obsLiveSteps = obsSetupSteps({
        autoStatus: obsAutoStatus,
        progress: obsSetupProgress,
        whipConnected,
        autoStart: obsAutoStart,
    });
    // The stage's "Set it up by hand" opens the manual fields in the invite card.
    const openObsManualSetup = () => {
        const details = obsManualDetailsRef.current;
        if (!details) return;
        details.open = true;
        details.querySelector('summary')?.focus();
    };
    // "More options" opens inside the settings panel and "Set it up by hand"
    // inside the invite card, and both are only as tall as the preview: their
    // rows would open below the edge, so the list they are in scrolls them to
    // its top. On a phone neither list scrolls.
    const handleDisclosureToggle = (evt) => {
        const details = evt.currentTarget;
        const body = details.parentElement;
        if (!details.open || !body || body.scrollHeight <= body.clientHeight + 1) return;
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        body.scrollTo({ top: details.offsetTop - body.offsetTop, behavior: reducedMotion ? 'auto' : 'smooth' });
    };
    // The OBS codec and relay fallback state, for the diagnostics section.
    const obsDiagnosticSummary = ingestMode === 'obs' && roomCode
        ? [
            obsVideoCodec || 'waiting',
            obsAv1Mode || obsVideoCodec === 'av1'
                ? `WebRTC-only AV1 room | TURN ${roomHasTurnServer ? 'ready' : 'missing'}`
                : `Fallback viewers: ${fallbackViewerCount} | ${fallbackAvailable ? 'Fallback active' : 'Fallback inactive'}`,
            fallbackViewerCount > 0 && roomMetrics?.fallbackVideoKbps > 0 && roomMetrics.fallbackVideoKbps < roomMetrics.fallbackVideoTargetKbps
                ? `Relay lowered to ${(roomMetrics.fallbackVideoKbps / 1000).toFixed(1)} Mbps (connection too slow for full quality)`
                : '',
        ].filter(Boolean).join(' | ')
        : '';
    // With "Set OBS up for me" off, Nextra sends OBS no picture settings, so the
    // three picture rows have nothing to change. A line under them says so. The
    // panel carries "pictures-off" in both capture modes while the switch is
    // off, because that line makes the OBS rows taller and the OBS rows set the
    // control height for both modes.
    const picturesOff = ingestMode === 'obs' && !obsApplySettings;
    // The room rows: visible rows of the panel in browser mode, which has room
    // for all of them, and inside "More options" in OBS mode. The pause/play
    // switch is there only on a server that allows it (ALLOW_REMOTE_MEDIA_CONTROL):
    // a host cannot turn the server's setting on from this page.
    const roomRows = (
        <>
            <div className="setting-row setting-row-inline">
                <label
                    htmlFor="roomPassphrase"
                    className="setting-row-label"
                    title="Viewers must enter it after the room code"
                >
                    Optional room passphrase
                </label>
                <input
                    id="roomPassphrase"
                    type="password"
                    value={roomPassphrase}
                    maxLength={128}
                    autoComplete="new-password"
                    placeholder="None"
                    aria-describedby="roomPassphraseHint"
                    onChange={(evt) => setRoomPassphrase(evt.target.value)}
                    className="select-input"
                />
                <span className="visually-hidden" id="roomPassphraseHint">
                    Viewers must enter it after the room code
                </span>
            </div>
            <SettingSwitch
                id="reloadRecoveryEnabled"
                label="Allow recovery after reload"
                hint="Keeps this room reclaimable for about 30 seconds; browser capture must be selected again"
                checked={reloadRecoveryEnabled}
                onChange={(evt) => setReloadRecoveryEnabled(evt.target.checked)}
            />
            {remoteMediaControlEnabled && (
                <SettingSwitch
                    id="allowMediaControl"
                    label="Let viewers pause/play media"
                    hint="Viewers get a button that presses the Play/Pause media key on the computer that runs Nextra"
                    checked={allowMediaControl}
                    onChange={(evt) => setAllowMediaControl(evt.target.checked)}
                />
            )}
        </>
    );

    if (cannotShare) {
        return (
            <div className="view-container">
                <div className="view-header">
                    <h1>Host</h1>
                    <p className="subtitle">Share your screen with viewers</p>
                </div>
                <div className="cannot-share">
                    <svg
                        width="48"
                        height="48"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <rect x="3" y="4" width="18" height="12" rx="2" />
                        <path d="M2 20h20" />
                    </svg>
                    <h2>Sharing needs a computer</h2>
                    <p>Phone and tablet browsers can't capture the screen. Open Nextra on a laptop or desktop to share.</p>
                    <a className="btn btn-primary btn-main" href="#watch">Watch a stream instead</a>
                    <a className="btn btn-outline" href="#how-to">How to Use</a>
                </div>
            </div>
        );
    }

    return (
        <div className="view-container">
            <div className="view-header">
                <h1>Host</h1>
                <p className="subtitle">Share your screen with viewers</p>
            </div>

            <div className="host-layout">
                {!isSharing && (
                    <div className="source-tabs-row">
                        <div
                            className="source-tabs"
                            role="radiogroup"
                            aria-label="Capture source"
                            aria-describedby="captureSourceHint"
                        >
                            <label className="source-tab">
                                <input
                                    type="radio"
                                    name="captureSource"
                                    id="browserMode"
                                    checked={ingestMode !== 'obs'}
                                    disabled={resumePending}
                                    onChange={() => handleIngestModeChange('browser')}
                                />
                                <CaptureSourceIcon className="source-tab-icon" />
                                This browser
                            </label>
                            <label className="source-tab">
                                <input
                                    type="radio"
                                    name="captureSource"
                                    id="obsMode"
                                    checked={ingestMode === 'obs'}
                                    disabled={resumePending}
                                    onChange={() => handleIngestModeChange('obs')}
                                />
                                <CaptureSourceIcon obs className="source-tab-icon" />
                                OBS
                            </label>
                        </div>
                        <p className="source-tabs-hint" id="captureSourceHint">
                            {resumePending
                                ? resumeModeLockHint
                                : ingestMode === 'obs'
                                    ? 'Needs OBS Studio 28 or newer on this computer'
                                    : 'Viewers just open a link'}
                        </p>
                    </div>
                )}
                <div className="host-video-section">
                    <div className="video-container">
                        <video ref={videoRef} autoPlay muted playsInline className="video-player" />
                        {!isSharing && !showHostSignIn && (
                            <div className="video-overlay host-stage-empty">
                                {/* Both capture modes get the same preview: the title, a
                                    quiet line or list, and the button with the source's icon. */}
                                <p className="host-stage-empty-title">Nothing is being shared yet</p>
                                {ingestMode === 'obs'
                                    ? <ObsSetupStepList steps={obsIdleSteps} />
                                    : (
                                        <p className="video-overlay-sub host-stage-empty-sub">
                                            You&apos;ll choose a screen, window or tab next.
                                        </p>
                                    )}
                                <div className="controls">
                                    <button
                                        ref={startButtonRef}
                                        className="btn btn-primary btn-main"
                                        onClick={handleStartSharing}
                                        disabled={status === 'connecting'}
                                    >
                                        <CaptureSourceIcon obs={ingestMode === 'obs'} />
                                        {status === 'connecting'
                                            ? 'Connecting...'
                                            : resumePending
                                                ? 'Resume Sharing'
                                                : terminalRoomEnded
                                                    ? 'Create new room'
                                                    : 'Start Sharing'}
                                    </button>
                                </div>
                            </div>
                        )}
                        {showHostSignIn && (
                            <div className="video-overlay host-stage-empty">
                                <p className="host-stage-empty-title">Nothing is being shared yet</p>
                                <p className="video-overlay-sub host-stage-empty-sub">
                                    {operatorAccess.signInAvailable
                                        ? 'Sign in with the host password to start sharing from this computer.'
                                        : 'Rooms can only be started on the computer that runs Nextra.'}
                                </p>
                            </div>
                        )}
                        {isSharing && ingestMode === 'obs' && whipConnected && (
                            <div className="video-overlay">
                                <p>Streaming via OBS</p>
                                <p className="video-overlay-sub">
                                    OBS connected
                                    {obsVideoCodec ? ` \u00B7 ${obsVideoCodec.toUpperCase()}` : ''}
                                    {totalViewers > 0 ? ` \u00B7 ${totalViewers} viewer${totalViewers !== 1 ? 's' : ''}` : ''}
                                </p>
                            </div>
                        )}
                        {isSharing && ingestMode === 'obs' && !whipConnected && (
                            <div className="video-overlay obs-setup-overlay">
                                <p>Streaming via OBS</p>
                                <ObsSetupStepList steps={obsLiveSteps} />
                                {whipHttpStatus !== 'ready' && obsAutoStatus !== 'error' && (
                                    <div className="obs-status-line is-warn" role="status">
                                        {whipHttpStatus === 'error'
                                            ? `OBS WHIP endpoint unavailable: ${whipHttpError || 'HTTP listener failed.'}`
                                            : 'OBS WHIP endpoint is starting...'}
                                    </div>
                                )}
                                {obsAutoStatus === 'configuring' && (
                                    <div className="obs-status-line is-info" role="status">{obsAutoMessage}</div>
                                )}
                                {obsAutoStatus === 'success' && (
                                    <div className="obs-status-line is-ok" role="status">{obsAutoMessage}</div>
                                )}
                                {obsAutoStatus === 'error' && (
                                    <div className="obs-status-line is-warn" role="alert">{obsAutoMessage}</div>
                                )}
                                {obsAutoStatus === 'error' && (
                                    <div className="obs-retry-row">
                                        <button
                                            type="button"
                                            className="btn btn-secondary btn-small"
                                            onClick={() => {
                                                if (whipHttpStatus !== 'ready') {
                                                    setObsAutoStatus('error');
                                                    setObsAutoMessage(whipHttpStatus === 'error'
                                                        ? `OBS WHIP endpoint is unavailable: ${whipHttpError || 'HTTP listener failed.'}`
                                                        : 'OBS WHIP endpoint is still starting. Retry in a moment.');
                                                    socket.emit('request-server-config');
                                                    return;
                                                }
                                                const whipUrl = buildWhipBroadcastUrl(roomCode);
                                                setObsAutoStatus('configuring');
                                                const retryOpts = {
                                                    ...buildObsAutoConfig(whipUrl, hostTokenRef.current),
                                                };
                                                // The retry belongs to the start operation that
                                                // created this session. Stop, a room that ended
                                                // or the page going away end it while the retry
                                                // runs, and its result then belongs to no session
                                                // (the queued configure stops OBS for it).
                                                // A page the browser brought back has a room
                                                // and no operation; the retry begins one, so
                                                // that its result belongs to this session.
                                                const retryOp = startGuardRef.current.activeOperation
                                                    ?? beginSessionOperation();
                                                runObsConfigure(retryOp, retryOpts).then(({ stale, result }) => {
                                                    if (stale || !startGuardRef.current.isCurrent(retryOp)) return;
                                                    setObsAutoStatus(result.success ? 'success' : 'error');
                                                    setObsAutoMessage(result.message);
                                                    // Whatever the result, as at start: a failed
                                                    // run can still leave OBS streaming, and a
                                                    // channel that failed or was never opened
                                                    // leaves nothing to stop it with.
                                                    establishObsControlChannel(retryOp);
                                                });
                                            }}
                                        >
                                            Retry Auto-Configure OBS
                                        </button>
                                        <button type="button" className="obs-manual-link" onClick={openObsManualSetup}>
                                            Set it up by hand
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    {isSharing && (
                        <div className="controls live-status">
                            <div className="live-status-text">
                                <span className="live-dot" aria-hidden="true" />
                                <span className="live-word">Live</span>
                                <span aria-hidden="true"> · </span>
                                <LiveTimer />
                                <span aria-hidden="true"> · </span>
                                <span className="viewer-count">
                                    {totalViewers} viewer{totalViewers !== 1 ? 's' : ''}
                                    {whepViewerCount > 0 && (
                                        <span className="room-meta">
                                            {viewerCount} WebRTC · {whepViewerCount} WHEP
                                        </span>
                                    )}
                                </span>
                            </div>
                            <div className="quality-control" ref={qualityControlRef}>
                                <button
                                    type="button"
                                    ref={qualityButtonRef}
                                    className="btn btn-secondary quality-button"
                                    aria-haspopup="true"
                                    aria-expanded={qualityMenuOpen}
                                    aria-controls="qualityMenu"
                                    aria-label={`Quality: ${QUALITY_PROFILES[qualityProfile]?.label || qualityProfile} \u00B7 ${frameRate} fps`}
                                    onClick={() => setQualityMenuOpen((open) => !open)}
                                >
                                    {QUALITY_PROFILES[qualityProfile]?.label || qualityProfile} {'\u00B7'} {frameRate} fps
                                    <svg className="quality-chevron" viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                        <path d="M3 4.5 6 7.5 9 4.5" />
                                    </svg>
                                </button>
                                <div id="qualityMenu" className="quality-menu" hidden={!qualityMenuOpen}>
                                    {/* Browser-capture resolution is applied live via
                                        applyQualityProfileToLiveStream, so keep it
                                        adjustable while streaming (mirrors the live fps
                                        toggle). OBS resolution is fixed at config time. */}
                                    {ingestMode !== 'obs' && (
                                        <div className="quality-menu-row">
                                            <span className="quality-menu-label" aria-hidden="true">Resolution</span>
                                            <div className="mode-toggle" role="group" aria-label="Resolution">
                                                {Object.entries(QUALITY_PROFILES).map(([key, profile]) => (
                                                    <button
                                                        key={key}
                                                        type="button"
                                                        className={qualityProfile === key ? 'active' : ''}
                                                        aria-pressed={qualityProfile === key}
                                                        onClick={() => setQualityProfile(key)}
                                                    >
                                                        {profile.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                    <div className="quality-menu-row">
                                        <span className="quality-menu-label" aria-hidden="true">Frame rate</span>
                                        <div className="mode-toggle" role="group" aria-label="Frame rate">
                                            {[60, 30].map((fps) => (
                                                <button
                                                    key={fps}
                                                    type="button"
                                                    className={frameRate === fps ? 'active' : ''}
                                                    aria-pressed={frameRate === fps}
                                                    onClick={() => setFrameRate(fps)}
                                                >
                                                    {fps} fps
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}

                    {isSharing && (
                        <div className="visually-hidden" role="status">
                            Streaming ({QUALITY_PROFILES[qualityProfile]?.label || qualityProfile} @ {frameRate}fps)
                            {relayViewerCount > 0 ? ` | Relay fallback viewers: ${relayViewerCount}` : ''}
                            {relayViewerCount > 0 && relayBitrateLimit !== null
                                ? ` | Relay lowered to ${(effectiveRelayBitsPerSecond / 1_000_000).toFixed(1)} Mbps (connection too slow for full quality)`
                                : ''}
                        </div>
                    )}

                </div>

                <div className="host-side-panel">
                    {showHostSignIn && (
                        <HostSignInPanel
                            signInAvailable={operatorAccess.signInAvailable}
                            onSignedIn={handleHostSignedIn}
                            focusPassword={operatorFocusTarget === 'password'}
                        />
                    )}
                    {status === 'idle' && !showHostSignIn && (
                        <div className={`settings-wrapper host-settings-panel${ingestMode === 'obs' ? ' settings-expanded' : ''}${obsApplySettings ? '' : ' pictures-off'}${remoteMediaControlEnabled ? ' with-media-control' : ''}`}>
                            <h2 className="visually-hidden">Settings</h2>
                            <div className="host-settings-body">
                                <div className="settings-group capture-settings">
                                    <div className={`setting-row setting-row-inline${picturesOff ? ' setting-row-off' : ''}`}>
                                        <span className="setting-row-label">Resolution</span>
                                        <div
                                            className="mode-toggle mode-toggle-small"
                                            role="group"
                                            aria-label="Resolution"
                                            aria-disabled={picturesOff || undefined}
                                        >
                                            {Object.entries(QUALITY_PROFILES).reverse().map(([key, profile]) => (
                                                <button
                                                    key={key}
                                                    type="button"
                                                    className={qualityProfile === key ? 'active' : ''}
                                                    aria-pressed={qualityProfile === key}
                                                    disabled={picturesOff}
                                                    onClick={() => setQualityProfile(key)}
                                                >
                                                    {profile.label}
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                    <div className={`setting-row setting-row-inline${picturesOff ? ' setting-row-off' : ''}`}>
                                        <span className="setting-row-label">Frame rate</span>
                                        <div
                                            className="mode-toggle mode-toggle-small"
                                            role="group"
                                            aria-label="Frame rate"
                                            aria-disabled={picturesOff || undefined}
                                        >
                                            {[30, 60].map((fps) => (
                                                <button
                                                    key={fps}
                                                    type="button"
                                                    className={frameRate === fps ? 'active' : ''}
                                                    aria-pressed={frameRate === fps}
                                                    disabled={picturesOff}
                                                    onClick={() => setFrameRate(fps)}
                                                >
                                                    {fps} fps
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                    {ingestMode === 'obs' && (
                                        <div className={`setting-row setting-row-inline${picturesOff ? ' setting-row-off' : ''}`}>
                                            <span className="setting-row-label">Picture preset</span>
                                            <div
                                                className="mode-toggle mode-toggle-small"
                                                role="group"
                                                aria-label="Picture preset"
                                                aria-disabled={picturesOff || undefined}
                                            >
                                                {Object.entries(OBS_TUNING_PROFILES).map(([key, tuning]) => (
                                                    <button
                                                        key={key}
                                                        type="button"
                                                        className={obsTuningProfile === key ? 'active' : ''}
                                                        aria-pressed={obsTuningProfile === key}
                                                        disabled={picturesOff}
                                                        onClick={() => setObsTuningProfile(key)}
                                                    >
                                                        {tuning.label}
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                    {picturesOff && (
                                        <span className="setting-note">OBS keeps its own picture settings.</span>
                                    )}
                                    <div
                                        className="obs-config-panel"
                                        hidden={ingestMode !== 'obs'}
                                        inert={ingestMode !== 'obs' || undefined}
                                    >
                                        <div className="setting-row setting-row-inline">
                                            <label htmlFor="obsPassword" className="setting-row-label">
                                                OBS password
                                            </label>
                                            <input
                                                id="obsPassword"
                                                type="password"
                                                value={obsPassword}
                                                onChange={(e) => setObsPassword(e.target.value)}
                                                placeholder="Leave blank if none"
                                                className="select-input"
                                            />
                                        </div>
                                    </div>
                                </div>
                                {ingestMode !== 'obs' && (
                                    <div className="settings-group">
                                        {roomRows}
                                    </div>
                                )}
                                {/* Browser mode shows every option, so it has no "More
                                    options". The OBS switches stay in the page there,
                                    unseen, as the rest of the OBS panel does. In OBS
                                    mode the panel shows four controls, as tall as the
                                    browser mode's three, and every switch is in here. */}
                                <details
                                    id="hostMoreOptions"
                                    className="host-more-options"
                                    hidden={ingestMode !== 'obs'}
                                    inert={ingestMode !== 'obs' || undefined}
                                    onToggle={handleDisclosureToggle}
                                >
                                    <summary>More options</summary>
                                    <div className="settings-group">
                                        <SettingSwitch
                                            id="obsApplySettings"
                                            label="Set OBS up for me"
                                            hint={`${selectedProfile.capture.width}x${selectedProfile.capture.height} @ ${frameRate}fps, low-latency tuning`}
                                            checked={obsApplySettings}
                                            disabled={obsAv1Mode}
                                            onChange={(e) => setObsApplySettings(e.target.checked)}
                                        />
                                        <SettingSwitch
                                            id="obsAutoStart"
                                            label="Start stream for me"
                                            hint="Begin streaming immediately after configuration"
                                            checked={obsAutoStart}
                                            onChange={(e) => setObsAutoStart(e.target.checked)}
                                        />
                                        <SettingSwitch
                                            id="obsTryAv1"
                                            label="AV1 with my own TURN server"
                                            hint={[
                                                'Open TURN setup in a modal and switch OBS rooms to AV1 WebRTC-only mode',
                                                resumePending ? resumeModeLockHint : '',
                                                (publicShareStatus === 'active' || publicShareStatus === 'manual') && !publicAv1Supported
                                                    ? 'Disabled for public sharing: configure a reachable public media address first.'
                                                    : '',
                                            ].filter(Boolean).join(' ')}
                                            checked={obsTryAv1}
                                            disabled={resumePending || ((publicShareStatus === 'active' || publicShareStatus === 'manual') && !publicAv1Supported)}
                                            onChange={(e) => handleObsTryAv1Change(e.target.checked)}
                                        />
                                    </div>
                                    {ingestMode === 'obs' && (
                                        <div className="settings-group more-options-room">
                                            {roomRows}
                                        </div>
                                    )}
                                </details>
                            </div>
                        </div>
                    )}

                    {operatorAccess.session && status === 'idle' && !showHostSignIn && (
                        <div className="host-session-row">
                            <span>Signed in with the host password.</span>
                            <button
                                type="button"
                                className="btn btn-outline btn-small"
                                onClick={handleHostSignOut}
                                disabled={hostSigningOut}
                            >
                                {hostSigningOut ? 'Signing out...' : 'Sign out'}
                            </button>
                        </div>
                    )}

                    {roomCode && (
                        <section className="invite-card">
                            {/* One card in both capture modes, as tall as the preview. In
                                OBS mode its last row is the manual OBS setup. */}
                            <RoomSharePanel
                                roomCode={roomCode}
                                localWatchLink={localWatchLink}
                                publicWatchLink={publicWatchLink}
                                showPublicLink={showPublicLink}
                                publicLinkHint={publicLinkHint}
                                whepPlaybackUrl={whepPlaybackUrl}
                            >
                                {ingestMode === 'obs' && (
                                    <details
                                        className="obs-manual-details"
                                        ref={obsManualDetailsRef}
                                        onToggle={handleDisclosureToggle}
                                    >
                                        <summary>Set it up by hand</summary>
                                        <div>
                                            <CopyField
                                                className="obs-manual-field"
                                                label="WHIP URL"
                                                value={buildWhipBroadcastUrl(roomCode)}
                                                copyButtonLabel="Copy WHIP URL"
                                            />
                                            <CopyField
                                                className="obs-manual-field"
                                                label="Bearer Token"
                                                value={hostToken}
                                                copyButtonLabel="Copy bearer token"
                                            />
                                            <div className="obs-manual-note">
                                                In OBS: Settings &rarr; Stream &rarr; Service: WHIP &rarr; Server: paste URL above &rarr; Bearer Token: paste token above
                                            </div>
                                            {(obsAv1Mode || obsVideoCodec === 'av1') && (
                                                <div className="obs-av1-note">
                                                    Keep AV1 selected in OBS output. This room disables relay fallback and expects viewers to connect over WebRTC.
                                                </div>
                                            )}
                                        </div>
                                    </details>
                                )}
                            </RoomSharePanel>
                        </section>
                    )}
                </div>
                {isSharing && (
                    <button
                        type="button"
                        className="btn btn-danger-quiet host-stop"
                        onClick={() => {
                            handleStopSharing();
                        }}
                    >
                        Stop Sharing
                    </button>
                )}
                <UserErrorAlert error={error} />
                {preflightWarnings.length > 0 && (
                    <div className="alert alert-warning" role="status">
                        <strong>Preflight notice</strong>
                        <ul>
                            {preflightWarnings.map((warning) => <li key={warning}>{warning}</li>)}
                        </ul>
                    </div>
                )}
                {bandwidthWarning && <div className="alert alert-warning" role="status">{bandwidthWarning}</div>}
                {isSharing && ingestMode === 'obs' && roomMetrics?.obsKeyframeIntervalMs > OBS_SLOW_KEYFRAME_MS && (
                    <div className="alert alert-warning obs-status-line is-warn" role="status">
                        OBS is sending a keyframe only every {(roomMetrics.obsKeyframeIntervalMs / 1000).toFixed(1)} s, so it is not using the settings Nextra chose: viewers wait that long for a picture. Restart OBS, then start sharing again.
                    </div>
                )}
                <HostDiagnostics
                    metrics={roomMetrics}
                    obsSummary={obsDiagnosticSummary}
                    relayViewers={isSharing ? relayViewerCount : 0}
                    relayBitrate={isSharing && relayViewerCount > 0 && relayBitrateLimit !== null
                        ? `Lowered to ${(effectiveRelayBitsPerSecond / 1_000_000).toFixed(1)} Mbps (connection too slow for full quality)`
                        : ''}
                    onDownload={handleDownloadDiagnostics}
                    downloading={diagnosticDownloading}
                    downloadStatus={diagnosticDownloadStatus}
                />
            </div>
            {showByokTurnModal && (
                <Modal titleId="byokTurnModalTitle" onClose={() => setShowByokTurnModal(false)}>
                        <div className="settings-modal-head">
                            <div>
                                <div className="settings-modal-eyebrow">AV1 WebRTC Mode</div>
                                <h3 id="byokTurnModalTitle">Bring Your Own TURN</h3>
                                <p>AV1 rooms disable relay fallback and require TURN so viewers stay on WebRTC.</p>
                            </div>
                            <button
                                type="button"
                                className="settings-modal-close"
                                onClick={() => setShowByokTurnModal(false)}
                            >
                                Close
                            </button>
                        </div>
                        {cloudflareTurnAutofillAvailable && (
                            <div className="modal-inline-row">
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={handleAutofillCloudflareTurn}
                                    disabled={cloudflareTurnAutofillLoading}
                                >
                                    {cloudflareTurnAutofillLoading ? 'Fetching Cloudflare TURN...' : 'Autofill From Cloudflare'}
                                </button>
                            </div>
                        )}
                        <div className="setting-row setting-row-toggle" title={byokTurnSessionHint}>
                            <input
                                type="checkbox"
                                id="saveByokTurnForSession"
                                checked={saveByokTurnForSession}
                                title={byokTurnSessionHint}
                                onChange={(e) => setSaveByokTurnForSession(e.target.checked)}
                            />
                            <label htmlFor="saveByokTurnForSession" title={byokTurnSessionHint}>
                                Save TURN credentials for this session
                            </label>
                        </div>
                        <div className="setting-row setting-row-inline">
                            <label htmlFor="byokTurnUrls" className="setting-row-label">
                                TURN URLs
                            </label>
                            <textarea
                                id="byokTurnUrls"
                                value={byokTurnUrls}
                                onChange={(e) => setByokTurnUrls(e.target.value)}
                                placeholder={'turn:turn.example.com:3478?transport=udp\nturns:turn.example.com:5349?transport=tcp'}
                                className="select-input input-textarea"
                            />
                        </div>
                        <div className="setting-row setting-row-inline">
                            <label htmlFor="byokTurnAuthType" className="setting-row-label">
                                Auth mode
                            </label>
                            <select
                                id="byokTurnAuthType"
                                value={byokTurnAuthType}
                                onChange={(e) => setByokTurnAuthType(e.target.value)}
                                className="select-input"
                            >
                                <option value="secret">Shared secret (recommended)</option>
                                <option value="static">Static username/password</option>
                            </select>
                        </div>
                        {byokTurnAuthType === 'secret' ? (
                            <div className="setting-row setting-row-inline">
                                <label htmlFor="byokTurnSecret" className="setting-row-label">
                                    TURN secret
                                </label>
                                <input
                                    id="byokTurnSecret"
                                    type="password"
                                    value={byokTurnSecret}
                                    onChange={(e) => setByokTurnSecret(e.target.value)}
                                    placeholder="coturn static-auth-secret"
                                    className="select-input"
                                />
                            </div>
                        ) : (
                            <>
                                <div className="setting-row setting-row-inline">
                                    <label htmlFor="byokTurnUsername" className="setting-row-label">
                                        Username
                                    </label>
                                    <input
                                        id="byokTurnUsername"
                                        type="text"
                                        value={byokTurnUsername}
                                        onChange={(e) => setByokTurnUsername(e.target.value)}
                                        placeholder="turn username"
                                        className="select-input"
                                    />
                                </div>
                                <div className="setting-row setting-row-inline">
                                    <label htmlFor="byokTurnCredential" className="setting-row-label">
                                        Credential
                                    </label>
                                    <input
                                        id="byokTurnCredential"
                                        type="password"
                                        value={byokTurnCredential}
                                        onChange={(e) => setByokTurnCredential(e.target.value)}
                                        placeholder="turn password"
                                        className="select-input"
                                    />
                                </div>
                            </>
                        )}
                        <div className="settings-modal-actions">
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                    setObsTryAv1(false);
                                    setShowByokTurnModal(false);
                                }}
                            >
                                Disable AV1 Mode
                            </button>
                            <button
                                type="button"
                                className="btn btn-primary"
                                onClick={() => setShowByokTurnModal(false)}
                                disabled={cloudflareTurnAutofillLoading}
                            >
                                Done
                            </button>
                        </div>
                </Modal>
            )}
            {showStopConfirm && (
                <Modal titleId="stopSharingConfirmTitle" onClose={() => setShowStopConfirm(false)}>
                    <div className="settings-modal-head">
                        <div>
                            <h3 id="stopSharingConfirmTitle">Stop sharing?</h3>
                            <p>
                                {totalViewers} viewer{totalViewers !== 1 ? 's are' : ' is'} currently watching.
                                Stopping ends the stream for everyone and retires this room code —
                                sharing again creates a new code you&apos;ll need to send out.
                            </p>
                        </div>
                    </div>
                    <div className="settings-modal-actions">
                        <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => setShowStopConfirm(false)}
                        >
                            Keep Sharing
                        </button>
                        <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => {
                                setShowStopConfirm(false);
                                handleStopSharing(true);
                            }}
                        >
                            Stop Sharing
                        </button>
                    </div>
                </Modal>
            )}
            {pendingNavRoute !== null && (
                <Modal titleId="leaveWhileSharingTitle" onClose={() => setPendingNavRoute(null)}>
                    <div className="settings-modal-head">
                        <div>
                            <h3 id="leaveWhileSharingTitle">Leave the host page?</h3>
                            <p>
                                {totalViewers} viewer{totalViewers !== 1 ? 's are' : ' is'} currently watching.
                                Leaving ends the stream for everyone and retires this room code —
                                sharing again creates a new code you&apos;ll need to send out.
                            </p>
                        </div>
                    </div>
                    <div className="settings-modal-actions">
                        <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => setPendingNavRoute(null)}
                        >
                            Stay Here
                        </button>
                        <button
                            type="button"
                            className="btn btn-danger"
                            onClick={() => {
                                const target = pendingNavRoute;
                                setPendingNavRoute(null);
                                // Release before navigating: isSharing has not
                                // changed yet, so the guard would block the retry.
                                releaseNavGuardRef.current?.();
                                window.location.hash = target;
                            }}
                        >
                            Leave and Stop
                        </button>
                    </div>
                </Modal>
            )}
        </div>
    );
}
