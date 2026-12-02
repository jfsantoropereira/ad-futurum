// Init script: account GPU texture and renderbuffer bytes, and keep fragment shader sources.
(() => {
  const P = WebGL2RenderingContext.prototype;
  const M = (window.__glmem = { tex: new Map(), rb: new Map(), shaders: [], id: 0 });
  const bound = new Map(); // gl target -> texture
  let rbBound = null;
  const C = WebGL2RenderingContext;
  const bpp = (fmt, type) => {
    switch (fmt) {
      case C.R8: case C.LUMINANCE: case C.ALPHA: return 1;
      case C.RG8: case C.R16F: case C.DEPTH_COMPONENT16: case C.LUMINANCE_ALPHA: return 2;
      case C.RGB8: case C.SRGB8: return 3;
      case C.RGBA8: case C.SRGB8_ALPHA8: case C.R32F: case C.RG16F: case C.DEPTH_COMPONENT24: case C.DEPTH24_STENCIL8: case C.DEPTH_COMPONENT32F: case C.R11F_G11F_B10F: case C.RGB10_A2: return 4;
      case C.RGBA16F: case C.RG32F: return 8;
      case C.RGB16F: return 6;
      case C.RGB32F: return 12;
      case C.RGBA32F: return 16;
      case C.RGBA: return type === C.FLOAT ? 16 : type === C.HALF_FLOAT ? 8 : 4;
      case C.RGB: return type === C.FLOAT ? 12 : 3;
      case C.DEPTH_COMPONENT: return 4;
      case C.DEPTH_STENCIL: return 4;
      default: return 4;
    }
  };
  const key = (t) => { if (!t) return null; if (!t.__id) t.__id = ++M.id; return t.__id; };
  const bt = P.bindTexture;
  P.bindTexture = function (target, tex) { bound.set(target, tex); return bt.call(this, target, tex); };
  const faceTarget = (target) => (target >= C.TEXTURE_CUBE_MAP_POSITIVE_X && target <= C.TEXTURE_CUBE_MAP_NEGATIVE_Z ? C.TEXTURE_CUBE_MAP : target);
  const ti = P.texImage2D;
  P.texImage2D = function (target, level, ifmt, a, b, c, d, e) {
    let w, h, type;
    if (typeof a === 'number' && typeof b === 'number' && typeof d === 'number') { w = a; h = b; type = e; }
    else { const src = arguments[arguments.length - 1]; w = src?.width || src?.videoWidth || 0; h = src?.height || src?.videoHeight || 0; type = arguments[4]; }
    const t = bound.get(faceTarget(target));
    const k = key(t);
    if (k) { const rec = M.tex.get(k) || { levels: {} }; rec.levels[target + ':' + level] = w * h * bpp(ifmt, type); rec.w = Math.max(rec.w || 0, level === 0 ? w : 0); rec.h = Math.max(rec.h || 0, level === 0 ? h : 0); rec.fmt = ifmt; M.tex.set(k, rec); }
    return ti.apply(this, arguments);
  };
  const ts = P.texStorage2D;
  P.texStorage2D = function (target, levels, ifmt, w, h) {
    const k = key(bound.get(target));
    if (k) { let s = 0, ww = w, hh = h; for (let i = 0; i < levels; i++) { s += ww * hh * bpp(ifmt); ww = Math.max(1, ww >> 1); hh = Math.max(1, hh >> 1); } M.tex.set(k, { levels: { all: s * (target === C.TEXTURE_CUBE_MAP ? 6 : 1) }, w, h, fmt: ifmt }); }
    return ts.apply(this, arguments);
  };
  const ts3 = P.texStorage3D;
  P.texStorage3D = function (target, levels, ifmt, w, h, dd) {
    const k = key(bound.get(target));
    if (k) { let s = 0, ww = w, hh = h; for (let i = 0; i < levels; i++) { s += ww * hh * dd * bpp(ifmt); ww = Math.max(1, ww >> 1); hh = Math.max(1, hh >> 1); } M.tex.set(k, { levels: { all: s }, w, h, d: dd, fmt: ifmt }); }
    return ts3.apply(this, arguments);
  };
  const ti3 = P.texImage3D;
  P.texImage3D = function (target, level, ifmt, w, h, dd, border, fmt, type) {
    const k = key(bound.get(target));
    if (k) { const rec = M.tex.get(k) || { levels: {} }; rec.levels[level] = w * h * dd * bpp(ifmt, type); M.tex.set(k, rec); }
    return ti3.apply(this, arguments);
  };
  const gm = P.generateMipmap;
  P.generateMipmap = function (target) {
    const k = key(bound.get(target)); const rec = k && M.tex.get(k);
    if (rec) rec.mip = true;
    return gm.apply(this, arguments);
  };
  const dt = P.deleteTexture;
  P.deleteTexture = function (t) { if (t?.__id) M.tex.delete(t.__id); return dt.apply(this, arguments); };
  const brb = P.bindRenderbuffer;
  P.bindRenderbuffer = function (target, rb) { rbBound = rb; return brb.apply(this, arguments); };
  const rbs = P.renderbufferStorage;
  P.renderbufferStorage = function (target, fmt, w, h) { const k = key(rbBound); if (k) M.rb.set(k, w * h * bpp(fmt)); return rbs.apply(this, arguments); };
  const rbsm = P.renderbufferStorageMultisample;
  P.renderbufferStorageMultisample = function (target, samples, fmt, w, h) { const k = key(rbBound); if (k) M.rb.set(k, w * h * bpp(fmt) * Math.max(1, samples)); return rbsm.apply(this, arguments); };
  const drb = P.deleteRenderbuffer;
  P.deleteRenderbuffer = function (rb) { if (rb?.__id) M.rb.delete(rb.__id); return drb.apply(this, arguments); };
  const ss = P.shaderSource;
  P.shaderSource = function (sh, src) { if (/gl_FragColor|out highp vec4 pc_fragColor|pc_fragColor/.test(src) || /void main/.test(src) && /fragColor/.test(src)) { M.shaders.push(src); if (M.shaders.length > 300) M.shaders.shift(); } return ss.apply(this, arguments); };
  window.__glmemSummary = () => {
    let tex = 0, big = [];
    for (const [k, r] of M.tex) { let s = 0; for (const v of Object.values(r.levels)) s += v; if (r.mip && !r.levels.all) s *= 4 / 3; tex += s; big.push([k, r.w, r.h, r.d || 1, r.fmt, Math.round(s / 1024)]); }
    let rb = 0; for (const v of M.rb.values()) rb += v;
    big.sort((a, b) => b[5] - a[5]);
    return { texMB: +(tex / 1048576).toFixed(1), rbMB: +(rb / 1048576).toFixed(1), count: M.tex.size, top: big.slice(0, 12) };
  };
})();
