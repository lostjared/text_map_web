const byId = id => document.getElementById(id);
const bundleUrl = new URL(document.currentScript.src);
const bundleVersion = bundleUrl.searchParams.get('v');
const canvas = byId('canvas');
const controls = byId('controls');
const pause = byId('pause');
const fullscreen = byId('fullscreen');
const previewSize = byId('preview-size');
const sourceInput = byId('source');
const asIs = byId('as-is');
const shuffleMode = byId('mode');
const recordButton = byId('record');
const frameRate = byId('record-fps');
const videoBitrate = byId('record-bitrate');
const download = byId('download');
const mp4Type = typeof canvas.captureStream === 'function' && window.MediaRecorder &&
    ['video/mp4;codecs=avc1', 'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
let paused = false;
let ready = false;
let applying = false;
let preparingRecording = false;
let recording = null;
let downloadUrl = null;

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
    recordButton.disabled = recording ? recording.recorder.state === 'inactive' : !ready || applying || preparingRecording || !mp4Type;
    frameRate.disabled = !ready || applying || preparingRecording || Boolean(recording) || !mp4Type;
}

function showRecordStatus(message, error = false) {
    const status = byId('record-status');
    status.textContent = message;
    status.toggleAttribute('data-error', error);
}

function showEncoderTarget(requested, actual) {
    const formatMbps = value => (value / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 2 });
    const target = actual ? `Encoder target ${formatMbps(actual)} Mbps` : '';
    const requestedLabel = requested === actual ? '' : `Requested ${formatMbps(requested)} Mbps`;
    byId('record-target').textContent = [`${canvas.width} × ${canvas.height}`, requestedLabel, target]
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
            Number(useVideo), mode, ...options];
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

function stopRecording() {
    if (!recording || recording.recorder.state === 'inactive') return;
    recording.recorder.stop();
    showRecordStatus('Finalizing MP4…');
    updateControls();
}

async function startRecording() {
    if (!ready || applying || preparingRecording || recording || !mp4Type) return;
    if (!frameRate.reportValidity() || !videoBitrate.reportValidity()) return;
    const fps = frameRate.valueAsNumber;
    const videoBitsPerSecond = videoBitrate.valueAsNumber * 1_000_000;
    const wasPaused = paused;
    preparingRecording = true;
    showRecordStatus('Starting MP4…');
    byId('record-target').textContent = '';
    updateControls();
    let stream;
    try {
        setPaused(true);
        Module.ccall('clear_and_restart_preview');
        await rewindVideo(Module.activeVideo?.video);
        if (!ready) return;
        stream = canvas.captureStream(fps);
        const recorder = new MediaRecorder(stream, { mimeType: mp4Type, videoBitsPerSecond });
        const session = { recorder, chunks: [], failed: false, leadIn: true, leadInTimer: null };
        recorder.addEventListener('start', () => {
            showEncoderTarget(videoBitsPerSecond, recorder.videoBitsPerSecond);
            // Give the recorder time to capture the cleared canvas before scrolling.
            session.leadInTimer = setTimeout(() => {
                if (recording !== session || recorder.state !== 'recording') return;
                session.leadIn = false;
                setPaused(false);
                showRecordStatus('Recording…');
                updateControls();
            }, Math.max(100, 1000 / fps));
        }, { once: true });
        recorder.addEventListener('dataavailable', event => {
            if (event.data.size > 0) session.chunks.push(event.data);
        });
        recorder.addEventListener('error', event => {
            session.failed = true;
            showRecordStatus(event.error?.message || 'The browser could not encode this MP4.', true);
        });
        recorder.addEventListener('stop', () => {
            clearTimeout(session.leadInTimer);
            for (const track of stream.getTracks()) track.stop();
            Module.ccall('record_preview', null, ['number'], [0]);
            recording = null;
            recordButton.textContent = 'Start recording';
            if (ready && session.leadIn) setPaused(wasPaused);
            if (!session.failed) {
                const mime = recorder.mimeType.split(';', 1)[0];
                const clip = new Blob(session.chunks, { type: mime });
                if (mime !== 'video/mp4' || !clip.size) {
                    showRecordStatus('No MP4 frames were recorded. Try recording for longer.', true);
                } else {
                    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
                    downloadUrl = URL.createObjectURL(clip);
                    download.href = downloadUrl;
                    download.hidden = false;
                    showRecordStatus('Recording ready to download.');
                }
            }
            updateControls();
        }, { once: true });
        recorder.start();
        recording = session;
        Module.ccall('record_preview', null, ['number'], [1]);
        recordButton.textContent = 'Stop recording';
    } catch (error) {
        if (stream) for (const track of stream.getTracks()) track.stop();
        if (ready) setPaused(wasPaused);
        showRecordStatus(`Could not start MP4 recording. ${error.message}`, true);
    } finally {
        preparingRecording = false;
        updateControls();
    }
}

recordButton.addEventListener('click', () => {
    if (recording) stopRecording();
    else startRecording();
});
if (!mp4Type) showRecordStatus('This browser cannot record MP4 from the canvas.', true);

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
        const url = new URL(path, bundleUrl);
        if (bundleVersion) url.searchParams.set('v', bundleVersion);
        return url.href;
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
