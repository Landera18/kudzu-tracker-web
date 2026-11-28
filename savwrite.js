/* Writing to a .sav — sav.js run in reverse.
 *
 * The Sandbox tab is a save editor in the manner of PKHeX: it changes any field
 * of a Pokémon, moves, clones, creates and deletes them, and edits the bag and
 * the trainer. Everything here is an operation on a copy of the file - one
 * ArrayBuffer in, a new ArrayBuffer out - and nothing else.
 *
 * What the game checks, and therefore what this has to get right:
 *
 *   the Pokémon    BoxPokemon.checksum is the sum of the 24 decrypted halfwords
 *                  of the secure block. A mismatch makes it a Bad Egg.
 *   the sector     every 4 KB sector carries a checksum of its data region
 *                  (CalculateChecksum in src/save.c). A mismatch makes the game
 *                  refuse the whole slot and fall back to the older one.
 *   the party      playerPartyCount has to match the Pokémon that are there, and
 *                  they have to be packed from slot 0.
 *
 * The sector checksum covers only `sizeof(struct)` bytes of the last sector of
 * a block, and the struct sizes are exactly what this fork's headers cannot be
 * trusted on (see findLevelCap in sav.js). They are not needed: the game zeroes
 * the sector buffer before filling it, so the bytes past the struct are zero and
 * summing the WHOLE data region gives the same number. That is not assumed - it
 * is checked against every sector of the live slot before a byte is changed,
 * and a save where it does not hold is refused.
 *
 * A party Pokémon also stores its level and battle stats, which the game only
 * recomputes on a level-up or a trip through the PC. They are recomputed here
 * with CalculateMonStats' own integer arithmetic - verified against a real
 * save, where it reproduces every stored stat of all six party Pokémon.
 *
 * Nature and shininess are written the way the game's own mints and the
 * attribute NPC write them: BoxPokemon.hiddenNatureModifier and shinyModifier,
 * leaving the personality alone. Only a change of gender or a clone needs a new
 * personality, and pkReidentify keeps both through it.
 *
 * Every operation is read back by verifyFrame + verifyRoster before it is
 * returned: bytes outside what it said it would touch, a sector or Pokémon that
 * fails its checksum, or any other Pokémon reading differently, and the result
 * is thrown away.
 *
 * No DOM and no globals beyond sav.js: every dataset arrives as an argument, so
 * the self-test can run this against a real save.
 */
'use strict';

const SAVW_STATS = ['hp', 'attack', 'defense', 'speed', 'spAttack', 'spDefense'];
const SAVW_IV_FIELD = {
  hp: 'hpIV', attack: 'attackIV', defense: 'defenseIV',
  speed: 'speedIV', spAttack: 'spAttackIV', spDefense: 'spDefenseIV',
};
const SAVW_EV_FIELD = {
  hp: 'hpEV', attack: 'attackEV', defense: 'defenseEV',
  speed: 'speedEV', spAttack: 'spAttackEV', spDefense: 'spDefenseEV',
};
const SAVW_HYPER_FIELD = {
  hp: 'hyperTrainedHP', attack: 'hyperTrainedAttack', defense: 'hyperTrainedDefense',
  speed: 'hyperTrainedSpeed', spAttack: 'hyperTrainedSpAttack', spDefense: 'hyperTrainedSpDefense',
};

/** sCompressedStatuses in src/pokemon.c: index -> STATUS1 bits. */
const SAVW_STATUS = [0, 1, 2, 3, 4, 5, 8, 16, 32, 64, 128, 4096];
const SAVW_TOXIC_COUNTER = 0xF00;
const SAVW_MAIL_NONE = 0xFF;
const SAVW_LANGUAGE_ENGLISH = 2;
const SAVW_MAX_ITEM_QUANTITY = 999;       // MAX_BAG_ITEM_CAPACITY
const SAVW_MAX_MONEY = 999999;
const SAVW_MAX_COINS = 9999;

/** CalculateChecksum in src/save.c: u32 words summed, then folded to 16 bits. */
function sectorChecksum(u8, base, size) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let total = 0;
  for (let i = 0; i + 4 <= size; i += 4) total = (total + v.getUint32(base + i, true)) >>> 0;
  return ((total >>> 16) + total) & 0xFFFF;
}

