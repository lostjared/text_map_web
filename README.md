# Text Map

Text Map reveals a still image or a looping video through scrolling letters on a black canvas. The renderer uses C++ and libmx2 compiled to WebAssembly with Emscripten, SDL_ttf for glyph rendering, and WebGL 2 for compositing. Selected files are processed locally in the browser.

## Run the prebuilt app

Start a local HTTP server from this directory using Python 3.

```sh
python -m http.server --bind 127.0.0.1 8000
```

Use `python3` if that is your Python 3 command. Open `http://127.0.0.1:8000/` in a browser with WebAssembly and WebGL 2 support. Keep the page and its bundle files together so the browser can load them over HTTP.

## Customize the preview

1. Open the app to see sample text, the bundled still image, and the default font.
2. Choose a UTF-8 text file, a still image or looping video, and an optional TrueType (`.ttf`) or OpenType (`.otf`) font. Video playback is muted and uses the codecs supported by your browser.
3. Select **Keep text as-is** to preserve the text's order, case, and line breaks, or choose an uppercase-first or lowercase-first shuffle mode.
4. Set the font size, delay, and canvas dimensions. Check **Reverse** to start at the bottom and scroll upward as new lines appear. Select **Apply & restart** to apply the settings. The default canvas is 960 × 720 pixels and the default delay is 50,000 microseconds between groups of characters. Set the delay to `0` for the fastest scroll.

Use **Pause** to freeze both the scroll and the video. **Preview size** and **Fullscreen** control how the canvas is displayed. The canvas dimensions determine the recording resolution.

## Record an MP4

Set the frame rate and video bitrate, then select **Start recording**. The HTML defaults are 30 FPS and 24 Mbps. Recording starts with a blank canvas and restarts the scroll and any background video from the beginning. The elapsed timer freezes when you select **Stop recording**. Select **Download MP4** to save `text-map.mp4`.

The recording is silent. On HTTPS or localhost, browsers with compatible H.264 WebCodecs encoding use constant-bitrate mode. Other compatible browsers use MP4 MediaRecorder. The panel shows the encoder target and, when available, the measured average of the finished file. The file average can vary with the encoder and content.

## Build from source

Use the `libmx/gl_scroll` directory in the full libmx2 checkout. It supplies `shell.html`, `version_web.py`, and the `data/` files required by `Makefile.em`. The prebuilt bundle in this directory already contains the runtime assets.

Install GNU Make, Python 3, and the GLM headers. In a POSIX shell, activate your Emscripten SDK and run the following from `libmx/gl_scroll`. Skip the libmx2 install command if its WebAssembly library is already installed.

```sh
source ~/emsdk/emsdk_env.sh
make -C ../libmx -f Makefile.em install
make -f Makefile.em
python3 -m http.server --bind 127.0.0.1 --directory build 8000
```

Adjust the SDK path to match your installation. The app build uses `~/emscripten-libs/mx2` for libmx2 and `/usr/include/glm` for GLM by default. Override `MX_PREFIX`, `GLM_INCLUDE`, or `BUILD_DIR` on the app's `make` command line if your paths differ.

## Deploy

Serve `index.html`, `TextMap.js`, `TextMap.wasm`, `TextMap.data`, `text-map-ui.js`, `mediabunny.mjs`, and `mediabunny-LICENSE.txt` from the same directory on a static host. Use the prebuilt files here or take all files from the same source build. Configure the host to serve `.wasm` as `application/wasm` and `.mjs` as JavaScript.

The build appends `?=<timestamp>` to asset URLs and creates a `TextMap-<version>.html` entry point. Publish it alongside the bundle and share its URL when you need a new entry URL for a host that caches the main page.

MP4 muxing and bitrate measurement use [Mediabunny 1.26.0](https://www.npmjs.com/package/mediabunny/v/1.26.0), whose source is available in the published package under MPL 2.0.
