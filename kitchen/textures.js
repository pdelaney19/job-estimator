/* Material textures drawn in code: granite & quartz, carpet, tile, brick and stone veneer.
   Shared by the Kitchen Designer (kitchen-planner.html) and the 3D room view (index.html). No other libraries needed.
   Every pattern repeats with no seam; TX.P[kind] is how many inches one repeat covers. */
const TX = (() => {
  const mod = (a, n) => ((a % n) + n) % n, clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  const step = (a, b, v) => { v = clamp01((v - a)/(b - a)); return v*v*(3 - 2*v); };
  const hash = (a, b, s) => { let h = Math.imul(a, 374761393) + Math.imul(b, 668265263) + Math.imul(s, 1442695041) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0)/4294967296; };
  const rgb = c => [1, 3, 5].map(i => parseInt(c.slice(i, i+2), 16));
  // smooth noise on a repeating grid; u and v repeat every 1
  const noise = (u, v, fx, fy, s) => {
    const x = u*fx, y = v*fy, i = Math.floor(x), j = Math.floor(y); let a = x - i, b = y - j; a = a*a*(3 - 2*a); b = b*b*(3 - 2*b);
    const i0 = mod(i, fx), i1 = mod(i+1, fx), j0 = mod(j, fy), j1 = mod(j+1, fy);
    return (hash(i0, j0, s)*(1-a) + hash(i1, j0, s)*a)*(1-b) + (hash(i0, j1, s)*(1-a) + hash(i1, j1, s)*a)*b;
  };
  const fbm = (u, v, fx, fy, s, o) => { let t = 0, a = 1, n = 0; for (let k = 0; k < o; k++){ t += a*noise(u, v, fx, fy, s+k); n += a; a *= 0.5; fx *= 2; fy *= 2; } return t/n; };
  // nearest random point on a repeating grid: C.id (0..1), C.f1 / C.f2 = distance to the nearest two, in grid cells
  const C = {id:0, f1:0, f2:0};
  const cell = (u, v, fx, fy, s, jit) => {
    const x = u*fx, y = v*fy, i = Math.floor(x), j = Math.floor(y); let f1 = 9, f2 = 9, id = 0;
    for (let q = -1; q < 2; q++) for (let p = -1; p < 2; p++){
      const a = mod(i+p, fx), b = mod(j+q, fy), h = hash(a, b, s), dx = i+p + 0.5 + (h-0.5)*jit - x, dy = j+q + 0.5 + (hash(a, b, s+7)-0.5)*jit - y, d = dx*dx + dy*dy;
      if (d < f1){ f2 = f1; f1 = d; id = hash(a, b, s+13); } else if (d < f2) f2 = d;
    }
    C.id = id; C.f1 = Math.sqrt(f1); C.f2 = Math.sqrt(f2);
  };
  // o = the pixel being worked on: color r g b (0..255) and height h (0..1), used to shade edges
  const o = {r:0, g:0, b:0, h:0};
  const set = c => { o.r = c[0]; o.g = c[1]; o.b = c[2]; }, mixTo = (c, k) => { o.r += (c[0]-o.r)*k; o.g += (c[1]-o.g)*k; o.b += (c[2]-o.b)*k; }, lum = k => { o.r *= k; o.g *= k; o.b *= k; };
  function render(fn, P, w, h, ppi, relief){
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h; const g = cv.getContext('2d'), im = g.createImageData(w, h), D = im.data, H = relief ? new Float32Array(w*h) : null, px = P*ppi;
    for (let y = 0, k = 0; y < h; y++) for (let x = 0; x < w; x++, k++){ o.h = 0; fn(x/px, y/px); const q = k*4; D[q] = o.r; D[q+1] = o.g; D[q+2] = o.b; D[q+3] = 255; if (H) H[k] = o.h; }
    if (H){ const s = Math.max(1, Math.round(ppi*0.12));   // light from the upper left
      for (let y = 0, k = 0; y < h; y++) for (let x = 0; x < w; x++, k++){ const e = 1 + relief*Math.max(-0.7, Math.min(0.5, H[k] - H[mod(y-s, h)*w + mod(x-s, w)])), q = k*4; D[q] *= e; D[q+1] *= e; D[q+2] *= e; } }
    g.putImageData(im, 0, 0); return cv;
  }

  /* ---- granite and quartz: [id, name, look, main color, other colors...] ---- */
  const STONES = {
    granite:{name:'Granite', list:[
      ['g-stormy','Stormy Night','flow','#45474a','#1f2123','#7d8082','#8c7a5c','#5d4c41','#a9a69e'],
      ['g-absblack','Absolute Black','fine','#1b1c1e','#26282a','#121315'],
      ['g-blackpearl','Black Pearl','speck','#26292c','#121415','#434a4e','#5d676b'],
      ['g-ubatuba','Uba Tuba','speck','#2a2f28','#151813','#434d3a','#6e6644'],
      ['g-galaxy','Black Galaxy','fine','#17181a','#202123','#b59a68'],
      ['g-steel','Steel Gray','speck','#55585b','#3c3f42','#717578','#85898c'],
      ['g-bluepearl','Blue Pearl','speck','#4d5863','#323a43','#6d8093','#8fa0ae'],
      ['g-azul','Azul Platino','speck','#a3a6ab','#777b83','#c3c6c9','#8b93a0'],
      ['g-newcal','New Caledonia','speck','#8d8a86','#625f5c','#aeaaa5','#77736f'],
      ['g-luna','Luna Pearl','speck','#c3c0bb','#8a8784','#dedbd6','#aea59d'],
      ['g-whiteice','White Ice','flow','#dddddb','#a9acae','#f1f1ef','#8d9093','#c6c8c9','#9b9ea0'],
      ['g-alaska','Alaska White','flow','#d9d5ce','#aaa59e','#efece6','#86817b','#bfb09d','#8f8a85'],
      ['g-colonial','Colonial White','speck','#ddd5c5','#aa9f8d','#eee8dc','#82605a'],
      ['g-antico','Bianco Antico','flow','#cfc8c0','#a49c95','#e6e1da','#93817a','#b8a59b','#8d827c'],
      ['g-river','River White','flow','#e2dfda','#bdb9b4','#f3f1ee','#a4777a','#cdc9c3','#a9a5a0'],
      ['g-dallas','Dallas White','speck','#d6d0c5','#938c83','#ebe6dc','#a58c80'],
      ['g-typhoon','Typhoon Bordeaux','flow','#cbb7a3','#a0766a','#e0d2c0','#877468','#b3947a','#8f5d53'],
      ['g-delicatus','Delicatus','flow','#ddd3c0','#8d8478','#eee7d9','#bda785','#a89d8e','#6f675e'],
      ['g-stcecilia','St. Cecilia','speck','#cdb68c','#8c7354','#e1d2b1','#9d7a5e'],
      ['g-santacec','Santa Cecilia Light','speck','#d9c9a6','#a2906f','#eadfc5','#b0957a'],
      ['g-giallo','Giallo Ornamental','speck','#d3bf9b','#a88d68','#e4d6ba','#8f7a62'],
      ['g-venetian','New Venetian Gold','speck','#cfb585','#9b7b54','#e0cca2','#84694f'],
      ['g-crema','Crema Bordeaux','flow','#c6a281','#975c49','#dcc2a5','#7d6250','#b28361','#8a5341'],
      ['g-tan','Tan Brown','speck','#4a372f','#271e1a','#694639','#5a504b'],
      ['g-baltic','Baltic Brown','speck','#5e493b','#342821','#7f6550','#93785c']]},
    quartz:{name:'Quartz', list:[
      ['q-purewhite','Pure White','fine','#f4f4f2','#eeeeec','#fafaf9'],
      ['q-calgold','Calacatta Gold','vein','#f4f2ed','#b3aea6','#cdb68d'],
      ['q-callaza','Calacatta Laza','vein','#f4f3f0','#a5a39f','#c9b79d'],
      ['q-calclassic','Calacatta Classic','vein','#f3f3f1','#9ea2a5','#c3c6c8'],
      ['q-calblack','Calacatta Black (bold vein)','vein','#f4f4f2','#55585c','#96999c'],
      ['q-carrara','Carrara White','softvein','#ebebe9','#b0b4b7','#cbced0'],
      ['q-statuario','Statuario','vein','#f3f3f1','#888d92','#b2b6b9'],
      ['q-sparkwhite','Sparkling White','fine','#eeeeeb','#dededb','#ffffff'],
      ['q-frost','Frost White','fine','#ececea','#e2e2df','#f8f8f6'],
      ['q-swan','White Swan','speck','#eae7e1','#d6d2ca','#f5f3ef','#e0dbd2'],
      ['q-ivory','Ivory Cream','fine','#e8dfcd','#dfd4be','#f3ecdf'],
      ['q-taupe','Warm Taupe','fine','#b9ab9a','#ab9d8c','#c9bcac'],
      ['q-taj','Taj (warm white, gold vein)','softvein','#ece4d6','#cdb48e','#dccdb3'],
      ['q-fog','Fog Gray','fine','#c6c7c6','#bbbcbb','#d2d3d2'],
      ['q-concrete','Concrete Gray','softvein','#a8a8a5','#959693','#b8b8b5'],
      ['q-stormgray','Storm Gray','fine','#7d8083','#707376','#8d9093'],
      ['q-charcoal','Charcoal Soapstone','softvein','#45484a','#7f8386','#5f6366'],
      ['q-marquina','Midnight Marquina (black, white vein)','vein','#1d1e20','#c4c4c2','#6f7173'],
      ['q-sparkblack','Sparkling Black','fine','#1c1d1f','#262729','#7f8286'],
      ['q-jet','Jet Black','fine','#17181a','#1c1d1f','#111213'],
      ['q-navy','Deep Navy','fine','#28344a','#232e42','#313e55']]}
  };
  const STONE_BY = {}; Object.values(STONES).forEach(g => g.list.forEach(s => { STONE_BY[s[0]] = {id:s[0], name:s[1], look:s[2], color:s[3], more:s.slice(4), kind:g.name}; }));
  const STONE_P = 72;
  function stoneFn(id){
    const s = STONE_BY[id], b = rgb(s.color), m = s.more.map(rgb); let sd = 3; for (const ch of id) sd = (sd*31 + ch.charCodeAt(0)) % 9973;
    // small mineral grains, pulled out of round by a little noise
    const grain = (u, v, k) => { const wu = u + (noise(u, v, 220, 220, sd+1)-0.5)*0.004, wv = v + (noise(u, v, 220, 220, sd+2)-0.5)*0.004;
      cell(wu, wv, 170, 170, sd+3, 1); if (C.id > 0.66) mixTo(m[C.id > 0.9 && m[2] ? 2 : C.id > 0.78 ? 1 : 0], k*0.75);
      cell(wu, wv, 380, 380, sd+4, 1); const q = C.id; if (q < 0.26) mixTo(m[0], k); else if (q < 0.5) mixTo(m[1], k); else if (q < 0.6 && m[2]) mixTo(m[2], k); };
    if (s.look==='fine') return (u, v) => { set(b); cell(u, v, 520, 520, sd, 1); if (C.id < 0.05) mixTo(m[1], 0.65*(1 - step(0.25, 0.6, C.f1))); else if (C.id > 0.6) mixTo(m[0], 0.4); lum(1 + (fbm(u, v, 5, 5, sd+5, 2)-0.5)*0.03); };
    if (s.look==='speck') return (u, v) => { set(b); grain(u, v, 0.5); lum(1 + (fbm(u, v, 6, 6, sd+8, 3)-0.5)*0.16); };
    if (s.look==='flow') return (u, v) => {
      const q = fbm(u, v, 2, 2, sd+20, 3)-0.5, q2 = fbm(u, v, 3, 3, sd+30, 3)-0.5, a = u - v + q*0.3, c = u + v + q2*0.3;
      const t = fbm(a, c, 7, 1, sd+40, 5), t2 = fbm(a, c, 9, 2, sd+50, 5), t3 = fbm(a, c, 7, 2, sd+60, 4);
      set(b); mixTo(m[0], step(0.47, 0.72, t)*0.5); mixTo(m[1], step(0.5, 0.78, t2)*0.42); mixTo(m[2], step(0.52, 0.8, t3)*0.36); mixTo(m[3], step(0.54, 0.8, 1-t)*0.36);
      mixTo(m[4], Math.exp(-Math.pow((t2-0.46)/0.012, 2))*0.4*step(0.4, 0.6, t3)); grain(u, v, 0.2); };
    const soft = s.look==='softvein';
    return (u, v) => {   // marble look: a few fine veins that fade in and out, over a faintly cloudy background
      const q = fbm(u, v, 3, 3, sd+20, 5)-0.5, q2 = fbm(u, v, 3, 3, sd+30, 5)-0.5, a = u - v + q*0.34, c = u + v + q2*0.34;
      const n = Math.abs(noise(a, c, 3, 1, sd+40)-0.5), n2 = Math.abs(noise(a, c, 5, 3, sd+50)-0.5), f = step(0.38, 0.62, fbm(u, v, 3, 3, sd+60, 2)), f2 = step(0.42, 0.66, fbm(u, v, 5, 5, sd+70, 2));
      set(b); lum(1 + (fbm(u, v, 4, 4, sd+80, 4)-0.5)*(soft ? 0.09 : 0.045));
      const k = soft ? 0.5 : 1; mixTo(m[1], Math.exp(-Math.pow(n/0.085, 2))*0.3*f); mixTo(m[0], Math.exp(-Math.pow(n/(soft ? 0.02 : 0.016), 2))*0.72*k*(0.25 + 0.75*f));
      mixTo(m[soft ? 0 : 1], Math.exp(-Math.pow(n2/0.014, 2))*0.42*f2); };
  }
  const stoneCanvas = (id, N) => render(stoneFn(id), STONE_P, N, N, N/STONE_P, 0);
  const IMG = {};
  const stoneImg = (id, w, h) => { if (!STONE_BY[id]) return ''; const k = [id, w, h].join(); return IMG[k] || (IMG[k] = render(stoneFn(id), STONE_P, w, h, w/22, 0).toDataURL('image/jpeg', 0.88)); };

  /* ---- layouts: each sets L.d = inches to the nearest joint and L.id = a random number for that piece ---- */
  const L = {d:0, id:0, u:0, v:0};
  const idAt = (cx, cy, P) => { L.id = hash(Math.round(mod(cx, P)*8) % Math.round(P*8), Math.round(mod(cy, P)*8) % Math.round(P*8), 5); };
  const grid = (w, h, off) => (x, y, P) => { const r = Math.floor(y/h), X = x - r*(off || 0), c = Math.floor(X/w), a = X - c*w, b = y - r*h; L.d = Math.min(a, w-a, b, h-b); L.u = a/w; L.v = b/h; idAt((c+0.5)*w + r*(off || 0), (r+0.5)*h, P); };
  const herring = (x, y, P) => { const W = P/(Math.SQRT2*9), n = 3, X = (x+y)/Math.SQRT2/W, Y = (x-y)/Math.SQRT2/W, i = Math.floor(X), j = Math.floor(Y), k = mod(i-j, 2*n);
    let x0, y0, w, h; if (k < n){ x0 = i-k; y0 = j; w = n; h = 1; } else { x0 = i; y0 = j-(2*n-1-k); w = 1; h = n; }
    const a = X-x0, b = Y-y0; L.d = Math.min(a, w-a, b, h-b)*W; const cx = (x0+w/2)*W, cy = (y0+h/2)*W; idAt((cx+cy)/Math.SQRT2, (cx-cy)/Math.SQRT2, P); };
  const chevron = (x, y, P) => { const W = 4, T = 2, c = Math.floor(x/W), a = x - c*W, yy = y + (mod(c, 2) ? a : W-a), r = Math.floor(yy/T), b = yy - r*T; L.d = Math.min(a, W-a, Math.min(b, T-b)*0.707); L.id = hash(mod(c, P/W), mod(r, P/T), 5); };
  const basket = (x, y, P) => { const B = 4, i = Math.floor(x/B), j = Math.floor(y/B); let a = x - i*B, b = y - j*B; if (mod(i+j, 2)) [a, b] = [b, a]; const s = Math.floor(b/2), q = b - s*2; L.d = Math.min(a, B-a, q, 2-q); L.id = hash(mod(i, P/B), mod(j, P/B)*2+s, 5); };
  const hexes = (nx, ny, round) => (x, y, P) => { const w = P/nx, h = P/ny, k = w*0.8660254/h; let f1 = 99, f2 = 99, bi = 0, bj = 0; const j0 = Math.floor(y/h);
    for (let j = j0-1; j < j0+3; j++){ const o2 = mod(j, 2)*w/2, i0 = Math.round((x-o2)/w); for (let i = i0-1; i < i0+2; i++){ const d = Math.hypot(i*w+o2-x, (j*h-y)*k); if (d < f1){ f2 = f1; f1 = d; bi = i; bj = j; } else if (d < f2) f2 = d; } }
    L.d = round ? w/2 - f1 : (f2-f1)/2; L.id = hash(mod(bi, nx), mod(bj, ny), 5); };
  const scallop = (x, y, P) => { const W = 4, R = 2; const j0 = Math.floor(y/R); for (let j = j0-1; j < j0+3; j++){ const o2 = mod(j, 2)*W/2, i = Math.round((x-o2)/W), d = Math.hypot(i*W+o2-x, j*R-y); if (d < R){ L.d = R-d; L.id = hash(mod(i, P/W), mod(j, P/R), 5); return; } } L.d = 0; };
  // rows of random-length stones; two = tall rows are sometimes split into two courses
  const rows = (P, h0, h1, l0, l1, sd, two) => { const R = []; let y = 0, n = 0; while (y < P){ let h = h0 + hash(n, 1, sd)*(h1-h0); if (P-y-h < h0) h = P-y; const S = []; let x = 0, q = 0; const off = hash(n, 2, sd)*P;
      while (x < P){ let w = l0 + hash(n*97+q, 3, sd)*(l1-l0); if (P-x-w < l0) w = P-x; const sp = two && h > h0*1.35 && hash(n*97+q, 4, sd) > 0.62 ? h*(0.38 + hash(n*97+q, 6, sd)*0.24) : 0; S.push([x, w, hash(n*97+q, 5, sd), sp]); x += w; q++; } R.push({y, h, S, off}); y += h; n++; }
    return (x, y) => { let r = R[0]; for (const t of R) if (y >= t.y) r = t; const X = mod(x-r.off, P); let s = r.S[0]; for (const t of r.S) if (X >= t[0]) s = t; let a = X-s[0], b = y-r.y, h = r.h, id = s[2]; if (s[3]){ if (b < s[3]) h = s[3]; else { b -= s[3]; h -= s[3]; id = mod(id*7.3, 1); } }
      L.d = Math.min(a, s[1]-a, b, h-b); L.id = id; L.u = a/s[1]; L.v = b/h; }; };
  const pebble = (fx, fy, sd, jit, warp) => (x, y, P) => { const u = x/P, v = y/P; cell(u + (noise(u, v, 24, 24, sd+1)-0.5)*warp, v + (noise(u, v, 24, 24, sd+2)-0.5)*warp, fx, fy, sd, jit); L.d = (C.f2-C.f1)*0.5*P/Math.max(fx, fy); L.id = C.id; };

  /* ---- kinds: P inches per repeat, lay = layout, j = half joint, bev = rounded edge, face = surface, vary = piece-to-piece shade, rel = edge shading ---- */
  const K = {
    subway:{P:24, lay:grid(6,3,3)}, large:{P:24, lay:grid(12,4,6)}, stacked:{P:24, lay:grid(2,8,0)}, square:{P:24, lay:grid(4,4,0)}, mosaic:{P:24, lay:grid(1,1,0), j:0.05, vary:0.12},
    herring:{P:24, lay:herring}, chevron:{P:24, lay:chevron}, basket:{P:24, lay:basket}, hex:{P:24, lay:hexes(7,8)}, penny:{P:24, lay:hexes(24,28,1), j:0.05, bev:0.15}, scallop:{P:24, lay:scallop},
    zellige:{P:24, lay:grid(4,4,0), j:0.05, bev:0.25, face:'glaze', vary:0.22, rel:0.5},
    marble:{P:48, lay:grid(24,12,12), j:0.05, bev:0.06, face:'marble', vary:0.04}, hexmarble:{P:24, lay:hexes(7,8), j:0.05, bev:0.06, face:'marble', vary:0.08},
    trav:{P:48, lay:grid(24,12,12), j:0.07, bev:0.12, face:'trav', vary:0.1}, terra:{P:48, lay:grid(12,12,0), j:0.2, bev:0.35, face:'clay', vary:0.2, rel:0.5},
    slate:{P:48, lay:grid(24,12,12), j:0.08, bev:0.1, face:'slate', vary:0.16, rel:0.5}, check:{P:48, lay:grid(12,12,0), j:0.05, bev:0.06, face:'check', vary:0.03},
    tile12:{P:48, lay:grid(12,12,0), j:0.07, bev:0.08, vary:0.05}, tile18:{P:72, lay:grid(18,18,0), j:0.07, bev:0.08, vary:0.05}, tile24:{P:48, lay:grid(24,24,0), j:0.07, bev:0.08, vary:0.05}, tile1224:{P:48, lay:grid(24,12,12), j:0.07, bev:0.08, vary:0.06},
    brick:{P:48, lay:grid(8,48/18,4), j:0.19, bev:0.22, face:'clay', vary:0.32, rel:0.55},
    ledge:{P:48, lay:rows(48,1.1,2.6,5,15,3), j:0.04, bev:0.22, face:'rock', vary:0.42, rel:0.75, step:1}, castle:{P:48, lay:rows(48,4,8,7,15,4,1), j:0.22, bev:0.55, face:'rock', vary:0.32, rel:0.6},
    field:{P:48, lay:pebble(6,7,21,0.85,0.03), j:0.24, bev:0.8, face:'rock', vary:0.4, rel:0.6}, river:{P:48, lay:pebble(10,12,22,0.7,0.012), j:0.28, bev:1.3, face:'smooth', vary:0.42, rel:0.6}, flag:{P:48, lay:pebble(3,4,24,0.8,0.05), j:0.25, bev:0.3, face:'slate', vary:0.26, rel:0.5},
    plush:{P:48, face:"plush", rel:0.16}, loop:{P:24, face:"loop", rel:0.3}, frieze:{P:48, face:"frieze", rel:0.22}
  };
  K.stone = K.ledge;
  function kindFn(kind, c1, c2){
    const t = K[kind], P = t.P, a = rgb(c1), g = rgb(c2), j = t.j ?? 0.07, bev = t.bev ?? 0.1, vary = t.vary ?? 0.06, f = t.face, warm = [168,140,108], cool = [120,128,136];
    if (f==='plush' || f==='frieze' || f==='loop') return (u, v) => {
      // carpet: thousands of yarn tufts, with broad soft shading where the pile leans different ways
      set(a); const lean = (fbm(u, v, 4, 4, 11, 3)-0.5)*0.07 + (fbm(u, v, 40, 40, 12, 3)-0.5)*0.2;
      if (f==='loop'){ const n = 64, r = Math.floor(v*n), x = u*n + (mod(r, 2) ? 0.5 : 0), i = Math.floor(x), p = x-i-0.5, q = v*n-r-0.5, id = hash(mod(i, n), mod(r, n), 31), d = Math.sqrt(p*p*1.1 + q*q*1.5); o.h = 1-d*1.5; if (id > 0.8) mixTo(g, 0.45); lum((1.1 - d*0.62)*(0.94 + id*0.12) + lean*0.5); return; }
      const w = f==='frieze' ? 0.012 : 0.006, n = f==='frieze' ? 150 : 230; cell(u + (noise(u, v, 90, 90, 13)-0.5)*w, v + (noise(u, v, 90, 90, 14)-0.5)*w, n, n, 15, 1);
      const id = C.id; o.h = 1-C.f1; if (f==='frieze' && id > 0.7) mixTo(g, 0.5); lum((1.1 - C.f1*0.3)*(0.93 + id*0.14)*(0.9 + noise(u, v, 520, 200, 16)*0.2)*(0.97 + hash(Math.round(u*4096), Math.round(v*4096), 3)*0.06) + lean); };
    return (u, v) => {
      t.lay(u*P, v*P, P); const id = L.id, id2 = mod(id*13.7, 1), d = L.d + (f==='rock' || f==='clay' || f==='smooth' ? (noise(u, v, 96, 96, 41)-0.5)*0.16 : 0);
      if (d < j){ set(g); lum(0.93 + noise(u, v, 256, 256, 42)*0.1); o.h = 0; return; }
      const e = clamp01((d-j)/bev); o.h = Math.sqrt(e)*(t.step ? 0.6 + id*0.5 : 1); set(f==='check' && (Math.floor(u*4) + Math.floor(v*4)) % 2 ? g : a);
      let k = 1 + (id-0.5)*vary;
      if (f==='rock' || f==='smooth' || f==='slate'){ mixTo(id2 > 0.5 ? warm : cool, Math.abs(id2-0.5)*(f==='slate' ? 0.35 : 0.5));
        const n = fbm(u + id*0.37, v + id2*0.41, 14, 20, 43, 4)-0.5, n2 = fbm(u, v, 90, 90, 44, 2)-0.5; k += f==='smooth' ? n*0.22 + n2*0.08 : n*0.42 + n2*0.24; if (f==='rock') o.h += n*0.9 + n2*0.5; else if (f==='slate') o.h += n*0.8;
        if (t.step) k *= 0.8 + 0.28*step(0, 0.55, d); }
      else if (f==='clay') k += (fbm(u, v, 40, 40, 45, 3)-0.5)*0.28 + (hash(Math.round(u*1024), Math.round(v*1024), 4)-0.5)*0.06;
      else if (f==='glaze'){ const n = fbm(u + id, v + id2, 7, 7, 46, 2)-0.5; k += n*0.24; o.h += n*1.2; }
      else if (f==='trav'){ const n = fbm(u + id*0.6, v + id2*0.6, 3, 34, 47, 4)-0.5; k += n*0.26; const h = noise(u, v, 60, 200, 48); if (h > 0.88) k -= (h-0.88)*1.4; }
      else if (f==='marble'){ const q = fbm(u + id*0.7, v + id2*0.7, 5, 5, 49, 4)-0.5, n = Math.abs(noise(u + id2 + q*0.3, v + id + q*0.3, 5, 5, 50)-0.5); mixTo([150,154,158], Math.exp(-Math.pow(n/0.03, 2))*0.42 + Math.max(0, q)*0.25); }
      else k += (fbm(u, v, 12, 12, 51, 2)-0.5)*0.025;
      lum(k); };
  }
  const PP = {}; Object.keys(K).forEach(k => { PP[k] = K[k].P; });
  const canvas = (kind, c1, c2, N) => render(kindFn(kind, c1, c2), K[kind].P, N, N, N/K[kind].P, K[kind].rel ?? 0.35);
  const img = (kind, c1, c2, w, h) => { const k = [kind, c1, c2, w, h].join(); return IMG[k] || (IMG[k] = render(kindFn(kind, c1, c2), K[kind].P, w, h, w/(kind==="plush" || kind==="frieze" ? 14 : kind==='loop' ? 6 : K[kind].P/1.6), K[kind].rel ?? 0.35).toDataURL('image/jpeg', 0.88)); };
  return {STONES, STONE_BY, STONE_P, stoneCanvas, stoneImg, P:PP, canvas, img, has:k => !!K[k]};
})();
