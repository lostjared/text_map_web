CXX = em++
PYTHON ?= python3
LIBS_PATH ?= ./emscripten-libs
MX_PREFIX ?= $(LIBS_PATH)/mx2
GLM_INCLUDE ?= /usr/include/glm
BUILD_DIR ?= build
OUTPUT = $(BUILD_DIR)/TextMap.html
LIBMX = $(MX_PREFIX)/lib/libmx.a
ASSETS = data/font.ttf data/intro.png data/text_map.vert data/text_map.frag
PORTS = -sUSE_SDL=2 -sUSE_SDL_TTF=2 -sUSE_SDL_MIXER=2 -sUSE_LIBPNG=1 -sUSE_LIBJPEG=1 -sUSE_ZLIB=1
CXXFLAGS = -std=c++20 -O2 -DFOR_WASM -fexceptions -I$(MX_PREFIX)/include -I$(GLM_INCLUDE)
WEB_FLAGS = -sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sALLOW_MEMORY_GROWTH -sENVIRONMENT=web \
            -sEXPORTED_RUNTIME_METHODS=FS,ccall

.PHONY: all clean
all: $(BUILD_DIR)/index.html $(BUILD_DIR)/mediabunny-LICENSE.txt

$(BUILD_DIR)/index.html: $(OUTPUT)
	cp $< $@

$(BUILD_DIR)/mediabunny.mjs $(BUILD_DIR)/mediabunny-LICENSE.txt: $(BUILD_DIR)/%: %
	mkdir -p $(BUILD_DIR)
	cp $< $@

$(BUILD_DIR)/text-map-ui.js: text-map-ui.js
	mkdir -p $(BUILD_DIR)
	cp $< $@

$(OUTPUT): scroll.cpp shell.html Makefile.em version_web.py $(BUILD_DIR)/text-map-ui.js $(BUILD_DIR)/mediabunny.mjs $(LIBMX) $(ASSETS)
	mkdir -p $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) $(PORTS) scroll.cpp $(LIBMX) $(WEB_FLAGS) --shell-file shell.html \
		$(foreach asset,$(ASSETS),--preload-file $(asset)@/$(asset)) -o $@
	$(PYTHON) version_web.py $@

clean:
	rm -f $(OUTPUT) $(BUILD_DIR)/index.html $(wildcard $(BUILD_DIR)/TextMap-????????????????.html) \
		$(BUILD_DIR)/TextMap.js $(BUILD_DIR)/TextMap.wasm $(BUILD_DIR)/TextMap.data $(BUILD_DIR)/text-map-ui.js \
		$(BUILD_DIR)/mediabunny.mjs $(BUILD_DIR)/mediabunny-LICENSE.txt
