/* Elite Four Challenge runs.
 *
 * The challenge ROM (pkmn-np, CHALLENGE_PLAN.md) starts a new game at Victory
 * Road with a seeded box. A save made by it carries FLAG_CHALLENGE_MODE and a
 * block in SaveBlock2 (seed code, seed hash, the version that rolled the box,
 * attempts, whiteouts) - sav.js readChallenge.
 *
 * A challenge is not a nuzlocke: there are no encounter areas and no
 * graveyard, the whole box is the roster. So a challenge save is followed by a
 * run of its own kind (RUN.kind === 'challenge') and never fed into a nuzlocke
 * run, nor the other way round. The roster still lives in RUN.encounters, one
 * record per Pokemon keyed by its save identity, so the Box tab, the Items tab
 * and the calculator's team export (Phase 7: the whole box, not just the
 * party) work unchanged.
 *
 * rollChallenge() is a port of ChallengeMode_RollRun in src/challenge_mode.c,
 * written against the numbered draw-order comment there. The challenge dataset
 * hashes that comment; when it no longer matches CHALLENGE_CONTRACT the ROM's
 * roll has changed and this port is not trusted to preview or check a seed.
 *
 * Loads after savui.js (idMaps, normaliseMon, snapshotFromMon) and progress.js.
 */
'use strict';

const CHALLENGE_CONTRACT = '914490467ad8279d';

const CH = {
  pending: null,     // a challenge save seen while a nuzlocke run is open
  mismatch: null,    // why the last save read was not applied, in words
};

const chData = () => (D.challenge && D.challenge.available ? D.challenge : null);
const chContractOk = () => !!chData() && D.challenge.contractHash === CHALLENGE_CONTRACT;
const isChallengeRun = () => RUN && RUN.kind === 'challenge';

/* ── the roll ─────────────────────────────────────────────────────── */

/** LocalRandomSeed + LocalRandom32 (include/random.h, STREAM1). */
function chRng(seed) {
  const s = { a: 0, b: 0, c: seed >>> 0, ctr: 1 };
  const next = () => {
    const result = (s.a + s.b + s.ctr) >>> 0;
    s.ctr = (s.ctr + 1) >>> 0;
    s.a = (s.b ^ (s.b >>> 9)) >>> 0;
    s.b = Math.imul(s.c, 9) >>> 0;
    s.c = (result + (((s.c << 21) | (s.c >>> 11)) >>> 0)) >>> 0;
    return result;
  };
  for (let i = 0; i < 16; i += 1) next();
  return { next, below: (n) => next() % n };
}

/** HashSeedCode: 32-bit FNV-1a over the code's game-charset bytes. */
function chHashBytes(bytes) {
  let h = 2166136261;
  for (const b of bytes) h = Math.imul((h ^ b) >>> 0, 16777619) >>> 0;
  return h >>> 0;
}

/** A typed code -> its game-charset bytes, upper-cased as the ROM stores it. */
function chCodeBytes(text) {
  const inv = {};
  for (const [byte, ch] of Object.entries((D.savelayout && D.savelayout.charmap) || {})) {
    if (typeof ch === 'string' && ch.length === 1 && !(ch in inv)) inv[ch] = Number(byte);
  }
  const out = [];
  for (const ch of String(text || '').toUpperCase().slice(0, 7)) {
    if (!(ch in inv)) return null;
    out.push(inv[ch]);
  }
  return out.length ? out : null;
}

function chMegaStones(species) {
  const t = D.byConst[species] && D.byConst[species].formChangeTable;
  return (t && chData().megaStonesByTable[t]) || [];
}

let chKeyItemSet = null;
function chIsKeyItem(item) {
  if (!chKeyItemSet) chKeyItemSet = new Set((D.items || []).filter((i) => i.pocket === 'POCKET_KEY_ITEMS').map((i) => i.constant));
  return chKeyItemSet.has(item);
}

const CH_MOVE_STAB = 1, CH_MOVE_LEVEL_UP = 2, CH_MOVE_STATUS = 4;

/**
 * Step 10 for one Pokemon (RollMoveset in src/challenge_mode.c, pick_set in
 * tools/challenge/movesets.py): a STAB attack, a level-up move if that wasn't
 * one, then fill to four; attacks never share a type until nothing else is left.
 */
