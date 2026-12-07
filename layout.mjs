const NODE_W = 560;
const PAD = 80;

function estimateH(n) {
  if (n.h) return n.h;
  if (n.kind === "question") return 160;
  if (n.kind === "note") return 180;
  return 340;
}

function roots(data, nodes) {
  const ids = new Set(nodes.map((n) => n.id));
  const hasParent = new Set(nodes.map((n) => n.parent).filter((p) => p && ids.has(p)));
  const main = (data.main_path || []).filter((id) => ids.has(id));
  if (main.length) return [main[0]];
  const r = nodes.filter((n) => !hasParent.has(n.id)).map((n) => n.id);
  return r.length ? r : [nodes[0].id];
}

function bfsLayers(data, nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  for (const n of nodes) {
    if (!n.parent || !byId.has(n.parent)) continue;
    if (!kids.has(n.parent)) kids.set(n.parent, []);
    kids.get(n.parent).push(n.id);
  }
  const layer = new Map();
  const queue = [];
  for (const id of roots(data, nodes)) { layer.set(id, 0); queue.push(id); }
  while (queue.length) {
    const id = queue.shift();
    const d = layer.get(id);
    for (const c of kids.get(id) || []) {
      if (!layer.has(c)) { layer.set(c, d + 1); queue.push(c); }
    }
  }
  const max = Math.max(0, ...layer.values());
  for (const n of nodes) if (!layer.has(n.id)) layer.set(n.id, max + 1);
  return layer;
}

export function arrange(data, strategy = "force") {
  const nodes = data.nodes || [];
  if (!nodes.length) return data;
  for (const n of nodes) {
    if (!n.w) n.w = NODE_W;
    if (!n.h) n.h = estimateH(n);
  }
  if (strategy === "grid") return grid(nodes);
  if (strategy === "radial") return radial(data, nodes);
  if (strategy === "layered") return layered(data, nodes);
  if (strategy === "force") return force(data, nodes);
  return compact(data, nodes);
}

function finish(nodes) {
  let minX = Infinity, minY = Infinity;
  for (const n of nodes) { minX = Math.min(minX, n.x); minY = Math.min(minY, n.y); }
  const dx = PAD - minX, dy = PAD - minY;
  for (const n of nodes) { n.x = Math.round(n.x + dx); n.y = Math.round(n.y + dy); }
  return nodes;
}

function grid(nodes) {
  const cols = Math.ceil(Math.sqrt(nodes.length));
  const cellW = NODE_W + 120;
  const cellH = 640;
  nodes.forEach((n, i) => {
    n.x = (i % cols) * cellW;
    n.y = Math.floor(i / cols) * cellH;
  });
  finish(nodes);
  return nodes;
}

function radial(data, nodes) {
  const layer = bfsLayers(data, nodes);
  const byLayer = new Map();
  for (const n of nodes) {
    const l = layer.get(n.id) || 0;
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(n);
  }
  const cx = 900, cy = 900;
  for (const [l, arr] of [...byLayer].sort((a, b) => a[0] - b[0])) {
    if (l === 0) { arr.forEach((n) => { n.x = cx; n.y = cy; }); continue; }
    const radius = l * 760;
    arr.forEach((n, i) => {
      const a = (i / Math.max(arr.length, 1)) * Math.PI * 2 + l * 0.5;
      n.x = cx + Math.cos(a) * radius;
      n.y = cy + Math.sin(a) * radius;
    });
  }
  finish(nodes);
  return nodes;
}

function layered(data, nodes) {
  const layer = bfsLayers(data, nodes);
  const byLayer = new Map();
  for (const n of nodes) {
    const l = layer.get(n.id) || 0;
    if (!byLayer.has(l)) byLayer.set(l, []);
    byLayer.get(l).push(n);
  }
  let y = 0;
  for (const [l, arr] of [...byLayer].sort((a, b) => a[0] - b[0])) {
    let x = 0;
    for (const n of arr) {
      n.x = x;
      n.y = y;
      x += NODE_W + 100;
    }
    y += Math.max(...arr.map((n) => n.h || 300)) + 64;
  }
  finish(nodes);
  return nodes;
}

