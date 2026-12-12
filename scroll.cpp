#include "gl.hpp"
#include "loadpng.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <deque>
#include <fstream>
#include <numeric>
#include <random>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace {
    constexpr std::u32string_view twist_glyphs = U"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    constexpr std::u32string_view sample = U"Text Map reveals a picture through scrolling letters.\n"
        U"Choose a text file and an image to make it your own.\n";
    constexpr int margin = 15;
    constexpr int tab_width = 4;
    constexpr std::size_t chunk_size = 16;
    constexpr std::size_t max_timed_chunks = 4096;
    using Clock = std::chrono::steady_clock;
    using Microseconds = std::chrono::microseconds;
    using Surface = std::unique_ptr<SDL_Surface, decltype(&SDL_FreeSurface)>;

    // Upload directly from the browser decoder to the texture bound by C++.
    EM_JS(int, upload_video_frame, (int pending), {
        const source = pending ? Module.pendingVideo : Module.activeVideo;
        if (!source || source.video.readyState < 2) return 0;
        const video = source.video;
        if (!pending && video.currentTime === source.lastTime) return 0;
        const width = video.videoWidth;
        const height = video.videoHeight;
        try {
            if (width !== source.width || height !== source.height) {
                const limit = GLctx.getParameter(GLctx.MAX_TEXTURE_SIZE);
                if (width > limit || height > limit) return -1;
                GLctx.texImage2D(GLctx.TEXTURE_2D, 0, GLctx.RGBA, GLctx.RGBA, GLctx.UNSIGNED_BYTE, video);
            } else {
                GLctx.texSubImage2D(GLctx.TEXTURE_2D, 0, 0, 0, GLctx.RGBA, GLctx.UNSIGNED_BYTE, video);
            }
        } catch {
            return -1;
        }
        if (GLctx.getError() !== GLctx.NO_ERROR) return -1;
        source.width = width;
        source.height = height;
        source.lastTime = video.currentTime;
        return 1;
    });

    template <typename T>
    std::vector<T> read_upload(const char *path) {
        std::ifstream file(path, std::ios::binary | std::ios::ate);
        const auto size = static_cast<std::streamoff>(file.tellg());
        if (size < 0 || size % sizeof(T) != 0) {
            throw std::runtime_error("Could not read the selected file.");
        }
        std::vector<T> data(static_cast<std::size_t>(size) / sizeof(T));
        file.seekg(0);
        if (!file.read(reinterpret_cast<char *>(data.data()), size)) {
            throw std::runtime_error("Could not read the selected file.");
        }
        return data;
    }

    bool is_letter(char32_t c) {
        return (c >= U'A' && c <= U'Z') || (c >= U'a' && c <= U'z');
    }

    std::vector<std::string> read_words(std::u32string_view text) {
        std::vector<std::string> words;
        std::string word;
        for (char32_t c : text) {
            if (is_letter(c) || (c >= U'0' && c <= U'9')) {
                word += static_cast<char>(c);
            } else if (!word.empty()) {
                words.push_back(std::exchange(word, {}));
            }
        }
        if (!word.empty()) {
            words.push_back(std::move(word));
        }
        return words;
    }

    class Texture {
      public:
        Texture() = default;
        Texture(const Texture &) = delete;
        Texture &operator=(const Texture &) = delete;
        Texture(Texture &&other) noexcept : id(std::exchange(other.id, 0)) {}
        Texture &operator=(Texture &&other) noexcept {
            std::swap(id, other.id);
            return *this;
        }
        ~Texture() { glDeleteTextures(1, &id); }

        void allocate(GLint filter) {
            glGenTextures(1, &id);
            bind(GL_TEXTURE0);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, filter);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, filter);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
            glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        }

        void upload(int width, int height, GLenum format, const void *pixels) {
            allocate(format == GL_RED ? GL_NEAREST : GL_LINEAR);
            glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
            glTexImage2D(GL_TEXTURE_2D, 0, format == GL_RED ? GL_R8 : GL_RGBA8,
                         width, height, 0, format, GL_UNSIGNED_BYTE, pixels);
            glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
            if (glGetError() != GL_NO_ERROR) {
                throw std::runtime_error("Could not upload the image or glyph atlas to WebGL.");
            }
        }

        void bind(GLenum unit) const {
            glActiveTexture(unit);
            glBindTexture(GL_TEXTURE_2D, id);
        }

      private:
        GLuint id = 0;
    };

    struct Atlas {
        Texture texture;
        std::unordered_map<char32_t, int> indices;
        int cell_width = 1;
        int cell_height = 1;
        int columns = 1;
        int rows = 1;
    };

    Atlas make_atlas(const char *font_path, int font_size, std::u32string_view characters) {
        mx::Font font(font_path, font_size);
        TTF_Font *handle = font.unwrap();
        Atlas atlas;
        atlas.cell_height = std::max(1, TTF_FontLineSkip(handle));
        std::vector<Surface> glyphs;
        for (char32_t c : characters) {
            if (c == U' ' || c == U'\t' || c == U'\n' ||
                !atlas.indices.try_emplace(c, static_cast<int>(glyphs.size())).second) {
                continue;
            }
            Surface glyph(TTF_RenderGlyph32_Blended(handle, c, {255, 255, 255, 255}), SDL_FreeSurface);
            if (!glyph) {
                throw std::runtime_error(std::string("Could not render a glyph: ") + TTF_GetError());
            }
            atlas.cell_width = std::max(atlas.cell_width, glyph->w);
            atlas.cell_height = std::max(atlas.cell_height, glyph->h);
            glyphs.push_back(std::move(glyph));
        }

        GLint limit = 0;
        glGetIntegerv(GL_MAX_TEXTURE_SIZE, &limit);
        const int max_columns = limit / atlas.cell_width;
        const int max_rows = limit / atlas.cell_height;
        const int count = std::max(1, static_cast<int>(glyphs.size()));
        if (max_columns == 0 || max_rows == 0 || (count - 1) / max_rows >= max_columns) {
            throw std::runtime_error("The glyph atlas is too large. Try a smaller font size.");
        }
        atlas.columns = std::clamp(16, 1 + (count - 1) / max_rows, std::min(count, max_columns));
        atlas.rows = 1 + (count - 1) / atlas.columns;
        const int width = atlas.columns * atlas.cell_width;
        const int height = atlas.rows * atlas.cell_height;
        std::vector<std::uint8_t> coverage(static_cast<std::size_t>(width) * height);
        for (int i = 0; i < static_cast<int>(glyphs.size()); ++i) {
            Surface rgba(SDL_ConvertSurfaceFormat(glyphs[i].get(), SDL_PIXELFORMAT_RGBA32, 0), SDL_FreeSurface);
            if (!rgba) {
                throw std::runtime_error("Could not convert a glyph to RGBA.");
            }
            const auto *source = static_cast<const std::uint8_t *>(rgba->pixels);
            const int left = i % atlas.columns * atlas.cell_width;
            const int top = i / atlas.columns * atlas.cell_height;
            for (int y = 0; y < rgba->h; ++y) {
                auto *destination = coverage.data() + static_cast<std::size_t>(top + y) * width + left;
                for (int x = 0; x < rgba->w; ++x) {
                    destination[x] = source[y * rgba->pitch + x * 4 + 3];
                }
            }
        }
        atlas.texture.upload(width, height, GL_RED, coverage.data());
        return atlas;
    }

    struct Vertex {
        float x, y, u, v;
    };

    class TextMap : public gl::GLWindow {
      public:
        TextMap() : gl::GLWindow("Text Map", 960, 720, false) {
            if (!shader.loadProgram("/data/text_map.vert", "/data/text_map.frag")) {
                throw std::runtime_error("Could not load the text-map shaders.");
            }
            shader.useProgram();
            shader.setUniform("image", 0);
            shader.setUniform("mask", 1);
            viewport_uniform = glGetUniformLocation(shader.id(), "viewport");
            glGenVertexArrays(1, &vao);
            glGenBuffers(1, &vbo);
            glBindVertexArray(vao);
            glBindBuffer(GL_ARRAY_BUFFER, vbo);
            glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, sizeof(Vertex), nullptr);
            glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, sizeof(Vertex), reinterpret_cast<void *>(offsetof(Vertex, u)));
            glEnableVertexAttribArray(0);
            glEnableVertexAttribArray(1);
            glBindVertexArray(0);

            Surface image(png::LoadPNG("/data/intro.png"), SDL_FreeSurface);
            if (!image) {
                throw std::runtime_error("Could not load the default image.");
            }
            default_image.upload(image->w, image->h, GL_RGBA, image->pixels);
            configure(false, false, 0, 0, false, 0, 24, 50000, 960, 720, false);
        }

        ~TextMap() override {
            glDeleteBuffers(1, &vbo);
            glDeleteVertexArrays(1, &vao);
        }

        void configure(bool custom_text, bool custom_font, int image_width, int image_height, bool video,
                       int mode, int font_size, int delay_us, int width, int height, bool reverse) {
            std::u32string input(sample);
            if (custom_text) {
                const auto text = read_upload<char32_t>("/upload-text");
                input.assign(text.begin(), text.end());
            }
            if (input.empty()) {
                throw std::runtime_error("The selected text file is empty.");
            }
            const bool literal = mode == 2;
            auto new_words = literal ? std::vector<std::string>{} : read_words(input);
            if (!literal && new_words.empty()) {
                throw std::runtime_error("This file has no ASCII letters or digits. Check Keep text as-is to scroll it.");
            }
            std::vector<std::size_t> new_order(new_words.size());
            const auto new_seed = std::random_device{}();
            auto new_atlas = make_atlas(custom_font ? "/upload-font" : "/data/font.ttf", font_size,
                                        literal ? std::u32string_view(input) : twist_glyphs);
            Texture new_image;
            if (video) {
                new_image.allocate(GL_LINEAR);
                if (upload_video_frame(true) != 1) {
                    throw std::runtime_error("Could not display the selected video in WebGL.");
                }
            } else if (image_width > 0 && image_height > 0) {
                const auto pixels = read_upload<std::uint8_t>("/upload-image");
                if (pixels.size() != static_cast<std::size_t>(image_width) * image_height * 4) {
                    throw std::runtime_error("The selected image data is incomplete.");
                }
                new_image.upload(image_width, image_height, GL_RGBA, pixels.data());
            }
            if ((width != render_width || height != render_height) &&
                emscripten_set_canvas_element_size("#canvas", width, height) != EMSCRIPTEN_RESULT_SUCCESS) {
                throw std::runtime_error("Could not resize the preview.");
            }

            atlas = std::move(new_atlas);
            selected_image = std::move(new_image);
            use_selected_image = video || (image_width > 0 && image_height > 0);
            playing_video = video;
            words = std::move(new_words);
            word_order = std::move(new_order);
            shuffle_seed = new_seed;
            pass = literal ? std::move(input) : std::u32string{};
            first_upper = mode == 0;
            delay = Microseconds(delay_us);
            render_width = width;
            render_height = height;
            reverse_scroll = reverse;
            paused = false;
            restart_text();
        }

        void restart_text() {
            if (!words.empty()) {
                pass.clear();
                std::iota(word_order.begin(), word_order.end(), std::size_t{0});
                random.seed(shuffle_seed);
            }
            upper = first_upper;
            pass_position = 0;
            last_output = {};
            visible.clear();
            dirty = true;
        }

        void set_paused(bool value) {
            paused = value;
            if (!paused && last_output != Clock::time_point{}) {
                last_output = Clock::now();
            }
        }

        void event(SDL_Event &) override {}

        void set_recording(bool value) { recording = value; }

        void draw() override {
            const int columns = std::max(1, (render_width - 2 * margin) / atlas.cell_width);
            const int rows = std::max(1, (render_height - 2 * margin) / atlas.cell_height);
            const auto capacity = static_cast<std::size_t>(columns) * rows;
            if (!paused) {
                advance(capacity);
                if (playing_video) {
                    selected_image.bind(GL_TEXTURE0);
                    const int result = upload_video_frame(false);
                    if (result < 0) {
                        playing_video = false;
                        EM_ASM({ Module.videoPlaybackError('Could not upload a decoded video frame.'); });
                    }
                    dirty = dirty || result > 0;
                }
            }
            if (!dirty && !recording) {
                return;
            }

            glViewport(0, 0, render_width, render_height);
            glClearColor(0, 0, 0, 1);
            glClear(GL_COLOR_BUFFER_BIT);
            shader.useProgram();
            glUniform2f(viewport_uniform, render_width, render_height);
            (use_selected_image ? selected_image : default_image).bind(GL_TEXTURE0);
            atlas.texture.bind(GL_TEXTURE1);
            glBindVertexArray(vao);
            if (dirty) {
                dirty = false;
                layout(columns, rows);
                glBindBuffer(GL_ARRAY_BUFFER, vbo);
                glBufferData(GL_ARRAY_BUFFER, vertices.size() * sizeof(Vertex), vertices.data(), GL_STREAM_DRAW);
            }
            glDrawArrays(GL_TRIANGLES, 0, static_cast<GLsizei>(vertices.size()));
            glBindVertexArray(0);
            swap();
        }

      private:
        void append_chunk() {
            if (pass_position == pass.size()) {
                if (!words.empty()) {
                    std::shuffle(word_order.begin(), word_order.end(), random);
                    pass.clear();
                    bool uppercase = upper;
                    for (const auto index : word_order) {
                        for (const unsigned char c : words[index]) {
                            if (!is_letter(c)) {
                                pass += c;
                                continue;
                            }
                            const char32_t lower = c >= 'a' ? c : c + ('a' - 'A');
                            pass += uppercase ? lower - ('a' - 'A') : lower;
                            uppercase = !uppercase;
                        }
                        pass += U' ';
                    }
                    upper = !upper;
                }
                pass_position = 0;
            }
            const auto end = std::min(pass_position + chunk_size, pass.size());
            visible.insert(visible.end(), pass.begin() + pass_position, pass.begin() + end);
            pass_position = end;
            dirty = true;
        }

        void advance(std::size_t capacity) {
            const auto now = Clock::now();
            if (last_output == Clock::time_point{}) {
                append_chunk();
                last_output = now;
                return;
            }
            const auto budget = delay.count() == 0 ? std::max<std::size_t>(1, capacity / chunk_size) : max_timed_chunks;
            for (std::size_t count = 0; count < budget && now - last_output >= delay; ++count) {
                append_chunk();
                last_output += delay;
            }
            if (now - last_output >= delay) {
                last_output = now;
            }
        }

        static int next_tab(int column, int columns) {
            return std::min(columns, column + tab_width - column % tab_width);
        }

        void layout(int columns, int rows) {
            row_starts.clear();
            row_starts.push_back(0);
            int column = 0;
            for (std::size_t i = 0; i < visible.size(); ++i) {
                const auto c = visible[i];
                if (c == U'\n') {
                    row_starts.push_back(i + 1);
                    column = 0;
                    continue;
                }
                if (column == columns) {
                    row_starts.push_back(i);
                    column = 0;
                }
                column = c == U'\t' ? next_tab(column, columns) : column + 1;
            }

            const auto row_count = row_starts.size();
            const auto visible_rows = std::min(row_count, static_cast<std::size_t>(rows));
            const auto first_row = row_count - visible_rows;
            const int start_y = reverse_scroll
                ? std::max(margin, render_height - margin - static_cast<int>(visible_rows) * atlas.cell_height)
                : margin;
            row_starts.push_back(visible.size());
            vertices.clear();
            for (auto row = first_row; row < row_count; ++row) {
                column = 0;
                const int y = start_y + static_cast<int>(row - first_row) * atlas.cell_height;
                for (auto i = row_starts[row]; i < row_starts[row + 1]; ++i) {
                    const auto c = visible[i];
                    if (c == U'\n') {
                        break;
                    }
                    if (c == U'\t') {
                        column = next_tab(column, columns);
                        continue;
                    }
                    if (c != U' ') {
                        add_glyph(atlas.indices.at(c), margin + column * atlas.cell_width, y);
                    }
                    ++column;
                }
            }
            visible.erase(visible.begin(), visible.begin() + row_starts[first_row]);
        }

        void add_glyph(int glyph, float x, float y) {
            const float left = static_cast<float>(glyph % atlas.columns) / atlas.columns;
            const float top = static_cast<float>(glyph / atlas.columns) / atlas.rows;
            const float right = left + 1.0f / atlas.columns;
            const float bottom = top + 1.0f / atlas.rows;
            const float x2 = x + atlas.cell_width;
            const float y2 = y + atlas.cell_height;
            vertices.insert(vertices.end(), {{x, y, left, top}, {x2, y, right, top}, {x, y2, left, bottom},
                                             {x2, y, right, top}, {x2, y2, right, bottom}, {x, y2, left, bottom}});
        }

        gl::ShaderProgram shader;
        GLint viewport_uniform = -1;
        GLuint vao = 0;
        GLuint vbo = 0;
        Atlas atlas;
        Texture default_image, selected_image;
        bool use_selected_image = false;
        bool playing_video = false;
        bool recording = false;
        std::vector<std::string> words;
        std::vector<std::size_t> word_order;
        std::mt19937::result_type shuffle_seed = 0;
        std::mt19937 random;
        bool first_upper = true;
        bool upper = true;
        bool paused = false;
        bool reverse_scroll = false;
        bool dirty = true;
        int render_width = 960;
        int render_height = 720;
        Microseconds delay{50000};
        Clock::time_point last_output{};
        std::u32string pass;
        std::size_t pass_position = 0;
        std::deque<char32_t> visible;
        std::vector<std::size_t> row_starts;
        std::vector<Vertex> vertices;
    };

    std::unique_ptr<TextMap> app;
    std::string error_message;
}