function chPickMoveset(cands, maxStatus, rng) {
  const taken = [];
  const typeOf = (mv) => (D.moveBy[mv] || {}).type;
  const pick = (want, statusCap, sameTypeOk) => {
    if (taken.length === 4) return false;
    const types = new Set(taken.filter((c) => !(c[2] & CH_MOVE_STATUS)).map((c) => typeOf(c[0])));
    const nStatus = taken.filter((c) => c[2] & CH_MOVE_STATUS).length;
    const ok = cands.filter((c) => !taken.includes(c) && want(c[2])
      && ((c[2] & CH_MOVE_STATUS) ? nStatus < statusCap : (sameTypeOk || !types.has(typeOf(c[0])))));
    const total = ok.reduce((n, c) => n + c[1], 0);
    if (!total) return false;
    let r = rng.below(total);
    for (const c of ok) {
      if (r < c[1]) { taken.push(c); return true; }
      r -= c[1];
    }
    return false;
  };
  const attack = (f) => !(f & CH_MOVE_STATUS);
  if (!pick((f) => attack(f) && (f & CH_MOVE_STAB), maxStatus, false)) pick(attack, maxStatus, false);
  if (!taken.some((c) => c[2] & CH_MOVE_LEVEL_UP)) pick((f) => f & CH_MOVE_LEVEL_UP, Math.min(maxStatus, 1), false);
  while (pick(() => true, maxStatus, false)) { /* fill */ }
  while (pick(() => true, maxStatus, true)) { /* fill, types may repeat */ }
  return taken.map((c) => c[0]);
}

/**
 * Everything a seed hash decides, step for step with ChallengeMode_RollRun.
 * Pokemon are {kind, species, personality, nature (id), abilityNum, ivs
 * [HP, Atk, Def, Spe, SpA, SpD], heldItem, line, moves}.
 */