/** Store a bitfield described by monlayout - the inverse of bits() in sav.js. */
function wrBits(view, base, f, value) {
  const at = base + f.byteOffset;
  const n = f.bytes;
  const width = f.bitOffset == null ? n * 8 : f.bitWidth;
  const max = width >= 32 ? 0xFFFFFFFF : ((1 << width) >>> 0) - 1;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${f.name}: ${value} does not fit in ${width} bits`);
  }
  const read = () => (n === 1 ? view.getUint8(at) : n === 2 ? view.getUint16(at, true) : view.getUint32(at, true));
  const write = (x) => {
    if (n === 1) view.setUint8(at, x); else if (n === 2) view.setUint16(at, x, true);
    else view.setUint32(at, x >>> 0, true);
  };
  if (f.bitOffset == null) { write(value); return; }
  const mask = (max << f.bitOffset) >>> 0;
  write((((read() & ~mask) >>> 0) | ((value << f.bitOffset) >>> 0)) >>> 0);
}

/** A header bitfield: savelayout's {offset, bits: [shift, width]}. */
function headGet(view, f) {
  const wide = f.bits[0] + f.bits[1] > 8;
  const unit = wide ? view.getUint16(f.offset, true) : view.getUint8(f.offset);
  return (unit >>> f.bits[0]) & ((1 << f.bits[1]) - 1);
}

function headSet(view, f, value) {
  const max = (1 << f.bits[1]) - 1;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`header field: ${value} does not fit in ${f.bits[1]} bits`);
  }
  const wide = f.bits[0] + f.bits[1] > 8;
  const unit = wide ? view.getUint16(f.offset, true) : view.getUint8(f.offset);
  const next = (unit & ~(max << f.bits[0])) | (value << f.bits[0]);
  if (wide) view.setUint16(f.offset, next & 0xFFFF, true); else view.setUint8(f.offset, next & 0xFF);
}

/** GET_SHINY_VALUE. Below SHINY_ODDS the Pokémon is naturally shiny. */
const SAVW_SHINY_ODDS = 8;
function shinyValue(otId, personality) {
  return ((otId >>> 16) ^ (otId & 0xFFFF) ^ (personality >>> 16) ^ (personality & 0xFFFF)) >>> 0;
}

/* ── experience, level, stats ─────────────────────────────────────── */

function growthRow(sp, experience) {
  const rate = sp && sp.growthRate;
  if (!experience || !experience.tables || !rate) return null;
  const g = (experience.growthRates || []).find((x) => x.id === rate.id || x.constant === rate.constant);
  return g ? experience.tables[g.row] : null;
}

/** GetLevelFromBoxMonExp: the highest level whose requirement the exp has met. */
function levelForExp(sp, exp, experience) {
  const row = growthRow(sp, experience);
  if (!row) return null;
  let lv = 1;
  for (let i = 1; i < row.length; i += 1) {
    if (row[i] == null || row[i] > exp) break;
    lv = i;
  }
  return Math.min(lv, experience.maxLevel || 100);
}

function expForLevel(sp, level, experience) {
  const row = growthRow(sp, experience);
  return row && row[level] != null ? row[level] : null;
}

/**
 * CalculateMonStats in src/pokemon.c, integer for integer.
 *
 * `hyper` marks Hyper Trained stats, which the game computes as IV 31 without
 * touching the IV. Friendship does nothing here: B_FRIENDSHIP_BOOST is FALSE.
 */
function calcMonStats(sp, level, ivs, evs, hyper, nature) {
  const out = {};
  const mods = (nature && nature.modifiers) || {};
  for (const k of SAVW_STATS) {
    const base = sp.baseStats[k];
    const iv = hyper && hyper[k] ? 31 : ivs[k];
    const ev = (evs && evs[k]) || 0;
    if (k === 'hp') {
      out.hp = sp.constant === 'SPECIES_SHEDINJA' ? 1
        : Math.floor(((2 * base + iv + Math.floor(ev / 4)) * level) / 100) + level + 10;
      continue;
    }
    let n = Math.floor(((2 * base + iv + Math.floor(ev / 4)) * level) / 100) + 5;
    // ModifyStatByNature: stat * 110 / 100 or stat * 90 / 100, truncated.
    if (mods[k] > 1) n = Math.floor((n * 110) / 100);
    else if (mods[k] < 1) n = Math.floor((n * 90) / 100);
    out[k] = n;
  }
  return out;
}

/** CalculatePPWithBonus: each PP Up adds a fifth of the base, truncated. */
function maxPPOf(basePP, ups) {
  return basePP + Math.floor((basePP * 20 * ups) / 100);
}

/* ── names ────────────────────────────────────────────────────────── */

/** char -> byte, from the extracted charmap. The first byte to claim a
    character wins, which is the rule the decoder uses in the other direction. */
function reverseCharmap(charmap) {
  const rev = new Map();
  for (const [code, ch] of Object.entries(charmap || {})) {
    if (!rev.has(ch)) rev.set(ch, Number(code));
  }
  // charmap.txt maps both the typographic and the plain apostrophe to one
  // byte; only the first survives extraction, and species names use the other.
  if (!rev.has("'") && rev.has('’')) rev.set("'", rev.get('’'));
  return rev;
}

/** A name as `length` game bytes, terminator-padded; null if it cannot be spelt. */
function encodeName(text, charmap, terminator, length) {
  const rev = reverseCharmap(charmap);
  const chars = [...String(text || '')];
  if (!chars.length || chars.length > length) return null;
  const out = new Array(length).fill(terminator);
  for (let i = 0; i < chars.length; i += 1) {
    const b = rev.get(chars[i]);
    if (b == null || b === terminator) return null;
    out[i] = b;
  }
  return out;
}

/* ── where a Pokémon is ───────────────────────────────────────────── */

/** target: {where:'party', slot} or {where:'box', box (1-based), slot}. */
function monAddress(L, target) {
  if (target.where === 'party') {
    const B1 = L.saveBlock1;
    if (!(target.slot >= 0 && target.slot < B1.partySize)) return null;
    return {
      party: true, first: L.sectorIds.saveBlock1Start, last: L.sectorIds.saveBlock1End,
      offset: B1.playerParty + target.slot * B1.monBytes, bytes: B1.monBytes,
    };
  }
  const St = L.storage.boxes;
  const b = target.box - 1;
  if (!(b >= 0 && b < St.boxes && target.slot >= 0 && target.slot < St.perBox)) return null;
  return {
    party: false, first: L.sectorIds.storageStart, last: L.sectorIds.storageEnd,
    offset: St.offset + (b * St.perBox + target.slot) * St.entryBytes, bytes: St.entryBytes,
  };
}

const targetLabel = (t) => (t.where === 'party'
  ? `party slot ${t.slot + 1}` : `box ${t.box}, slot ${t.slot + 1}`);
const slotId = (t) => (t.where === 'party' ? `p${t.slot}` : `b${t.box}:${t.slot}`);

/* ── the save, opened for editing ─────────────────────────────────── */

/** A private copy of the file, its live slot checked. Edits go into `blocks`
    (SaveBlock1 etc. as the game sees them) and ctxCommit puts them back. */
function openSave(bytes, L) {
  const S = L.sector;
  const out = bytes.slice(0);
  const u8 = new Uint8Array(out);
  const slot = savSlot(out, S);
  if (slot.error) return { error: slot.error };
  if (slot.live.length !== S.perSlot) {
    return { error: `save slot ${slot.useSlot + 1} has ${slot.live.length} of ${S.perSlot} sectors - `
      + 'it is mid-write or damaged, and is not edited in that state' };
  }
  for (const s of slot.live) {
    if (sectorChecksum(u8, s.base, S.dataSize) !== s.checksum) {
      return { error: `sector ${s.index} (id ${s.id}) does not match its own checksum before any `
        + 'change. The writer relies on reproducing the game\'s checksums, so it will not '
        + 'touch a save where it cannot.' };
    }
  }
  return { out, u8, slot, S, blocks: new Map(), regions: [] };
}

function ctxBlock(ctx, first, last) {
  const had = ctx.blocks.get(first);
  if (had) return had;
  const data = new Uint8Array((last - first + 1) * ctx.S.dataSize);
  for (const s of ctx.slot.live) {
    if (s.id < first || s.id > last) continue;
    data.set(ctx.u8.subarray(s.base, s.base + ctx.S.dataSize), (s.id - first) * ctx.S.dataSize);
  }
  ctx.blocks.set(first, data);
  return data;
}

/** Change bytes of a block, and say so: only what is `put` may differ later. */
function ctxPut(ctx, first, last, offset, bytes) {
  ctxBlock(ctx, first, last).set(bytes, offset);
  ctx.regions.push({ first, last, lo: offset, hi: offset + bytes.length });
}

/** Into the file, with the checksums of the sectors that were touched. */
function ctxCommit(ctx) {
  const { S, u8, slot } = ctx;
  const view = new DataView(ctx.out);
  const allowed = [];                                // file ranges that may differ
  const touched = new Set();
  for (const r of ctx.regions) {
    const block = ctx.blocks.get(r.first);
    for (const s of slot.live) {
      if (s.id < r.first || s.id > r.last) continue;
      const lo = (s.id - r.first) * S.dataSize;
      const from = Math.max(r.lo, lo);
      const to = Math.min(r.hi, lo + S.dataSize);
      if (from >= to) continue;
      u8.set(block.subarray(from, to), s.base + (from - lo));
      allowed.push([s.base + (from - lo), s.base + (to - lo)]);
      touched.add(s);
    }
  }
  for (const s of touched) {
    view.setUint16(s.base + S.checksumOffset, sectorChecksum(u8, s.base, S.dataSize), true);
    allowed.push([s.base + S.checksumOffset, s.base + S.checksumOffset + 2]);
  }
  return { allowed, sectorsTouched: [...touched].map((s) => s.index) };
}

/* ── a Pokémon as plain bytes ─────────────────────────────────────── */

/* 80 bytes: the header as it is in the file, then the secure block decrypted
   and in Growth, Attacks, EVs, Misc order - so a field is always in one place,
   whatever the personality says. pkSeal is the only way back into the file. */

function pkOpen(bytes, base, L, ML) {
  const F = L.boxPokemon.fields;
  const src = new DataView(bytes.buffer, bytes.byteOffset + base, L.boxPokemon.sizeBytes);
  const plain = new Uint8Array(L.boxPokemon.sizeBytes);
  plain.set(bytes.subarray(base, base + F.secure.offset), 0);
  const v = new DataView(plain.buffer);
  const personality = src.getUint32(F.personality.offset, true);
  const key = (personality ^ src.getUint32(F.otId.offset, true)) >>> 0;
  const size = ML.substructSizeBytes;
  const order = SUBSTRUCT_ORDERS[personality % 24];
  for (let want = 0; want < 4; want += 1) {
    const from = F.secure.offset + order.indexOf(want) * size;
    const to = F.secure.offset + want * size;
    for (let i = 0; i < size; i += 4) v.setUint32(to + i, (src.getUint32(from + i, true) ^ key) >>> 0, true);
  }
  return plain;
}

/** Re-checksum, shuffle and encrypt for the personality the header now holds. */
function pkSeal(plain, L, ML) {
  const F = L.boxPokemon.fields;
  const out = new Uint8Array(L.boxPokemon.sizeBytes);
  out.set(plain.subarray(0, F.secure.offset), 0);
  const p = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const v = new DataView(out.buffer);
  let sum = 0;
  for (let i = 0; i < F.secure.bytes; i += 2) sum = (sum + p.getUint16(F.secure.offset + i, true)) & 0xFFFF;
  v.setUint16(F.checksum.offset, sum, true);
  const personality = p.getUint32(F.personality.offset, true);
  const key = (personality ^ p.getUint32(F.otId.offset, true)) >>> 0;
  const size = ML.substructSizeBytes;
  const order = SUBSTRUCT_ORDERS[personality % 24];
  for (let want = 0; want < 4; want += 1) {
    const from = F.secure.offset + want * size;
    const to = F.secure.offset + order.indexOf(want) * size;
    for (let i = 0; i < size; i += 4) v.setUint32(to + i, (p.getUint32(from + i, true) ^ key) >>> 0, true);
  }
  return out;
}

/** Field access on plain bytes. s is 'g' 'a' 'e' or 'm', as in sav.js. */
function pkAccess(plain, L, ML) {
  const v = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const F = L.boxPokemon.fields;
  const size = ML.substructSizeBytes;
  const sec = F.secure.offset;
  const at = { g: sec, a: sec + size, e: sec + 2 * size, m: sec + 3 * size };
  const S = {
    g: ML.structs.PokemonSubstruct0.byName, a: ML.structs.PokemonSubstruct1.byName,
    e: ML.structs.PokemonSubstruct2.byName, m: ML.structs.PokemonSubstruct3.byName,
  };
  return {
    plain, v, F,
    has: (s, name) => !!S[s][name],
    get: (s, name) => bits(v, at[s], S[s][name]),
    set: (s, name, value) => {
      if (!S[s][name]) throw new Error(`this build has no ${name} field`);
      wrBits(v, at[s], S[s][name], value);
    },
    head: (name) => headGet(v, F[name]),
    setHead: (name, value) => headSet(v, F[name], value),
    personality: () => v.getUint32(F.personality.offset, true),
    otId: () => v.getUint32(F.otId.offset, true),
  };
}

function pkSetNickname(pk, enc) {
  const { F, v } = pk;
  for (let i = 0; i < F.nickname.bytes; i += 1) v.setUint8(F.nickname.offset + i, enc[i]);
  if (pk.has('g', 'nickname11')) pk.set('g', 'nickname11', enc[F.nickname.bytes]);
  if (pk.has('g', 'nickname12')) pk.set('g', 'nickname12', enc[F.nickname.bytes + 1]);
}

/**
 * Give a Pokémon a new personality or OT id without changing what it is.
 *
 * Both feed things the player can see: the nature (personality % 25, corrected
 * by hiddenNatureModifier) and shininess (the shiny value, corrected by
 * shinyModifier). The corrections are redone against the new numbers so neither
 * moves. pkSeal then reshuffles and re-encrypts for them.
 */
function pkReidentify(pk, personality, otId) {
  const { v, F } = pk;
  const natureNow = (pk.personality() % 25) ^ pk.head('hiddenNatureModifier');
  const shinyNow = (shinyValue(pk.otId(), pk.personality()) < SAVW_SHINY_ODDS ? 1 : 0) ^ pk.head('shinyModifier');
  v.setUint32(F.personality.offset, personality >>> 0, true);
  v.setUint32(F.otId.offset, otId >>> 0, true);
  pk.setHead('hiddenNatureModifier', ((personality >>> 0) % 25) ^ natureNow);
  pk.setHead('shinyModifier', (shinyValue(otId >>> 0, personality >>> 0) < SAVW_SHINY_ODDS ? 1 : 0) ^ shinyNow);
}

/* ── party Pokémon: the extra 20 bytes ────────────────────────────── */

function partyPutExtra(view, L, x) {
  const P = L.pokemon.fields;
  view.setUint32(P.status.offset, x.status >>> 0, true);
  view.setUint8(P.level.offset, x.level);
  view.setUint8(P.mail.offset, x.mail);
  view.setUint16(P.hp.offset, x.hp, true);
  view.setUint16(P.maxHP.offset, x.stats.hp, true);
  for (const k of SAVW_STATS.slice(1)) view.setUint16(P[k].offset, x.stats[k], true);
}

/** What BoxMonToMon works out when a Pokémon comes out of the PC. */
function partyExtraFor(pk, data) {
  const sp = data.speciesById.get(pk.get('g', 'species'));
  if (!sp) throw new Error(`species #${pk.get('g', 'species')} is not in the species dataset`);
  const level = levelForExp(sp, pk.get('g', 'experience'), data.experience);
  if (level == null) throw new Error(`no experience table for ${sp.constant}`);
  const nature = data.natureById.get((pk.personality() % 25) ^ pk.head('hiddenNatureModifier'));
  const ivs = {}; const evs = {}; const hyper = {};
  for (const k of SAVW_STATS) {
    ivs[k] = pk.get('m', SAVW_IV_FIELD[k]);
    evs[k] = pk.get('e', SAVW_EV_FIELD[k]);
    hyper[k] = pk.has('a', SAVW_HYPER_FIELD[k]) ? !!pk.get('a', SAVW_HYPER_FIELD[k]) : false;
  }
  const stats = calcMonStats(sp, level, ivs, evs, hyper, nature);
  return {
    status: SAVW_STATUS[pk.head('compressedStatus')] || 0,
    level, mail: SAVW_MAIL_NONE, stats,
    hp: Math.max(0, stats.hp - pk.head('hpLost')),
  };
}

