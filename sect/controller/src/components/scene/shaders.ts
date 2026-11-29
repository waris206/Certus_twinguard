// GLSL for the trust scene. Plain strings, no imports.

/** Hex-tiled ground that fades to nothing at its rim. */
export const GROUND_VS = /* glsl */ `
varying vec3 vW;
void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;

export const GROUND_FS = /* glsl */ `
varying vec3 vW;
uniform float uR; uniform float uTime;
uniform vec3 uC0; uniform vec3 uC1; uniform vec3 uMint;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main(){
  const float R = 0.72;
  vec2 p = vW.xz;
  vec2 q = vec2(0.57735027 * p.x - 0.33333333 * p.y, 0.66666667 * p.y) / R;
  float x = q.x, z = q.y, y = -x - z;
  float rx = floor(x + 0.5), ry = floor(y + 0.5), rz = floor(z + 0.5);
  float dx = abs(rx - x), dy = abs(ry - y), dz = abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz; else if (dy > dz) ry = -rx - rz; else rz = -rx - ry;
  vec2 d = p - R * vec2(1.7320508 * (rx + rz * 0.5), 1.5 * rz);
  float m = max(abs(d.x), dot(abs(d), vec2(0.5, 0.8660254)));
  float e = R * 0.8660254 - m;
  float id = hash(vec2(rx, rz));
  float r = length(p);
  float fall = 1.0 - smoothstep(uR * 0.3, uR, r);
  vec3 col = mix(uC0, uC1, id);
  float line = 1.0 - smoothstep(0.0, 0.045, e);
  float glow = 1.0 - smoothstep(0.0, 0.2, e);
  float breathe = 0.65 + 0.35 * sin(uTime * 0.5 + id * 40.0);
  col += uMint * (line * 0.4 + glow * 0.06) * breathe * (0.2 + 0.8 * fall);
  gl_FragColor = vec4(col, fall);
}`;

/** Merged arcs: draw-in, dashed control lines, fade-in for inbound client paths. */
export const ARC_VS = /* glsl */ `
attribute vec4 aCol; attribute float aStart; attribute float aKind; attribute float aLen;
varying vec4 vCol; varying float vT; varying float vStart; varying float vKind; varying float vLen;
void main(){
  vCol = aCol; vT = uv.x; vStart = aStart; vKind = aKind; vLen = aLen;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

export const ARC_FS = /* glsl */ `
varying vec4 vCol; varying float vT; varying float vStart; varying float vKind; varying float vLen;
uniform float uTime; uniform float uEntry;
void main(){
  float prog = clamp((uEntry - vStart) / 0.6, 0.0, 1.0);
  if (vT > prog) discard;
  float lead = prog < 1.0 ? 1.0 + 2.5 * (1.0 - smoothstep(0.0, 0.12, prog - vT)) : 1.0;
  float a = vCol.a;
  if (vKind > 0.5 && vKind < 1.5) a *= step(fract(vT * vLen * 0.45 - uTime * 0.35), 0.5);
  if (vKind > 1.5) a *= smoothstep(0.0, 0.5, vT);
  float sh = 0.8 + 0.2 * sin(vT * vLen * 0.9 - uTime * 2.2 + vStart * 9.0);
  gl_FragColor = vec4(vCol.rgb * lead * sh, a);
}`;

/** Soft round glow sprites (halos, stars, sparks) with optional twinkle. */
export const GLOW_VS = /* glsl */ `
attribute float aSize; attribute vec4 aCol; attribute float aPhase;
uniform float uScale; uniform float uPx; uniform float uTime; uniform float uTw; uniform float uWorld;
varying vec4 vC;
void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float tw = 1.0 - uTw * (0.5 + 0.5 * sin(uTime * (0.5 + aPhase) + aPhase * 50.0));
  float s = uWorld > 0.5 ? aSize * uScale / max(-mv.z, 0.1) : aSize * uPx;
  gl_PointSize = min(s, 360.0);
  vC = vec4(aCol.rgb, aCol.a * tw);
  gl_Position = projectionMatrix * mv;
}`;

export const GLOW_FS = /* glsl */ `
varying vec4 vC;
void main(){
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float a = 1.0 - smoothstep(0.0, 1.0, d);
  a = a * a * (0.35 + 0.65 * a);
  gl_FragColor = vec4(vC.rgb, a * vC.a);
}`;

/** Vertical light column: fades up, soft at the sides (view-facing falloff). */
export const BEAM_VS = /* glsl */ `
varying vec2 vUv; varying vec3 vN; varying vec3 vV;
void main(){
  vUv = uv; vN = normalize(normalMatrix * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0); vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;
export const BEAM_FS = /* glsl */ `
varying vec2 vUv; varying vec3 vN; varying vec3 vV; uniform vec3 uColor; uniform float uOpacity;
void main(){
  float side = pow(abs(dot(normalize(vN), normalize(vV))), 1.4);
  float a = pow(1.0 - vUv.y, 1.5) * side;
  gl_FragColor = vec4(uColor, a * uOpacity);
}`;