extern "C" {
    EMSCRIPTEN_KEEPALIVE const char *apply_settings(int text, int font, int image_width, int image_height, int video,
                                                   int mode, int font_size, int delay, int width, int height, int reverse) {
        try {
            app->configure(text, font, image_width, image_height, video, mode, font_size, delay, width, height, reverse != 0);
            return "";
        } catch (const mx::Exception &error) {
            error_message = error.text();
        } catch (const std::exception &error) {
            error_message = error.what();
        }
        return error_message.c_str();
    }

    EMSCRIPTEN_KEEPALIVE void pause_preview(int paused) {
        app->set_paused(paused);
    }

    EMSCRIPTEN_KEEPALIVE void record_preview(int recording) {
        app->set_recording(recording);
    }

    EMSCRIPTEN_KEEPALIVE void clear_and_restart_preview() {
        app->set_paused(true);
        app->restart_text();
        app->draw();
    }
}

int main() {
    // Keep SDL from consuming keyboard events intended for the page controls.
    SDL_SetHint(SDL_HINT_EMSCRIPTEN_KEYBOARD_ELEMENT, "#canvas");
    try {
        app = std::make_unique<TextMap>();
        EM_ASM({ Module.textMapReady(); });
        emscripten_set_main_loop([] { app->proc(); }, 0, 0);
        return 0;
    } catch (const mx::Exception &error) {
        error_message = error.text();
    } catch (const std::exception &error) {
        error_message = error.what();
    }
    EM_ASM({ Module.textMapError(UTF8ToString($0)); }, error_message.c_str());
    return 1;
}