/* ── slots ────────────────────────────────────────────────────────── */

const occupantKey = (e) => (e ? `${e.m.personality}:${e.m.otId}` : null);

function readOccupant(ctx, L, ML, target) {
  const addr = monAddress(L, target);
  if (!addr) throw new Error(`there is no ${targetLabel(target)}`);
  const block = ctxBlock(ctx, addr.first, addr.last);
  const m = addr.party ? parsePartyMon(block.buffer, addr.offset, L, ML)
    : parseBoxMon(block.buffer, addr.offset, L, ML);
  if (!m) return null;
  return { origin: slotId(target), raw: block.slice(addr.offset, addr.offset + addr.bytes), m };
}

function readParty(ctx, L, ML) {
  const B1 = L.saveBlock1;
  const block = ctxBlock(ctx, L.sectorIds.saveBlock1Start, L.sectorIds.saveBlock1End);
  const n = Math.min(block[B1.playerPartyCount], B1.partySize);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const e = readOccupant(ctx, L, ML, { where: 'party', slot: i });
    if (e) out.push(e);
  }
  return out;
}

/** The 100 bytes a party slot holds; a Pokémon from the PC gets them worked out. */
function asPartyBytes(e, L, ML, data) {
  if (e.raw.length === L.pokemon.sizeBytes) return e.raw;
  if (!e.m.checksumOk || e.m.isBadEgg) throw new Error('a Bad Egg cannot be put in the party');
  const out = new Uint8Array(L.pokemon.sizeBytes);
  out.set(e.raw, 0);
  const pk = pkAccess(pkOpen(e.raw, 0, L, ML), L, ML);
  partyPutExtra(new DataView(out.buffer), L, partyExtraFor(pk, data));
  return out;
}

/** The 80 a box slot holds. HP and status live in the unencrypted header, and
    OW_PC_HEAL is GEN_LATEST, so a deposit keeps its damage, as in game. */
function asBoxBytes(e, L) {
  const out = e.raw.slice(0, L.boxPokemon.sizeBytes);
  if (e.raw.length === L.boxPokemon.sizeBytes) return out;
  const F = L.boxPokemon.fields;
  const v = new DataView(out.buffer);
  headSet(v, F.hpLost, Math.max(0, (e.m.maxHP || 0) - (e.m.hp || 0)) & 0x3FFF);
  const idx = SAVW_STATUS.indexOf((e.m.status || 0) & ~SAVW_TOXIC_COUNTER);
  headSet(v, F.compressedStatus, Math.max(0, idx));
  return out;
}

function writeBoxSlot(ctx, L, target, bytes) {
  const addr = monAddress(L, target);
  ctxPut(ctx, addr.first, addr.last, addr.offset, bytes || new Uint8Array(addr.bytes));
}

/** Packed from slot 0, the rest zero, the count byte matching (CompactPartySlots). */
function writeParty(ctx, L, ML, data, list) {
  const B1 = L.saveBlock1;
  const { saveBlock1Start: first, saveBlock1End: last } = L.sectorIds;
  if (list.length > B1.partySize) throw new Error('the party is full');
  const bytes = new Uint8Array(B1.partySize * B1.monBytes);
  list.forEach((e, i) => bytes.set(asPartyBytes(e, L, ML, data), i * B1.monBytes));
  ctxPut(ctx, first, last, B1.playerParty, bytes);
  ctxPut(ctx, first, last, B1.playerPartyCount, new Uint8Array([list.length]));
}

/* ── editing one Pokémon ──────────────────────────────────────────── */

/* Plain settable fields: edit key -> [substruct, field, largest value].
   The edit key is also the name sav.js reads the field back under. */
