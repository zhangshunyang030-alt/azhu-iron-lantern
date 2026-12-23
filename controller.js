// azhu-iron-lantern — original battle.training Armor controller (Season 3 aware, Season 2 compatible)
// Strategy: drone spots from standoff range, scout takes a flank point and kites,
// two MBTs move as a pair on the heaviest objective, halt to shoot, focus fire,
// check firing lanes for friendly hulls, and route on precomputed cost fields
// so buildings / water / ruins are never driven into.
const FP = 65536;
const FULL = 4096;
let R = null, M = null, SIDE = 0, OBJS = [], FIELDS = [], SPAWN = [0, 0], ESPAWN = [0, 0];
let memory = new Map();      // enemy id -> {x,y,kind,tick,hpFrac,heading,speed}
let unitState = new Map();   // own id -> {recoverUntil, recoverDir, lastX,lastY,stillTicks}
let tickNow = 0;
let COSTS = null, snapCache = new Map();

function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function tileAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return -1;
  return ty * M.width + tx;
}
function passableIdx(i) { return i >= 0 && ((R.terrainSpeed[M.terrain[i]] ?? 0) > 0); }

// Cost-weighted distance field (Dial's algorithm, integer costs) from a goal tile.
// Impassable tiles stay at Infinity; roads are cheap, forest/ford expensive.
function makeField(gx, gy) {
  const W = M.width, H = M.height, N = W * H;
  const field = new Float64Array(N).fill(Infinity);
  let start = clamp(gy, 0, H - 1) * W + clamp(gx, 0, W - 1);
  if (!passableIdx(start)) { // nudge to nearest passable tile in a small ring
    outer: for (let r = 1; r < 10; r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const x = gx + dx, y = gy + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        if (passableIdx(y * W + x)) { start = y * W + x; break outer; }
      }
  }
  const MAXC = 40, buckets = [];
  for (let i = 0; i <= MAXC; i++) buckets.push([]);
  field[start] = 0; buckets[0].push(start);
  let cur = 0, remaining = 1;
  const costOf = (i) => COSTS[i];
  while (remaining > 0 && cur < 100000) {
    const b = buckets[cur % (MAXC + 1)];
    if (!b.length) { cur++; continue; }
    const i = b.pop(); remaining--;
    if (field[i] < cur) continue;
    const x = i % W, y = (i / W) | 0;
    const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
    for (const j of nb) {
      if (j < 0) continue;
      const c = costOf(j); if (c < 0) continue;
      const nd = cur + c;
      if (nd < field[j]) { field[j] = nd; buckets[nd % (MAXC + 1)].push(j); remaining++; }
    }
  }
  return field;
}

// Desired heading: descend the field toward the goal, looking a few tiles ahead;
// fall back to a straight line when already close or off-field.
function navHeading(u, field, gx, gy) {
  const dGoal = dist(u.x, u.y, gx, gy);
  if (!field || dGoal < 2.2 * FP) return angleTo(u.x, u.y, gx, gy);
  const direct = angleTo(u.x, u.y, gx, gy);
  let best = null, bestV = Infinity;
  for (let k = 0; k < 24; k++) {
    const a = Math.round(k * FULL / 24), rad = a / FULL * 2 * Math.PI;
    let ok = true;
    for (const step of [0.9, 1.8, 2.7]) {
      if (!passableIdx(tileAt(u.x + Math.cos(rad) * step * FP, u.y + Math.sin(rad) * step * FP))) { ok = false; break; }
    }
    if (!ok) continue;
    const px = u.x + Math.cos(rad) * 2.7 * FP, py = u.y + Math.sin(rad) * 2.7 * FP;
    const i = tileAt(px, py);
    if (i < 0 || !isFinite(field[i])) continue;
    const v = field[i] + Math.abs(angDiff(direct, a)) / FULL * 60 + dist(px, py, gx, gy) / FP * 1.5;
    if (v < bestV) { bestV = v; best = a; }
  }
  return best === null ? direct : best;
}

function steerToward(order, u, want, throttle) {
  const spec = R.units[u.kind];
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const align = Math.abs(d);
  order.throttle = Math.round(throttle * (align > 900 ? 0.15 : align > 450 ? 0.55 : 1));
}