function rollChallenge(hash) {
  const C = chData();
  const R = C.rules;
  const rng = chRng(hash);
  const lines = C.boxLines;
  const lineOf = (sp) => lines.findIndex((l) => l.includes(sp));
  const mon = (kind, species, extra) => Object.assign({ kind, species, line: null, poolItem: 'ITEM_NONE' }, extra || {});

  // 1. box size
  const boxCount = R.BOX_MIN + rng.below(R.BOX_MAX - R.BOX_MIN + 1);
  // 2. starter
  const party = [mon('starter', C.starters[rng.below(C.starters.length)])];
  // 3. Adoption Center
  const poolId = rng.below(C.adoptionPools.length);
  const members = C.adoptionPools[poolId].members;
  const member = members[rng.below(members.length)];
  party.push(mon('adoption', member[rng.below(member.length)]));
  const adoptionMythical = poolId === C.mythicalPool;
  // 4-5. one legendary from each pool
  for (const [kind, key] of [['navelRock', 'navelRock'], ['birthIsland', 'birthIsland']]) {
    const pool = C.legendaryPools[key];
    const pick = pool[rng.below(pool.length)];
    party.push(mon(kind, pick.species, { poolItem: pick.item }));
  }
  // 6. box lines
  const skip = new Set([lineOf(party[0].species), lineOf(party[1].species)]);
  const order = lines.map((_, i) => i);
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = rng.below(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const used = order.map((line) => skip.has(line));
  const typesOf = (sp) => ((D.byConst[sp] || {}).types || []).map((t) => t.constant);
  const box = [];
  // 6a. one Pokemon of every type across party + box
  const covered = new Set(party.flatMap((m) => typesOf(m.species)));
  for (const t of C.coverageTypes || []) {
    if (box.length === boxCount) break;
    if (covered.has(t)) continue;
    for (let i = 0; i < order.length; i += 1) {
      if (used[i]) continue;
      const matches = lines[order[i]].filter((sp) => typesOf(sp).includes(t));
      if (!matches.length) continue;
      const sp = matches[rng.below(matches.length)];
      box.push(mon('box', sp, { line: order[i] }));
      typesOf(sp).forEach((x) => covered.add(x));
      used[i] = true;
      break;
    }
  }
  // 6b. the rest of the box
  for (let i = 0; i < order.length && box.length < boxCount; i += 1) {
    if (used[i]) continue;
    const line = order[i];
    box.push(mon('box', lines[line][rng.below(lines[line].length)], { line }));
  }
  // 7. Relic mythical, all three draws every time
  const roll100 = rng.below(100);
  const mPool = C.adoptionPools[C.mythicalPool].members;
  const mMember = mPool[rng.below(mPool.length)];
  const mythical = mMember[rng.below(mMember.length)];
  const hasMythical = roll100 < R.MYTHICAL_CHANCE && !adoptionMythical;
  if (hasMythical) box[box.length - 1] = mon('mythical', mythical);

  // 8. details, party then box
  const bagItems = [];
  for (const m of [...party, ...box]) {
    let personality = rng.next();
    const nature = rng.below(25);
    personality -= personality % 25;
    if (personality > 0xFFFFFFFF - 25) personality -= 25;
    m.personality = (personality + nature) >>> 0;
    m.nature = nature;
    const ability = rng.below(2);
    const sp = D.byConst[m.species] || {};
    m.abilityNum = sp.abilities && sp.abilities.secondary ? ability : 0;
    const curve = m.kind === 'starter' || m.kind === 'box';
    let perfect;
    if (curve) {
      perfect = 1;
      while (perfect < 6 && rng.below(100) < C.extraPerfectChance[perfect - 1]) perfect += 1;
    } else if (m.kind === 'navelRock' || m.kind === 'birthIsland') {
      perfect = sp.perfectIVCount || 0;
    } else {
      perfect = R.GIFT_PERFECT_IVS;
    }
    const stats = [0, 1, 2, 3, 4, 5];
    for (let i = 5; i > 0; i -= 1) {
      const j = rng.below(i + 1);
      [stats[i], stats[j]] = [stats[j], stats[i]];
    }
    const ivs = [0, 0, 0, 0, 0, 0];
    stats.forEach((stat, i) => {
      if (i < perfect) ivs[stat] = 31;
      else if (curve) ivs[stat] = R.IV_FLOOR + rng.below(R.IV_CEILING - R.IV_FLOOR + 1);
      else ivs[stat] = rng.below(32);
    });
    m.ivs = ivs;
    const stones = chMegaStones(m.species);
    m.heldItem = stones.length >= 2 ? stones[rng.below(stones.length)] : (stones[0] || 'ITEM_NONE');
    const item = m.poolItem;
    delete m.poolItem;
    if (item !== 'ITEM_NONE') {
      if (m.heldItem !== 'ITEM_NONE' || chIsKeyItem(item)) {
        if (!bagItems.includes(item)) bagItems.push(item);
      } else {
        m.heldItem = item;
      }
    }
  }
  const [set1, set2, set3] = C.exchangeSets;                                       // 9
  const exchangeItems = [set1[rng.below(set1.length)], set2[rng.below(set2.length)]];
  // 10. movesets
  for (const m of [...party, ...box]) {
    const row = (C.movesets || {})[m.species];
    m.moves = row ? chPickMoveset(row.candidates, row.maxStatus, rng) : [];
  }
  exchangeItems.push(set3[rng.below(set3.length)]);                            // 11
  return { hash: hash >>> 0, boxCount, party, box, bagItems, exchangeItems, hasMythical };
}

/* ── checking a save against its seed ─────────────────────────────── */

/**
 * Is every Pokemon the seed rolled in this save, as the species it was rolled?
 *
 * Matched by personality, which the seed decides and nothing in game changes,
 * so moving Pokemon between party and boxes does not matter. IVs and natures
 * are not compared: bottle caps legitimately change both.
 */
function checkChallengeSave(res) {
  const ch = res.challenge;
  if (!chContractOk()) {
    return { ok: null, reason: chData()
      ? 'The ROM\'s roll rules changed since this tracker was written; the seed cannot be checked.'
      : 'No challenge data extracted.' };
  }
  const hashOk = chHashBytes(ch.seedCodeBytes) === ch.seedHash;
  const roll = rollChallenge(ch.seedHash);
  const M = idMaps();
  const byPid = new Map();
  for (const m of [...res.party, ...res.boxes.flatMap((b) => b.mons)]) byPid.set(m.personality >>> 0, m);
  const rows = [...roll.party, ...roll.box].map((r) => {
    const m = byPid.get(r.personality);
    const species = m ? (M.species.get(m.speciesId) || {}).constant : null;
    return { kind: r.kind, species: r.species, found: !!m, saveSpecies: species, ok: !!m && species === r.species };
  });
  const present = rows.filter((x) => x.ok).length;
  return {
    ok: hashOk && present === rows.length,
    hashOk,
    present,
    total: rows.length,
    missing: rows.filter((x) => !x.ok).map((x) => ({ species: x.species, kind: x.kind, saveSpecies: x.saveSpecies })),
    checkedAt: new Date().toISOString(),
  };
}

/* ── following a challenge save ───────────────────────────────────── */

/** The save's Pokemon as roster entries: party, then every box (no graveyard). */
function challengeSaveRoster(res) {
  const out = res.party.map((m) => normaliseMon(m, 'party', null));
  for (const b of res.boxes) for (const m of b.mons) out.push(normaliseMon(m, 'pc', b.number));
  return out.filter((m) => !m.isEgg);
}

function challengeRecord(m, old) {
  const id = `challenge:${m.key}`;
  return Object.assign({}, old || {}, {
    areaId: id,
    area: 'Elite Four Challenge',
    status: 'gift',
    placement: m.where,
    species: m.speciesConstant,
    speciesRaw: m.displayName,
    nickname: m.nickname,
    currentLevel: m.level,
    levelCaught: m.metLevel,
    metLocation: m.metLocation,
    boxNumber: m.boxNumber,
    boxSlot: m.slot,
    frags: m.frags,
    fragsSource: 'save',
    saveKey: m.key,
    snapshot: snapshotFromMon(m),
  });
}

/** One line per attempt: how far it got. */
function challengeProgressSummary() {
  const C = RUN.challenge || {};
  const vr = challengeVictoryRoad();
  const e4 = C.eliteFour || {};
  return {
    victoryRoad: `${vr.beaten.length}/${vr.trainers.length}`,
    eliteFour: ['lorelei', 'bruno', 'agatha', 'lance'].filter((w) => e4[w]).length,
    champion: !!e4.champion,
    hallOfFame: !!(RUN.progress && RUN.progress.system && RUN.progress.system.FLAG_SYS_GAME_CLEAR),
  };
}

/**
 * Ingest a save read for challenge purposes. Returns null when neither the
 * save nor the run is a challenge (the nuzlocke path carries on), otherwise
 * {applied, mismatch} and the caller stops.
 */
function challengeIngest(res, meta) {
  const ch = res.challenge;
  CH.mismatch = null;
  if (!ch && !isChallengeRun()) { CH.pending = null; return null; }
  if (ch && !isChallengeRun()) {
    CH.pending = { seedCode: ch.seedCode, trainer: res.trainer.name, trainerId: res.trainer.trainerId };
    CH.mismatch = `This save is an Elite Four Challenge (seed ${ch.seedCode}). The open run is a nuzlocke, `
      + 'so the save was left out of it. Start a Challenge run to follow it.';
    return { applied: [], mismatch: CH.mismatch };
  }
  if (!ch) {
    CH.mismatch = 'This save is not an Elite Four Challenge, so the Challenge run was left alone. '
      + 'Point the tracker at the challenge ROM\'s save, or switch runs.';
    return { applied: [], mismatch: CH.mismatch };
  }
  const C = RUN.challenge || (RUN.challenge = { history: [] });
  if (!C.history) C.history = [];
  if (C.trainerId != null && C.trainerId !== res.trainer.trainerId) {
    CH.pending = { seedCode: ch.seedCode, trainer: res.trainer.name, trainerId: res.trainer.trainerId };
    CH.mismatch = `This save belongs to a different challenge (${res.trainer.name}, seed ${ch.seedCode}). `
      + 'Start a new Challenge run to follow it.';
    return { applied: [], mismatch: CH.mismatch };
  }
  CH.pending = null;

  const applied = [];
  // A Restart re-rolls on the same save: attempts goes up (and the seed may
  // change). The attempt that ended is archived before the roster is replaced.
  if (C.seedHash != null && (C.seedHash !== ch.seedHash || ch.attempts > (C.attempts || 0))) {
    const party = roster().filter((m) => m.placement === 'party').map((m) => m.rec.species);
    C.history.push({
      seedCode: C.seedCode, attempts: C.attempts, whiteouts: C.whiteouts,
      endedAt: new Date().toISOString(), progress: challengeProgressSummary(), party,
    });
    applied.push(`Attempt ${C.attempts} archived; attempt ${ch.attempts} begins (seed ${ch.seedCode})`);
    RUN.encounters = {};
    RUN.defeated = {};
  }
  Object.assign(C, {
    seedCode: ch.seedCode, seedHash: ch.seedHash, genVersion: ch.genVersion,
    attempts: ch.attempts, whiteouts: ch.whiteouts, trainerId: res.trainer.trainerId,
    eliteFour: ch.eliteFour, readAt: new Date().toISOString(),
  });

  const before = RUN.encounters || {};
  const next = {};
  for (const m of challengeSaveRoster(res)) {
    const id = `challenge:${m.key}`;
    next[id] = challengeRecord(m, before[id]);
  }
  const added = Object.keys(next).filter((id) => !before[id]).length;
  const gone = Object.keys(before).filter((id) => !next[id]).length;
  RUN.encounters = next;
  if (added) applied.push(`${added} Pokémon read from the save`);
  if (gone) applied.push(`${gone} Pokémon no longer in the save`);

  const progress = typeof applyProgressFromSave === 'function' ? applyProgressFromSave(res, meta) : [];
  C.check = checkChallengeSave(res);
  return { applied: [...progress, ...applied], mismatch: null };
}

/** Start a Challenge run for the save that was just read. */
async function startChallengeRun() {
  const p = CH.pending;
  const name = cleanRunName(`challenge ${p ? p.seedCode : ''}`.trim()) || 'challenge';
  let unique = name;
  for (let n = 2; runList.some((r) => r.name === unique); n += 1) unique = `${name} ${n}`;
  await startNewRun(unique, null, { kind: 'challenge' });
}

/* ── Victory Road and the League ──────────────────────────────────── */

/** The trainers standing in Victory Road's three floors, and which are beaten. */
function challengeVictoryRoad() {
  const trainers = [];
  for (const m of (D.maps && D.maps.maps) || []) {
    if (!/^VictoryRoad_\dF_Frlg$/.test(m.folder)) continue;
    for (const t of m.trainers || []) if (!trainers.includes(t)) trainers.push(t);
  }
  const beaten = trainers.filter((c) => typeof isDefeated === 'function' && isDefeated(c));
  return { trainers, beaten };
}

/** The first League boss not yet beaten (Elite Four split, League maps only). */
function challengeNextBoss() {
  const bosses = typeof bosesSafe === 'function' ? bosesSafe('elitefour') : [];
  const inLeague = (b) => (D.mapOfTrainer[b.trainer.constant] || [])
    .some((p) => /^PokemonLeague_/.test(p.folder));
  return bosses.find((b) => !b.defeated && inLeague(b)) || null;
}

/* ── the Run tab, for a challenge ─────────────────────────────────── */

function renderChallengeHome(main) {
  const C = RUN.challenge || {};
  const P = RUN.progress || {};
  const all = roster();
  const party = all.filter((m) => m.placement === 'party');

  const top = el('div', 'homehead');
  const title = el('div');
  title.append(el('h2', null, RUN.name || 'challenge'));
  // KUDZU_VERSION_NUMBER packing: major << 8 | minor << 3 | stage
  // (1 = "-alpha", 2 = "-beta", 3+ = a letter, as BufferKudzuVersionString writes it).
  const stage = C.genVersion & 0x7;
  const stageText = !stage ? '' : stage === 1 ? '-alpha' : stage === 2 ? '-beta' : `-${String.fromCharCode(96 + stage)}`;
  const ver = C.genVersion
    ? `v${C.genVersion >> 8}.${(C.genVersion >> 3) & 0x1F}${stageText}`
    : '';
  const line = ['Elite Four Challenge'];
  if (C.seedCode) line.push(`seed ${C.seedCode}${ver ? ` · ${ver}` : ''}`);
  if (C.attempts) line.push(`attempt ${C.attempts}`);
  if (C.whiteouts != null) line.push(`${C.whiteouts} whiteout${C.whiteouts === 1 ? '' : 's'}`);
  if (P.playTime) line.push(`${P.playTime.hours}h played`);
  title.append(el('div', 'const', line.join(' · ')));
  top.append(title);
  top.append(el('div', 'grow'));
  top.append(el('div', 'hint', P.syncedAt ? `save read ${ago(P.syncedAt)}` : 'save not read yet'));
  main.append(top);

  if (CH.mismatch) main.append(el('div', 'note', CH.mismatch));

  // ── the seed check ──
  const chk = C.check;
  const seedBox = el('div', 'note');
  if (!chk) {
    seedBox.textContent = 'The save has not been read yet.';
  } else if (chk.ok === null) {
    seedBox.textContent = chk.reason;
  } else if (chk.ok) {
    seedBox.innerHTML = `<b>Seed check passed.</b> All ${chk.total} Pokémon seed ${esc(C.seedCode || '')} rolls are in the save.`;
  } else {
    const miss = chk.missing.slice(0, 8).map((x) => D.byConst[x.species]?.displayName || x.species).join(', ');
    seedBox.innerHTML = `<b>Seed check: ${chk.present} of ${chk.total} rolled Pokémon found.</b> `
      + (chk.hashOk ? '' : 'The stored seed hash does not match its code. ')
      + (miss ? `Not found: ${esc(miss)}${chk.missing.length > 8 ? ', …' : ''}. ` : '')
      + 'A released Pokémon is enough to cause this.';
  }
  main.append(seedBox);

  // ── numbers ──
  const sum = el('div', 'capsum');
  const cell = (n, label, cls, go) => {
    const c = el('div', `cs ${cls || ''}${go ? ' link' : ''}`);
    c.append(el('b', null, String(n)));
    c.append(el('span', null, label));
    if (go) c.addEventListener('click', go);
    return c;
  };
  const vr = challengeVictoryRoad();
  const e4 = C.eliteFour || {};
  const e4n = ['lorelei', 'bruno', 'agatha', 'lance'].filter((w) => e4[w]).length;
  sum.append(cell(party.length, 'in party', '', () => homeGo('box')));
  sum.append(cell(all.length - party.length, 'in the PC', '', () => homeGo('box')));
  sum.append(cell(`${vr.beaten.length}/${vr.trainers.length}`, 'Victory Road', vr.beaten.length === vr.trainers.length && vr.trainers.length ? 'good' : ''));
  sum.append(cell(`${e4n}/4`, 'Elite Four', e4n === 4 ? 'good' : ''));
  sum.append(cell(e4.champion ? 'yes' : 'no', 'Champion', e4.champion ? 'good' : ''));
  if (typeof capTotals === 'function' && D.bottlecaps) {
    const t = capTotals();
    sum.append(cell(t.inHand, 'caps in hand', t.inHand < 0 ? 'bad' : '', () => homeGo('caps')));
  }
  main.append(sum);

  // ── next fight ──
  // Only the League is reachable in a challenge. The general nextBossFight()
  // walks the whole game, and the Victory Road split also holds Sevii fights.
  const next = challengeNextBoss();
  main.append(el('h3', null, 'Next boss fight'));
  if (next) {
    const wrap = el('div', 'bosses');
    wrap.append(bossRow(next, { next: true }));
    main.append(wrap);
  } else {
    main.append(el('div', 'const', 'Every boss fight is beaten.'));
  }

  // ── party ──
  main.append(el('h3', null, `Party — ${party.length}/6`));
  if (party.length) {
    const grid = el('div', 'pcgrid home');
    const order = party.slice().sort((a, b) => (a.rec.boxSlot ?? 99) - (b.rec.boxSlot ?? 99));
    for (const m of order) {
      const c = boxCell({ id: m.id, rec: m.rec, placement: m.placement });
      c.addEventListener('click', () => showTab('box'));
      grid.append(c);
    }
    for (let i = order.length; i < 6; i += 1) grid.append(el('div', 'pccell empty'));
    main.append(grid);
  }

  // ── Victory Road trainers ──
  if (vr.trainers.length) {
    main.append(el('h3', null, 'Victory Road'));
    const names = vr.trainers.map((c) => {
      const t = D.trainerBy && D.trainerBy[c];
      const nm = t ? `${trainerClassName(t)} ${t.name}`.trim() : c;
      return vr.beaten.includes(c) ? `✓ ${nm}` : nm;
    });
    main.append(el('div', 'const', names.join(' · ')));
  }

  // ── earlier attempts ──
  if ((C.history || []).length) {
    main.append(el('h3', null, 'Earlier attempts'));
    const t = el('table', 'grid');
    t.innerHTML = '<tr><th>Attempt</th><th>Seed</th><th>Victory Road</th><th>Elite Four</th><th>Champion</th><th>Party</th></tr>';
    for (const h of C.history.slice().reverse()) {
      const tr = el('tr');
      tr.append(el('td', 'mono', dash(h.attempts)));
      tr.append(el('td', 'mono', dash(h.seedCode)));
      tr.append(el('td', null, dash(h.progress && h.progress.victoryRoad)));
      tr.append(el('td', null, h.progress ? `${h.progress.eliteFour}/4` : '—'));
      tr.append(el('td', null, h.progress && h.progress.champion ? 'beaten' : '—'));
      tr.append(el('td', null, (h.party || []).map((s) => D.byConst[s]?.displayName || s).join(', ')));
      t.append(tr);
    }
    main.append(t);
  }

  // ── preview another seed ──
  main.append(el('h3', null, 'Preview a seed'));
  const row = el('div', 'row');
  const input = el('input');
  input.placeholder = 'seed code, e.g. KDZ7Q4M';
  input.maxLength = 7;
  const go = el('button', null, 'Preview');
  const out = el('div');
  go.addEventListener('click', () => renderChallengePreview(out, input.value));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') renderChallengePreview(out, input.value); });
  row.append(input, go);
  main.append(row, out);
  if (C.seedCode && !input.value) input.value = C.seedCode;
}

/** The roll for a typed code, as a table: what that seed hands out. */
function renderChallengePreview(out, code) {
  out.textContent = '';
  if (!chContractOk()) {
    out.append(el('div', 'note', 'Seeds cannot be previewed: the ROM\'s roll rules changed since this tracker was written.'));
    return;
  }
  const bytes = chCodeBytes(code);
  if (!bytes) { out.append(el('div', 'note', 'Codes are letters and digits, up to 7.')); return; }
  const roll = rollChallenge(chHashBytes(bytes));
  const M = idMaps();
  const natureName = (n) => (M.nature.get(n) || {}).displayName || n;
  const itemName = (c) => (c === 'ITEM_NONE' ? '' : ((D.items || []).find((i) => i.constant === c) || {}).displayName || c);
  out.append(el('div', 'const', `${roll.party.length + roll.box.length} Pokémon: ${roll.box.length} in the box`
    + (roll.hasMythical ? ', one of them a Relic mythical' : '')
    + (roll.bagItems.length ? `. Bag: ${roll.bagItems.map(itemName).join(', ')}` : '')
    + `. Item exchange: ${roll.exchangeItems.map(itemName).join(', ')}`));
  const t = el('table', 'grid');
  t.innerHTML = '<tr><th></th><th>Pokémon</th><th>Nature</th><th>IVs (HP/Atk/Def/SpA/SpD/Spe)</th><th>Item</th><th>Moves</th></tr>';
  const kindLabel = { starter: 'Starter', adoption: 'Adoption', navelRock: 'Navel Rock', birthIsland: 'Birth Island', box: 'Box', mythical: 'Relic' };
  for (const m of [...roll.party, ...roll.box]) {
    const tr = el('tr');
    tr.append(el('td', 'const', kindLabel[m.kind] || m.kind));
    const c = el('td');
    c.append(spr(m.species));
    c.append(document.createTextNode(D.byConst[m.species]?.fullName || D.byConst[m.species]?.displayName || m.species));
    tr.append(c);
    tr.append(el('td', null, natureName(m.nature)));
    // The roll keeps the game's stat order (HP Atk Def Spe SpA SpD); shown in
    // the order the rest of the app writes IVs.
    const iv = m.ivs;
    tr.append(el('td', 'mono', [iv[0], iv[1], iv[2], iv[4], iv[5], iv[3]].join('/')));
    tr.append(el('td', null, itemName(m.heldItem)));
    tr.append(el('td', null, (m.moves || []).map((mv) => (D.moveBy[mv] || {}).displayName || mv).join(' / ')));
    t.append(tr);
  }
  out.append(t);
}

/** A nuzlocke run that just saw a challenge save: offer the right run. */
function challengePendingCard() {
  if (!CH.pending || isChallengeRun()) return null;
  const box = el('div', 'note');
  box.innerHTML = `<b>The save is an Elite Four Challenge</b> (${esc(CH.pending.trainer || '')}, seed `
    + `${esc(CH.pending.seedCode)}). It was not applied to this nuzlocke run. `;
  const b = el('button', null, 'Start a Challenge run');
  b.addEventListener('click', () => startChallengeRun());
  box.append(b);
  return box;
}

window.rollChallenge = rollChallenge;
window.checkChallengeSave = checkChallengeSave;
