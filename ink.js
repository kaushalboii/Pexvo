// Pexvo organic ink-field WebGL shader (inspired by blood-lang.org #cv-hero-gl)
// + sliding crimson underline tab indicator + scroll-reveal + interactive drop burst.

export function initInkField() {
  const cv = document.getElementById('cv-hero-gl');
  if (!cv) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  const gl = cv.getContext('webgl', { alpha: true, antialias: false, powerPreference: 'low-power' });
  if (!gl) return initInk2D(cv);

  const vertSrc = `
    attribute vec2 a_pos;
    void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
  `;
  const fragSrc = `
    precision mediump float;
    uniform vec2 u_res;
    uniform float u_time;
    uniform vec2 u_mouse;

    float hash(vec2 p) {
      return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
    }
    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
        f.y
      );
    }
    float fbm(vec2 p) {
      float v = 0.0;
      float a = 0.5;
      mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        v += a * noise(p);
        p = rot * p * 2.02;
        a *= 0.5;
      }
      return v;
    }
    void main() {
      vec2 uv = gl_FragCoord.xy / u_res.xy;
      vec2 p = (gl_FragCoord.xy - 0.5 * u_res.xy) / min(u_res.x, u_res.y);
      vec2 m = (u_mouse - 0.5) * 0.55;
      float t = u_time * 0.14;

      vec2 q = vec2(fbm(p * 1.45 + vec2(t, -t * 0.6)), fbm(p * 1.45 + vec2(3.2 - t * 0.5, 1.7 + t)));
      vec2 r = vec2(fbm(p * 1.7 + q * 1.8 + m + vec2(1.7, 9.2)), fbm(p * 1.7 + q * 1.8 - m + vec2(8.3, 2.8)));
      float f = fbm(p * 1.3 + r * 1.45 + t * 0.2);

      // Keep top-center readable while swirling deep obsidian crimson currents below & around
      float vignette = smoothstep(1.25, 0.12, length(p * vec2(0.75, 1.05)));
      float ink = smoothstep(0.42, 0.86, f) * vignette;
      float edge = smoothstep(0.46, 0.58, f) * (1.0 - smoothstep(0.58, 0.78, f)) * vignette;
      float cursorGlow = exp(-length(p - m * 1.25) * 3.0) * 0.14;

      vec3 ground = vec3(0.039, 0.039, 0.039); // #0a0a0a
      vec3 darkCrimson = vec3(0.32, 0.025, 0.07);
      vec3 brightCrimson = vec3(0.863, 0.122, 0.227); // #dc1f3a

      vec3 col = ground;
      col = mix(col, darkCrimson, ink * 0.62);
      col += brightCrimson * (edge * 0.28 + cursorGlow);

      // Subtle bottom fade into #0a0a0a
      col = mix(ground, col, smoothstep(0.0, 0.18, uv.y));
      gl_FragColor = vec4(col, 1.0);
    }
  `;

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return null;
    return sh;
  }

  const vs = compile(gl.VERTEX_SHADER, vertSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
  if (!vs || !fs) return initInk2D(cv);

  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return initInk2D(cv);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(prog);

  const uRes = gl.getUniformLocation(prog, 'u_res');
  const uTime = gl.getUniformLocation(prog, 'u_time');
  const uMouse = gl.getUniformLocation(prog, 'u_mouse');

  let mx = 0.5, my = 0.5, tx = 0.5, ty = 0.5;
  window.addEventListener('pointermove', (e) => {
    tx = e.clientX / Math.max(window.innerWidth, 1);
    ty = 1.0 - e.clientY / Math.max(window.innerHeight, 1);
  }, { passive: true });

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(1, Math.floor(cv.offsetWidth * dpr));
    const h = Math.max(1, Math.floor(cv.offsetHeight * dpr));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
      gl.viewport(0, 0, w, h);
    }
  }

  let running = true;
  document.addEventListener('visibilitychange', () => { running = !document.hidden; });

  const t0 = performance.now();
  function frame(now) {
    if (running) {
      resize();
      mx += (tx - mx) * 0.04;
      my += (ty - my) * 0.04;
      gl.uniform2f(uRes, cv.width, cv.height);
      gl.uniform1f(uTime, (now - t0) * 0.001);
      gl.uniform2f(uMouse, mx, my);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    requestAnimationFrame(frame);
  }
  resize();
  requestAnimationFrame(frame);
}

function initInk2D(cv) {
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  let w = 0, h = 0, t = 0;
  function resize() {
    w = cv.width = cv.offsetWidth || window.innerWidth;
    h = cv.height = cv.offsetHeight || 600;
  }
  function frame() {
    t += 0.008;
    ctx.clearRect(0, 0, w, h);
    const cx = (0.5 + Math.sin(t) * 0.1) * w;
    const cy = (0.45 + Math.cos(t * 0.8) * 0.1) * h;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.min(w, h) * 0.72);
    g.addColorStop(0, 'rgba(220,31,58,0.18)');
    g.addColorStop(0.55, 'rgba(110,12,28,0.08)');
    g.addColorStop(1, 'rgba(10,10,10,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    requestAnimationFrame(frame);
  }
  resize();
  window.addEventListener('resize', resize, { passive: true });
  requestAnimationFrame(frame);
}

export function initSlidingTabLines() {
  document.querySelectorAll('.bs-tabs[data-slide]').forEach((group) => {
    const line = group.querySelector('.bs-tab-line');
    const btns = [...group.querySelectorAll('button')];
    if (!line || btns.length === 0) return;

    function move(btn, instant = false) {
      if (!btn) return;
      const gr = group.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      if (instant) line.style.transition = 'none';
      else line.style.transition = 'transform 260ms cubic-bezier(.22,1,.36,1), width 260ms cubic-bezier(.22,1,.36,1)';
      line.style.width = `${br.width}px`;
      line.style.transform = `translateX(${br.left - gr.left}px)`;
    }

    const active = group.querySelector('.active') || btns[0];
    requestAnimationFrame(() => move(active, true));
    window.addEventListener('resize', () => move(group.querySelector('.active') || btns[0], true), { passive: true });

    btns.forEach((b) => {
      b.addEventListener('click', () => {
        btns.forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        move(b, false);
      });
    });
  });
}

export function initRevealAnimations() {
  const els = document.querySelectorAll('.bs-reveal');
  if (!('IntersectionObserver' in window)) {
    els.forEach((el) => el.classList.add('is-in'));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (e.isIntersecting) {
        e.target.classList.add('is-in');
        io.unobserve(e.target);
      }
    });
  }, { threshold: 0.1 });
  els.forEach((el) => io.observe(el));
}

export function initDropPulse() {
  const drop = document.getElementById('bs-drop-mark');
  if (!drop) return;
  drop.addEventListener('click', () => {
    drop.classList.remove('bs-drip');
    void drop.offsetWidth;
    drop.classList.add('bs-drip');
  });
}
