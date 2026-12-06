#version 300 es
precision highp float;
uniform vec2 viewport;
uniform sampler2D image;
uniform sampler2D mask;
in vec2 mask_uv;
out vec4 color;

void main() {
    vec2 image_uv = vec2(gl_FragCoord.x, viewport.y - gl_FragCoord.y) / viewport;
    vec4 pixel = texture(image, image_uv);
    float coverage = texture(mask, mask_uv).r;
    color = vec4(pixel.rgb * pixel.a * coverage, 1.0);
}