const SAVW_SIMPLE = {
  friendship: ['g', 'friendship', 255],
  pokeball: ['g', 'pokeball', 63],
  teraTypeId: ['g', 'teraType', 31],
  metLocation: ['m', 'metLocation', 255],
  metLevel: ['m', 'metLevel', 127],
  metGame: ['m', 'metGame', 15],
  otGender: ['m', 'otGender', 1],
  killCount: ['m', 'killCount', 255],
  pokerus: ['m', 'pokerus', 255],
};

/**
 * Change a Pokémon in place, inside an open save. `edit` may hold any of
 *
 *   speciesId level experience natureId abilityNum heldItemId nickname
 *   ivs evs hyperTrained moveIds pp ppUps
 *   friendship pokeball teraTypeId metLocation metLevel metGame fateful
 *   otName otGender otId personality shiny markings killCount pokerus
 *   hp statusIndex
 *
 * A key that is absent is left alone. Returns {expected} for checkMonEdit, or
 * {error}.
 */
function editMon(ctx, L, ML, data, target, expectKey, edit) {
  const addr = monAddress(L, target);
  if (!addr) return { error: `there is no ${targetLabel(target)}` };
  const block = ctxBlock(ctx, addr.first, addr.last);
  const base = addr.offset;
  const before = addr.party ? parsePartyMon(block.buffer, base, L, ML) : parseBoxMon(block.buffer, base, L, ML);
  if (!before) return { error: `${targetLabel(target)} is empty` };
  if (`${before.personality}:${before.otId}` !== expectKey) {
    return { error: `a different Pokémon is in ${targetLabel(target)} now - the save changed `
      + 'since it was loaded. Reload and make the edit again.' };
  }
  if (!before.checksumOk || before.isBadEgg) {
    return { error: 'that Pokémon already fails its own checksum (a Bad Egg); it is left alone' };
  }
  if (before.isEgg) return { error: 'eggs are not edited' };

  const plain = pkOpen(block, base, L, ML);
  const pk = pkAccess(plain, L, ML);
  const F = L.boxPokemon.fields;
  const term = L.terminator;

  const oldSp = data.speciesById.get(before.speciesId);
  if (!oldSp) return { error: `species #${before.speciesId} is not in the species dataset` };
  const notes = [];

  /* species */
  let sp = oldSp;
  if (edit.speciesId != null && edit.speciesId !== before.speciesId) {
    sp = data.speciesById.get(edit.speciesId);
    if (!sp) return { error: `species #${edit.speciesId} is not in the species dataset` };
    pk.set('g', 'species', sp.id);
    // A Pokémon with no nickname stores its species name, and the game tells
    // the two apart by comparing them - so an un-nicknamed one has to follow
    // the species or it becomes a Charizard nicknamed "Bewear".
    const current = decodeName(before.nicknameBytes, L.charmap, term);
    if (edit.nickname == null && current === oldSp.displayName) {
      const enc = encodeName(sp.displayName, L.charmap, term, F.nickname.bytes + 2);
      if (enc) pkSetNickname(pk, enc);
      else {
        notes.push(`"${sp.displayName}" cannot be spelt in the game's character set, so the name `
          + `stays "${current}"`);
      }
    }
  }

  /* names */
  let nickname = null;
  if (edit.nickname != null) {
    const enc = encodeName(edit.nickname, L.charmap, term, F.nickname.bytes + 2);
    if (!enc) return { error: `"${edit.nickname}" cannot be spelt in the game's character set, or is too long` };
    pkSetNickname(pk, enc);
    nickname = edit.nickname;
  }
  let otName = null;
  if (edit.otName != null) {
    const enc = encodeName(edit.otName, L.charmap, term, F.otName.bytes);
    if (!enc) return { error: `"${edit.otName}" cannot be spelt as a trainer name` };
    enc.forEach((b, i) => pk.v.setUint8(F.otName.offset + i, b));
    otName = edit.otName;
  }

  /* level -> experience. A box Pokémon has no level of its own. An exact
     experience wins and the level follows from it. */
  const oldLevel = before.level ?? levelForExp(oldSp, before.experience, data.experience);
  let level = oldLevel;
  if (edit.level != null) {
    level = Math.max(1, Math.min(data.experience.maxLevel || 100, Math.trunc(edit.level)));
  }
  let experience = before.experience;
  if (edit.experience != null) {
    const top = expForLevel(sp, data.experience.maxLevel || 100, data.experience);
    if (top == null) return { error: `no experience table for ${sp.constant}` };
    if (!(Number.isInteger(edit.experience) && edit.experience >= 0 && edit.experience <= top)) {
      return { error: `experience must be 0-${top}` };
    }
    experience = edit.experience;
    pk.set('g', 'experience', experience);
    level = levelForExp(sp, experience, data.experience);
  } else {
    const curveChanged = sp !== oldSp
      && growthRow(sp, data.experience) !== growthRow(oldSp, data.experience);
    if (level !== oldLevel || curveChanged
        || levelForExp(sp, experience, data.experience) !== level) {
      // Exactly the level's threshold: the species' own curve decides the level,
      // so the same experience is a different level on another curve.
      const need = expForLevel(sp, level, data.experience);
      if (need == null) return { error: `no experience table for ${sp.constant}` };
      experience = need;
      pk.set('g', 'experience', experience);
    }
  }

  /* who it is: personality and OT id. pkReidentify holds nature and shininess
     still; everything after this is written against the new numbers. */
  const personality = edit.personality != null ? edit.personality >>> 0 : before.personality;
  const otId = edit.otId != null ? edit.otId >>> 0 : before.otId;
  if (personality !== before.personality || otId !== before.otId) {
    if (personality === 0 && otId === 0) return { error: 'a personality and OT id of 0 mean an empty slot' };
    pkReidentify(pk, personality, otId);
  }

  /* nature, shininess, ability slot, held item */
  let natureId = before.natureId;
  if (edit.natureId != null && edit.natureId !== before.natureId) {
    if (!data.natureById.has(edit.natureId)) return { error: `nature #${edit.natureId} does not exist` };
    natureId = edit.natureId;
    pk.setHead('hiddenNatureModifier', (personality % 25) ^ natureId);
  }
  if (edit.shiny != null) {
    pk.setHead('shinyModifier', (shinyValue(otId, personality) < SAVW_SHINY_ODDS ? 1 : 0) ^ (edit.shiny ? 1 : 0));
  }
  if (edit.abilityNum != null && edit.abilityNum !== before.abilityNum) {
    if (!pk.has('m', 'abilityNum')) return { error: 'this build has no abilityNum field' };
    if (!(edit.abilityNum >= 0 && edit.abilityNum <= 2)) return { error: 'ability slot must be 0, 1 or 2' };
    pk.set('m', 'abilityNum', edit.abilityNum);
  }
  if (edit.heldItemId != null && edit.heldItemId !== before.heldItemId) {
    if (edit.heldItemId !== 0 && !data.itemById.has(edit.heldItemId)) {
      return { error: `item #${edit.heldItemId} is not in the items dataset` };
    }
    pk.set('g', 'heldItem', edit.heldItemId);
  }

  /* the plain numbers */
  for (const [key, [s, field, top]] of Object.entries(SAVW_SIMPLE)) {
    if (edit[key] == null) continue;
    if (!(Number.isInteger(edit[key]) && edit[key] >= 0 && edit[key] <= top)) {
      return { error: `${key} must be 0-${top}` };
    }
    pk.set(s, field, edit[key]);
  }
  if (edit.fateful != null) pk.set('m', 'modernFatefulEncounter', edit.fateful ? 1 : 0);
  if (edit.markings != null) pk.setHead('markings', edit.markings);

  /* IVs, EVs, Hyper Training */
  const ivs = Object.assign({}, before.ivs);
  const evs = Object.assign({}, before.evs);
  const hyper = Object.assign({}, before.hyperTrained);
  for (const k of SAVW_STATS) {
    if (edit.ivs && edit.ivs[k] != null) {
      const n = Math.trunc(edit.ivs[k]);
      if (!(n >= 0 && n <= 31)) return { error: `${k} IV must be 0-31` };
      ivs[k] = n;
      pk.set('m', SAVW_IV_FIELD[k], n);
    }
    if (edit.evs && edit.evs[k] != null) {
      const n = Math.trunc(edit.evs[k]);
      if (!(n >= 0 && n <= 255)) return { error: `${k} EV must be 0-255` };
      evs[k] = n;
      pk.set('e', SAVW_EV_FIELD[k], n);
    }
    if (edit.hyperTrained && edit.hyperTrained[k] != null) {
      hyper[k] = !!edit.hyperTrained[k];
      pk.set('a', SAVW_HYPER_FIELD[k], hyper[k] ? 1 : 0);
    }
  }

  /* moves. A move that stays keeps its PP and its PP Ups wherever it ends up;
     a new one arrives full with none, which is what the game does when a move
     is replaced (RemoveMonPPBonus). Gaps are closed: the game's menus expect
     the moves packed from the first slot. */
  const moveF = ['move1', 'move2', 'move3', 'move4'];
  const ppF = ['pp1', 'pp2', 'pp3', 'pp4'];
  let finalMoves = before.moveIds;
  let bonuses = before.ppBonuses;
  let finalPP = before.pp;
  if (edit.moveIds) {
    const want = edit.moveIds.map((n) => Math.trunc(n || 0)).filter((n) => n > 0);
    finalMoves = [0, 1, 2, 3].map((i) => want[i] || 0);
    if (!want.length) return { error: 'a Pokémon needs at least one move' };
    if (want.length > 4) return { error: 'four moves at most' };
    if (new Set(want).size !== want.length) return { error: 'the same move is listed twice' };
    const had = before.moveIds.map((id, i) => ({
      id, pp: before.pp[i], bonus: (before.ppBonuses >>> (2 * i)) & 3,
    }));
    bonuses = 0;
    finalPP = [];
    for (let i = 0; i < 4; i += 1) {
      const id = want[i] || 0;
      let pp = 0; let bonus = 0;
      if (id) {
        const rec = data.moveById.get(id);
        if (!rec) return { error: `move #${id} is not in the moves dataset` };
        const kept = had.find((h) => h.id === id);
        if (kept) { pp = kept.pp; bonus = kept.bonus; } else { pp = rec.pp || 0; }
      }
      pk.set('a', moveF[i], id);
      pk.set('a', ppF[i], Math.min(pp, 127));
      finalPP.push(Math.min(pp, 127));
      bonuses |= bonus << (2 * i);
    }
  }
  if (edit.ppUps) {
    bonuses = 0;
    for (let i = 0; i < 4; i += 1) {
      const n = finalMoves[i] ? Math.trunc(edit.ppUps[i] || 0) : 0;
      if (!(n >= 0 && n <= 3)) return { error: 'PP Ups must be 0-3' };
      bonuses |= n << (2 * i);
    }
  }
  if (edit.pp) {
    finalPP = finalPP.slice();
    for (let i = 0; i < 4; i += 1) {
      if (!finalMoves[i] || edit.pp[i] == null) continue;
      const top = maxPPOf(data.moveById.get(finalMoves[i])?.pp || 0, (bonuses >>> (2 * i)) & 3);
      const n = Math.trunc(edit.pp[i]);
      if (!(n >= 0 && n <= Math.min(top, 127))) return { error: `PP of move ${i + 1} must be 0-${top}` };
      finalPP[i] = n;
      pk.set('a', ppF[i], n);
    }
  }
  if ((edit.moveIds || edit.ppUps) && pk.has('g', 'ppBonuses')) pk.set('g', 'ppBonuses', bonuses);

  /* stats and HP */
  const nature = data.natureById.get(natureId);
  const oldNature = data.natureById.get(before.natureId);
  const oldStats = calcMonStats(oldSp, oldLevel, before.ivs, before.evs, before.hyperTrained, oldNature);
  const stats = calcMonStats(sp, level, ivs, evs, hyper, nature);
  const statusIndex = edit.statusIndex;
  if (statusIndex != null) {
    if (!(statusIndex >= 0 && statusIndex < SAVW_STATUS.length)) return { error: 'no such status' };
    pk.setHead('compressedStatus', statusIndex);
  }
  let hp = null;
  let full = null;
  if (addr.party) {
    // CalculateMonStats: a fainted Pokémon stays fainted, a gain in max HP is
    // added to current HP, and current HP never exceeds the maximum.
    const oldMax = before.maxHP;
    hp = before.hp;
    if (edit.hp != null) hp = Math.max(0, Math.min(stats.hp, Math.trunc(edit.hp)));
    else if (!(hp === 0 && oldMax !== 0)) {
      if (stats.hp > oldMax) hp += stats.hp - oldMax;
      if (hp > stats.hp) hp = stats.hp;
    }
    pk.setHead('hpLost', stats.hp - hp);
    full = new Uint8Array(L.pokemon.sizeBytes);
    full.set(pkSeal(plain, L, ML), 0);
    full.set(block.subarray(base + L.boxPokemon.sizeBytes, base + L.pokemon.sizeBytes), L.boxPokemon.sizeBytes);
    const status = statusIndex != null ? SAVW_STATUS[statusIndex] : before.status;
    partyPutExtra(new DataView(full.buffer), L, {
      status, level, mail: full[L.pokemon.fields.mail.offset], hp, stats,
    });
  } else {
    if (edit.hp != null) {
      pk.setHead('hpLost', stats.hp - Math.max(0, Math.min(stats.hp, Math.trunc(edit.hp))));
    } else if (stats.hp !== oldStats.hp) {
      // A box Pokémon stores the HP it has LOST, and BoxMonToMon subtracts that
      // from a freshly computed maximum - unsigned, so a loss larger than the new
      // maximum would wrap. Fainted stays fainted; anything else keeps its damage
      // but is left at least 1 HP.
      const lost = before.hpLost;
      pk.setHead('hpLost', lost >= oldStats.hp ? stats.hp : Math.min(lost, Math.max(0, stats.hp - 1)));
    }
    full = pkSeal(plain, L, ML);
  }
  ctxPut(ctx, addr.first, addr.last, base, full);

  const asked = {};
  for (const key of Object.keys(SAVW_SIMPLE)) if (edit[key] != null) asked[key] = edit[key];
  return {
    notes,
    before, oldLevel, oldStats,
    expected: {
      key: `${personality}:${otId}`,
      speciesId: sp.id, level, natureId, experience,
      abilityNum: edit.abilityNum != null ? edit.abilityNum : before.abilityNum,
      heldItemId: edit.heldItemId != null ? edit.heldItemId : before.heldItemId,
      ivs, evs, hyper,
      moveIds: finalMoves, pp: finalPP, ppBonuses: edit.moveIds || edit.ppUps ? bonuses : before.ppBonuses,
      stats: addr.party ? stats : null,
      allStats: stats,
      hp, nickname, otName, asked,
      shiny: edit.shiny, fateful: edit.fateful, markings: edit.markings, statusIndex,
    },
  };
}

