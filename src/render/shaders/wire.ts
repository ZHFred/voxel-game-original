// Debug lines (collision cells, body shapes, the player's cylinder), drawn over the finished frame.
// The canvas has no depth buffer, so the lines compare themselves with the G-buffer depth: parts
// behind a surface are drawn faintly instead of being hidden.

export const WIRE_VS = /* glsl */ `
precision highp float;
in vec3 position;
in vec3 color;
uniform mat4 uViewProj;
uniform vec3 uEye;
out vec3 vColor;

void main() {
  vColor = color;
  gl_Position = uViewProj * vec4(position - uEye, 1.0);
}
`;

export const WIRE_FS = /* glsl */ `
precision highp float;
precision highp sampler2D;
uniform sampler2D uGDepth;
uniform vec2 uNearFar;
in vec3 vColor;
layout(location = 0) out vec4 oColor;

float viewDepth(float d) {
  float ndc = d * 2.0 - 1.0;
  return 2.0 * uNearFar.x * uNearFar.y / (uNearFar.y + uNearFar.x - ndc * (uNearFar.y - uNearFar.x));
}

void main() {
  float scene = viewDepth(texelFetch(uGDepth, ivec2(gl_FragCoord.xy), 0).r);
  float mine = viewDepth(gl_FragCoord.z);
  oColor = vec4(vColor, mine > scene * 1.004 + 0.004 ? 0.16 : 1.0);
}
`;