function bfsOrder(data, nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map();
  for (const n of nodes) {
    if (!n.parent || !byId.has(n.parent)) continue;
    if (!kids.has(n.parent)) kids.set(n.parent, []);
    kids.get(n.parent).push(n.id);
  }
  const order = [];
  const seen = new Set();
  const queue = [...roots(data, nodes)];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(byId.get(id));
    for (const c of kids.get(id) || []) queue.push(c);
  }
  for (const n of nodes) if (!seen.has(n.id)) order.push(n);
  return order;
}

function compact(data, nodes) {
  const order = bfsOrder(data, nodes);
  const cols = nodes.length <= 4 ? 2 : 3;
  const cellW = Math.max(NODE_W, ...nodes.map((n) => n.w || NODE_W)) + 80;
  const rowH = new Map();
  order.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const h = n.h || estimateH(n);
    rowH.set(row, Math.max(rowH.get(row) || 0, h + 72));
  });
  const rowY = [];
  let y = 0;
  const rows = Math.max(0, ...rowH.keys()) + 1;
  for (let r = 0; r < rows; r++) {
    rowY[r] = y;
    y += rowH.get(r) || 300;
  }
  order.forEach((n, i) => {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const c = row % 2 === 0 ? col : cols - 1 - col;
    n.x = c * cellW;
    n.y = rowY[row] ?? 0;
  });
  finish(nodes);
  return nodes;
}

function force(data, nodes) {
  const n = nodes.length;
  if (n === 1) { nodes[0].x = 400; nodes[0].y = 300; return nodes; }
  const byId = new Map(nodes.map((x) => [x.id, x]));
  const idx = new Map(nodes.map((x, i) => [x.id, i]));
  const edges = (data.edges || [])
    .map((e) => [idx.get(e.from), idx.get(e.to)])
    .filter(([a, b]) => a != null && b != null);

  // Seed on a circle, or from existing positions if supplied.
  const hasPos = nodes.every((x) => Number.isFinite(x.x) && Number.isFinite(x.y));
  if (!hasPos) {
    const R = Math.max(500, n * 140);
    nodes.forEach((x, i) => {
      const a = (i / n) * Math.PI * 2;
      x.x = Math.cos(a) * R;
      x.y = Math.sin(a) * R;
    });
  }
  const area = Math.max(1, n) * 900 * 900;
  const k = Math.sqrt(area / n);
  const iterations = 260;
  let temp = k * 0.9;
  const pos = nodes.map((x) => ({ x: x.x, y: x.y }));
  const disp = nodes.map(() => ({ x: 0, y: 0 }));

  for (let it = 0; it < iterations; it++) {
    for (const d of disp) { d.x = 0; d.y = 0; }
    // Repulsion
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x;
        let dy = pos[i].y - pos[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.01) { dx = (Math.random() - 0.5) * 2; dy = (Math.random() - 0.5) * 2; dist = 1; }
        const force = (k * k) / dist;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        disp[i].x += fx; disp[i].y += fy;
        disp[j].x -= fx; disp[j].y -= fy;
      }
    }
    // Attraction along edges
    for (const [a, b] of edges) {
      let dx = pos[a].x - pos[b].x;
      let dy = pos[a].y - pos[b].y;
      const dist = Math.max(0.01, Math.hypot(dx, dy));
      const force = (dist * dist) / k;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      disp[a].x -= fx; disp[a].y -= fy;
      disp[b].x += fx; disp[b].y += fy;
    }
    // Slight gravity to the center
    for (let i = 0; i < n; i++) {
      disp[i].x += (0 - pos[i].x) * 0.008;
      disp[i].y += (0 - pos[i].y) * 0.008;
    }
    for (let i = 0; i < n; i++) {
      const d = Math.max(0.01, Math.hypot(disp[i].x, disp[i].y));
      const step = Math.min(d, temp);
      pos[i].x += (disp[i].x / d) * step;
      pos[i].y += (disp[i].y / d) * step;
    }
    temp = Math.max(0.5, temp * 0.985);
  }
  nodes.forEach((x, i) => { x.x = pos[i].x; x.y = pos[i].y; });
  finish(nodes);
  return nodes;
}

export function ensurePositions(data) {
  const nodes = data.nodes || [];
  if (nodes.some((n) => !Number.isFinite(n.x) || !Number.isFinite(n.y))) {
    arrange(data, "compact");
    return true;
  }
  for (const n of nodes) {
    if (!n.w) n.w = NODE_W;
    if (!n.h) n.h = estimateH(n);
  }
  return false;
}