/**
 * Apply `edit` to the Pokémon at `target` and return a NEW buffer.
 *
 *   data       {speciesById, moveById, itemById, natureById: Map, experience}
 *   expectKey  `${personality}:${otId}` of the Pokémon the edit was made for.
 *              The file is re-read right before writing, and a Pokémon that has
 *              since been moved or released must not have its slot's new
 *              occupant edited in its place.
 *
 * Returns {bytes, report} or {error}. The input is never modified, and the
 * result has already been read back and checked.
 */
function applyMonEdit(bytes, L, ML, data, target, expectKey, edit) {
  try {
    return applyMonEditUnsafe(bytes, L, ML, data, target, expectKey, edit);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

function applyMonEditUnsafe(bytes, L, ML, data, target, expectKey, edit) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return { error: ctx.error };
  const res = editMon(ctx, L, ML, data, target, expectKey, edit);
  if (res.error) return { error: res.error };
  const x = res.expected;
  const done = finishOp(ctx, bytes, L, ML, data, {
    expect: new Map([[slotId(target), { check: (m) => checkMonEdit(m, x, data) }]]),
  });
  if (done.error) return done;
  Object.assign(done.report, { target, notes: res.notes,
    before: {
      speciesId: res.before.speciesId, level: res.oldLevel, natureId: res.before.natureId,
      abilityNum: res.before.abilityNum, heldItemId: res.before.heldItemId, ivs: res.before.ivs,
      moveIds: res.before.moveIds, stats: res.oldStats,
    },
    after: Object.assign({}, x, { stats: x.allStats }),
  });
  if (x.key !== expectKey) done.report.rekey = [{ from: expectKey, to: x.key }];
  return done;
}

/** Did this Pokémon read back as the edit intended? null, or what did not. */
function checkMonEdit(m, x, data) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (`${m.personality}:${m.otId}` !== x.key) return 'the Pokémon\'s identity changed';
  if (!m.checksumOk) return 'it fails its own checksum';
  if (m.speciesId !== x.speciesId) return 'species did not read back';
  if (m.natureId !== x.natureId) return 'nature did not read back';
  if (m.abilityNum !== x.abilityNum) return 'ability slot did not read back';
  if (m.heldItemId !== x.heldItemId) return 'held item did not read back';
  if (m.experience !== x.experience) return 'experience did not read back';
  if (!same(m.ivs, x.ivs)) return 'IVs did not read back';
  if (!same(m.evs, x.evs)) return 'EVs did not read back';
  if (!same(m.hyperTrained, x.hyper)) return 'Hyper Training did not read back';
  if (!same(m.moveIds, x.moveIds)) return 'moves did not read back';
  if (!same(m.pp, x.pp)) return 'PP did not read back';
  if (m.ppBonuses !== x.ppBonuses) return 'PP Ups did not read back';
  for (const [k, v] of Object.entries(x.asked || {})) if (m[k] !== v) return `${k} did not read back`;
  // The game has one apostrophe, so a typed ' comes back as ’.
  const spelt = (s) => String(s).replace(/'/g, '’');
  if (x.nickname != null && spelt(m.nickname) !== spelt(x.nickname)) return 'nickname did not read back';
  if (x.otName != null && spelt(m.otName) !== spelt(x.otName)) return 'OT name did not read back';
  if (x.shiny != null && m.isShiny !== !!x.shiny) return 'shininess did not read back';
  if (x.fateful != null && m.fateful !== !!x.fateful) return 'fateful flag did not read back';
  if (x.markings != null && m.markings !== x.markings) return 'markings did not read back';
  if (x.statusIndex != null && m.compressedStatus !== x.statusIndex) return 'status did not read back';
  const sp = data.speciesById.get(m.speciesId);
  if (levelForExp(sp, m.experience, data.experience) !== x.level) return 'level does not follow from the experience';
  if (x.stats) {
    if (m.level !== x.level) return 'party level did not read back';
    if (m.maxHP !== x.stats.hp || m.hp !== x.hp) return 'HP did not read back';
    for (const k of SAVW_STATS.slice(1)) {
      if (m.stats[k] !== x.stats[k]) return `${k} did not read back`;
    }
    if (m.hp > m.maxHP) return 'current HP exceeds the maximum';
  }
  return null;
}

/* ── moving, cloning, creating, deleting ──────────────────────────── */

/**
 * A slot operation, on a new buffer. `op` is one of
 *
 *   {kind:'move',   from, to, fromKey, toKey}      swaps when `to` is occupied
 *   {kind:'delete', target, key}
 *   {kind:'clone',  from, fromKey, to, personality}
 *   {kind:'paste',  to, plain, personality}        plain: pkOpen bytes, as an array
 *   {kind:'create', to, personality, otId, otName, otGender, metGame, edit}
 *
 * The party stays packed from slot 0, so anything leaving it closes the gap and
 * a Pokémon dropped on an empty party slot lands on the first free one. Each
 * Pokémon's own personality decides how it is encrypted, so a move is a copy
 * of bytes; only the party's extra 20 are worked out on the way in.
 */
function applySlotOp(bytes, L, ML, data, op) {
  try {
    return applySlotOpUnsafe(bytes, L, ML, data, op);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/** Held Mail lives in SaveBlock1, indexed from the party slot. */
function holdsMail(e, data) {
  const it = data.itemById.get(e.m.heldItemId);
  return !!it && /_MAIL$/.test(it.constant) && e.m.mail != null && e.m.mail !== SAVW_MAIL_NONE;
}

function applySlotOpUnsafe(bytes, L, ML, data, op) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return { error: ctx.error };
  let party = readParty(ctx, L, ML);
  let partyTouched = false;
  const expect = new Map();
  const report = {};

  const get = (t) => (t.where === 'party' ? (party[t.slot] || null) : readOccupant(ctx, L, ML, t));
  const place = (t, e) => {
    if (t.where === 'party') {
      partyTouched = true;
      if (t.slot < party.length) party[t.slot] = e;
      else if (e) party.push(e);
      return;
    }
    writeBoxSlot(ctx, L, t, e ? asBoxBytes(e, L) : null);
    expect.set(slotId(t), e || null);
  };
  const mustBeFree = (t) => {
    if (!monAddress(L, t)) throw new Error(`there is no ${targetLabel(t)}`);
    if (get(t)) throw new Error(`${targetLabel(t)} is taken`);
  };
  const fresh = (plain, personality, otId) => {
    const pk = pkAccess(plain, L, ML);
    pkReidentify(pk, personality, otId ?? pk.otId());
    const sealed = pkSeal(plain, L, ML);
    const m = parseBoxMon(sealed.buffer, 0, L, ML);
    if (bytesHoldKey(ctx, L, ML, party, `${m.personality}:${m.otId}`)) {
      throw new Error('that personality is already in the save');
    }
    return { origin: 'new', raw: sealed, m };
  };

  let createRes = null;
  if (op.kind === 'move') {
    const a = get(op.from); const b = get(op.to);
    if (!a) return { error: `${targetLabel(op.from)} is empty` };
    if (slotId(op.from) === slotId(op.to)) return { error: 'that is the same slot' };
    if (occupantKey(a) !== op.fromKey || occupantKey(b) !== (op.toKey ?? null)) {
      return { error: 'a different Pokémon is in one of those slots now - the save changed since it was loaded' };
    }
    if ([a, b].some((e) => e && (!e.m.checksumOk || e.m.isBadEgg))) return { error: 'a Bad Egg can only be deleted' };
    for (const [e, dest] of [[a, op.to], [b, op.from]]) {
      if (e && dest.where === 'box' && e.origin.startsWith('p') && holdsMail(e, data)) {
        return { error: `${e.m.nickname || 'That Pokémon'} is holding Mail. Take it off in game first.` };
      }
    }
    place(op.to, a);
    place(op.from, b);
  } else if (op.kind === 'delete') {
    const a = get(op.target);
    if (!a) return { error: `${targetLabel(op.target)} is empty` };
    if (occupantKey(a) !== op.key) return { error: `a different Pokémon is in ${targetLabel(op.target)} now` };
    if (op.target.where === 'party' && holdsMail(a, data)) {
      return { error: 'That Pokémon is holding Mail. Take it off in game first.' };
    }
    place(op.target, null);
    report.removed = [op.key];
  } else if (op.kind === 'clone') {
    const a = get(op.from);
    if (!a) return { error: `${targetLabel(op.from)} is empty` };
    if (occupantKey(a) !== op.fromKey) return { error: `a different Pokémon is in ${targetLabel(op.from)} now` };
    if (!a.m.checksumOk || a.m.isBadEgg) return { error: 'a Bad Egg cannot be cloned' };
    mustBeFree(op.to);
    const raw80 = a.raw.subarray(0, L.boxPokemon.sizeBytes);
    const e = fresh(pkOpen(raw80, 0, L, ML), op.personality);
    place(op.to, e);
    report.made = [occupantKey(e)];
    report.placed = op.to;
  } else if (op.kind === 'paste') {
    mustBeFree(op.to);
    const e = fresh(new Uint8Array(op.plain), op.personality);
    if (!e.m.checksumOk) return { error: 'the copied Pokémon does not decode' };
    place(op.to, e);
    report.made = [occupantKey(e)];
    report.placed = op.to;
  } else if (op.kind === 'create') {
    mustBeFree(op.to);
    const e = { origin: 'new', raw: null, m: null };
    e.raw = pkSeal(pkBlank(L, ML, data, op), L, ML);
    e.m = parseBoxMon(e.raw.buffer, 0, L, ML);
    const key = occupantKey(e);
    if (bytesHoldKey(ctx, L, ML, party, key)) return { error: 'that personality is already in the save' };
    place(op.to, e);
    report.made = [key];
    createRes = { key };
  } else {
    return { error: `unknown operation ${op.kind}` };
  }

  if (party.includes(null)) party = party.filter(Boolean);
  if (partyTouched) {
    writeParty(ctx, L, ML, data, party);
    for (let i = 0; i < L.saveBlock1.partySize; i += 1) expect.set(`p${i}`, party[i] || null);
    const able = readParty(ctx, L, ML).some((e) => !e.m.isEgg && !e.m.isBadEgg && e.m.hp > 0);
    if (!able) return { error: 'The party needs at least one Pokémon that can battle.' };
  }

  if (createRes) {
    // The new Pokémon is in its slot; the form's fields go on through the same
    // path as any other edit, so it cannot end up different from one.
    const t = op.to.where === 'party' ? { where: 'party', slot: party.length - 1 } : op.to;
    report.placed = t;
    const res = editMon(ctx, L, ML, data, t, createRes.key, op.edit);
    if (res.error) return { error: res.error };
    const x = res.expected;
    expect.set(slotId(t), { check: (m) => checkMonEdit(m, x, data) });
    report.notes = res.notes;
  }

  return finishOp(ctx, bytes, L, ML, data, { expect, report, partyCounted: partyTouched });
}

/** Is this personality:otId already somewhere in the save? */
function bytesHoldKey(ctx, L, ML, party, key) {
  if (party.some((e) => e && occupantKey(e) === key)) return true;
  const St = L.storage.boxes;
  for (let b = 1; b <= St.boxes; b += 1) {
    for (let s = 0; s < St.perBox; s += 1) {
      const e = readOccupant(ctx, L, ML, { where: 'box', box: b, slot: s });
      if (e && occupantKey(e) === key) return true;
    }
  }
  return false;
}

/** The skeleton of a new Pokémon: CreateBoxMon, with the form's fields to come. */
function pkBlank(L, ML, data, op) {
  const sp = data.speciesById.get(op.edit.speciesId);
  if (!sp) throw new Error(`species #${op.edit.speciesId} is not in the species dataset`);
  const level = op.edit.level || 1;
  const exp = expForLevel(sp, level, data.experience);
  if (exp == null) throw new Error(`no experience table for ${sp.constant}`);
  const plain = new Uint8Array(L.boxPokemon.sizeBytes);
  const pk = pkAccess(plain, L, ML);
  const F = L.boxPokemon.fields;
  pk.v.setUint32(F.personality.offset, op.personality >>> 0, true);
  pk.v.setUint32(F.otId.offset, op.otId >>> 0, true);
  pk.setHead('language', SAVW_LANGUAGE_ENGLISH);
  pk.setHead('hasSpecies', 1);
  const name = encodeName(sp.displayName, L.charmap, L.terminator, F.nickname.bytes + 2)
    || new Array(F.nickname.bytes + 2).fill(L.terminator);
  pk.set('g', 'species', sp.id);
  pkSetNickname(pk, name);
  const ot = encodeName(op.otName, L.charmap, L.terminator, F.otName.bytes);
  if (!ot) throw new Error(`"${op.otName}" cannot be spelt as a trainer name`);
  ot.forEach((b, i) => pk.v.setUint8(F.otName.offset + i, b));
  pk.set('g', 'experience', exp);
  pk.set('g', 'friendship', sp.friendship ?? 70);
  pk.set('g', 'pokeball', 1);
  pk.set('m', 'metLevel', level);
  pk.set('m', 'metGame', op.metGame ?? 4);
  pk.set('m', 'otGender', op.otGender ? 1 : 0);
  // CreateBoxMon: the Tera type and ability slot follow personality bit 0.
  const types = sp.types || [];
  const t = types[(op.personality & 1) && types.length > 1 ? 1 : 0];
  if (t && pk.has('g', 'teraType')) pk.set('g', 'teraType', t.id);
  return plain;
}

/* ── the bag, the trainer, box names ──────────────────────────────── */

/**
 * SaveBlock2.encryptionKey, which money, coins and bag quantities are XORed with.
 *
 * Its offset is one more number this fork could have moved, and a wrong key
 * would scramble every quantity it touched. So it is checked: an empty bag slot
 * stores 0 ^ key, and the low half of what is read here must be what the empty
 * slots agree on.
 */
function saveKeyOf(ctx, L) {
  const ids = L.sectorIds;
  const sb2 = ctxBlock(ctx, ids.saveBlock2, ids.saveBlock2);
  const sb1 = ctxBlock(ctx, ids.saveBlock1Start, ids.saveBlock1End);
  const at = L.saveBlock2.encryptionKey ?? 0xAC;
  const key = new DataView(sb2.buffer).getUint32(at, true);
  const bag = readBag(sb1.buffer, L.bag);
  if (!bag || !bag.keyAgreed || bag.key !== (key & 0xFFFF)) {
    throw new Error('the save\'s encryption key could not be confirmed, so the bag and money are left alone');
  }
  return key;
}

/** {kind:'bag', member, slots:[{itemId, quantity}]}; member 'pc' is the PC's items. */
function applyBagOp(bytes, L, ML, data, op) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return { error: ctx.error };
  const B = L.bag;
  const { saveBlock1Start: first, saveBlock1End: last } = L.sectorIds;
  const key = saveKeyOf(ctx, L) & 0xFFFF;
  let offset; let slots; let xor; let pocketName = null;
  if (op.member === 'pc') {
    offset = B.pcItems.offset; slots = B.pcItems.slots; xor = 0;
  } else {
    offset = B.offset; xor = key;
    const p = B.pockets.find((x) => {
      if (x.member === op.member) return true;
      offset += x.slots * B.slotBytes;
      return false;
    });
    if (!p) return { error: `no pocket called ${op.member}` };
    slots = p.slots; pocketName = p.pocket;
  }
  const rows = (op.slots || []).filter((r) => r.itemId > 0);
  if (rows.length > slots) return { error: `that pocket holds ${slots} items` };
  for (const r of rows) {
    const it = data.itemById.get(r.itemId);
    if (!it) return { error: `item #${r.itemId} is not in the items dataset` };
    if (pocketName && it.pocket !== pocketName) return { error: `${it.displayName} does not go in that pocket` };
    if (!(Number.isInteger(r.quantity) && r.quantity >= 1 && r.quantity <= SAVW_MAX_ITEM_QUANTITY)) {
      return { error: `${it.displayName}: quantity must be 1-${SAVW_MAX_ITEM_QUANTITY}` };
    }
  }
  const out = new Uint8Array(slots * B.slotBytes);
  const v = new DataView(out.buffer);
  for (let i = 0; i < slots; i += 1) {
    v.setUint16(i * B.slotBytes, rows[i] ? rows[i].itemId : 0, true);
    v.setUint16(i * B.slotBytes + 2, ((rows[i] ? rows[i].quantity : 0) ^ xor) & 0xFFFF, true);
  }
  ctxPut(ctx, first, last, offset, out);
  return finishOp(ctx, bytes, L, ML, data, {
    skip: ['bag'],
    check: (p1) => {
      const got = op.member === 'pc' ? p1.bag.pcItems
        : p1.bag.slots.filter((s) => s.member === op.member);
      if (got.length !== rows.length) return 'the pocket did not read back';
      return rows.every((r, i) => r.itemId === got[i].itemId && r.quantity === got[i].quantity)
        ? null : 'the pocket did not read back';
    },
  });
}

/** {kind:'trainer', name?, gender?, money?, coins?} */
function applyTrainerOp(bytes, L, ML, data, op) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return { error: ctx.error };
  const ids = L.sectorIds; const B2 = L.saveBlock2;
  const { saveBlock1Start: first, saveBlock1End: last } = ids;
  if (op.name != null) {
    const enc = encodeName(op.name, L.charmap, L.terminator, L.constants.PLAYER_NAME_LENGTH);
    if (!enc) return { error: `"${op.name}" cannot be spelt as a trainer name` };
    const b = new Uint8Array(B2.playerNameBytes).fill(L.terminator);
    b.set(enc, 0);
    ctxPut(ctx, ids.saveBlock2, ids.saveBlock2, B2.playerName, b);
  }
  if (op.gender != null) ctxPut(ctx, ids.saveBlock2, ids.saveBlock2, B2.playerGender, new Uint8Array([op.gender ? 1 : 0]));
  if (op.money != null || op.coins != null) {
    const key = saveKeyOf(ctx, L);
    const moneyAt = L.bag.pcItems.offset - 8;
    if (op.money != null) {
      if (!(Number.isInteger(op.money) && op.money >= 0 && op.money <= SAVW_MAX_MONEY)) return { error: `money must be 0-${SAVW_MAX_MONEY}` };
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, (op.money ^ key) >>> 0, true);
      ctxPut(ctx, first, last, moneyAt, b);
    }
    if (op.coins != null) {
      if (!(Number.isInteger(op.coins) && op.coins >= 0 && op.coins <= SAVW_MAX_COINS)) return { error: `coins must be 0-${SAVW_MAX_COINS}` };
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, (op.coins ^ key) & 0xFFFF, true);
      ctxPut(ctx, first, last, moneyAt + 4, b);
    }
  }
  return finishOp(ctx, bytes, L, ML, data, {
    skip: ['trainer'],
    check: (p1, p0) => {
      const t = p1.trainer; const was = p0.trainer;
      if (t.trainerId !== was.trainerId || t.secretId !== was.secretId) return 'the trainer id changed';
      if (op.name != null && t.name !== op.name) return 'name did not read back';
      if (op.gender != null && t.gender !== (op.gender ? 'female' : 'male')) return 'gender did not read back';
      if (op.money != null && t.money !== op.money) return 'money did not read back';
      if (op.coins != null && t.coins !== op.coins) return 'coins did not read back';
      return null;
    },
  });
}

