const byId = id => document.getElementById(id);
const bundleUrl = new URL(document.currentScript.src);
const canvas = byId('canvas');
const controls = byId('controls');
const pause = byId('pause');
const fullscreen = byId('fullscreen');
const previewSize = byId('preview-size');
const sourceInput = byId('source');
const asIs = byId('as-is');
const reverse = byId('reverse');
const shuffleMode = byId('mode');
const recordButton = byId('record');
const frameRate = byId('record-fps');
const videoBitrate = byId('record-bitrate');
const download = byId('download');
const recordTime = byId('record-time');
const canCapture = typeof canvas.captureStream === 'function';
const mp4Type = canCapture && window.MediaRecorder &&
    ['video/mp4;codecs=avc1', 'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
const canUseWebCodecs = canCapture && typeof window.VideoEncoder === 'function' &&
    typeof window.MediaStreamTrackProcessor === 'function';
const canRecord = mp4Type || canUseWebCodecs;
let paused = false;
let ready = false;
let applying = false;
let preparingRecording = false;
let recording = null;
let downloadUrl = null;
let mediaLibrary;

function bundleFile(path) {
    const url = new URL(path, bundleUrl);
    url.search = bundleUrl.search;
    return url.href;
}

function loadMediaLibrary() {
    return mediaLibrary ??= import(bundleFile('mediabunny.mjs'));
}

function showStatus(message, error = false) {
    byId('status').textContent = message;
    byId('status').toggleAttribute('data-error', error);
}

function setPaused(value) {
    Module.ccall('pause_preview', null, ['number'], [Number(value)]);
    paused = value;
    pause.textContent = value ? 'Resume' : 'Pause';
    if (Module.activeVideo) {
        if (paused) {
            Module.activeVideo.video.pause();
        } else {
            playVideo(Module.activeVideo);
        }
    }
}

function updatePreviewSize() {
    const width = previewSize.value === 'actual' ? `${canvas.width}px` : previewSize.value;
    canvas.style.setProperty('--preview-width', width);
}

function updateControls() {
    controls.disabled = !ready || applying;
    shuffleMode.disabled = asIs.checked;
    byId('apply').disabled = preparingRecording || Boolean(recording);
    pause.disabled = preparingRecording || Boolean(recording?.leadIn);
    recordButton.disabled = recording ? recording.stopping || preparingRecording : !ready || applying || preparingRecording || !canRecord;
    frameRate.disabled = !ready || applying || preparingRecording || Boolean(recording) || !canRecord;
}

function showRecordStatus(message, error = false) {
    const status = byId('record-status');
    status.textContent = message;
    status.toggleAttribute('data-error', error);
}

function showEncoderTarget(session, average) {
    const formatMbps = value => (value / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 2 });
    const { width, height, bitrate, encoderTarget, bitrateMode } = session;
    const target = encoderTarget ? `${bitrateMode} target ${formatMbps(encoderTarget)} Mbps` : '';
    const requested = bitrate === encoderTarget ? '' : `Requested ${formatMbps(bitrate)} Mbps`;
    const measured = average > 0 ? `File average ${formatMbps(average)} Mbps` : '';
    byId('record-target').textContent = [`${width} × ${height}`, requested, target, measured]
        .filter(Boolean).join(' · ');
}

async function readTextCodePoints(file) {
    const text = (await file.text()).replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n').replace(/\0/g, '\ufffd');
    const bytes = new Uint8Array(text.length * 4);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (const character of text) {
        view.setUint32(offset, character.codePointAt(0), true);
        offset += 4;
    }
    return bytes.subarray(0, offset);
}

async function decodeImage(file) {
    let bitmap;
    try {
        bitmap = await createImageBitmap(file);
    } catch {
        throw new Error('Could not decode the selected image. Choose a PNG, JPEG, WebP or another supported image.');
    }
    try {
        const scale = Math.min(1, 4096 / Math.max(bitmap.width, bitmap.height));
        const image = document.createElement('canvas');
        image.width = Math.max(1, Math.round(bitmap.width * scale));
        image.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = image.getContext('2d', { willReadFrequently: true });
        context.drawImage(bitmap, 0, 0, image.width, image.height);
        const { data } = context.getImageData(0, 0, image.width, image.height);
        return { width: image.width, height: image.height, bytes: new Uint8Array(data.buffer) };
    } finally {
        bitmap.close();
    }
}