// Is a friendly hull (other than the shooter) inside the firing lane?
function laneBlocked(u, tx, ty, allies) {
  const dx = tx - u.x, dy = ty - u.y, len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const a of allies) {
    if (a.id === u.id || !a.alive || a.kind === "drone") continue;
    const t = ((a.x - u.x) * dx + (a.y - u.y) * dy) / len2;
    if (t < 0.04 || t > 0.96) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(a.x, a.y, px, py) < 1.35 * FP) return true;
  }
  return false;
}

// Lead a moving contact by shell flight time.
function leadPoint(u, c, spec) {
  const d = dist(u.x, u.y, c.x, c.y);
  const shell = spec.gun.shellSpeed || (2.5 * FP);
  const flight = d / Math.max(1, shell); // ticks
  const vx = Math.cos(c.heading / FULL * 2 * Math.PI) * (c.speed || 0);
  const vy = Math.sin(c.heading / FULL * 2 * Math.PI) * (c.speed || 0);
  return [Math.round(c.x + vx * flight * 0.85), Math.round(c.y + vy * flight * 0.85)];
}

function snapPassable(x, y) {
  if (passableIdx(tileAt(x, y))) return [x, y];
  const key = tileAt(x, y);
  if (snapCache.has(key)) return snapCache.get(key);
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  for (let r = 1; r < 12; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const cx = tx + dx, cy = ty + dy;
      if (cx < 0 || cy < 0 || cx >= M.width || cy >= M.height) continue;
      if (passableIdx(cy * M.width + cx)) { const r = [(cx + 0.5) * FP, (cy + 0.5) * FP]; snapCache.set(key, r); return r; }
    }
  return [x, y];
}