/** {kind:'boxName', box, name} */
function applyBoxNameOp(bytes, L, ML, data, op) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return { error: ctx.error };
  const N = L.storage.boxNames;
  if (!(op.box >= 1 && op.box <= N.count)) return { error: `there is no box ${op.box}` };
  const enc = encodeName(op.name, L.charmap, L.terminator, N.entryBytes - 1);
  if (!enc) return { error: `"${op.name}" cannot be spelt as a box name` };
  const b = new Uint8Array(N.entryBytes).fill(L.terminator);
  b.set(enc, 0);
  ctxPut(ctx, L.sectorIds.storageStart, L.sectorIds.storageEnd, N.offset + (op.box - 1) * N.entryBytes, b);
  return finishOp(ctx, bytes, L, ML, data, {
    skip: ['boxNames'],
    check: (p1) => (p1.boxes[op.box - 1].name === op.name ? null : 'the box name did not read back'),
  });
}

/** The plain bytes of whoever is at `target`, for the Sandbox's clipboard. */
function readMonPlain(bytes, L, ML, target) {
  const ctx = openSave(bytes, L);
  if (ctx.error) return null;
  const e = readOccupant(ctx, L, ML, target);
  if (!e || !e.m.checksumOk || e.m.isBadEgg) return null;
  return Array.from(pkOpen(e.raw.subarray(0, L.boxPokemon.sizeBytes), 0, L, ML));
}