async function loadVideo(file) {
    const video = document.createElement('video');
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    const source = { video, url: URL.createObjectURL(file), width: 0, height: 0, lastTime: -1 };
    try {
        await new Promise((resolve, reject) => {
            video.addEventListener('loadeddata', resolve, { once: true });
            video.addEventListener('error', () => reject(new Error('Could not decode the selected video. Choose a video format supported by this browser.')), { once: true });
            video.src = source.url;
        });
        return source;
    } catch (error) {
        releaseVideo(source);
        throw error;
    }
}

function releaseVideo(source) {
    if (!source) return;
    source.video.pause();
    source.video.removeAttribute('src');
    source.video.load();
    URL.revokeObjectURL(source.url);
}

function playVideo(source) {
    source.video.play().catch(() => {
        if (paused || Module.activeVideo !== source) return;
        setPaused(true);
        showStatus('Video playback could not start. Choose Resume to try again.', true);
    });
}

async function rewindVideo(video) {
    if (!video || (!video.seeking && video.currentTime === 0)) return;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    try {
        await new Promise((resolve, reject) => {
            const fail = () => reject(new Error('Could not rewind the selected video.'));
            video.addEventListener('seeked', resolve, options);
            video.addEventListener('error', fail, options);
            video.addEventListener('emptied', fail, options);
            video.currentTime = 0;
        });
    } finally {
        listeners.abort();
    }
}

byId('image').addEventListener('change', () => { sourceInput.value = 'image'; });
byId('video').addEventListener('change', () => {
    if (byId('video').files.length) sourceInput.value = 'video';
});
previewSize.addEventListener('change', updatePreviewSize);
asIs.addEventListener('change', updateControls);

byId('settings').addEventListener('submit', async event => {
    event.preventDefault();
    if (!ready || applying || preparingRecording || recording) return;
    const text = byId('text').files[0];
    const useVideo = sourceInput.value === 'video';
    const video = useVideo ? byId('video').files[0] : null;
    const image = useVideo ? null : byId('image').files[0];
    const font = byId('font').files[0];
    const mode = asIs.checked ? 2 : Number(shuffleMode.value);
    const reverseScroll = Boolean(reverse?.checked);
    const options = ['font-size', 'delay', 'width', 'height'].map(id => Number(byId(id).value));
    applying = true;
    updateControls();
    showStatus('Applying settings…');
    const staged = [];
    function stage(path, bytes) {
        Module.FS.writeFile(path, bytes);
        staged.push(path);
    }
    try {
        if (useVideo && !video) throw new Error('Choose a video file to use a looping background.');
        if (text) stage('/upload-text', await readTextCodePoints(text));
        if (font) stage('/upload-font', new Uint8Array(await font.arrayBuffer()));
        const background = image ? await decodeImage(image) : { width: 0, height: 0 };
        if (image) stage('/upload-image', background.bytes);
        if (video) Module.pendingVideo = await loadVideo(video);
        if (!ready) return;
        const args = [Number(Boolean(text)), Number(Boolean(font)), background.width, background.height,
            Number(useVideo), mode, ...options, Number(reverseScroll)];
        const error = Module.ccall('apply_settings', 'string', args.map(() => 'number'), args);
        if (error) throw new Error(error);
        const previous = Module.activeVideo;
        Module.activeVideo = Module.pendingVideo;
        Module.pendingVideo = null;
        releaseVideo(previous);
        paused = false;
        pause.textContent = 'Pause';
        updatePreviewSize();
        showStatus(`${text?.name ?? 'Sample text'} · ${video?.name ?? image?.name ?? 'Default image'}`);
        if (Module.activeVideo) {
            const source = Module.activeVideo;
            source.video.addEventListener('error', () => {
                if (Module.activeVideo === source) Module.videoPlaybackError('The selected video could not continue playing.');
            });
            playVideo(source);
        }
    } catch (error) {
        if (ready) showStatus(error.message, true);
    } finally {
        releaseVideo(Module.pendingVideo);
        Module.pendingVideo = null;
        for (const path of staged) Module.FS.unlink(path);
        applying = false;
        updateControls();
    }
});