const KIND_VALUE = { artillery: 5, missile: 5, mbt: 4, apc: 3, engineer: 3, scout: 2, drone: 1 };

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "drone"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side;
    OBJS = h.objectives || [];
    SPAWN = [(M.spawns[SIDE][0] + 0.5) * FP, (M.spawns[SIDE][1] + 0.5) * FP];
    ESPAWN = [(M.spawns[1 - SIDE][0] + 0.5) * FP, (M.spawns[1 - SIDE][1] + 0.5) * FP];
    COSTS = new Int16Array(M.width * M.height);
    for (let i = 0; i < COSTS.length; i++) {
      const sp = R.terrainSpeed[M.terrain[i]] ?? 0;
      COSTS[i] = sp <= 0 ? -1 : clamp(Math.round(10 * FP / sp), 4, 40);
    }
    snapCache = new Map();
    FIELDS = OBJS.map(o => makeField(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    memory = new Map(); unitState = new Map();
  },

  tick(o) {
    tickNow = o.tick;
    const orders = [];
    const allies = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    for (const c of contacts) memory.set(c.id, { ...c, tick: o.tick });
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);
    const remembered = [...memory.values()].filter(m => o.tick - m.tick > 0 && o.tick - m.tick <= 240);

    // Objective assignment: heaviest open objective is the MBT pair's job;
    // the scout takes the best remaining flank point.
    const centreOpens = (R.objectives && R.objectives.centreOpensAt) || 0;
    const objInfo = (o.objectives && o.objectives.length ? o.objectives : OBJS).map((ob, i) => {
      const isCentre = dist(ob.x, ob.y, M.width / 2 * FP, M.height / 2 * FP) < 14 * FP;
      const open = !isCentre || o.tick >= centreOpens;
      return { ...ob, i, isCentre, open, effWeight: open ? ob.weight : ob.weight * 0.4 };
    });
    const sorted = [...objInfo].sort((a, b) => b.effWeight - a.effWeight);
    const primary = sorted[0] || null;
    const secondary = sorted.find(x => x !== primary && !(x.owner === SIDE && x.state === "held")) || sorted[1] || null;

    // Shared focus target: lowest hp fraction, weighted by kind value, in reach of the pair.
    let focus = null, focusScore = -Infinity;
    for (const c of contacts) {
      const s = (KIND_VALUE[c.kind] || 2) * 2 - (c.hpFrac / FP) * 6;
      if (s > focusScore) { focusScore = s; focus = c; }
    }

    const mbts = allies.filter(u => u.kind === "mbt");
    let mbtIdx = 0;

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { recoverUntil: -1, recoverDir: 1, still: 0, lx: u.x, ly: u.y }; unitState.set(u.id, st); }

      // nearest visible contact for this unit
      let near = null, nearD = Infinity;
      for (const c of contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }

      // ---- decide goal ----
      let goal = null, field = null, arriveR = 1.6 * FP, wantStop = false;
      if (u.kind === "drone") {
        // Spot from standoff: hover toward the enemy half, keep 21+ tiles from contacts.
        const anchor = near ? [near.x, near.y] : (primary ? [primary.x, primary.y] : ESPAWN);
        const away = angleTo(anchor[0], anchor[1], u.x, u.y);
        const keep = 23 * FP;
        if (near && nearD < keep) {
          goal = [u.x + Math.cos(away / FULL * 2 * Math.PI) * 18 * FP,
                  u.y + Math.sin(away / FULL * 2 * Math.PI) * 18 * FP];
        } else {
          // push past the primary objective toward the enemy spawn to reveal the squad
          const px = primary ? primary.x : M.width / 2 * FP, py = primary ? primary.y : M.height / 2 * FP;
          goal = [px + (ESPAWN[0] - px) * 0.45, py + (ESPAWN[1] - py) * 0.45];
          if (near && nearD < 30 * FP) goal = [u.x, u.y]; // hold and watch
        }
        arriveR = 3 * FP;
      } else if (u.kind === "scout") {
        const tgt = secondary && secondary !== primary ? secondary : primary;
        if (tgt) { goal = [tgt.x, tgt.y]; field = FIELDS[tgt.i]; arriveR = Math.max(1.2 * FP, (tgt.radius || 4 * FP) * 0.55); }
        // kite: back off from anything that outguns us inside 13 tiles
        if (near && nearD < 13 * FP && near.kind !== "drone") {
          const away = angleTo(near.x, near.y, u.x, u.y);
          goal = [u.x + Math.cos(away / FULL * 2 * Math.PI) * 14 * FP,
                  u.y + Math.sin(away / FULL * 2 * Math.PI) * 14 * FP];
          field = null;
        }
      } else { // mbt pair (and any other ground hull)
        const slot = mbtIdx++;
        if (primary) {
          // formation slots either side of the point, facing the enemy half
          const toEnemy = angleTo(primary.x, primary.y, ESPAWN[0], ESPAWN[1]);
          const perp = toEnemy + FULL / 4;
          const off = (slot === 0 ? -1 : 1) * 2.6 * FP;
          const fwd = Math.max(0, (primary.radius || 4 * FP) * 0.45);
          goal = [primary.x + Math.cos(perp / FULL * 2 * Math.PI) * off + Math.cos(toEnemy / FULL * 2 * Math.PI) * fwd,
                  primary.y + Math.sin(perp / FULL * 2 * Math.PI) * off + Math.sin(toEnemy / FULL * 2 * Math.PI) * fwd];
          field = FIELDS[primary.i];
          arriveR = 1.8 * FP;
        }
        // engage: if a contact is inside comfortable range, halt and shoot it out
        if (near && nearD < 24 * FP && (u.reload < 25)) wantStop = true;
        // late game, behind on points and nothing seen: hunt the remembered enemy
        const myScore = o.score ? o.score[SIDE] : 0, foeScore = o.score ? o.score[1 - SIDE] : 0;
        if (!near && remembered.length && o.tick > 2400 && myScore < foeScore) {
          const m = remembered[remembered.length - 1];
          goal = [m.x, m.y]; field = null;
        }
      }

      // dodge incoming artillery
      let dodging = false;
      if (u.kind !== "drone" && o.incoming) {
        for (const inc of o.incoming) {
          if (dist(u.x, u.y, inc.x, inc.y) < 4.5 * FP) {
            const away = angleTo(inc.x, inc.y, u.x, u.y) + FULL / 4;
            goal = [u.x + Math.cos(away / FULL * 2 * Math.PI) * 10 * FP,
                    u.y + Math.sin(away / FULL * 2 * Math.PI) * 10 * FP];
            field = null; wantStop = false; dodging = true; break;
          }
        }
      }

      if (goal && u.kind !== "drone") goal = snapPassable(goal[0], goal[1]);
      // ---- movement ----
      if (o.canMove && goal) {
        const dGoal = dist(u.x, u.y, goal[0], goal[1]);
        const atGoal = dGoal <= arriveR;
        if (u.blocked && u.kind !== "drone" && o.tick >= st.recoverUntil) {
          st.recoverUntil = o.tick + 16; st.recoverDir = -st.recoverDir;
        }
        if (o.tick < st.recoverUntil && u.kind !== "drone") {
          order.throttle = -FP; order.steer = st.recoverDir * FP;
        } else if (wantStop && !dodging) {
          order.throttle = 0;
          // face hull roughly toward the target so front armor takes the hits
          if (near) steerToward(order, u, angleTo(u.x, u.y, near.x, near.y), 0);
        } else if (!atGoal) {
          const want = u.kind === "drone" ? angleTo(u.x, u.y, goal[0], goal[1])
                                          : navHeading(u, field, goal[0], goal[1]);
          // separation: nudge away from a very close ally
          let wx = Math.cos(want / FULL * 2 * Math.PI), wy = Math.sin(want / FULL * 2 * Math.PI);
          for (const a of allies) {
            if (a.id === u.id || a.kind === "drone" || u.kind === "drone") continue;
            const d = dist(u.x, u.y, a.x, a.y);
            if (d > 0 && d < 2.6 * FP) { wx += (u.x - a.x) / d * 0.9; wy += (u.y - a.y) / d * 0.9; }
          }
          let want2 = Math.round(Math.atan2(wy, wx) / (2 * Math.PI) * FULL) & (FULL - 1);
          if (u.kind !== "drone") {
            for (const off of [0, 256, -256, 512, -512, 853, -853, 1280, -1280]) {
              const a = (want2 + off) & (FULL - 1), rad = a / FULL * 2 * Math.PI;
              if (passableIdx(tileAt(u.x + Math.cos(rad) * 1.7 * FP, u.y + Math.sin(rad) * 1.7 * FP))) { want2 = a; break; }
            }
          }
          steerToward(order, u, want2, dGoal < 4 * FP ? Math.round(FP * 0.6) : FP);
        } else {
          order.throttle = 0;
          if (near && u.kind !== "drone") steerToward(order, u, angleTo(u.x, u.y, near.x, near.y), 0);
        }
      }

      // ---- weapons ----
      if (spec.gun && spec.gun.mode === "direct" && contacts.length) {
        // prefer the shared focus if in range, else nearest shootable
        let tgt = null, tgtD = Infinity;
        const candidates = focus ? [focus, ...contacts] : contacts;
        for (const c of candidates) {
          if (u.kind === "mbt" && c.kind === "drone" && R.season === "s3") continue; // flat cannon passes under drones
          const d = dist(u.x, u.y, c.x, c.y);
          if (d <= spec.gun.maxRange * 0.97) { tgt = c; tgtD = d; break; }
        }
        if (tgt) {
          const aim = leadPoint(u, tgt, spec);
          order.aimAt = aim;
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <= (spec.gun.aimTolerance || 100);
          const moving = Math.abs(u.speed || 0) > spec.maxSpeed * 0.25;
          const ammoOk = u.ammo === undefined || u.ammo < 0 ||
            (u.ammo > 8 && tgtD < spec.gun.maxRange * 0.85) ||
            (u.ammo > 3 && tgtD < spec.gun.maxRange * 0.68) ||
            (u.ammo > 0 && tgtD < spec.gun.maxRange * 0.5);
          if (u.reload === 0 && aimed && ammoOk && !laneBlocked(u, aim[0], aim[1], allies)) {
            // in s3 a moving hull throws the shot wide: only fire on the move at close range
            if (!moving || tgtD < spec.gun.maxRange * 0.45 || R.season !== "s3") order.fire = aim;
          }
        }
      }
      orders.push(order);
    }
    return { units: orders };
  },
};
