import WindowManager from './WindowManager.js'

// ---------------------------------------------------------------------------
//  Dirac pair — two browser windows, one electron (blue) and one positron (red)
//
//  Every window renders the SAME world, expressed in screen coordinates, and
//  simply looks at a different part of it. Each window "owns" one particle:
//    window #1  ->  electron  e-  (blue shell, red core, spin up)
//    window #2  ->  positron  e+  (red shell, blue core, spin down)
//
//  What is simulated (all on the GPU, ~100k points):
//    * Dirac sea: a faint dust that gets pushed away around each particle (holes)
//    * Zitterbewegung: high-frequency trembling of every point
//    * Opposite spins: the two bodies counter-rotate
//    * Attraction: when the windows come close a spinor-twisted filament appears
//    * Annihilation: when the bodies overlap they collapse, flash, and emit two
//      back-to-back gamma photons (transverse waves). Pull them apart and the
//      pair is created again out of the vacuum.
//
//  URL params:  ?clear=1  resets the shared window list
//               ?q=0.5    particle quality (0.2 - 2, default 1)
//               ?bloom=2  soft glow strength (0 = off, default 2)
// ---------------------------------------------------------------------------

const t = THREE;
const params = new URLSearchParams(window.location.search);
const QUALITY = Math.max(0.1, Math.min(2.0, parseFloat(params.get('q')) || 1.0));
const BLOOM = params.has('bloom') ? Math.max(0, parseFloat(params.get('bloom')) || 0) : 2.0;   // ?bloom=0 turns it off

let camera, scene, renderer, world;
let pixR = window.devicePixelRatio ? window.devicePixelRatio : 1;
let sceneOffset = {x: 0, y: 0};

let today = new Date();
today.setHours(0, 0, 0, 0);
today = today.getTime();

let windowManager;
let initialized = false;