/** Any pending Sandbox change, by its kind. */
function applySaveOp(bytes, L, ML, data, op) {
  try {
    if (op.kind === 'mon') return applyMonEdit(bytes, L, ML, data, op.target, op.key, op.edit);
    if (op.kind === 'bag') return applyBagOp(bytes, L, ML, data, op);
    if (op.kind === 'trainer') return applyTrainerOp(bytes, L, ML, data, op);
    if (op.kind === 'boxName') return applyBoxNameOp(bytes, L, ML, data, op);
    return applySlotOp(bytes, L, ML, data, op);
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

/* ── checking the result ──────────────────────────────────────────── */

function countDiff(a, b) {
  const x = new Uint8Array(a); const y = new Uint8Array(b);
  let n = 0;
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) n += 1;
  return n;
}

/** Every byte that differs was asked for, and the file is still a valid save. */
function verifyFrame(original, edited, L, allowed) {
  if (original.byteLength !== edited.byteLength) return 'the length changed';
  const a = new Uint8Array(original); const b = new Uint8Array(edited);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    if (!allowed.some(([lo, hi]) => i >= lo && i < hi)) return `byte ${i} changed outside what was edited`;
  }
  const S = L.sector;
  const was = savSlot(original, S); const now = savSlot(edited, S);
  if (now.error) return now.error;
  if (now.useSlot !== was.useSlot || now.live.length !== was.live.length) return 'the live slot changed';
  for (const s of now.live) {
    if (sectorChecksum(b, s.base, S.dataSize) !== s.checksum) return `sector ${s.index} fails its checksum`;
  }
  return null;
}