function updateRecordingTime(session) {
    if (!recordTime) return;
    const seconds = Math.floor((performance.now() - session.startedAt) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const time = [hours, minutes, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
    recordTime.textContent = time;
}

async function startWebCodecs(session) {
    if (!canUseWebCodecs) return;
    const media = await loadMediaLibrary();
    const { width, height, bitrate } = session;
    const encoding = { bitrate, bitrateMode: 'constant', latencyMode: 'realtime', contentHint: 'detail' };
    if (!await media.canEncodeVideo('avc', { width, height, ...encoding })) return;

    const target = new media.BufferTarget();
    const output = new media.Output({ format: new media.Mp4OutputFormat(), target });
    let hasFrames = false;
    const source = new media.MediaStreamVideoTrackSource(session.stream.getVideoTracks()[0], {
        codec: 'avc', ...encoding,
        onEncodedPacket() { hasFrames = true; },
    });
    // Capture already limits the frame rate. Keep the stream's timestamps so nearby frames stay distinct.
    output.addVideoTrack(source);
    source.errorPromise.catch(error => {
        if (recording === session) stopRecording(error);
        else session.error = error;
    });
    await output.start();
    session.bitrateMode = 'Constant bitrate';
    session.encoderTarget = bitrate;
    session.finish = async failed => {
        if (failed) {
            await output.cancel();
            return;
        }
        await output.finalize();
        if (hasFrames) return new Blob([target.buffer], { type: 'video/mp4' });
    };
}

function startMediaRecorder(session) {
    const recorder = new MediaRecorder(session.stream, { mimeType: mp4Type, videoBitsPerSecond: session.bitrate });
    const chunks = [];
    recorder.addEventListener('dataavailable', event => {
        if (event.data.size > 0) chunks.push(event.data);
    });
    recorder.addEventListener('error', event => {
        session.error = event.error || new Error('The browser could not encode this MP4.');
    });
    const finished = new Promise(resolve => {
        recorder.addEventListener('stop', () => {
            const mime = recorder.mimeType.split(';', 1)[0];
            resolve(new Blob(chunks, { type: mime }));
            if (recording === session) stopRecording();
        }, { once: true });
    });
    session.finish = () => {
        if (recorder.state !== 'inactive') recorder.stop();
        return finished;
    };
    recorder.start();
    session.bitrateMode = 'MediaRecorder';
    session.encoderTarget = recorder.videoBitsPerSecond;
}

async function measureFileBitrate(clip) {
    let input;
    try {
        const { Input, BlobSource, MP4 } = await loadMediaLibrary();
        input = new Input({ source: new BlobSource(clip), formats: [MP4] });
        const duration = await input.computeDuration();
        if (Number.isFinite(duration) && duration > 0) return clip.size * 8 / duration;
    } catch {
        // Keep a valid download available if the browser's MP4 cannot be measured.
    } finally {
        input?.dispose();
    }
}

async function stopRecording(error) {
    const session = recording;
    if (!session || session.stopping) return;
    session.stopping = true;
    clearTimeout(session.leadInTimer);
    clearInterval(session.clock);
    updateRecordingTime(session);
    Module.ccall('record_preview', null, ['number'], [0]);
    showRecordStatus('Finalizing MP4…');
    updateControls();
    try {
        const clip = await session.finish(Boolean(error));
        if (error || session.error) throw error || session.error;
        if (clip?.type !== 'video/mp4' || !clip.size) {
            throw new Error('No MP4 frames were recorded. Try recording for longer.');
        }
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = URL.createObjectURL(clip);
        download.href = downloadUrl;
        download.hidden = false;
        showEncoderTarget(session, await measureFileBitrate(clip));
        showRecordStatus('Recording ready to download.');
    } catch (error) {
        showRecordStatus(error.message, true);
    } finally {
        for (const track of session.stream.getTracks()) track.stop();
        recording = null;
        recordButton.textContent = 'Start recording';
        if (ready && session.leadIn) setPaused(session.wasPaused);
        updateControls();
    }
}

async function startRecording() {
    if (!ready || applying || preparingRecording || recording || !canRecord) return;
    if (!frameRate.reportValidity() || !videoBitrate.reportValidity()) return;
    const fps = frameRate.valueAsNumber;
    const session = {
        bitrate: videoBitrate.valueAsNumber * 1_000_000, wasPaused: paused,
        width: canvas.width, height: canvas.height, leadIn: true,
    };
    preparingRecording = true;
    showRecordStatus('Starting MP4…');
    byId('record-target').textContent = '';
    if (recordTime) recordTime.hidden = true;
    updateControls();
    try {
        setPaused(true);
        Module.ccall('clear_and_restart_preview');
        await rewindVideo(Module.activeVideo?.video);
        if (!ready) return;
        session.stream = canvas.captureStream(fps);
        session.stream.getVideoTracks()[0].contentHint = 'detail';
        try {
            await startWebCodecs(session);
        } catch (error) {
            if (!mp4Type) throw error;
            console.warn('Could not start constant-bitrate MP4 encoding.', error);
        }
        if (!ready) return;
        if (!session.finish) {
            if (!mp4Type) throw new Error('This browser does not support MP4 encoding at these settings.');
            startMediaRecorder(session);
        }
        if (session.error) throw session.error;
        Module.ccall('record_preview', null, ['number'], [1]);
        recording = session;
        session.startedAt = performance.now();
        if (recordTime) {
            updateRecordingTime(session);
            recordTime.hidden = false;
            session.clock = setInterval(() => updateRecordingTime(session), 200);
        }
        showEncoderTarget(session);
        recordButton.textContent = 'Stop recording';
        // Give the recorder time to capture the cleared canvas before scrolling.
        session.leadInTimer = setTimeout(() => {
            session.leadIn = false;
            setPaused(false);
            showRecordStatus('Recording…');
            updateControls();
        }, Math.max(100, 1000 / fps));
    } catch (error) {
        if (ready) setPaused(session.wasPaused);
        showRecordStatus(`Could not start MP4 recording. ${error.message}`, true);
    } finally {
        if (recording !== session && session.stream) {
            try {
                await session.finish?.(true);
            } catch (error) {
                console.warn('Could not cancel MP4 recording.', error);
            }
            for (const track of session.stream.getTracks()) track.stop();
        }
        preparingRecording = false;
        updateControls();
    }
}

recordButton.addEventListener('click', () => {
    if (recording) stopRecording();
    else startRecording();
});
if (!canRecord) showRecordStatus('This browser cannot record MP4 from the canvas.', true);

pause.addEventListener('click', () => setPaused(!paused));
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener('click', async () => {
    try {
        await canvas.requestFullscreen();
    } catch {
        showStatus('Fullscreen is unavailable.', true);
    }
});
canvas.addEventListener('webglcontextlost', () => {
    ready = false;
    stopRecording();
    releaseVideo(Module.activeVideo);
    Module.activeVideo = null;
    updateControls();
    showStatus('WebGL context lost. Reload the page to restart the preview.', true);
});

var Module = {
    canvas,
    locateFile(path) {
        return bundleFile(path);
    },
    textMapReady() {
        ready = true;
        updateControls();
        showStatus('Sample text · Default image');
    },
    textMapError(message) {
        showStatus(message, true);
    },
    videoPlaybackError(message) {
        setPaused(true);
        showStatus(message, true);
    },
    onAbort() {
        ready = false;
        updateControls();
        showStatus('Could not start Text Map. Check that the build files are served over HTTP and WebGL 2 is available.', true);
    }
};