// seconds since midnight, so every window uses the same clock
function getTime ()
{
	return (new Date().getTime() - today) / 1000.0;
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smoothstep = (a, b, x) => {
	const k = clamp((x - a) / (b - a), 0, 1);
	return k * k * (3 - 2 * k);
};

// deterministic PRNG: all windows must generate exactly the same particles
function mulberry32 (a)
{
	return function ()
	{
		a |= 0; a = a + 0x6D2B79F5 | 0;
		let r = Math.imul(a ^ a >>> 15, 1 | a);
		r = r + Math.imul(r ^ r >>> 7, 61 | r) ^ r;
		return ((r ^ r >>> 14) >>> 0) / 4294967296;
	};
}

// ---------------------------------------------------------------------------
//  Shaders
// ---------------------------------------------------------------------------

const particleVS = /* glsl */`
precision highp float;

attribute vec4 aSeed;   // 4 random numbers per point (fixed seed)
attribute vec2 aInfo;   // x: entity (0 electron, 1 positron)   y: part (0 shell, 1 core, 2 mist, 3 bridge, 4 photon, 5 sea)

uniform float uTime;
uniform float uPixR;
uniform vec2  uC0;
uniform vec2  uC1;
uniform float uR0;
uniform float uR1;
uniform float uP1;        // 1 when the second particle exists
uniform float uBridge;    // 0..1 filament strength
uniform float uAnn;       // 0..1 annihilation progress
uniform float uBurst;     // seconds since the annihilation flash
uniform vec2  uBurstPos;
uniform float uBurstAng;
uniform vec4  uView;      // viewport in world coords (x, y, w, h)

varying vec3  vColor;
varying float vAlpha;

const float PI = 3.14159265;

const vec3 BLUE    = vec3(0.10, 0.42, 1.00);
const vec3 BLUE_HI = vec3(0.42, 0.80, 1.00);
const vec3 RED     = vec3(1.00, 0.10, 0.07);
const vec3 RED_HI  = vec3(1.00, 0.46, 0.30);

vec2 rot (vec2 v, float a)
{
	float c = cos(a), s = sin(a);
	return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

float hash (float n) { return fract(sin(n) * 43758.5453); }

// Dirac sea: dust is expelled around each particle, leaving a "hole"
vec2 pushAway (vec2 p, vec2 c, float r, float ex)
{
	vec2 d = p - c;
	float l = length(d) + 0.001;
	float rr = r * 2.3;
	if (l < rr) p += d / l * (rr - l) * 0.38 * ex;
	return p;
}

void main ()
{
	float ent  = aInfo.x;
	float part = aInfo.y;
	float t    = uTime;

	vec2  M    = 0.5 * (uC0 + uC1);
	vec2  C    = ent < 0.5 ? uC0 : uC1;
	float R    = ent < 0.5 ? uR0 : uR1;
	C = mix(C, M, uAnn * 0.85);                         // both bodies fall into each other

	float spin = ent < 0.5 ? 1.0 : -1.0;                // opposite spins
	vec3 own   = ent < 0.5 ? BLUE    : RED;
	vec3 ownHi = ent < 0.5 ? BLUE_HI : RED_HI;
	vec3 opp   = ent < 0.5 ? RED     : BLUE;
	vec3 oppHi = ent < 0.5 ? RED_HI  : BLUE_HI;
	float exists = ent < 0.5 ? 1.0 : uP1;

	vec2  p2    = C;
	float z     = 0.0;
	vec3  col   = vec3(1.0);
	float alpha = 0.0;
	float size  = 1.5;
	float zAmp  = 0.7 + R * 0.004 + uAnn * R * 0.35;    // zitterbewegung amplitude

	// unit-sphere direction from the seeds
	float th = 6.2831853 * aSeed.x;
	float cp = 2.0 * aSeed.y - 1.0;
	float sp = sqrt(max(0.0, 1.0 - cp * cp));
	vec3  u  = vec3(sp * cos(th), sp * sin(th), cp);

	if (part < 0.5)
	{
		// ---------------- outer shell: thin luminous film with ripples and wisps
		float rip = 1.0
			+ 0.055 * sin(5.0 * u.x + t * 1.1 * spin) * sin(4.0 * u.y - t * 0.8)
			+ 0.030 * sin(9.0 * u.z + 3.0 * u.x + t * 1.7);
		float wisp = step(0.94, aSeed.w) * aSeed.z * aSeed.z * 0.30;
		vec3 q = u * R * (rip + wisp);
		q.xz = rot(q.xz, t * 0.35 * spin);               // rotate around the vertical axis
		p2 = C + q.xy;
		z  = q.z;

		float rim = 1.0 - abs(u.z);
		col = mix(own, ownHi, clamp(rim * rim + aSeed.z * 0.35, 0.0, 1.0));
		if (aSeed.w < 0.05) col = mix(col, opp, 0.85);   // patches of anti-colour
		alpha = 0.26 + 0.28 * rim;
		if (q.z < 0.0) alpha *= 0.65;
		size = 1.1 + 1.3 * aSeed.z;
	}
	else if (part < 1.5)
	{
		// ---------------- inner sphere: the opposite colour, counter-rotating
		float rr = R * 0.42 * (0.94 + 0.06 * aSeed.w + 0.03 * sin(7.0 * u.x + t * 1.3));
		vec3 q = u * rr;
		q.xz = rot(q.xz, -t * 0.55 * spin);
		p2 = C + q.xy;
		z  = q.z;

		float rim = 1.0 - abs(u.z);
		col = mix(opp, oppHi, clamp(rim * 0.8 + aSeed.z * 0.3, 0.0, 1.0));
		if (aSeed.w < 0.12) col = mix(col, ownHi, 0.7);
		alpha = 0.22 + 0.26 * rim;
		size = 1.0 + 1.2 * aSeed.z;
	}
	else if (part < 2.5)
	{
		// ---------------- mist: turbulent gas between core and shell (opposite colour)
		float r0 = 0.44 + 0.50 * aSeed.w;
		float clump = 0.82 + 0.30 * sin(6.0 * u.x + t * 0.30 * spin) * sin(5.0 * u.y - t * 0.22);
		float rr = R * r0 * clump;
		vec2 q = u.xy * rr;
		q = rot(q, t * 0.16 * spin * (1.4 - r0) + sin(t * 0.3 + aSeed.z * 6.28) * 0.35);
		q += vec2(sin(t * 0.7 + aSeed.x * 40.0), cos(t * 0.6 + aSeed.y * 40.0)) * R * 0.035;
		p2 = C + q;
		z  = u.z * rr;

		col = mix(opp, oppHi, aSeed.z * 0.45);
		alpha = 0.09 + 0.08 * (1.0 - r0);
		size = 1.6 + 1.8 * aSeed.z;
	}
	else if (part < 3.5)
	{
		// ---------------- filament between the two bodies (twisted like a spinor: 4*pi)
		vec2  d   = uC1 - uC0;
		float len = max(length(d), 1.0);
		vec2  dir = d / len;
		vec2  nrm = vec2(-dir.y, dir.x);

		float s  = fract(aSeed.x + t * (0.030 + 0.050 * aSeed.z));   // flow electron -> positron
		vec2  a0 = uC0 + dir * uR0 * 0.75;
		vec2  a1 = uC1 - dir * uR1 * 0.75;

		float rEnd = 0.5 * (uR0 + uR1) * 0.70;
		float prof = 0.28 + 0.72 * pow(abs(2.0 * s - 1.0), 2.2);   // thin neck, flared ends
		float w    = rEnd * prof * uBridge;

		float ang = 6.2831853 * aSeed.y + s * 4.0 * PI + t * 0.6;
		float lat = cos(ang) * w * (0.55 + 0.45 * aSeed.w);
		p2 = mix(a0, a1, s) + nrm * lat;
		p2 += vec2(sin(t * 1.3 + aSeed.y * 50.0), cos(t * 1.1 + aSeed.x * 50.0)) * (1.0 + w * 0.05);
		z  = sin(ang) * w;

		float k = smoothstep(0.22, 0.78, s + 0.10 * sin(aSeed.z * 25.0 + t * 0.8));
		col = mix(BLUE_HI * 0.95, RED_HI, k);
		alpha = 0.22 * sin(PI * s) * step(aSeed.w * 0.999, uBridge) * exists;
		size = 1.0 + 1.2 * aSeed.z;
		zAmp = 0.5;
	}
	else if (part < 4.5)
	{
		// ---------------- gamma photons: two back-to-back transverse waves
		float age = uBurst - aSeed.w * 0.35;
		if (age < 0.0 || age > 2.8) { alpha = 0.0; }
		else
		{
			float sgn   = aSeed.z < 0.5 ? 0.0 : PI;
			float cone  = (aSeed.y - 0.5) * 0.22;
			float ang   = uBurstAng + sgn + cone;
			if (aSeed.x < 0.10) ang = aSeed.y * 6.2831853;          // a few scattered ones
			vec2  dir   = vec2(cos(ang), sin(ang));
			float speed = 520.0 + 1150.0 * fract(aSeed.x * 7.31 + aSeed.y * 3.17);
			float wave  = sin(age * 26.0 + aSeed.z * 40.0) * (7.0 + 9.0 * aSeed.y);
			p2 = uBurstPos + dir * speed * age + vec2(-dir.y, dir.x) * wave;
			col = mix(vec3(0.70, 0.84, 1.0), vec3(1.0, 0.82, 0.88), fract(aSeed.z * 13.0));
			alpha = 0.75 * exp(-age * 1.25);
			size = 1.3 + 1.0 * aSeed.y;
		}
		zAmp = 0.0;
	}
	else
	{
		// ---------------- Dirac sea dust, tiled over the viewport so windows agree
		vec2 p = uView.xy + mod(aSeed.xy * uView.zw - uView.xy, uView.zw);
		p += vec2(sin(t * 0.10 + aSeed.z * 40.0), cos(t * 0.12 + aSeed.w * 40.0)) * 16.0;
		p = pushAway(p, uC0, uR0, 1.0);
		p = pushAway(p, uC1, uR1, uP1);
		p2 = p;

		float nearA = length(p - uC0) / max(uR0, 1.0);
		float nearB = length(p - uC1) / max(uR1, 1.0);
		float nearD = min(nearA, mix(9.0, nearB, uP1));
		float ring  = exp(-pow((nearD - 2.35) * 2.2, 2.0));
		col   = mix(vec3(0.18, 0.26, 0.45), vec3(0.45, 0.62, 1.0), ring);
		alpha = 0.05 + 0.10 * ring + 0.04 * hash(aSeed.x * 91.7);
		size  = 1.0 + 0.8 * aSeed.z;
		zAmp  = 0.4;
	}

	// zitterbewegung: fast helical trembling
	float w = 24.0 + 22.0 * aSeed.z;
	float ph = aSeed.w * 6.2831853;
	p2 += vec2(cos(w * t + ph), sin(1.7 * w * t + ph * 1.3)) * zAmp;

	// annihilation dims the bodies (the energy leaves as photons)
	if (part < 3.5) alpha *= (1.0 - 0.55 * uAnn) * exists;

	if (alpha <= 0.002)
	{
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		gl_PointSize = 0.0;
		vColor = vec3(0.0);
		vAlpha = 0.0;
		return;
	}

	gl_Position  = projectionMatrix * modelViewMatrix * vec4(p2, z, 1.0);
	gl_PointSize = size * uPixR;
	vColor = col;
	vAlpha = alpha;
}
`;

const particleFS = /* glsl */`
precision highp float;
varying vec3  vColor;
varying float vAlpha;

void main ()
{
	vec2 c = gl_PointCoord - 0.5;
	float d = dot(c, c) * 4.0;          // 0 at the centre, 1 at the edge
	float a = exp(-d * 3.2) * vAlpha;
	gl_FragColor = vec4(vColor, a);
}
`;


// ---------------------------------------------------------------------------
//  Aurora filaments: thin luminous strands (line segments) instead of dots.
//  Every strand is a curve with a start point, a length and a wobble; both ends
//  of each tiny segment are computed from the same function (aS = position along the strand).
// ---------------------------------------------------------------------------
const lineVS = /* glsl */`
precision highp float;

attribute vec4  aSeed;    // per-strand random numbers (identical for every vertex of the strand)
attribute vec2  aInfo;    // x: entity   y: part (0 shell, 1 core, 2 bridge, 3 rim)
attribute float aS;       // 0..1 position along the strand

uniform float uTime;
uniform vec2  uC0;
uniform vec2  uC1;
uniform float uR0;
uniform float uR1;
uniform float uP1;
uniform float uBridge;
uniform float uAnn;

varying vec3  vColor;
varying float vAlpha;

const float PI = 3.14159265;

const vec3 BLUE    = vec3(0.10, 0.42, 1.00);
const vec3 BLUE_HI = vec3(0.45, 0.82, 1.00);
const vec3 BLUE_AU = vec3(0.30, 0.95, 1.00);    // aurora highlight (cyan-blue)
const vec3 RED     = vec3(1.00, 0.10, 0.07);
const vec3 RED_HI  = vec3(1.00, 0.48, 0.32);
const vec3 RED_AU  = vec3(1.00, 0.62, 0.40);

vec2 rot (vec2 v, float a)
{
	float c = cos(a), s = sin(a);
	return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
}

void main ()
{
	float ent  = aInfo.x;
	float part = aInfo.y;
	float t    = uTime;
	float s    = aS;

	vec2  M = 0.5 * (uC0 + uC1);
	vec2  C = ent < 0.5 ? uC0 : uC1;
	float R = ent < 0.5 ? uR0 : uR1;
	C = mix(C, M, uAnn * 0.85);

	float spin   = ent < 0.5 ? 1.0 : -1.0;
	vec3  own    = ent < 0.5 ? BLUE    : RED;
	vec3  ownHi  = ent < 0.5 ? BLUE_HI : RED_HI;
	vec3  ownAu  = ent < 0.5 ? BLUE_AU : RED_AU;
	vec3  opp    = ent < 0.5 ? RED     : BLUE;
	vec3  oppHi  = ent < 0.5 ? RED_HI  : BLUE_HI;
	vec3  oppAu  = ent < 0.5 ? RED_AU  : BLUE_AU;
	float exists = ent < 0.5 ? 1.0 : uP1;

	// brightness travelling along the strand (the "curtain" shimmer of an aurora)
	float shimmer = 0.5 + 0.5 * sin(s * 7.0 - t * (0.8 + aSeed.z) + aSeed.x * 30.0);
	float fade    = pow(max(sin(PI * s), 0.0), 0.55);

	vec2  p2 = C;
	float z  = 0.0;
	vec3  col = vec3(1.0);
	float alpha = 0.0;

	if (part < 1.5)
	{
		// ---------- curved sheets on a sphere (outer film = part 0, inner sphere = part 1)
		bool  core = part > 0.5;
		float rad  = core ? 0.42 * R : R;

		float th = 6.2831853 * aSeed.x;
		float cp = 2.0 * aSeed.y - 1.0;
		float sp = sqrt(max(0.0, 1.0 - cp * cp));
		vec3  p0 = vec3(sp * cos(th), sp * sin(th), cp);

		vec3 h  = abs(p0.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
		vec3 e2 = normalize(cross(p0, h));
		vec3 e3 = cross(p0, e2);
		float beta = 6.2831853 * fract(aSeed.z * 13.37 + aSeed.x * 5.1);
		vec3 tg = e2 * cos(beta) + e3 * sin(beta);
		vec3 nn = cross(p0, tg);

		float L  = (core ? 1.0 : 0.9) + (core ? 2.2 : 2.7) * fract(aSeed.w * 7.7 + aSeed.y);
		float ph = (s - 0.5) * L;
		vec3  p  = p0 * cos(ph) + tg * sin(ph);
		p += nn * (0.11 * sin(ph * 3.0 + aSeed.w * 20.0 + t * 0.5 * spin)
		         + 0.05 * sin(ph * 7.0 + t * 0.9 + aSeed.x * 30.0));
		p = normalize(p);

		float rip  = 1.0 + 0.05 * sin(5.0 * p.x + t * 1.1 * spin) * sin(4.0 * p.y - t * 0.8)
		                 + 0.03 * sin(9.0 * p.z + 3.0 * p.x + t * 1.7);
		float lift = 0.045 * sin(ph * 2.0 + aSeed.y * 20.0 + t * 0.6);
		vec3  q = p * rad * (rip + lift);
		q.xz = rot(q.xz, (core ? -0.55 : 0.35) * t * spin);

		p2 = C + q.xy;
		z  = q.z;

		float zr  = q.z / rad;
		float rim = 1.0 - abs(zr);
		if (core)
		{
			col = mix(opp, oppHi, clamp(rim * 0.7 + shimmer * 0.4, 0.0, 1.0));
			col = mix(col, oppAu, 0.25 * shimmer * step(0.55, aSeed.y));
			alpha = fade * (0.16 + 0.34 * shimmer) * (0.6 + 0.7 * rim);
		}
		else
		{
			col = mix(own, ownHi, clamp(rim * rim * 0.8 + shimmer * 0.35, 0.0, 1.0));
			col = mix(col, ownAu, 0.35 * shimmer * step(0.5, aSeed.y));
			alpha = fade * (0.10 + 0.30 * shimmer) * (0.5 + 0.9 * rim);
		}
		if (zr < 0.0) alpha *= 0.55;
	}
	else if (part < 2.5)
	{
		// ---------- bridge: long fibres along the axis between the two bodies
		vec2  d   = uC1 - uC0;
		float len = max(length(d), 1.0);
		vec2  dir = d / len;
		vec2  nrm = vec2(-dir.y, dir.x);
		vec2  a0  = uC0 + dir * uR0 * 0.75;
		vec2  a1  = uC1 - dir * uR1 * 0.75;

		float rEnd = 0.5 * (uR0 + uR1) * 0.85;
		float prof = 0.30 + 0.70 * pow(abs(2.0 * s - 1.0), 2.0);
		float w    = rEnd * prof * uBridge;

		float ang = 6.2831853 * aSeed.y + s * 1.2 * PI + t * 0.2;          // gentle spinor twist
		float lat = cos(ang) * w * (0.6 + 0.4 * fract(aSeed.w * 5.3))
		          + sin(s * 9.0 + aSeed.x * 30.0 + t * 0.7) * w * 0.10;
		p2 = mix(a0, a1, s) + nrm * lat;
		z  = sin(ang) * w;

		float k = smoothstep(0.2, 0.8, s + 0.10 * sin(aSeed.z * 25.0 + t * 0.6));
		col = mix(BLUE_HI, RED_HI, k);
		col = mix(col, mix(BLUE_AU, RED_AU, k), 0.35 * shimmer);

		float vis = fract(aSeed.z * 9.13 + aSeed.x * 3.7);
		float flow = 0.5 + 0.5 * sin(s * 10.0 - t * 1.5 + aSeed.x * 20.0);
		alpha = fade * (0.05 + 0.17 * flow) * step(vis, uBridge + 0.02);
	}
	else
	{
		// ---------- bright rim: thin wobbling arcs hugging the silhouette
		float a  = 6.2831853 * aSeed.x + (s - 0.5) * (1.4 + 4.6 * aSeed.y);
		float rr = R * (1.0 + 0.026 * sin(a * 5.0 + t * 1.3 * spin)
		                    + 0.020 * sin(a * 3.0 - t * 0.8)
		                    + 0.012 * sin(a * 11.0 + aSeed.z * 20.0 + t * 2.0)
		                    + 0.010 * (aSeed.w - 0.5));
		p2 = C + vec2(cos(a), sin(a)) * rr;
		col = mix(own, ownHi, 0.55 + 0.45 * shimmer);
		alpha = fade * (0.28 + 0.40 * shimmer);
	}

	if (part < 1.5 || part > 2.5) alpha *= (1.0 - 0.55 * uAnn) * exists;
	else alpha *= (1.0 - 0.55 * uAnn);

	// never cull a single vertex: the other end of its segment would stretch to the clip corner
	gl_Position = projectionMatrix * modelViewMatrix * vec4(p2, z, 1.0);
	vColor = col;
	vAlpha = max(alpha, 0.0);
}
`;

const lineFS = /* glsl */`
precision highp float;
varying vec3  vColor;
varying float vAlpha;
void main ()
{
	gl_FragColor = vec4(vColor, vAlpha);
}
`;

const glowVS = /* glsl */`
varying vec2 vUv;
void main ()
{
	vUv = uv;
	gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const glowFS = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform vec3  uColor;
uniform float uIntensity;
void main ()
{
	float d = length(vUv - 0.5) * 2.0;
	float g = exp(-d * d * 4.5) * uIntensity;
	gl_FragColor = vec4(uColor, g);
}
`;

// ---------------------------------------------------------------------------
//  Scene state
// ---------------------------------------------------------------------------

let particleUniforms;
let glows = [];          // [glow electron, glow positron, flash]
let hud;

// smoothed physical state (every window computes it from the shared window list)
const ents = [
	{x: 0, y: 0, r: 100, init: false},
	{x: 0, y: 0, r: 100, init: false}
];
let ann = 0;               // annihilation progress 0..1
let annihilated = false;
let burstStart = -1000;
let burstPos = {x: 0, y: 0};
let burstAng = 0;
let lastT = 0;

if (params.get("clear"))
{
	localStorage.clear();
}
else
{
	// some browsers preload pages: only start once the page is really visible
	document.addEventListener("visibilitychange", () =>
	{
		if (document.visibilityState != 'hidden' && !initialized)
		{
			init();
		}
	});

	window.onload = () => {
		if (document.visibilityState != 'hidden')
		{
			init();
		}
	};

	function init ()
	{
		initialized = true;

		// window.screenX reports wrong values right after load
		setTimeout(() => {
			setupScene();
			setupWindowManager();
			resize();
			updateWindowShape(false);
			render();
			window.addEventListener('resize', resize);
		}, 500)
	}

	function setupScene ()
	{
		camera = new t.OrthographicCamera(0, window.innerWidth, 0, window.innerHeight, -10000, 10000);
		camera.position.z = 2.5;

		scene = new t.Scene();
		scene.background = new t.Color(0.0);
		scene.add(camera);

		renderer = new t.WebGLRenderer({antialias: true, depthBuffer: false});
		renderer.setPixelRatio(pixR);

		world = new t.Object3D();
		scene.add(world);

		renderer.domElement.setAttribute("id", "scene");
		document.body.appendChild(renderer.domElement);

		hud = document.getElementById("hud");

		buildGlows();
		buildParticles();
		buildLines();
		setupBloom();
	}

	function buildGlows ()
	{
		const mk = (color) =>
		{
			const mat = new t.ShaderMaterial({
				uniforms: {uColor: {value: new t.Color(color[0], color[1], color[2])}, uIntensity: {value: 0.0}},
				vertexShader: glowVS,
				fragmentShader: glowFS,
				transparent: true,
				blending: t.AdditiveBlending,
				depthTest: false,
				depthWrite: false,
				side: t.DoubleSide          // the ortho camera is y-flipped, so avoid back-face culling
			});
			const mesh = new t.Mesh(new t.PlaneGeometry(1, 1), mat);
			mesh.frustumCulled = false;
			mesh.renderOrder = 0;
			world.add(mesh);
			return mesh;
		};

		glows = [mk([0.05, 0.22, 0.75]), mk([0.75, 0.05, 0.03]), mk([0.75, 0.82, 1.0])];
	}

	function buildParticles ()
	{
		const rand = mulberry32(20240915);
		const Q = QUALITY;

		// [entity, part, count]
		const groups = [
			[0, 0, 5000 * Q], [0, 1, 1500 * Q], [0, 2, 7000 * Q],
			[1, 0, 5000 * Q], [1, 1, 1500 * Q], [1, 2, 7000 * Q],
			[0, 3, 3000 * Q],       // filament dust
			[0, 4, 4000 * Q],       // photons
			[0, 5, 6000 * Q]        // Dirac sea
		].map(g => [g[0], g[1], Math.max(1, Math.round(g[2]))]);

		let n = 0;
		groups.forEach(g => n += g[2]);

		const seeds = new Float32Array(n * 4);
		const info = new Float32Array(n * 2);
		const pos = new Float32Array(n * 3);

		let k = 0;
		groups.forEach(g =>
		{
			for (let i = 0; i < g[2]; i++, k++)
			{
				seeds[k * 4] = rand();
				seeds[k * 4 + 1] = rand();
				seeds[k * 4 + 2] = rand();
				seeds[k * 4 + 3] = rand();
				info[k * 2] = g[0];
				info[k * 2 + 1] = g[1];
			}
		});

		const geo = new t.BufferGeometry();
		geo.setAttribute('position', new t.BufferAttribute(pos, 3));
		geo.setAttribute('aSeed', new t.BufferAttribute(seeds, 4));
		geo.setAttribute('aInfo', new t.BufferAttribute(info, 2));

		particleUniforms = {
			uTime: {value: 0},
			uPixR: {value: pixR},
			uC0: {value: new t.Vector2()},
			uC1: {value: new t.Vector2()},
			uR0: {value: 100},
			uR1: {value: 100},
			uP1: {value: 0},
			uBridge: {value: 0},
			uAnn: {value: 0},
			uBurst: {value: 99},
			uBurstPos: {value: new t.Vector2()},
			uBurstAng: {value: 0},
			uView: {value: new t.Vector4(0, 0, window.innerWidth, window.innerHeight)}
		};

		const mat = new t.ShaderMaterial({
			uniforms: particleUniforms,
			vertexShader: particleVS,
			fragmentShader: particleFS,
			transparent: true,
			blending: t.AdditiveBlending,
			depthTest: false,
			depthWrite: false
		});

		const points = new t.Points(geo, mat);
		points.frustumCulled = false;
		points.renderOrder = 1;
		world.add(points);
	}


	function buildLines ()
	{
		const rand = mulberry32(777001);
		const Q = Math.min(QUALITY, 1.5);
		const SEG = 64;

		// [entity, part, strands]
		const strands = [
			[0, 0, 120 * Q], [0, 1, 45 * Q], [0, 3, 14 * Q],
			[1, 0, 120 * Q], [1, 1, 45 * Q], [1, 3, 14 * Q],
			[0, 2, 360 * Q]
		].map(g => [g[0], g[1], Math.max(1, Math.round(g[2]))]);

		let nStr = 0;
		strands.forEach(g => nStr += g[2]);
		const nVert = nStr * SEG * 2;

		const seeds = new Float32Array(nVert * 4);
		const info = new Float32Array(nVert * 2);
		const along = new Float32Array(nVert);
		const pos = new Float32Array(nVert * 3);

		let v = 0;
		strands.forEach(g =>
		{
			for (let i = 0; i < g[2]; i++)
			{
				const a = rand(), b = rand(), c = rand(), d = rand();
				for (let k = 0; k < SEG; k++)
				{
					for (let e = 0; e < 2; e++, v++)
					{
						seeds[v * 4] = a; seeds[v * 4 + 1] = b; seeds[v * 4 + 2] = c; seeds[v * 4 + 3] = d;
						info[v * 2] = g[0]; info[v * 2 + 1] = g[1];
						along[v] = (k + e) / SEG;
					}
				}
			}
		});

		const geo = new t.BufferGeometry();
		geo.setAttribute('position', new t.BufferAttribute(pos, 3));
		geo.setAttribute('aSeed', new t.BufferAttribute(seeds, 4));
		geo.setAttribute('aInfo', new t.BufferAttribute(info, 2));
		geo.setAttribute('aS', new t.BufferAttribute(along, 1));

		const mat = new t.ShaderMaterial({
			uniforms: particleUniforms,
			vertexShader: lineVS,
			fragmentShader: lineFS,
			transparent: true,
			blending: t.AdditiveBlending,
			depthTest: false,
			depthWrite: false
		});

		const lines = new t.LineSegments(geo, mat);
		lines.frustumCulled = false;
		lines.renderOrder = 2;
		world.add(lines);
	}


	// -----------------------------------------------------------------------
	//  Bloom (soft glow): scene -> bright pass -> blur at 1/2, 1/4, 1/8 size -> add back
	//  Done by hand because the three.js core build has no EffectComposer.
	// -----------------------------------------------------------------------
	let bloom = null;

	function setupBloom ()
	{
		if (BLOOM <= 0) return;

		const vs = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
		const mk = (fs, uniforms) => new t.ShaderMaterial({
			uniforms: uniforms, vertexShader: vs, fragmentShader: fs,
			depthTest: false, depthWrite: false, side: t.DoubleSide
		});

		const brightFS = `
			precision highp float;
			uniform sampler2D tDiffuse; uniform vec2 uTexel; uniform float uThr; varying vec2 vUv;
			void main(){
				vec3 c = texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, -0.5)).rgb
				       + texture2D(tDiffuse, vUv + uTexel * vec2( 0.5, -0.5)).rgb
				       + texture2D(tDiffuse, vUv + uTexel * vec2(-0.5,  0.5)).rgb
				       + texture2D(tDiffuse, vUv + uTexel * vec2( 0.5,  0.5)).rgb;
				c *= 0.25;
				float l = max(c.r, max(c.g, c.b));
				float k = max(l - uThr, 0.0) / max(l, 0.0001);
				gl_FragColor = vec4(c * k, 1.0);
			}`;

		const blurFS = `
			precision highp float;
			uniform sampler2D tDiffuse; uniform vec2 uDir; varying vec2 vUv;
			void main(){
				vec3 c = texture2D(tDiffuse, vUv).rgb * 0.2270270270;
				c += texture2D(tDiffuse, vUv + uDir * 1.3846153846).rgb * 0.3162162162;
				c += texture2D(tDiffuse, vUv - uDir * 1.3846153846).rgb * 0.3162162162;
				c += texture2D(tDiffuse, vUv + uDir * 3.2307692308).rgb * 0.0702702703;
				c += texture2D(tDiffuse, vUv - uDir * 3.2307692308).rgb * 0.0702702703;
				gl_FragColor = vec4(c, 1.0);
			}`;

		const compFS = `
			precision highp float;
			uniform sampler2D tScene; uniform sampler2D tB0; uniform sampler2D tB1; uniform sampler2D tB2;
			uniform float uStrength; varying vec2 vUv;
			void main(){
				vec3 c = texture2D(tScene, vUv).rgb;
				vec3 b = texture2D(tB0, vUv).rgb * 0.55 + texture2D(tB1, vUv).rgb * 0.85 + texture2D(tB2, vUv).rgb * 1.10;
				gl_FragColor = vec4(c + b * uStrength, 1.0);
			}`;

		bloom = {
			scene: new t.Scene(),
			cam: new t.OrthographicCamera(-1, 1, 1, -1, 0, 1),
			quad: null,
			bright: mk(brightFS, {tDiffuse: {value: null}, uTexel: {value: new t.Vector2()}, uThr: {value: 0.10}}),
			blur: mk(blurFS, {tDiffuse: {value: null}, uDir: {value: new t.Vector2()}}),
			comp: mk(compFS, {tScene: {value: null}, tB0: {value: null}, tB1: {value: null}, tB2: {value: null}, uStrength: {value: 0.9 * BLOOM}}),
			rtScene: null,
			lv: [],      // [{a, b}] blur ping-pong targets per level
		};
		bloom.quad = new t.Mesh(new t.PlaneGeometry(2, 2), bloom.bright);
		bloom.quad.frustumCulled = false;
		bloom.scene.add(bloom.quad);
	}

	function resizeBloom (width, height)
	{
		if (!bloom) return;

		const W = Math.max(2, Math.floor(width * pixR));
		const H = Math.max(2, Math.floor(height * pixR));
		const opts = {minFilter: t.LinearFilter, magFilter: t.LinearFilter, format: t.RGBAFormat};

		if (bloom.rtScene) bloom.rtScene.dispose();
		bloom.lv.forEach(l => { l.a.dispose(); l.b.dispose(); });
		bloom.lv = [];

		// the main target is multisampled (when WebGL2 is available) to keep the lines antialiased
		if (renderer.capabilities.isWebGL2 && t.WebGLMultisampleRenderTarget)
		{
			bloom.rtScene = new t.WebGLMultisampleRenderTarget(W, H, opts);
			bloom.rtScene.samples = 4;
		}
		else
		{
			bloom.rtScene = new t.WebGLRenderTarget(W, H, opts);
		}
		bloom.rtScene.depthBuffer = false;

		for (let i = 1; i <= 3; i++)
		{
			const w = Math.max(2, Math.floor(W / Math.pow(2, i)));
			const h = Math.max(2, Math.floor(H / Math.pow(2, i)));
			bloom.lv.push({
				a: new t.WebGLRenderTarget(w, h, opts),
				b: new t.WebGLRenderTarget(w, h, opts),
				w: w, h: h
			});
		}
	}

	function bloomPass (material, target)
	{
		bloom.quad.material = material;
		renderer.setRenderTarget(target);
		renderer.render(bloom.scene, bloom.cam);
	}

	function renderFrame ()
	{
		if (!bloom || !bloom.rtScene)
		{
			renderer.render(scene, camera);
			return;
		}

		// 1. the actual scene into an offscreen texture
		renderer.setRenderTarget(bloom.rtScene);
		renderer.render(scene, camera);

		// 2. bright pass into level 0, then each level is blurred and feeds the next one
		let src = bloom.rtScene;
		let thr = 0.10;
		for (let i = 0; i < bloom.lv.length; i++)
		{
			const l = bloom.lv[i];

			bloom.bright.uniforms.tDiffuse.value = src.texture;
			bloom.bright.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
			bloom.bright.uniforms.uThr.value = thr;
			bloomPass(bloom.bright, l.a);

			bloom.blur.uniforms.tDiffuse.value = l.a.texture;
			bloom.blur.uniforms.uDir.value.set(1 / l.w, 0);
			bloomPass(bloom.blur, l.b);

			bloom.blur.uniforms.tDiffuse.value = l.b.texture;
			bloom.blur.uniforms.uDir.value.set(0, 1 / l.h);
			bloomPass(bloom.blur, l.a);

			src = l.a;
			thr = 0.0;
		}

		// 3. scene + glow to the screen
		const cu = bloom.comp.uniforms;
		cu.tScene.value = bloom.rtScene.texture;
		cu.tB0.value = bloom.lv[0].a.texture;
		cu.tB1.value = bloom.lv[1].a.texture;
		cu.tB2.value = bloom.lv[2].a.texture;
		bloomPass(bloom.comp, null);
	}

	function setupWindowManager ()
	{
		windowManager = new WindowManager();
		windowManager.setWinShapeChangeCallback(updateWindowShape);
		windowManager.setWinChangeCallback(() => {});

		// this window's metadata (kept from the original example)
		windowManager.init({role: "dirac"});
	}

	function updateWindowShape (easing = true)
	{
		// nothing to ease: the world offset follows the real viewport position exactly,
		// otherwise the windows would disagree about where the particles are
		const sh = windowManager.getWinShape();
		sceneOffset = {x: -sh.x, y: -sh.y};
	}

	// -----------------------------------------------------------------------
	//  Physics + render loop
	// -----------------------------------------------------------------------
	function render ()
	{
		const now = getTime();
		const dt = clamp(now - lastT, 0.001, 0.1);
		lastT = now;

		windowManager.update();
		updateWindowShape(false);

		world.position.x = sceneOffset.x;
		world.position.y = sceneOffset.y;

		const wins = windowManager.getWindows();
		const nEnt = Math.min(2, wins.length);

		// --- follow the window of each particle (eased, so they feel like they have inertia)
		const follow = 1.0 - Math.pow(0.0005, dt);    // ~ frame-rate independent easing
		for (let i = 0; i < nEnt; i++)
		{
			const sh = wins[i].shape;
			const tx = sh.x + sh.w * 0.5;
			const ty = sh.y + sh.h * 0.5;
			const tr = 0.30 * Math.min(sh.w, sh.h);
			const e = ents[i];
			if (!e.init) { e.x = tx; e.y = ty; e.r = tr; e.init = true; }
			e.x += (tx - e.x) * follow;
			e.y += (ty - e.y) * follow;
			e.r += (tr - e.r) * follow;
		}
		for (let i = nEnt; i < 2; i++) ents[i].init = false;

		const e0 = ents[0], e1 = ents[1];
		const pair = nEnt === 2;

		let dx = e1.x - e0.x, dy = e1.y - e0.y;
		let dist = Math.max(Math.hypot(dx, dy), 1e-3);
		const sumR = e0.r + e1.r;
		const gap = dist - sumR;
		const overlap = -gap / sumR;                       // > 0 when the bodies interpenetrate

		// --- annihilation with hysteresis
		if (pair)
		{
			if (!annihilated && overlap > 0.30)
			{
				annihilated = true;
				burstStart = now;
				burstPos = {x: e0.x + dx * 0.5, y: e0.y + dy * 0.5};
				burstAng = Math.atan2(dy, dx) + Math.PI * 0.5;   // photons leave perpendicular to the approach
			}
			else if (annihilated && overlap < 0.05)
			{
				annihilated = false;                          // pair creation: the bodies regrow
			}
		}
		else
		{
			annihilated = false;
		}
		const annTarget = annihilated ? 1 : 0;
		const annRate = annTarget > ann ? 3.2 : 1.1;          // collapse fast, regrow slowly
		ann += (annTarget - ann) * (1.0 - Math.exp(-annRate * dt));

		// --- attraction: bodies lean toward each other as the filament forms
		const bridge = pair ? smoothstep(2.2 * sumR, 0.0, gap) * smoothstep(0.0, 0.25 * sumR, gap) * (1.0 - ann) : 0.0;
		let ax = 0, ay = 0;
		if (pair)
		{
			const lean = 0.20 * 0.5 * sumR * bridge * bridge;
			ax = dx / dist * lean;
			ay = dy / dist * lean;
		}

		// --- uniforms
		const u = particleUniforms;
		const breath0 = 1.0 + 0.018 * Math.sin(now * 2.1);
		const breath1 = 1.0 + 0.018 * Math.sin(now * 2.1 + Math.PI);
		const shrink = 1.0 - 0.88 * ann;

		const c0x = e0.x + ax, c0y = e0.y + ay;
		const c1x = e1.x - ax, c1y = e1.y - ay;
		const r0 = e0.r * shrink * breath0;
		const r1 = e1.r * shrink * breath1;

		u.uTime.value = now % 3600.0;
		u.uC0.value.set(c0x, c0y);
		u.uC1.value.set(c1x, c1y);
		u.uR0.value = r0;
		u.uR1.value = r1;
		u.uP1.value = pair ? 1 : 0;
		u.uBridge.value = bridge;
		u.uAnn.value = ann;
		u.uBurst.value = Math.min(now - burstStart, 99);
		u.uBurstPos.value.set(burstPos.x, burstPos.y);
		u.uBurstAng.value = burstAng;
		u.uView.value.set(-sceneOffset.x, -sceneOffset.y, window.innerWidth, window.innerHeight);

		// soft glows behind the bodies
		const mx = (c0x + c1x) * 0.5, my = (c0y + c1y) * 0.5;
		const cm = (i, cx, cy, r, intensity) =>
		{
			const g = glows[i];
			g.position.set(cx, cy, 0);
			g.scale.set(r * 4.2, r * 4.2, 1);
			g.material.uniforms.uIntensity.value = intensity;
		};
		const mid0 = ann * 0.85;
		const cx0 = c0x + (mx - c0x) * mid0, cy0 = c0y + (my - c0y) * mid0;
		const cx1 = c1x + (mx - c1x) * mid0, cy1 = c1y + (my - c1y) * mid0;
		cm(0, cx0, cy0, r0, 0.16 * (1.0 - 0.5 * ann));
		cm(1, cx1, cy1, r1, pair ? 0.14 * (1.0 - 0.5 * ann) : 0.0);

		// flash on annihilation
		const fAge = now - burstStart;
		const flash = (fAge >= 0 && fAge < 3.0) ? Math.exp(-fAge * 2.4) : 0.0;
		cm(2, burstPos.x, burstPos.y, (e0.r + e1.r) * (0.6 + fAge * 0.9), flash * 0.6);

		// HUD
		if (hud)
		{
			const idx = windowManager.getWindowIndexFromId(windowManager.getThisWindowID());
			const who = idx === 0 ? "e⁻  electrón (azul) · espín ↑"
				: idx === 1 ? "e⁺  positrón (rojo) · espín ↓"
				: "observador";
			let state = "partícula aislada: abre otra ventana";
			if (pair)
			{
				if (annihilated && ann > 0.5) state = "aniquilación  e⁻ + e⁺ → 2γ";
				else if (annihilated) state = "colapsando…";
				else if (bridge > 0.05) state = "par ligado · filamento espinorial";
				else state = "separados · mar de Dirac en reposo";
			}
			const txt = who + "\n" + state;
			if (hud.dataset.t !== txt) { hud.textContent = txt; hud.dataset.t = txt; }
		}

		renderFrame();
		requestAnimationFrame(render);
	}

	// resize the renderer to fit the window size
	function resize ()
	{
		let width = window.innerWidth;
		let height = window.innerHeight;

		camera = new t.OrthographicCamera(0, width, 0, height, -10000, 10000);
		camera.position.z = 2.5;
		camera.updateProjectionMatrix();
		renderer.setSize(width, height);
		resizeBloom(width, height);
	}
}