function rosterMap(p) {
  const out = new Map();
  for (const m of p.party) out.set(`p${m.slot}`, m);
  for (const bx of p.boxes) for (const m of bx.mons) out.set(`b${bx.number}:${m.slot}`, m);
  return out;
}

/* Ignored when one moves: what depends on the slot, and the two names parseSav
   adds on top of parseBoxMon (their bytes are still compared). */
const SAVW_PLACE_FIELDS = new Set(['slot', 'level', 'hp', 'maxHP', 'stats', 'status', 'mail',
  'hpLost', 'compressedStatus', 'nickname', 'otName']);
const SAVW_IDENTITY_FIELDS = new Set(['personality', 'hiddenNatureModifier', 'birthNatureId', 'shinyModifier']);

function monCore(m, ignoreIdentity) {
  const o = {};
  for (const [k, v] of Object.entries(m)) {
    if (SAVW_PLACE_FIELDS.has(k) || (ignoreIdentity && SAVW_IDENTITY_FIELDS.has(k))) continue;
    o[k] = v;
  }
  return JSON.stringify(o);
}

/**
 * Read the edited save back as a stranger would and refuse it unless each slot
 * in `expect` holds what it should - an {check} verdict, an occupant that came
 * from elsewhere, or null for empty - and every other Pokémon, and everything
 * outside the roster, reads exactly as before.
 */
function verifyRoster(p0, p1, L, data, expect, skip, partyCounted) {
  const m0 = rosterMap(p0); const m1 = rosterMap(p1);
  const ids = new Set([...m0.keys(), ...m1.keys(), ...expect.keys()]);
  for (const id of ids) {
    const got = m1.get(id);
    const label = id;
    if (!expect.has(id)) {
      if (JSON.stringify(got) !== JSON.stringify(m0.get(id))) return `${label} changed as well`;
      continue;
    }
    const want = expect.get(id);
    if (want === null) {
      if (got) return `${label} should be empty`;
      continue;
    }
    if (!got) return `${label} should not be empty`;
    if (want.check) {
      const why = want.check(got);
      if (why) return why;
      continue;
    }
    const fresh = want.origin === 'new';
    if (monCore(got, fresh) !== monCore(want.m, fresh)) return `${label} does not hold what was moved there`;
    if (got.maxHP != null) {
      const sp = data.speciesById.get(got.speciesId);
      if (sp && got.level !== levelForExp(sp, got.experience, data.experience)) return `${label}: level does not follow from experience`;
      if (got.hp > got.maxHP) return `${label}: current HP exceeds the maximum`;
    }
  }
  const rest = (p) => {
    const o = {
      trainer: p.trainer, partyCount: p.partyCount, currentBox: p.currentBox, levelCap: p.levelCap,
      bag: p.bag, trainersDefeated: p.flags && p.flags.trainersDefeated, badges: p.flags && p.flags.badges,
      slot: p.slot, counter: p.counter, boxNames: p.boxes.map((b) => b.name),
    };
    if (partyCounted) delete o.partyCount;
    for (const k of skip || []) delete o[k];
    return JSON.stringify(o);
  };
  if (rest(p0) !== rest(p1)) return 'something other than what was edited changed';
  if (p1.partyCount !== p1.party.length) return 'the party count does not match the party';
  return null;
}

function finishOp(ctx, bytes, L, ML, data, opts) {
  const { allowed, sectorsTouched } = ctxCommit(ctx);
  const fail = (why) => ({ error: `the edited save failed its own check and was discarded: ${why}` });
  const frame = verifyFrame(bytes, ctx.out, L, allowed);
  if (frame) return fail(frame);
  const p0 = parseSav(bytes, L, ML); const p1 = parseSav(ctx.out, L, ML);
  if (p1.error) return fail(p1.error);
  const roster = verifyRoster(p0, p1, L, data, opts.expect || new Map(), opts.skip, opts.partyCounted);
  if (roster) return fail(roster);
  if (opts.check) {
    const why = opts.check(p1, p0);
    if (why) return fail(why);
  }
  return {
    bytes: ctx.out,
    report: Object.assign({
      slot: ctx.slot.useSlot + 1, sectorsTouched, changedBytes: countDiff(bytes, ctx.out), notes: [],
    }, opts.report || {}),
  };
}
