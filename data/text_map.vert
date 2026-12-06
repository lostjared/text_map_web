#version 300 es
layout(location = 0) in vec2 position;
layout(location = 1) in vec2 atlas_uv;
uniform vec2 viewport;
out vec2 mask_uv;

void main() {
    vec2 ndc = position / viewport * 2.0 - 1.0;
    gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    mask_uv = atlas_uv;
}
