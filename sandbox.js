/* Sandbox — a save editor in the manner of PKHeX.
 *
 * The box is a grid, the party beside it, and the editor holds whatever slot is
 * selected, in tabs. Dragging moves and swaps, Ctrl+dragging clones, an empty
 * slot is a blank form that creates a Pokémon. The bag and the trainer are their
 * own panes. Two uses: trying something out, and repair - the ROM changed a
 * learnset, an ability slot or a species' stats, and a Pokémon caught before the
 * change cannot be brought into line from inside the game.
 *
 * PKHeX edits a copy in memory and exports it at the end, and so does this.
 * Every Set, move and delete is an entry in SBX.ops, applied to the copy so the
 * grid shows it at once and undone by dropping the entry; the file is not
 * touched until "Write". The rest of the tracker READS the save and this is the
 * one place that writes it, so writing is deliberately slow: the file is re-read
 * and every pending change re-applied to what is there NOW, the new bytes are
 * verified twice (savwrite.js, then again by the server in Python), the server
 * refuses while the emulator has the file open, and the save as it was is copied
 * to sav_backups/ first - the list on the left puts any of them back.
 *
 * The run follows the personality:otId key, so a change here carries through:
 * an edit that changes the key moves the run's record to the new one, a clone or
 * a created Pokémon is marked as not having been caught anywhere, and a deleted
 * one is recorded as dead rather than left alive in the run for ever.
 */
'use strict';

const SBX = {
  base: null, mtimeMs: null,   // the file as last read
  ops: [],                     // pending, oldest first: {op, label, bytes, report}
  parsed: null, error: null,   // parseSav of base + ops
  diskMoved: false,            // the file changed under pending edits
  box: 1,
  sel: null,                   // {where, box, slot, key}; key null for an empty slot
  form: null, orig: null,
  askSwitch: null,             // a slot clicked while the form has unset edits
  pane: 'mon', tab: 'main',
  member: 'items', bagForm: null, trainerForm: null,
  clipboard: null,             // {plain, name}; survives switching runs
  armed: false, busy: false,
  message: null,               // {kind: 'good'|'bad'|'warn', text}
  backups: [], backupsDir: null, inUse: false,
  stale: { critical: [], learnsets: [] },
  loading: null,
};

const SBX_STATS = [['hp', 'HP'], ['attack', 'Atk'], ['defense', 'Def'],
  ['spAttack', 'SpA'], ['spDefense', 'SpD'], ['speed', 'Spe']];
const SBX_TABS = [['main', 'Main'], ['stats', 'Stats'], ['moves', 'Moves'], ['met', 'Met'], ['ot', 'OT / Misc']];
const SBX_GAMES = [[1, 'Sapphire'], [2, 'Ruby'], [3, 'Emerald'], [4, 'FireRed'], [5, 'LeafGreen'], [15, 'Colosseum / XD']];
const SBX_STATUS = [[0, 'Healthy'], [3, 'Asleep'], [6, 'Poisoned'], [7, 'Burned'], [8, 'Frozen'],
  [9, 'Paralyzed'], [10, 'Badly poisoned'], [11, 'Frostbite']];
const SBX_MARKS = ['●', '▲', '■', '♥'];
const SBX_MAX_EV = 252;
const SBX_MAX_EV_TOTAL = 510;
/* The live parts of the form, so typing updates them without rebuilding a field. */
let SBX_LIVE = {};

/* ── lookups ──────────────────────────────────────────────────────── */

/** Datasets in the shape savwrite.js takes them. */
function sbxData() {
  const M = idMaps();
  return {
    speciesById: M.species, moveById: M.move, itemById: M.item, natureById: M.nature,
    experience: D.experience,
  };
}

/**
 * Names for the three typed pickers, unique in both directions.
 *
 * 82 names are shared by several species - "Garchomp" is also Garchomp's
 * Mega Z form, "Gastrodon" is both seas, "Rotom" is six appliances - and a
 * picker that cannot tell them apart writes the wrong id. The lowest id keeps
 * the plain name, which is the base form in every one of those groups, so
 * typing "Garchomp" means Garchomp; the others carry their constant.
 */
function sbxNames() {
  if (sbxNames._c) return sbxNames._c;
  const build = (rows, labelOf, skip) => {
    const kept = rows.filter((r) => r && r.id > 0 && !(skip && skip(r))).sort((a, b) => a.id - b.id);
    const taken = new Set();
    const byId = new Map(); const byLabel = new Map();
    for (const r of kept) {
      const base = labelOf(r);
      const label = taken.has(base.toLowerCase())
        ? `${base} · ${String(r.constant).replace(/^[A-Z]+_/, '')}` : base;
      taken.add(base.toLowerCase());
      byId.set(r.id, label);
      byLabel.set(label.toLowerCase(), r.id);
      byLabel.set(String(r.constant).toLowerCase(), r.id);
    }
    return { byId, byLabel, labels: [...byId.values()].sort((a, b) => a.localeCompare(b)) };
  };
  const placeholder = (r) => /^\?+$/.test(r.displayName || '') || !r.displayName;
  sbxNames._c = {
    species: build(D.species, (s) => s.fullName || s.displayName, (s) => s.constant === 'SPECIES_EGG'),
    item: build(D.items || [], (i) => i.displayName, placeholder),
    move: build(D.moves, (m) => m.displayName, placeholder),
  };
  return sbxNames._c;
}

/** Text typed into a picker -> id. '' and "(none)" are 0; unknown is null. */
function sbxResolve(kind, text) {
  const t = String(text || '').trim().toLowerCase();
  if (!t || t === '(none)' || t === 'none') return 0;
  const hit = sbxNames()[kind].byLabel.get(t);
  return hit == null ? null : hit;
}
const sbxLabel = (kind, id) => (id ? (sbxNames()[kind].byId.get(id) || `#${id}`) : '');

/** Why this species can have this move, or null when nothing says it can. */
function sbxMoveSource(sp, moveId) {
  const mv = idMaps().move.get(moveId);
  const ls = sp && D.learnsets && D.learnsets.species && D.learnsets.species[sp.constant];
  if (!mv || !ls) return null;
  const c = mv.constant;
  const lv = (ls.levelUp || []).filter((x) => x.move === c).map((x) => x.level);
  if (lv.length) return lv[0] === 0 ? 'on evolving' : `level ${Math.min(...lv)}`;
  if ((ls.tm || []).includes(c)) return 'TM';
  if ((ls.hm || []).includes(c)) return 'HM';
  if ((ls.tutor || []).includes(c)) return 'tutor';
  if ((ls.egg || []).includes(c)) return 'egg move';
  if ((D.learnsets.universalMoves || []).includes(c)) return 'universal';
  return null;
}

/** What it would know at this level: the last four moves learned by then. */
function sbxLevelUpMoves(sp, level) {
  const ls = sp && D.learnsets && D.learnsets.species && D.learnsets.species[sp.constant];
  if (!ls) return [0, 0, 0, 0];
  const ids = [];
  const rows = (ls.levelUp || []).filter((x) => x.level <= level).sort((a, b) => a.level - b.level);
  for (const r of rows) {
    const id = D.moveBy[r.move]?.id;
    if (!id) continue;
    const had = ids.indexOf(id);
    if (had >= 0) ids.splice(had, 1);
    ids.push(id);
  }
  const last = ids.slice(-4);
  return [0, 1, 2, 3].map((i) => last[i] || 0);
}

function sbxGenderOf(sp, personality) {
  const raw = sp && sp.genderRatio ? sp.genderRatio.raw : 255;
  if (raw === 255) return null;
  if (raw === 0) return 'M';
  if (raw === 254) return 'F';
  return raw > (personality & 0xFF) ? 'F' : 'M';
}

function sbxMetName(v) {
  const S = metSpecials();
  if (v === S.egg) return 'Hatched from an egg';
  if (v === S.trade) return 'In-game trade';
  if (v === S.fateful) return 'Fateful encounter';
  return D.mapsecByValue[v] ? D.mapsecByValue[v].name : `map section ${v}`;
}

/* ── loading ──────────────────────────────────────────────────────── */

async function sbxFetchSave() {
  const r = await fetch('api/sav');
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(j.error || `could not read the save (${r.status})`);
  }
  return { bytes: await r.arrayBuffer(), mtimeMs: Number(r.headers.get('X-Sav-Mtime-Ms')) || null };
}

async function sbxFetchBackups() {
  try {
    const j = await (await fetch('api/sav/backups')).json();
    SBX.backups = j.backups || [];
    SBX.backupsDir = j.dir || null;
    SBX.inUse = !!j.inUse;
  } catch { /* the list is a convenience; the write path asks again */ }
  await sbxFetchStale();
}

/**
 * Has the ROM source moved on since the datasets were extracted?
 *
 * Everywhere else in the tracker stale data is a wrong label. Here it is a
 * wrong byte: add one move to the ROM and every move id after it shifts, and
 * the id this tab would write is the old one. So a change to the files the
 * write depends on - struct layouts, the species/move/item enums, base stats,
 * growth curves, PP - blocks writing until Refresh data has been pressed.
 * Learnset changes only date the "level 24 / TM" hints, and only say so.
 */
async function sbxFetchStale() {
  try {
    const src = (await (await fetch('api/status')).json()).source || {};
    SBX.stale = { critical: src.changedCritical || [], learnsets: src.changedLearnsets || [] };
  } catch { /* keep what was known */ }
  return SBX.stale;
}

const sbxWork = () => (SBX.ops.length ? SBX.ops[SBX.ops.length - 1].bytes : SBX.base);
const sbxKey = (m) => `${m.personality}:${m.otId}`;
const sbxTarget = (s) => (s.where === 'party'
  ? { where: 'party', slot: s.slot } : { where: 'box', box: s.box, slot: s.slot });
const sbxSame = (e, t) => !!e && !!t && e.where === t.where && e.slot === t.slot && (e.where === 'party' || e.box === t.box);

function sbxReparse() {
  const w = sbxWork();
  if (!w) { SBX.parsed = null; return; }
  SBX.parsed = parseSav(w, D.savelayout, D.monlayout);
  SBX.error = SBX.parsed.error || null;
  SBX.bagForm = null; SBX.trainerForm = null;
}

/** Every Pokémon in the working copy, with where it sits. */
function sbxRoster() {
  const p = SBX.parsed;
  if (!p || p.error) return [];
  const out = p.party.map((m) => ({ where: 'party', box: null, slot: m.slot, mon: m }));
  for (const b of p.boxes) {
    for (const m of b.mons) out.push({ where: 'box', box: b.number, boxName: b.name, slot: m.slot, mon: m });
  }
  return out;
}

function sbxEntryAt(t) {
  const p = SBX.parsed;
  if (!p || p.error || !t) return null;
  if (t.where === 'party') {
    const m = p.party[t.slot];
    return m ? { where: 'party', box: null, slot: m.slot, mon: m } : null;
  }
  const b = p.boxes[t.box - 1];
  const m = b && b.mons.find((x) => x.slot === t.slot);
  return m ? { where: 'box', box: b.number, boxName: b.name, slot: m.slot, mon: m } : null;
}

/** Re-apply the pending list to bytes just read. Throws what would not apply. */
function sbxReplay(bytes) {
  let cur = bytes;
  const done = [];
  for (const e of SBX.ops) {
    const res = applySaveOp(cur, D.savelayout, D.monlayout, sbxData(), e.op);
    if (res.error) throw new Error(`${e.label}: ${res.error}`);
    cur = res.bytes;
    done.push({ op: e.op, label: e.label, bytes: res.bytes, report: res.report });
  }
  return done;
}

async function sbxLoad(opts) {
  if (SBX.loading) return SBX.loading;
  SBX.loading = (async () => {
    try {
      const got = await sbxFetchSave();
      if (SBX.ops.length) {
        // Pending changes survive a change on disk where they still apply.
        try {
          SBX.ops = sbxReplay(got.bytes);
          SBX.base = got.bytes; SBX.mtimeMs = got.mtimeMs; SBX.diskMoved = false;
        } catch (e) {
          SBX.diskMoved = true;
          SBX.message = { kind: 'warn', text: `The save changed on disk and a pending change no longer fits. ${e.message}` };
        }
      } else {
        SBX.base = got.bytes; SBX.mtimeMs = got.mtimeMs; SBX.diskMoved = false;
      }
      sbxReparse();
      if (!SBX.parsed) SBX.error = 'no save';
    } catch (e) {
      SBX.base = null; SBX.parsed = null; SBX.ops = [];
      SBX.error = String((e && e.message) || e);
    }
    await sbxFetchBackups();
    // Keep the selection if that Pokémon is still in that slot.
    const s = SBX.parsed && !SBX.parsed.error ? SBX.sel : null;
    const entry = s ? sbxEntryAt(s) : null;
    if (s && (entry ? sbxKey(entry.mon) === s.key : s.key == null)) {
      if (!(opts && opts.keepForm)) sbxSelect(sbxTarget(s), true);
    } else { SBX.sel = null; SBX.form = null; SBX.orig = null; }
    SBX.armed = false;
    renderSandbox();
  })();
  try { await SBX.loading; } finally { SBX.loading = null; }
  return null;
}

/* ── pending changes ──────────────────────────────────────────────── */

/** Apply to the working copy and remember it. Returns the report, or null. */
function sbxQueue(op, label) {
  const res = applySaveOp(sbxWork(), D.savelayout, D.monlayout, sbxData(), op);
  if (res.error) { SBX.message = { kind: 'bad', text: res.error }; renderSandbox(); return null; }
  if (!res.report.changedBytes) return res.report;
  SBX.ops.push({ op, label, bytes: res.bytes, report: res.report });
  SBX.armed = false;
  SBX.message = null;
  sbxReparse();
  return res.report;
}

function sbxUndo() {
  if (!SBX.ops.length || SBX.busy) return;
  SBX.ops.pop();
  sbxAfterChange();
}

function sbxDiscardAll() {
  if (SBX.busy) return;
  SBX.ops = [];
  sbxAfterChange();
}

function sbxAfterChange() {
  sbxReparse();
  SBX.armed = false; SBX.message = null;
  if (SBX.sel && SBX.parsed && !SBX.parsed.error) sbxSelect(sbxTarget(SBX.sel), true);
  renderSandbox();
}

/** The slots a pending change touches, for the dots on the grid. */
function sbxPendingSlots() {
  const out = new Set();
  for (const { op, report } of SBX.ops) {
    for (const t of [op.target, op.from, op.to, report.placed]) if (t) out.add(slotId(t));
  }
  return out;
}

/** Carry the run along with what was written: new keys, made and removed. */
function sbxApplyToRun(entries) {
  if (typeof RUN === 'undefined' || !RUN) return;
  const recordOf = (key) => Object.entries(RUN.encounters).find(([, r]) => r.saveKey === key);
  for (const { report: r } of entries) {
    for (const { from, to } of r.rekey || []) {
      const hit = recordOf(from);
      if (hit) hit[1].saveKey = to;
      const made = (RUN.sandboxMade || []).indexOf(from);
      if (made >= 0) RUN.sandboxMade[made] = to;
    }
    for (const k of r.made || []) (RUN.sandboxMade ||= []).push(k);
    for (const k of r.removed || []) {
      const hit = recordOf(k);
      const made = (RUN.sandboxMade || []).indexOf(k);
      if (made >= 0) {
        RUN.sandboxMade.splice(made, 1);
        if (hit) delete RUN.encounters[hit[0]];
      } else if (hit) {
        const rec = hit[1];
        rec.status = 'fainted';
        rec.placement = 'graveyard';
        rec.deathSource = 'sandbox';
        rec.cause = rec.cause || 'Deleted in the Sandbox';
        rec.diedInSplit = rec.diedInSplit || RUN.rules.splitId || rec.splitId || null;
      }
    }
  }
  // Kept in the run file: a run that was edited should say so, and say how.
  (RUN.sandboxEdits ||= []).push(...entries.map((e) => ({ at: new Date().toISOString(), changes: [e.label] })));
  if (typeof saveRun === 'function') saveRun();
}

async function sbxWrite() {
  if (SBX.busy || !SBX.ops.length) return;
  SBX.busy = true; SBX.message = null; renderSandbox();
  try {
    const stale = await sbxFetchStale();
    if (stale.critical.length) {
      throw new Error('The ROM source changed since the datasets were extracted '
        + `(${stale.critical.slice(0, 3).join(', ')}). Press Refresh data, then write.`);
    }
    // The file as it is NOW, not as it was when the tab was opened: every change
    // is re-applied to fresh bytes, and each checks its Pokémon is still there.
    const fresh = await sbxFetchSave();
    const done = sbxReplay(fresh.bytes);
    const finalBytes = done[done.length - 1].bytes;
    const r = await fetch('api/sav/write', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Sav-Base-Mtime-Ms': String(fresh.mtimeMs || ''),
        'X-Sav-Note': encodeURIComponent(done.map((e) => e.label).join('; ').slice(0, 380)),
      },
      body: finalBytes,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) {
      if (j.error === 'in-use') SBX.inUse = true;
      throw new Error(j.message || j.error || `the server refused the write (${r.status})`);
    }
    // Before the read below, or the run would meet the new keys as strangers.
    sbxApplyToRun(done);
    const notes = done.flatMap((e) => e.report.notes || []);
    SBX.message = {
      kind: 'good',
      text: `Written: ${done.length} change${done.length === 1 ? '' : 's'}, ${j.changedBytes} bytes of the save. `
        + `The file as it was is kept as ${j.backup}.${notes.length ? ` Note: ${notes.join(' ')}` : ''}`,
    };
    SBX.ops = [];
    // The run follows the save, so let it read the new one straight away.
    if (typeof syncNow === 'function') await syncNow('sandbox').catch(() => {});
    SBX.busy = false;
    const keep = SBX.message;
    await sbxLoad();
    SBX.message = keep;
  } catch (e) {
    SBX.message = { kind: 'bad', text: String((e && e.message) || e) };
    await sbxFetchBackups();
  } finally {
    SBX.busy = false; SBX.armed = false;
    renderSandbox();
  }
}

async function sbxRestore(file) {
  if (SBX.busy) return;
  SBX.busy = true; SBX.message = null; renderSandbox();
  try {
    const r = await fetch('api/sav/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.message || j.error || `restore failed (${r.status})`);
    SBX.ops = [];
    const text = `Restored ${file}. The save it replaced was backed up first.`;
    if (typeof syncNow === 'function') await syncNow('sandbox').catch(() => {});
    SBX.busy = false;
    await sbxLoad();
    SBX.message = { kind: 'good', text };
  } catch (e) {
    SBX.message = { kind: 'bad', text: String((e && e.message) || e) };
  } finally {
    SBX.busy = false;
    renderSandbox();
  }
}

/* ── slot actions ─────────────────────────────────────────────────── */

const sbxMonName = (m) => {
  if (!m) return '?';
  if (m.isBadEgg || !m.checksumOk) return 'Bad Egg';
  if (m.isEgg) return 'Egg';
  return m.nickname || idMaps().species.get(m.speciesId)?.displayName || `#${m.speciesId}`;
};

/** A party drop past the end lands on the first free slot. */
function sbxNormalise(t) {
  if (t.where !== 'party') return t;
  return { where: 'party', slot: Math.min(t.slot, SBX.parsed.party.length) };
}

function sbxBlockedByForm() {
  if (!sbxFormDirty()) return false;
  SBX.message = { kind: 'warn', text: 'Set or reset the edit that is open first.' };
  renderSandbox();
  return true;
}

function sbxSelectKey(key, fallback) {
  const e = sbxRoster().find((x) => sbxKey(x.mon) === key);
  sbxSelect(e ? sbxTarget(e) : fallback, true);
  if (e && e.where === 'box') SBX.box = e.box;
}

function sbxDoMove(from, toRaw) {
  if (SBX.busy || sbxBlockedByForm()) return false;
  const to = sbxNormalise(toRaw);
  const a = sbxEntryAt(from); const b = sbxEntryAt(to);
  if (!a || sbxSame(from, to)) return false;
  const label = b ? `${sbxMonName(a.mon)} ⇄ ${sbxMonName(b.mon)} (${targetLabel(from)}, ${targetLabel(to)})`
    : `${sbxMonName(a.mon)}: ${targetLabel(from)} → ${targetLabel(to)}`;
  const key = sbxKey(a.mon);
  if (!sbxQueue({ kind: 'move', from, to, fromKey: key, toKey: b ? sbxKey(b.mon) : null }, label)) return false;
  sbxSelectKey(key, to);
  renderSandbox();
  return true;
}

/**
 * A fresh personality.
 *
 * Without `like`: any, not naturally shiny, for a new Pokémon. With `like`: only
 * the bits gender and the Unown letter do not read change, so a copy looks the
 * same. The run tells Pokémon apart by personality:otId, so a copy cannot keep
 * the original's as PKHeX's would - two records would claim one key. Rolled when
 * the change is made and stored in it, so replaying it writes the same Pokémon.
 */
function sbxRollPersonality(otId, like) {
  const taken = new Set(sbxRoster().map((e) => sbxKey(e.mon)));
  for (let i = 0; i < 4096; i += 1) {
    const r = crypto.getRandomValues(new Uint32Array(1))[0];
    const p = like == null ? r : ((like & 0x030303FF) | (r & 0xFCFCFC00)) >>> 0;
    if (!p || p === like || taken.has(`${p}:${otId}`)) continue;
    if (like == null && shinyValue(otId, p) < SAVW_SHINY_ODDS) continue;
    return p;
  }
  throw new Error('could not find a free personality');
}

function sbxFirstFree() {
  const p = SBX.parsed;
  const order = [SBX.box, ...p.boxes.map((b) => b.number).filter((n) => n !== SBX.box)];
  const per = D.savelayout.storage.boxes.perBox;
  for (const n of order) {
    const used = new Set(p.boxes[n - 1].mons.map((m) => m.slot));
    for (let s = 0; s < per; s += 1) if (!used.has(s)) return { where: 'box', box: n, slot: s };
  }
  return null;
}

function sbxDoClone(from, toRaw) {
  if (SBX.busy || sbxBlockedByForm()) return false;
  const a = sbxEntryAt(from);
  const to = toRaw ? sbxNormalise(toRaw) : sbxFirstFree();
  if (!a || !to) return false;
  if (sbxEntryAt(to)) {
    SBX.message = { kind: 'warn', text: `${targetLabel(to)} is taken; clone onto an empty slot.` };
    renderSandbox();
    return false;
  }
  const r = sbxQueue({
    kind: 'clone', from, fromKey: sbxKey(a.mon), to,
    personality: sbxRollPersonality(a.mon.otId, a.mon.personality),
  }, `Clone of ${sbxMonName(a.mon)} → ${targetLabel(to)}`);
  if (!r) return false;
  sbxSelect(r.placed || to, true);
  if (to.where === 'box') SBX.box = to.box;
  renderSandbox();
  return true;
}

function sbxDoDelete(target) {
  if (SBX.busy || sbxBlockedByForm()) return false;
  const a = sbxEntryAt(target);
  if (!a) return false;
  if (!sbxQueue({ kind: 'delete', target, key: sbxKey(a.mon) }, `Delete ${sbxMonName(a.mon)} (${targetLabel(target)})`)) return false;
  sbxSelect(sbxNormalise(target), true);
  renderSandbox();
  return true;
}

function sbxDoCopy(target) {
  const a = sbxEntryAt(target);
  const plain = a && readMonPlain(sbxWork(), D.savelayout, D.monlayout, target);
  if (!plain) return;
  SBX.clipboard = { plain, name: sbxMonName(a.mon), otId: a.mon.otId, personality: a.mon.personality };
  SBX.message = { kind: 'good', text: `Copied ${SBX.clipboard.name}. Paste it into an empty slot, in this save or another run's.` };
  renderSandbox();
}

function sbxDoPaste(toRaw) {
  if (SBX.busy || !SBX.clipboard || sbxBlockedByForm()) return false;
  const to = sbxNormalise(toRaw);
  if (sbxEntryAt(to)) {
    SBX.message = { kind: 'warn', text: `${targetLabel(to)} is taken; paste into an empty slot.` };
    renderSandbox();
    return false;
  }
  const c = SBX.clipboard;
  const r = sbxQueue({
    kind: 'paste', to, plain: c.plain,
    personality: sbxRollPersonality(c.otId, c.personality),
  }, `Paste ${c.name} → ${targetLabel(to)}`);
  if (!r) return false;
  sbxSelect(r.placed || to, true);
  renderSandbox();
  return true;
}

/* ── the form ─────────────────────────────────────────────────────── */

const sbxStatusIndexOf = (m) => {
  if (m.status == null) return m.compressedStatus || 0;
  const s = m.status;
  if (s & 7) return Math.min(5, s & 7);
  const at = [[8, 6], [16, 7], [32, 8], [64, 9], [128, 10], [4096, 11]].find(([b]) => s & b);
  return at ? at[1] : 0;
};

function sbxFormOf(entry) {
  const m = entry.mon;
  const M = idMaps();
  const sp = M.species.get(m.speciesId);
  const level = m.level ?? levelForExp(sp, m.experience, D.experience);
  const max = sp ? calcMonStats(sp, level, m.ivs, m.evs, m.hyperTrained, M.nature.get(m.natureId)).hp : 0;
  return {
    isNew: false,
    speciesId: m.speciesId, nickname: m.nickname || '', level, experience: m.experience, expTyped: false,
    natureId: m.natureId, abilityNum: m.abilityNum ?? 0, heldItemId: m.heldItemId || 0,
    friendship: m.friendship, personality: m.personality, shiny: !!m.isShiny,
    hp: m.hp ?? Math.max(0, max - m.hpLost), statusIndex: sbxStatusIndexOf(m),
    ivs: Object.assign({}, m.ivs), evs: Object.assign({}, m.evs), hyper: Object.assign({}, m.hyperTrained),
    moveIds: [0, 1, 2, 3].map((i) => m.moveIds[i] || 0),
    pp: [0, 1, 2, 3].map((i) => m.pp[i] || 0),
    ppUps: [0, 1, 2, 3].map((i) => (m.ppBonuses >>> (2 * i)) & 3),
    metLocation: m.metLocation, metLevel: m.metLevel, metGame: m.metGame ?? 4,
    pokeball: m.pokeball ?? 1, fateful: !!m.fateful,
    otName: m.otName || '', otGender: m.otGender ?? 0,
    trainerId: m.otId & 0xFFFF, secretId: m.otId >>> 16,
    killCount: m.killCount ?? 0, pokerus: m.pokerus || 0, markings: m.markings || 0,
    teraTypeId: m.teraTypeId ?? 0,
  };
}

/** An empty slot: the form that will create a Pokémon, as if just caught. */
function sbxBlankForm() {
  const t = SBX.parsed.trainer;
  const otId = ((t.secretId * 65536) + t.trainerId) >>> 0;
  const personality = sbxRollPersonality(otId);
  const cap = (SBX.parsed.levelCap && SBX.parsed.levelCap.level) || 5;
  const ivs = {}; const evs = {}; const hyper = {};
  for (const [k] of SBX_STATS) { ivs[k] = 31; evs[k] = 0; hyper[k] = false; }
  return {
    isNew: true, autoMoves: true,
    speciesId: null, nickname: '', level: Math.min(cap, (D.experience && D.experience.maxLevel) || 100),
    experience: 0, expTyped: false,
    natureId: personality % 25, abilityNum: 0, heldItemId: 0,
    friendship: 70, personality, shiny: false, hp: 0, statusIndex: 0,
    ivs, evs, hyper,
    moveIds: [0, 0, 0, 0], pp: [0, 0, 0, 0], ppUps: [0, 0, 0, 0],
    metLocation: metSpecials().fateful, metLevel: 0, metGame: 4,
    pokeball: 1, fateful: false,
    otName: t.name || 'PLAYER', otGender: t.gender === 'female' ? 1 : 0,
    trainerId: t.trainerId, secretId: t.secretId,
    killCount: 0, pokerus: 0, markings: 0, teraTypeId: 0,
  };
}

function sbxSelect(target, quiet) {
  const t = sbxNormalise(target);
  const entry = sbxEntryAt(t);
  SBX.askSwitch = null;
  SBX.sel = Object.assign({}, t, { key: entry ? sbxKey(entry.mon) : null });
  if (t.where === 'box') SBX.box = t.box;
  if (!entry) SBX.orig = sbxBlankForm();
  else if (entry.mon.checksumOk && !entry.mon.isBadEgg && !entry.mon.isEgg) SBX.orig = sbxFormOf(entry);
  else SBX.orig = null;
  SBX.form = SBX.orig ? JSON.parse(JSON.stringify(SBX.orig)) : null;
  SBX.armed = false;
  SBX.pane = 'mon';
  if (!quiet) { SBX.message = null; renderSandbox(); }
}

function sbxFormDirty() {
  if (!SBX.form) return false;
  if (SBX.form.isNew) return SBX.form.speciesId != null;
  const d = sbxDiff();
  return d.lines.length > 0 || d.invalid.length > 0;
}

/** A click on another slot. An edit in the form is not silently thrown away. */
function sbxTrySelect(target) {
  if (SBX.busy || sbxSame(target, SBX.sel)) return;
  if (sbxFormDirty()) { SBX.askSwitch = target; renderSandboxDetail(); return; }
  sbxSelect(target);
}

const sbxDiff = () => sbxDiffOf(SBX.orig, SBX.form);

/** {edit, lines, invalid, warnings}: what would be set, in words, and what blocks it. */
function sbxDiffOf(o, f) {
  const edit = {}; const lines = []; const invalid = []; const warnings = [];
  if (!o || !f) return { edit, lines, invalid, warnings };
  const M = idMaps(); const L = D.savelayout;
  const isNew = !!f.isNew;
  const differs = (a, b) => isNew || a !== b;
  const say = (txt) => { if (!isNew) lines.push(txt); };
  const spName = (id) => (M.species.get(id) ? (M.species.get(id).fullName || M.species.get(id).displayName) : `#${id}`);
  const sp = f.speciesId ? M.species.get(f.speciesId) : null;

  if (f.speciesId == null) invalid.push(isNew ? 'pick a species' : 'species is not one the ROM has');
  else if (differs(f.speciesId, o.speciesId)) { edit.speciesId = f.speciesId; say(`Species: ${spName(o.speciesId)} → ${spName(f.speciesId)}`); }

  const max = (D.experience && D.experience.maxLevel) || 100;
  if (f.expTyped) {
    const top = sp ? expForLevel(sp, max, D.experience) : null;
    if (!(Number.isInteger(f.experience) && f.experience >= 0 && (top == null || f.experience <= top))) invalid.push(`experience must be 0–${top ?? '?'}`);
    else if (differs(f.experience, o.experience)) {
      edit.experience = f.experience;
      say(`Experience: ${o.experience} → ${f.experience}`);
    }
  } else if (!(Number.isInteger(f.level) && f.level >= 1 && f.level <= max)) invalid.push(`level must be 1–${max}`);
  else if (differs(f.level, o.level)) { edit.level = f.level; say(`Level: ${o.level} → ${f.level}`); }

  const nickLen = L.boxPokemon.fields.nickname.bytes + 2;
  const name = (f.nickname || '').trim() || (sp ? sp.displayName : '');
  if (sp && name) {
    if (!encodeName(name, L.charmap, L.terminator, nickLen)) {
      if (name !== sp.displayName) invalid.push(`the nickname must be ${nickLen} characters or fewer, in the game's alphabet`);
    } else if (differs(name, o.nickname)) { edit.nickname = name; say(`Nickname: ${o.nickname} → ${name}`); }
  }

  if (differs(f.natureId, o.natureId)) {
    edit.natureId = f.natureId;
    say(`Nature: ${M.nature.get(o.natureId)?.displayName || '?'} → ${M.nature.get(f.natureId)?.displayName || '?'}`);
  }

  // The slot is what is stored, so the ability is compared as the game would
  // resolve it for the species on each side.
  const abOld = o.speciesId ? abilityForSlot(M.species.get(o.speciesId), o.abilityNum) : null;
  const abNew = sp ? abilityForSlot(sp, f.abilityNum) : null;
  if (differs(f.abilityNum, o.abilityNum)) edit.abilityNum = f.abilityNum;
  if ((abOld && abOld.constant) !== (abNew && abNew.constant) && abNew) {
    say(`Ability: ${abOld ? abOld.displayName : '?'} → ${abNew.displayName}`);
  } else if (f.abilityNum !== o.abilityNum) {
    say(`Ability slot: ${o.abilityNum + 1} → ${f.abilityNum + 1} (same ability)`);
  }

  if (f.heldItemId == null) invalid.push('held item is not one the ROM has');
  else if (differs(f.heldItemId, o.heldItemId)) {
    edit.heldItemId = f.heldItemId;
    say(`Held item: ${sbxLabel('item', o.heldItemId) || 'none'} → ${sbxLabel('item', f.heldItemId) || 'none'}`);
  }

  if (!isNew && f.personality !== o.personality) {
    edit.personality = f.personality;
    say(`Gender: ${sbxGenderOf(sp, o.personality) || '—'} → ${sbxGenderOf(sp, f.personality) || '—'}`);
  }
  if (differs(!!f.shiny, !!o.shiny)) { edit.shiny = !!f.shiny; say(`Shiny: ${o.shiny ? 'yes' : 'no'} → ${f.shiny ? 'yes' : 'no'}`); }

  /* numbers with a range; the select-driven ones cannot be out of range */
  for (const [k, label, top] of [['friendship', 'Friendship', 255], ['metLevel', 'Met level', 127],
    ['killCount', 'KOs', 255], ['pokerus', 'Pokérus', 255]]) {
    if (!(Number.isInteger(f[k]) && f[k] >= 0 && f[k] <= top)) invalid.push(`${label} must be 0–${top}`);
    else if (differs(f[k], o[k])) { edit[k] = f[k]; say(`${label}: ${o[k]} → ${f[k]}`); }
  }
  if (differs(f.metLocation, o.metLocation)) { edit.metLocation = f.metLocation; say(`Met location: ${sbxMetName(o.metLocation)} → ${sbxMetName(f.metLocation)}`); }
  if (differs(f.metGame, o.metGame)) { edit.metGame = f.metGame; say('Origin game changed'); }
  if (differs(f.pokeball, o.pokeball)) {
    edit.pokeball = f.pokeball;
    say(`Ball: ${M.item.get(o.pokeball)?.displayName || '?'} → ${M.item.get(f.pokeball)?.displayName || '?'}`);
  }
  if (differs(!!f.fateful, !!o.fateful)) { edit.fateful = !!f.fateful; say(`Fateful flag: ${f.fateful ? 'on' : 'off'}`); }
  if (differs(f.teraTypeId, o.teraTypeId)) { edit.teraTypeId = f.teraTypeId; say('Tera type changed'); }
  if (differs(f.markings, o.markings)) { edit.markings = f.markings; say('Markings changed'); }
  if (differs(f.statusIndex, o.statusIndex)) { edit.statusIndex = f.statusIndex; say('Status changed'); }
  if (!isNew && f.hp !== o.hp) {
    if (!(Number.isInteger(f.hp) && f.hp >= 0)) invalid.push('HP must be 0 or more');
    else { edit.hp = f.hp; say(`HP: ${o.hp} → ${f.hp}`); }
  }

  /* who owns it */
  const otLen = L.boxPokemon.fields.otName.bytes;
  if (!encodeName(f.otName, L.charmap, L.terminator, otLen)) invalid.push(`the OT name must be 1–${otLen} characters, in the game's alphabet`);
  else if (differs(f.otName, o.otName)) { edit.otName = f.otName; say(`OT: ${o.otName} → ${f.otName}`); }
  if (differs(f.otGender, o.otGender)) { edit.otGender = f.otGender; say('OT gender changed'); }
  const idOk = (n) => Number.isInteger(n) && n >= 0 && n <= 65535;
  if (!idOk(f.trainerId) || !idOk(f.secretId)) invalid.push('trainer IDs must be 0–65535');
  else if (!isNew && (f.trainerId !== o.trainerId || f.secretId !== o.secretId)) {
    edit.otId = ((f.secretId * 65536) + f.trainerId) >>> 0;
    say(`OT ID: ${o.trainerId}/${o.secretId} → ${f.trainerId}/${f.secretId}`);
  }

  /* IVs, EVs, Hyper Training */
  const show = (v) => SBX_STATS.map(([k]) => v[k]).join('/');
  const bad = (v, top) => SBX_STATS.some(([k]) => !(Number.isInteger(v[k]) && v[k] >= 0 && v[k] <= top));
  const moved = (a, b) => isNew || SBX_STATS.some(([k]) => a[k] !== b[k]);
  if (bad(f.ivs, 31)) invalid.push('IVs must be 0–31');
  else if (moved(f.ivs, o.ivs)) { edit.ivs = Object.assign({}, f.ivs); say(`IVs: ${show(o.ivs)} → ${show(f.ivs)}`); }
  if (bad(f.evs, 255)) invalid.push('EVs must be 0–255');
  else if (moved(f.evs, o.evs)) { edit.evs = Object.assign({}, f.evs); say(`EVs: ${show(o.evs)} → ${show(f.evs)}`); }
  if (moved(f.hyper, o.hyper)) { edit.hyperTrained = Object.assign({}, f.hyper); say('Hyper Training changed'); }

  /* moves, packed from the first row with their PP */
  if (f.moveIds.some((id) => id == null)) invalid.push('a move is not one the ROM has');
  else {
    const rows = [0, 1, 2, 3].map((i) => ({ id: f.moveIds[i], pp: f.pp[i], ups: f.ppUps[i] })).filter((r) => r.id > 0);
    if (!rows.length) invalid.push('at least one move is needed');
    if (new Set(rows.map((r) => r.id)).size !== rows.length) invalid.push('the same move is listed twice');
    const pad = (fn) => [0, 1, 2, 3].map((i) => (rows[i] ? fn(rows[i]) : 0));
    const ids = pad((r) => r.id); const pp = pad((r) => r.pp); const ups = pad((r) => r.ups);
    if (pp.some((n) => !Number.isInteger(n) || n < 0)) invalid.push('PP must be a number');
    const same = (a, b) => a.every((x, i) => x === b[i]);
    const idsMoved = !same(ids, o.moveIds);
    if (isNew || idsMoved || !same(pp, o.pp) || !same(ups, o.ppUps)) {
      Object.assign(edit, { moveIds: ids, pp, ppUps: ups });
      const names = (l) => l.filter(Boolean).map((id) => sbxLabel('move', id)).join(', ') || 'none';
      say(idsMoved ? `Moves: ${names(o.moveIds)} → ${names(ids)}` : 'PP changed');
    }
  }

  /* what PKHeX would call legality: nothing here blocks, it only says */
  if (sp) {
    const total = SBX_STATS.reduce((n, [k]) => n + (f.evs[k] || 0), 0);
    if (total > SBX_MAX_EV_TOTAL) warnings.push(`EVs total ${total}, over the game's ${SBX_MAX_EV_TOTAL}`);
    if (SBX_STATS.some(([k]) => f.evs[k] > SBX_MAX_EV)) warnings.push(`An EV is over the game's ${SBX_MAX_EV} per stat`);
    const off = f.moveIds.filter((id) => id && !sbxMoveSource(sp, id));
    if (off.length) warnings.push(`Not in its learnset: ${off.map((id) => sbxLabel('move', id)).join(', ')}`);
    const fl = sp.flags || {};
    if (fl.isMegaEvolution || fl.isPrimalReversion || fl.isUltraBurst || fl.isGigantamax || fl.isTeraForm) {
      warnings.push('That form only exists in battle; outside one the game may not expect it');
    }
    const cap = SBX.parsed && SBX.parsed.levelCap && SBX.parsed.levelCap.level;
    if (cap && Number.isInteger(f.level) && f.level > cap) warnings.push(`Level ${f.level} is over the current cap of ${cap}`);
    if (Number.isInteger(f.metLevel) && Number.isInteger(f.level) && f.metLevel > f.level) warnings.push('Met level is above its level');
    const a = sp.abilities || {};
    const slot = [a.primary, a.secondary, a.hidden][f.abilityNum];
    if (!slot || slot.constant === 'ABILITY_NONE') warnings.push('That ability slot is empty for this species; the game falls back to another');
  }
  return { edit, lines, invalid, warnings };
}

/** The op that creates the Pokémon in form `f`. */
function sbxCreateOp(f, to, edit) {
  return {
    kind: 'create', to, edit,
    personality: f.personality,
    otId: ((f.secretId * 65536) + f.trainerId) >>> 0,
    otName: f.otName, otGender: f.otGender, metGame: f.metGame,
  };
}

/** PKHeX's "Set": the form goes into its slot, in the working copy. */
function sbxSetForm() {
  if (!SBX.sel || !SBX.form || SBX.busy) return false;
  const { edit, lines, invalid } = sbxDiff();
  if (invalid.length) return false;
  const f = SBX.form;
  const t = sbxTarget(SBX.sel);
  const M = idMaps();
  if (f.isNew) {
    const name = M.species.get(f.speciesId)?.displayName || '?';
    const r = sbxQueue(sbxCreateOp(f, t, edit), `New ${name}, level ${f.level} → ${targetLabel(t)}`);
    if (!r) return false;
    sbxSelect(r.placed || t, true);
  } else {
    if (!lines.length) return false;
    const entry = sbxEntryAt(t);
    const r = sbxQueue({ kind: 'mon', target: t, key: SBX.sel.key, edit }, `${sbxMonName(entry.mon)}: ${lines.join('; ')}`);
    if (!r) return false;
    sbxSelect(t, true);
  }
  renderSandbox();
  return true;
}

/* ── Showdown sets ────────────────────────────────────────────────── */

const sbxNorm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function sbxShowdownIndex() {
  if (sbxShowdownIndex._c) return sbxShowdownIndex._c;
  const species = new Map();
  const add = (map, name, id) => { const k = sbxNorm(name); if (k && !map.has(k)) map.set(k, id); };
  const rows = D.species.filter((s) => s.id > 0 && s.constant !== 'SPECIES_EGG').sort((a, b) => a.id - b.id);
  const keys = (D.kudzucalc && D.kudzucalc.keyByConstant) || {};
  for (const s of rows) add(species, keys[s.constant], s.id);
  for (const s of rows) { add(species, s.displayName, s.id); add(species, s.fullName, s.id); }
  const item = new Map(); const move = new Map(); const nature = new Map();
  for (const i of D.items || []) if (i.id > 0) add(item, i.displayName, i.id);
  for (const m of D.moves) if (m.id > 0) add(move, m.displayName, m.id);
  for (const n of D.natures) add(nature, n.displayName, n.id);
  sbxShowdownIndex._c = { species, item, move, nature };
  return sbxShowdownIndex._c;
}

const SBX_SD_STAT = { hp: 'hp', atk: 'attack', def: 'defense', spa: 'spAttack', spd: 'spDefense', spe: 'speed' };

/** Showdown text -> sets. Unknown names are listed, never guessed at. */
function sbxParseShowdown(text) {
  const IX = sbxShowdownIndex();
  const out = [];
  for (const block of String(text || '').replace(/\r/g, '').split(/\n\s*\n/)) {
    const rows = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!rows.length) continue;
    const set = { problems: [], moves: [], evs: {}, ivs: {} };
    const head = rows[0].match(/^(.*?)(?:\s+\((M|F)\))?(?:\s+@\s+(.+))?$/);
    let named = head[1].trim();
    const nick = named.match(/^(.*)\s+\(([^()]+)\)$/);
    if (nick) { set.nickname = nick[1].trim(); named = nick[2].trim(); }
    set.speciesId = IX.species.get(sbxNorm(named)) ?? null;
    if (set.speciesId == null) { set.problems.push(`species "${named}"`); }
    set.gender = head[2] || null;
    if (head[3]) {
      set.heldItemId = IX.item.get(sbxNorm(head[3])) ?? null;
      if (set.heldItemId == null) set.problems.push(`item "${head[3]}"`);
    }
    for (const line of rows.slice(1)) {
      let m;
      if (line.startsWith('-')) {
        const label = line.replace(/^-\s*/, '').split('/')[0].trim();
        const id = IX.move.get(sbxNorm(label));
        if (id == null) set.problems.push(`move "${label}"`); else set.moves.push(id);
      } else if ((m = line.match(/^Ability:\s*(.+)$/i))) set.abilityName = m[1].trim();
      else if ((m = line.match(/^Level:\s*(\d+)/i))) set.level = Number(m[1]);
      else if ((m = line.match(/^Shiny:\s*(yes|no)/i))) set.shiny = /yes/i.test(m[1]);
      else if ((m = line.match(/^Happiness:\s*(\d+)/i))) set.friendship = Number(m[1]);
      else if ((m = line.match(/^(EVs|IVs):\s*(.+)$/i))) {
        const into = /^E/i.test(m[1]) ? set.evs : set.ivs;
        for (const part of m[2].split('/')) {
          const p = part.trim().match(/^(\d+)\s+(\S+)$/);
          const k = p && SBX_SD_STAT[p[2].toLowerCase()];
          if (k) into[k] = Number(p[1]);
        }
      } else if ((m = line.match(/^(\S+)\s+Nature$/i))) {
        set.natureId = IX.nature.get(sbxNorm(m[1])) ?? null;
        if (set.natureId == null) set.problems.push(`nature "${m[1]}"`);
      }
      // Tera Type lines are dropped on purpose: Kudzu has no player Tera.
    }
    out.push(set);
  }
  return out;
}

/** A parsed set onto a form. A Showdown paste says everything, so IVs left out
    are 31 and EVs left out are 0, as Showdown means them. */
function sbxSetOntoForm(set, f) {
  const M = idMaps();
  const notes = set.problems.slice();
  if (set.speciesId != null) f.speciesId = set.speciesId;
  const sp = f.speciesId ? M.species.get(f.speciesId) : null;
  if (!sp) return notes;
  f.nickname = set.nickname || sp.displayName;
  if (set.level) { f.level = Math.min(set.level, (D.experience && D.experience.maxLevel) || 100); f.expTyped = false; }
  if (set.heldItemId != null) f.heldItemId = set.heldItemId; else if (!set.problems.some((p) => p.startsWith('item'))) f.heldItemId = 0;
  if (set.natureId != null) f.natureId = set.natureId;
  if (set.shiny != null) f.shiny = set.shiny;
  if (set.friendship != null) f.friendship = Math.min(255, set.friendship);
  for (const [k] of SBX_STATS) {
    f.ivs[k] = set.ivs[k] ?? 31;
    f.evs[k] = set.evs[k] ?? 0;
  }
  if (set.abilityName) {
    const a = sp.abilities || {};
    const slot = [a.primary, a.secondary, a.hidden].findIndex((s) => s && sbxNorm(abilityName(s.constant)) === sbxNorm(set.abilityName));
    if (slot >= 0) f.abilityNum = slot; else notes.push(`ability "${set.abilityName}" is not one ${sp.displayName} has`);
  }
  if (set.moves.length) {
    f.autoMoves = false;
    f.moveIds = [0, 1, 2, 3].map((i) => set.moves[i] || 0);
    f.ppUps = [0, 0, 0, 0];
    f.pp = f.moveIds.map((id) => (id ? M.move.get(id)?.pp || 0 : 0));
  }
  if (f.isNew) sbxNewFormFor(f, sp);
  return notes;
}

function sbxToShowdown(f) {
  const M = idMaps();
  const sp = M.species.get(f.speciesId);
  if (!sp) return '';
  const name = (typeof calcSpeciesKey === 'function' && calcSpeciesKey(sp.constant)) || sp.displayName;
  const g = sbxGenderOf(sp, f.personality);
  const showG = g && sp.genderRatio.raw !== 0 && sp.genderRatio.raw !== 254;
  let head = f.nickname && f.nickname !== sp.displayName ? `${f.nickname} (${name})` : name;
  if (showG) head += ` (${g})`;
  if (f.heldItemId) head += ` @ ${sbxLabel('item', f.heldItemId)}`;
  const lines = [head];
  const ab = abilityForSlot(sp, f.abilityNum);
  if (ab) lines.push(`Ability: ${ab.displayName}`);
  lines.push(`Level: ${f.level}`);
  if (f.shiny) lines.push('Shiny: Yes');
  const evs = SBX_STATS.filter(([k]) => f.evs[k]).map(([k, l]) => `${f.evs[k]} ${l}`);
  if (evs.length) lines.push(`EVs: ${evs.join(' / ')}`);
  lines.push(`${M.nature.get(f.natureId)?.displayName || 'Hardy'} Nature`);
  const ivs = SBX_STATS.filter(([k]) => f.ivs[k] !== 31).map(([k, l]) => `${f.ivs[k]} ${l}`);
  if (ivs.length) lines.push(`IVs: ${ivs.join(' / ')}`);
  for (const id of f.moveIds) if (id) lines.push(`- ${M.move.get(id)?.displayName}`);
  return lines.join('\n');
}

/** Rebuilt form fields from whatever the form now holds (after an import). */
function sbxFormReplaced() {
  const f = SBX.form;
  if (f && f.speciesId) {
    const sp = idMaps().species.get(f.speciesId);
    if (!f.expTyped) f.experience = expForLevel(sp, f.level, D.experience) ?? f.experience;
  }
  renderSandboxDetail();
}

function sbxShowdownDialog() {
  const old = document.getElementById('dialog');
  if (old) old.remove();
  const wrap = el('div');
  wrap.id = 'dialog';
  const card = el('div', 'modal-card dialog-card');
  const head = el('header');
  head.append(el('strong', null, 'Showdown set'));
  card.append(head);
  const body = el('div', 'dialog-body');
  body.append(el('div', 'note', 'Paste a set or a whole team. One set loads into the editor; '
    + 'a team goes into the empty slots from this box onward, as pending changes.'));
  const ta = el('textarea', 'sbx-showdown');
  ta.spellcheck = false; ta.rows = 14;
  if (SBX.form && SBX.form.speciesId) ta.value = sbxToShowdown(SBX.form);
  body.append(ta);
  const note = el('div', 'sbx-change bad');
  note.hidden = true;
  body.append(note);
  card.append(body);
  const foot = el('div', 'dialog-foot');
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (ev) => { if (ev.key === 'Escape') close(); };
  const fail = (text) => { note.textContent = text; note.hidden = false; };
  const load = el('button', 'btn', 'Load into the editor');
  load.addEventListener('click', () => {
    const sets = sbxParseShowdown(ta.value);
    if (!sets.length) { fail('Nothing to read there.'); return; }
    if (!SBX.form) { fail('Select a slot that can be edited first.'); return; }
    const missed = sbxSetOntoForm(sets[0], SBX.form);
    if (sets[0].speciesId == null) { fail(`Not recognised: ${missed.join(', ')}.`); return; }
    close();
    SBX.pane = 'mon';
    if (missed.length) SBX.message = { kind: 'warn', text: `Loaded, except: ${missed.join(', ')}.` };
    sbxFormReplaced();
  });
  const team = el('button', 'btn ghost', 'Add all to empty slots');
  team.addEventListener('click', () => {
    const r = sbxImportTeam(ta.value);
    if (r.error) { fail(r.error); return; }
    close();
    SBX.message = { kind: r.missed.length ? 'warn' : 'good',
      text: `${r.added} Pokémon added as pending changes.${r.missed.length ? ` Skipped: ${r.missed.join(', ')}.` : ''}` };
    renderSandbox();
  });
  const copy = el('button', 'btn ghost', 'Copy');
  copy.addEventListener('click', () => {
    const done = () => { copy.textContent = 'Copied'; };
    if (navigator.clipboard) navigator.clipboard.writeText(ta.value).then(done, () => { ta.select(); document.execCommand('copy'); done(); });
    else { ta.select(); document.execCommand('copy'); done(); }
  });
  const shut = el('button', 'btn ghost', 'Close');
  shut.addEventListener('click', close);
  const gap = el('div', 'grow');
  foot.append(load, team, copy, gap, shut);
  card.append(foot);
  wrap.append(card);
  wrap.addEventListener('mousedown', (ev) => { if (ev.target === wrap) close(); });
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
  ta.focus();
}

/** A whole paste, into the empty slots from the shown box onward. */
function sbxImportTeam(text) {
  if (sbxFormDirty()) return { error: 'Set or reset the edit that is open first.' };
  const sets = sbxParseShowdown(text);
  if (!sets.length) return { error: 'Nothing to read there.' };
  let added = 0;
  const missed = [];
  for (const set of sets) {
    const to = sbxFirstFree();
    if (!to) { missed.push('the boxes are full'); break; }
    const f = sbxBlankForm();
    const notes = sbxSetOntoForm(set, f);
    missed.push(...notes);
    const sp = f.speciesId ? idMaps().species.get(f.speciesId) : null;
    if (!sp) continue;
    const d = sbxDiffOf(f, f);
    if (d.invalid.length) { missed.push(`${sp.displayName} (${d.invalid[0]})`); continue; }
    if (sbxQueue(sbxCreateOp(f, to, d.edit), `New ${sp.displayName}, level ${f.level} → ${targetLabel(to)}`)) added += 1;
  }
  return { added, missed };
}

/** The defaults a blank form takes from the species picked for it. */
function sbxNewFormFor(f, sp) {
  f.friendship = sp.friendship ?? 70;
  const types = sp.types || [];
  const t = types[(f.personality & 1) && types.length > 1 ? 1 : 0];
  f.teraTypeId = t ? t.id : 0;
  if (!f.nickname) f.nickname = sp.displayName;
  f.metLevel = f.level;
  if (f.autoMoves) {
    f.moveIds = sbxLevelUpMoves(sp, f.level);
    f.pp = f.moveIds.map((id) => (id ? idMaps().move.get(id)?.pp || 0 : 0));
    f.ppUps = [0, 0, 0, 0];
  }
}

/* ── the box: grid, party, drag and drop ──────────────────────────── */

function sbxSlotCell(target, pending) {
  const entry = sbxEntryAt(target);
  const M = idMaps();
  const cell = el('div', 'sbx-slot');
  cell._target = target;
  if (sbxSame(target, SBX.sel)) cell.classList.add('on');
  if (pending.has(slotId(target))) cell.classList.add('pending');
  if (!entry) { cell.classList.add('empty'); return cell; }
  const m = entry.mon;
  const sp = M.species.get(m.speciesId);
  const bad = m.isBadEgg || !m.checksumOk;
  if (bad) { cell.classList.add('bad'); cell.append(el('span', 'sbx-slot-q', '?')); }
  else {
    const icon = spr(m.isEgg ? 'SPECIES_EGG' : (sp ? sp.constant : 'SPECIES_NONE'), 'icon');
    icon.draggable = false;
    cell.append(icon);
    const lv = m.level ?? (sp ? levelForExp(sp, m.experience, D.experience) : null);
    if (!m.isEgg) cell.append(el('span', 'sbx-slot-lv', String(lv ?? '?')));
    if (m.isShiny) cell.append(el('span', 'sbx-slot-star', '★'));
    if (m.heldItemId) cell.append(el('span', 'sbx-slot-item'));
    if (!m.isEgg) {
      const off = sp ? m.moveIds.filter((id) => id && !sbxMoveSource(sp, id)).length : 0;
      if (off) cell.classList.add('offlist');
    }
  }
  const held = m.heldItemId ? ` @ ${sbxLabel('item', m.heldItemId)}` : '';
  cell.title = bad ? 'Bad Egg: fails its own checksum. It can only be deleted.'
    : `${sbxMonName(m)}${sp && m.nickname !== sp.displayName ? ` (${sp.displayName})` : ''}${held}`;
  return cell;
}

const SBX_DRAG = { from: null, x: 0, y: 0, active: false, ghost: null, over: null, flip: null, flipDir: 0 };

function sbxDragEnd() {
  const d = SBX_DRAG;
  if (d.ghost) d.ghost.remove();
  if (d.over) d.over.classList.remove('dropping');
  clearTimeout(d.flip);
  Object.assign(d, { from: null, active: false, ghost: null, over: null, flip: null, flipDir: 0 });
  document.body.classList.remove('sbx-dragging');
}

function sbxFlip(dir) {
  const count = (SBX.parsed && SBX.parsed.boxes.length) || 14;
  SBX.box = ((SBX.box - 1 + dir + count) % count) + 1;
}

function sbxPointerMove(ev) {
  const d = SBX_DRAG;
  if (!d.from) return;
  if (!d.active) {
    if (Math.hypot(ev.clientX - d.x, ev.clientY - d.y) < 5) return;
    if (ev.pointerType !== 'mouse' || !d.entry) { d.from = null; return; }
    d.active = true;
    document.body.classList.add('sbx-dragging');
    const g = el('div', 'sbx-ghost');
    const img = d.cell.querySelector('img');
    if (img) g.append(img.cloneNode());
    document.body.append(g);
    d.ghost = g;
  }
  d.ghost.style.left = `${ev.clientX}px`;
  d.ghost.style.top = `${ev.clientY}px`;
  const under = document.elementFromPoint(ev.clientX, ev.clientY);
  const over = under && under.closest('.sbx-slot');
  if (over !== d.over) {
    if (d.over) d.over.classList.remove('dropping');
    if (over) over.classList.add('dropping');
    d.over = over;
  }
  // Holding over an arrow turns the box, so a drag can cross boxes.
  const nav = under && under.closest('[data-flip]');
  const dir = nav ? Number(nav.dataset.flip) : 0;
  if (dir !== d.flipDir) {
    clearTimeout(d.flip);
    d.flipDir = dir;
    if (dir) {
      const turn = () => {
        sbxFlip(dir);
        renderSandboxBox();
        d.flip = setTimeout(turn, 500);
      };
      d.flip = setTimeout(turn, 350);
    }
  }
}

function sbxPointerUp(ev) {
  const d = SBX_DRAG;
  if (!d.from) return;
  const { from, active } = d;
  if (!active) {
    sbxDragEnd();
    sbxTrySelect(from);
    return;
  }
  const under = document.elementFromPoint(ev.clientX, ev.clientY);
  const cell = under && under.closest('.sbx-slot');
  const clone = ev.ctrlKey;
  sbxDragEnd();
  if (!cell) return;
  if (clone) sbxDoClone(from, cell._target); else sbxDoMove(from, cell._target);
}

function sbxCloseMenu() {
  const old = document.getElementById('sbx-menu');
  if (old) old.remove();
}

function sbxOpenMenu(ev, target) {
  ev.preventDefault();
  sbxCloseMenu();
  const entry = sbxEntryAt(target);
  const menu = el('div');
  menu.id = 'sbx-menu';
  const item = (label, fn, off) => {
    const b = el('button', null, label);
    b.disabled = !!off;
    b.addEventListener('click', () => { sbxCloseMenu(); fn(); });
    menu.append(b);
  };
  if (entry) {
    const bad = entry.mon.isBadEgg || !entry.mon.checksumOk;
    item('Copy', () => sbxDoCopy(target), bad);
    item('Clone to the first free slot', () => sbxDoClone(target, null), bad);
    item('Delete', () => sbxDoDelete(target));
  } else {
    item(SBX.clipboard ? `Paste ${SBX.clipboard.name}` : 'Paste', () => sbxDoPaste(target), !SBX.clipboard);
    item('New Pokémon here', () => sbxTrySelect(target));
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(ev.clientX, window.innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(ev.clientY, window.innerHeight - r.height - 8)}px`;
}

function sbxWireCell(cell) {
  cell.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || SBX.busy) return;
    sbxCloseMenu();
    Object.assign(SBX_DRAG, { from: cell._target, x: ev.clientX, y: ev.clientY, cell, entry: sbxEntryAt(cell._target) });
  });
  cell.addEventListener('contextmenu', (ev) => sbxOpenMenu(ev, cell._target));
}

function renderSandboxBox() {
  const wrap = $('#sbx-list');
  if (!wrap) return;
  wrap.textContent = '';
  const p = SBX.parsed;
  if (!p || p.error) {
    wrap.append(el('div', 'empty', SBX.error ? 'No save to edit.' : 'Loading…'));
    return;
  }
  const L = D.savelayout;
  const pending = sbxPendingSlots();
  const nav = el('div', 'sbx-boxnav');
  const arrow = (txt, dir) => {
    const b = el('button', 'btn ghost', txt);
    b.dataset.flip = String(dir);
    b.addEventListener('click', () => { sbxFlip(dir); renderSandboxBox(); });
    return b;
  };
  const pick = el('select');
  for (const b of p.boxes) {
    const op = el('option', null, `${b.number}. ${b.name || `Box ${b.number}`} (${b.mons.length})`);
    op.value = String(b.number);
    pick.append(op);
  }
  pick.value = String(SBX.box);
  pick.addEventListener('change', () => { SBX.box = Number(pick.value); renderSandboxBox(); });
  nav.append(arrow('◀', -1), pick, arrow('▶', 1));
  wrap.append(nav);

  const grid = el('div', 'sbx-grid-box');
  for (let s = 0; s < L.storage.boxes.perBox; s += 1) {
    const cell = sbxSlotCell({ where: 'box', box: SBX.box, slot: s }, pending);
    sbxWireCell(cell);
    grid.append(cell);
  }
  wrap.append(grid);

  wrap.append(el('div', 'line-head', `Party (${p.party.length}/${L.saveBlock1.partySize})`));
  const party = el('div', 'sbx-grid-box party');
  for (let s = 0; s < L.saveBlock1.partySize; s += 1) {
    const cell = sbxSlotCell({ where: 'party', slot: s }, pending);
    sbxWireCell(cell);
    party.append(cell);
  }
  wrap.append(party);

  wrap.append(el('div', 'count sbx-keys',
    'Drag to move or swap · Ctrl+drag to clone · right-click for more · '
    + 'Del deletes, Ctrl+C / Ctrl+V copy and paste, Ctrl+Z undoes'));

  const q = (($('#sbx-q') || {}).value || '').trim().toLowerCase();
  if (q) {
    const M = idMaps();
    const rows = sbxRoster().filter((e) => {
      const sp = M.species.get(e.mon.speciesId);
      return `${e.mon.nickname || ''} ${sp ? sp.fullName || sp.displayName : ''}`.toLowerCase().includes(q);
    });
    const list = el('div', 'sbx-results');
    list.append(el('div', 'line-head', rows.length ? `${rows.length} found` : 'No Pokémon match'));
    for (const e of rows) {
      const sp = M.species.get(e.mon.speciesId);
      const row = el('div', 'row-item');
      if (sp) row.append(spr(sp.constant));
      row.append(el('span', 'nm', sbxMonName(e.mon)));
      row.append(el('span', 'sub', e.where === 'party' ? `party ${e.slot + 1}` : `box ${e.box} · slot ${e.slot + 1}`));
      row.addEventListener('click', () => sbxTrySelect(sbxTarget(e)));
      list.append(row);
    }
    wrap.append(list);
  }
}

/* ── rendering: the rail ──────────────────────────────────────────── */

function renderSandboxAside() {
  const file = $('#sbx-file');
  if (file) {
    const st = (typeof SYNC !== 'undefined' && SYNC.status) || null;
    if (SBX.error) file.innerHTML = `<b>Cannot edit:</b> ${esc(SBX.error)}`;
    else if (!SBX.parsed) file.textContent = 'The save has not been loaded yet.';
    else {
      file.innerHTML = `<code>${esc((st && st.path) || 'save')}</code><br>`
        + `slot ${SBX.parsed.slot} · ${sbxRoster().length} Pokémon`
        + (SBX.inUse ? '<br><b class="sbx-warn">Open in another program</b> — close the game in the '
          + 'emulator before writing.' : '');
    }
  }
  renderSandboxPending();
  const list = $('#sbx-backups');
  if (!list) return;
  list.textContent = '';
  if (!SBX.backups.length) {
    list.append(el('div', 'count', 'None yet. One is made before every write.'));
    return;
  }
  for (const b of SBX.backups.slice(0, 12)) {
    const row = el('div', 'sbx-backup');
    const when = String(b.at || '').slice(0, 16).replace('T', ' ');
    const txt = el('div', 'sbx-backup-t');
    txt.append(el('b', null, when));
    txt.append(el('span', null, b.note || (b.reason === 'before-restore' ? 'before a restore' : b.file)));
    txt.title = `${b.file}\n${b.note || ''}`;
    row.append(txt);
    const btn = el('button', 'btn ghost', 'Restore');
    btn.disabled = SBX.busy;
    btn.addEventListener('click', () => {
      if (btn.dataset.armed) { sbxRestore(b.file); return; }
      btn.dataset.armed = '1'; btn.textContent = 'Really?'; btn.classList.add('danger');
      setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = 'Restore'; btn.classList.remove('danger'); } }, 4000);
    });
    row.append(btn);
    list.append(row);
  }
  if (SBX.backups.length > 12) list.append(el('div', 'count', `and ${SBX.backups.length - 12} older, in sav_backups/`));
}

function renderSandboxPending() {
  const box = $('#sbx-pending');
  if (!box) return;
  box.textContent = '';
  const n = SBX.ops.length;
  if (!n) {
    box.append(el('div', 'count', 'Nothing yet. Changes collect here, and only reach the file when you write them.'));
    return;
  }
  const list = el('div', 'sbx-oplist');
  for (const e of SBX.ops) { const row = el('div', 'sbx-change', e.label); row.title = e.label; list.append(row); }
  box.append(list);
  if (SBX.diskMoved) box.append(el('div', 'count sbx-warn', 'The save changed on disk since these were made.'));
  const blocked = SBX.stale.critical.length > 0;
  if (blocked) {
    const m = el('div', 'note sbx-msg bad');
    m.innerHTML = '<b>Refresh data before writing.</b> The ROM source changed since the datasets '
      + 'were extracted, in files this tab writes from: '
      + `<code>${SBX.stale.critical.slice(0, 4).map(esc).join('</code>, <code>')}</code>`
      + (SBX.stale.critical.length > 4 ? ` and ${SBX.stale.critical.length - 4} more` : '')
      + '. If an id or a struct moved, the wrong species, move or item would be written.';
    box.append(m);
  }
  const actions = el('div', 'row sbx-actions');
  if (!SBX.armed) {
    const w = el('button', 'btn', SBX.busy ? 'Writing…' : `Write ${n} change${n === 1 ? '' : 's'}…`);
    w.disabled = SBX.busy || blocked;
    w.addEventListener('click', () => { SBX.armed = true; renderSandboxPending(); });
    const u = el('button', 'btn ghost', 'Undo');
    u.disabled = SBX.busy;
    u.addEventListener('click', sbxUndo);
    const d = el('button', 'btn ghost', 'Discard');
    d.disabled = SBX.busy;
    d.addEventListener('click', sbxDiscardAll);
    actions.append(w, u, d);
  } else {
    const yes = el('button', 'btn danger', 'Confirm — rewrite the save');
    yes.disabled = SBX.busy || blocked;
    yes.addEventListener('click', () => { sbxWrite().catch(() => {}); });
    const no = el('button', 'btn ghost', 'Cancel');
    no.addEventListener('click', () => { SBX.armed = false; renderSandboxPending(); });
    actions.append(yes, no);
  }
  box.append(actions);
  if (SBX.armed) {
    box.append(el('div', 'count',
      'The game must not be running this save: save in game and close it in the emulator '
      + 'first, then load it again after the write.'));
  }
}

/* ── rendering: the editor ────────────────────────────────────────── */

function sbxField(label, control, extra) {
  const f = el('label', 'f');
  f.append(el('span', null, label));
  f.append(control);
  if (extra) f.append(extra);
  return f;
}

function sbxPicker(kind, id, onPick, list) {
  const input = el('input');
  input.type = 'text'; input.autocomplete = 'off'; input.spellcheck = false;
  input.setAttribute('list', list || `sbx-dl-${kind}`);
  input.value = sbxLabel(kind, id);
  input.placeholder = kind === 'species' ? 'species' : '(none)';
  input.addEventListener('input', () => {
    const got = sbxResolve(kind, input.value);
    input.classList.toggle('sbx-bad', got == null || (kind === 'species' && got === 0));
    onPick(kind === 'species' && got === 0 ? null : got);
  });
  return input;
}

function sbxNumber(value, min, max, onChange) {
  const n = el('input');
  n.type = 'number'; n.min = String(min); n.max = String(max);
  n.value = value == null ? '' : String(value);
  n.addEventListener('input', () => onChange(n.value === '' ? null : Number(n.value)));
  return n;
}

function sbxSelectOf(options, value, onChange) {
  const s = el('select');
  for (const [v, label] of options) {
    const op = el('option', null, label);
    op.value = String(v);
    s.append(op);
  }
  s.value = String(value);
  s.addEventListener('change', () => onChange(Number(s.value)));
  return s;
}

function sbxBallOptions() {
  const rows = (D.items || []).filter((i) => i.pocket === 'POCKET_POKE_BALLS' && i.id > 0 && i.id < 64)
    .sort((a, b) => a.displayName.localeCompare(b.displayName)).map((i) => [i.id, i.displayName]);
  return [[0, 'Strange Ball'], ...rows];
}

function sbxMetOptions(current) {
  const S = metSpecials();
  const secs = Object.values(D.mapsecByValue || {});
  const rank = (s) => (s.inKantoRange ? 0 : 1);
  const rows = secs.sort((a, b) => rank(a) - rank(b) || a.value - b.value).map((s) => [s.value, s.name]);
  const out = [[S.fateful, 'Fateful encounter'], [S.egg, 'Hatched from an egg'], [S.trade, 'In-game trade'], ...rows];
  if (!out.some(([v]) => v === current)) out.unshift([current, `map section ${current}`]);
  return out;
}

function renderSandboxHead(host) {
  const d = host || $('#sbx-detail');
  const head = d && $('.sbx-head', d);
  if (!head || !SBX.sel) return;
  head.textContent = '';
  const M = idMaps();
  const f = SBX.form;
  const entry = sbxEntryAt(SBX.sel);
  const sp = f && f.speciesId ? M.species.get(f.speciesId)
    : entry ? M.species.get(entry.mon.speciesId) : null;
  if (sp) head.append(spr(sp.constant, 'front'));
  const title = el('div', 'grow');
  const where = targetLabel(SBX.sel);
  const shown = f ? (f.nickname || (sp ? sp.displayName : 'New Pokémon')) : sbxMonName(entry && entry.mon);
  const h = el('h2', null, shown);
  if (f && f.shiny) h.append(el('span', 'sbx-star', ' ★'));
  title.append(h);
  const g = f && sp ? sbxGenderOf(sp, f.personality) : null;
  const sub = f ? `${sp ? sp.fullName || sp.displayName : 'No species yet'}${g ? ` · ${g === 'F' ? '♀' : '♂'}` : ''} · ${where}`
    : `${where}`;
  title.append(el('div', 'const', f && !f.isNew ? `${sub} · OT ${f.otName}` : sub));
  head.append(title);
}

/** Everything that follows from the form. Never rebuilds a field being typed in. */
function sbxSoft() {
  renderSandboxHead();
  const f = SBX.form;
  if (!f) return;
  const M = idMaps();
  const sp = f.speciesId ? M.species.get(f.speciesId) : null;
  const live = SBX_LIVE;
  if (live.expInput && !f.expTyped && sp) {
    const e = Number.isInteger(f.level) ? expForLevel(sp, f.level, D.experience) : null;
    if (e != null) { f.experience = e; live.expInput.value = String(e); }
  }
  if (live.movePills) {
    live.movePills.forEach((pill, i) => {
      const id = f.moveIds[i];
      pill.className = 'pill sbx-src';
      if (!id) { pill.textContent = id === 0 ? '—' : 'unknown'; if (id == null) pill.classList.add('bad'); return; }
      const src = sp ? sbxMoveSource(sp, id) : null;
      const mv = M.move.get(id);
      pill.textContent = src || 'not in its learnset';
      pill.title = mv ? `${typeName(mv.type)} · ${mv.category} · ${mv.power || '—'} BP · ${mv.pp} PP` : '';
      pill.classList.add(src ? 'good' : 'warn');
    });
  }
  if (live.ppMax) {
    live.ppMax.forEach((n, i) => {
      const mv = M.move.get(f.moveIds[i]);
      n.textContent = mv ? `/ ${maxPPOf(mv.pp || 0, f.ppUps[i])}` : '';
    });
  }
  if (live.hpType) {
    const ok = SBX_STATS.every(([k]) => Number.isInteger(f.ivs[k]));
    const t = ok && typeof hiddenPowerType === 'function' ? hiddenPowerType(f.ivs) : null;
    live.hpType.textContent = t ? `Hidden Power / Tera Blast: ${typeName(t)}` : '';
  }
  const nature = M.nature.get(f.natureId);
  const ivsOk = SBX_STATS.every(([k]) => Number.isInteger(f.ivs[k]) && f.ivs[k] >= 0 && f.ivs[k] <= 31);
  const evsOk = SBX_STATS.every(([k]) => Number.isInteger(f.evs[k]) && f.evs[k] >= 0);
  const lvOk = Number.isInteger(f.level) && f.level >= 1 && f.level <= 100;
  const stats = sp && ivsOk && evsOk && lvOk ? calcMonStats(sp, f.level, f.ivs, f.evs, f.hyper, nature) : null;
  if (live.totals) {
    const o = SBX.orig;
    const was = !f.isNew && o.speciesId ? calcMonStats(M.species.get(o.speciesId), o.level, o.ivs, o.evs, o.hyper, M.nature.get(o.natureId)) : null;
    for (const [k] of SBX_STATS) {
      const cell = live.totals[k];
      if (!cell) continue;
      cell.total.textContent = stats ? String(stats[k]) : '—';
      cell.base.textContent = sp ? String(sp.baseStats[k]) : '—';
      const delta = stats && was ? stats[k] - was[k] : 0;
      cell.delta.textContent = delta ? `${delta > 0 ? '+' : ''}${delta}` : '';
      cell.delta.className = `mono ${delta > 0 ? 'sbx-up' : delta < 0 ? 'sbx-down' : ''}`;
      const m = nature && nature.modifiers ? nature.modifiers[k] : 1;
      cell.label.className = m > 1 ? 'sbx-up' : m < 1 ? 'sbx-down' : '';
    }
  }
  if (live.evTotal) {
    const total = SBX_STATS.reduce((n, [k]) => n + (f.evs[k] || 0), 0);
    live.evTotal.textContent = `EVs ${total} / ${SBX_MAX_EV_TOTAL}`;
    live.evTotal.classList.toggle('sbx-warn', total > SBX_MAX_EV_TOTAL);
  }
  if (live.hpMax) live.hpMax.textContent = stats ? `/ ${stats.hp}` : '';
  renderSandboxSummary();
}

function sbxTabMain(body, f, soft) {
  const M = idMaps();
  const grid = el('div', 'sbx-grid');
  const live = SBX_LIVE;
  const nick = el('input');
  nick.type = 'text'; nick.autocomplete = 'off'; nick.spellcheck = false;
  nick.maxLength = D.savelayout.boxPokemon.fields.nickname.bytes + 2;
  nick.value = f.nickname;
  nick.placeholder = 'species name';
  nick.addEventListener('input', () => { f.nickname = nick.value; soft(); });

  /* ability: the save stores a SLOT, so the choices are the slots of whichever
     species is in the form, and they are refilled when that changes. */
  const ab = el('select');
  const fillAbility = () => {
    const now = f.speciesId ? M.species.get(f.speciesId) : null;
    const slots = now ? [now.abilities?.primary, now.abilities?.secondary, now.abilities?.hidden] : [];
    const has = (s) => s && s.constant && s.constant !== 'ABILITY_NONE';
    ab.textContent = '';
    slots.forEach((s, i) => {
      if (!has(s) && i !== f.abilityNum) return;
      const shown = has(s) ? abilityName(s.constant)
        : `empty — plays as ${(abilityForSlot(now, i) || {}).displayName || '?'}`;
      const op = el('option', null, `${shown} · ${i === 2 ? 'hidden' : `slot ${i + 1}`}`);
      op.value = String(i); ab.append(op);
    });
    ab.value = String(f.abilityNum);
    ab.disabled = !now;
  };
  fillAbility();
  ab.addEventListener('change', () => { f.abilityNum = Number(ab.value); soft(); });

  const genderHost = el('div', 'seg sbx-gender');
  const fillGender = () => {
    genderHost.textContent = '';
    const sp = f.speciesId ? M.species.get(f.speciesId) : null;
    const now = sp ? sbxGenderOf(sp, f.personality) : null;
    const raw = sp && sp.genderRatio ? sp.genderRatio.raw : 255;
    const either = raw > 0 && raw < 254;
    for (const [g, label] of [['M', '♂'], ['F', '♀']]) {
      const b = el('button', now === g ? 'on' : null, label);
      b.type = 'button';
      b.disabled = !either;
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        if (now === g) return;
        f.personality = sbxPersonalityForGender(sp, f, g);
        fillGender(); soft();
      });
      genderHost.append(b);
    }
    if (!sp || raw === 255) genderHost.append(el('span', 'sub', 'genderless'));
  };
  fillGender();

  grid.append(sbxField('Species', sbxPicker('species', f.speciesId, (id) => {
    const prev = f.speciesId ? M.species.get(f.speciesId) : null;
    f.speciesId = id;
    const now = id ? M.species.get(id) : null;
    if (now) {
      if (f.isNew) {
        f.nickname = '';
        sbxNewFormFor(f, now);
        if (live.nick) live.nick.value = f.nickname;
        if (live.friend) live.friend.value = String(f.friendship);
      } else if (prev && f.nickname === prev.displayName) {
        f.nickname = now.displayName;
        nick.value = f.nickname;
      }
    }
    fillAbility(); fillGender(); soft();
  })));
  live.nick = nick;
  grid.append(sbxField('Nickname', nick));

  const lvl = sbxNumber(f.level, 1, (D.experience && D.experience.maxLevel) || 100, (v) => {
    f.level = v; f.expTyped = false;
    if (f.isNew) {
      f.metLevel = Number.isInteger(v) ? v : f.metLevel;
      const sp = f.speciesId ? M.species.get(f.speciesId) : null;
      if (sp && f.autoMoves && Number.isInteger(v)) sbxNewFormFor(f, sp);
    }
    soft();
  });
  grid.append(sbxField('Level', lvl));
  const exp = sbxNumber(f.experience, 0, 2097151, (v) => {
    f.experience = v; f.expTyped = true;
    const sp = f.speciesId ? M.species.get(f.speciesId) : null;
    if (sp && Number.isInteger(v)) { f.level = levelForExp(sp, v, D.experience); lvl.value = String(f.level); }
    soft();
  });
  live.expInput = exp;
  grid.append(sbxField('Experience', exp));

  const natures = D.natures.map((n) => {
    const tag = n.neutral ? 'neutral'
      : `+${SBX_STATS.find(([k]) => n.modifiers[k] > 1)?.[1]} −${SBX_STATS.find(([k]) => n.modifiers[k] < 1)?.[1]}`;
    return [n.id, `${n.displayName} (${tag})`];
  });
  grid.append(sbxField('Nature', sbxSelectOf(natures, f.natureId, (v) => { f.natureId = v; soft(); })));
  grid.append(sbxField('Ability', ab));
  grid.append(sbxField('Held item', sbxPicker('item', f.heldItemId, (id) => { f.heldItemId = id; soft(); })));
  const friend = sbxNumber(f.friendship, 0, 255, (v) => { f.friendship = v; soft(); });
  live.friend = friend;
  grid.append(sbxField('Friendship', friend));
  grid.append(sbxField('Gender', genderHost));

  const shiny = el('label', 'sbx-check');
  const box = el('input'); box.type = 'checkbox'; box.checked = !!f.shiny;
  box.addEventListener('change', () => { f.shiny = box.checked; soft(); });
  shiny.append(box, el('span', null, 'Shiny'));
  grid.append(sbxField('Appearance', shiny));
  body.append(grid);

  if (!f.isNew) {
    body.append(el('h3', null, 'Condition'));
    const row = el('div', 'sbx-grid');
    const hpMax = el('span', 'const');
    live.hpMax = hpMax;
    const hp = sbxNumber(f.hp, 0, 16383, (v) => { f.hp = v; soft(); });
    const cell = el('div', 'sbx-inline');
    cell.append(hp, hpMax);
    row.append(sbxField('Current HP', cell));
    const statusRows = SBX_STATUS.map(([i, label]) => (i === 3 && f.statusIndex >= 1 && f.statusIndex <= 5 ? [f.statusIndex, label] : [i, label]));
    row.append(sbxField('Status', sbxSelectOf(statusRows, f.statusIndex, (v) => { f.statusIndex = v; soft(); })));
    body.append(row);
  }
}

/** The low byte of the personality decides the gender, against the species' ratio. */
function sbxPersonalityForGender(sp, f, want) {
  const raw = sp.genderRatio.raw;
  const otId = ((f.secretId * 65536) + f.trainerId) >>> 0;
  const taken = new Set(sbxRoster().map((e) => sbxKey(e.mon)));
  for (let i = 0; i < 4096; i += 1) {
    const r = crypto.getRandomValues(new Uint8Array(1))[0];
    const low = want === 'F' ? r % raw : raw + (r % (256 - raw));
    const p = ((f.personality & 0xFFFFFF00) | low) >>> 0;
    if (p && p !== f.personality && !taken.has(`${p}:${otId}`)) return p;
  }
  return f.personality;
}

function sbxTabStats(body, f, soft) {
  const tb = el('table', 'grid sbx-stats');
  tb.innerHTML = '<tr><th></th><th>Base</th><th>IV</th><th>EV</th><th>Total</th><th></th><th>Hyper</th></tr>';
  const live = SBX_LIVE;
  live.totals = {};
  const ivInputs = {}; const evInputs = {};
  for (const [k, label] of SBX_STATS) {
    const tr = el('tr');
    const name = el('td', null, label);
    const base = el('td', 'mono');
    const iv = sbxNumber(f.ivs[k], 0, 31, (v) => { f.ivs[k] = v; soft(); });
    const ev = sbxNumber(f.evs[k], 0, 255, (v) => { f.evs[k] = v; soft(); });
    ivInputs[k] = iv; evInputs[k] = ev;
    const ivc = el('td'); ivc.append(iv);
    const evc = el('td'); evc.append(ev);
    const total = el('td', 'mono');
    const delta = el('td', 'mono');
    const htc = el('td');
    const ht = el('input'); ht.type = 'checkbox'; ht.checked = !!f.hyper[k];
    ht.title = 'Hyper Trained: the game computes this stat as IV 31';
    ht.addEventListener('change', () => { f.hyper[k] = ht.checked; soft(); });
    htc.append(ht);
    tr.append(name, base, ivc, evc, total, delta, htc);
    tb.append(tr);
    live.totals[k] = { label: name, base, total, delta };
  }
  body.append(tb);
  const setAll = (obj, inputs, val) => {
    for (const [k] of SBX_STATS) { obj[k] = typeof val === 'function' ? val(k) : val; inputs[k].value = String(obj[k]); }
    soft();
  };
  const btns = el('div', 'row sbx-ivbtns');
  const add = (txt, fn) => { const b = el('button', 'btn ghost', txt); b.addEventListener('click', fn); btns.append(b); return b; };
  add('IVs 31', () => setAll(f.ivs, ivInputs, 31));
  add('IVs 0', () => setAll(f.ivs, ivInputs, 0));
  add('IVs random', () => setAll(f.ivs, ivInputs, () => crypto.getRandomValues(new Uint8Array(1))[0] % 32));
  add('EVs clear', () => setAll(f.evs, evInputs, 0));
  add('As it was', () => {
    setAll(f.ivs, ivInputs, (k) => SBX.orig.ivs[k]);
    setAll(f.evs, evInputs, (k) => SBX.orig.evs[k]);
  });
  body.append(btns);
  const foot = el('div', 'row sbx-ivbtns');
  live.evTotal = el('span', 'const');
  live.hpType = el('span', 'const sbx-hp');
  foot.append(live.evTotal, live.hpType);
  body.append(foot);
  if (SBX.sel && SBX.sel.where !== 'party') {
    body.append(el('div', 'const', 'A boxed Pokémon stores no stats; the game computes these when it is withdrawn.'));
  }
}

function sbxTabMoves(body, f, soft) {
  const M = idMaps();
  const live = SBX_LIVE;
  live.movePills = []; live.ppMax = [];
  const moves = el('div', 'sbx-moves');
  const ppInputs = [];
  for (let i = 0; i < 4; i += 1) {
    const row = el('div', 'sbx-move');
    const pp = sbxNumber(f.pp[i], 0, 127, (v) => { f.pp[i] = v; soft(); });
    ppInputs.push(pp);
    row.append(sbxPicker('move', f.moveIds[i], (id) => {
      f.autoMoves = false;
      f.moveIds[i] = id;
      if (id) { f.pp[i] = M.move.get(id)?.pp || 0; f.ppUps[i] = 0; pp.value = String(f.pp[i]); ups.value = '0'; }
      soft();
    }));
    const pill = el('span', 'pill sbx-src');
    live.movePills.push(pill);
    row.append(pill, pp);
    const max = el('span', 'const sbx-ppmax');
    live.ppMax.push(max);
    row.append(max);
    const ups = sbxSelectOf([[0, '0 PP Up'], [1, '1 PP Up'], [2, '2 PP Up'], [3, '3 PP Up']], f.ppUps[i], (v) => { f.ppUps[i] = v; soft(); });
    row.append(ups);
    moves.append(row);
  }
  body.append(moves);
  const btns = el('div', 'row sbx-ivbtns');
  const fill = el('button', 'btn ghost', 'Level-up moves');
  fill.title = 'The last four moves it would have learned by this level';
  fill.addEventListener('click', () => {
    const sp = f.speciesId ? M.species.get(f.speciesId) : null;
    if (!sp || !Number.isInteger(f.level)) return;
    f.autoMoves = false;
    f.moveIds = sbxLevelUpMoves(sp, f.level);
    f.ppUps = [0, 0, 0, 0];
    f.pp = f.moveIds.map((id) => (id ? M.move.get(id)?.pp || 0 : 0));
    renderSandboxDetail();
  });
  const full = el('button', 'btn ghost', 'Full PP');
  full.addEventListener('click', () => {
    for (let i = 0; i < 4; i += 1) {
      const mv = M.move.get(f.moveIds[i]);
      f.pp[i] = mv ? Math.min(127, maxPPOf(mv.pp || 0, f.ppUps[i])) : 0;
      ppInputs[i].value = String(f.pp[i]);
    }
    soft();
  });
  btns.append(fill, full);
  body.append(btns);
}

function sbxTabMet(body, f, soft) {
  const grid = el('div', 'sbx-grid');
  grid.append(sbxField('Met location', sbxSelectOf(sbxMetOptions(f.metLocation), f.metLocation, (v) => { f.metLocation = v; soft(); })));
  grid.append(sbxField('Met level', sbxNumber(f.metLevel, 0, 127, (v) => { f.metLevel = v; soft(); })));
  grid.append(sbxField('Ball', sbxSelectOf(sbxBallOptions(), f.pokeball, (v) => { f.pokeball = v; soft(); })));
  grid.append(sbxField('Origin game', sbxSelectOf(SBX_GAMES, f.metGame, (v) => { f.metGame = v; soft(); })));
  const fate = el('label', 'sbx-check');
  const box = el('input'); box.type = 'checkbox'; box.checked = !!f.fateful;
  box.addEventListener('change', () => { f.fateful = box.checked; soft(); });
  fate.append(box, el('span', null, 'Fateful flag (Mew and Deoxys obedience)'));
  grid.append(sbxField('Flags', fate));
  body.append(grid);
  if (!f.isNew) {
    body.append(el('div', 'const sbx-tabnote',
      'The run files a Pokémon by where it was met when it first appears, so changing this later does not move it between areas.'));
  }
}

function sbxTabOt(body, f, soft) {
  const grid = el('div', 'sbx-grid');
  const name = el('input');
  name.type = 'text'; name.autocomplete = 'off'; name.spellcheck = false;
  name.maxLength = D.savelayout.boxPokemon.fields.otName.bytes;
  name.value = f.otName;
  name.addEventListener('input', () => { f.otName = name.value; soft(); });
  grid.append(sbxField('OT name', name));
  grid.append(sbxField('OT gender', sbxSelectOf([[0, 'Male'], [1, 'Female']], f.otGender, (v) => { f.otGender = v; soft(); })));
  grid.append(sbxField('Trainer ID', sbxNumber(f.trainerId, 0, 65535, (v) => { f.trainerId = v; soft(); })));
  grid.append(sbxField('Secret ID', sbxNumber(f.secretId, 0, 65535, (v) => { f.secretId = v; soft(); })));
  body.append(grid);
  body.append(el('h3', null, 'Misc'));
  const misc = el('div', 'sbx-grid');
  misc.append(sbxField('KOs', sbxNumber(f.killCount, 0, 255, (v) => { f.killCount = v; soft(); })));
  misc.append(sbxField('Pokérus byte', sbxNumber(f.pokerus, 0, 255, (v) => { f.pokerus = v; soft(); })));
  const types = ((D.typechart && D.typechart.types) || []).filter((t) => t.isBattleType || t.id === f.teraTypeId).map((t) => [t.id, t.name]);
  misc.append(sbxField('Tera type', sbxSelectOf(types, f.teraTypeId, (v) => { f.teraTypeId = v; soft(); })));
  const marks = el('div', 'sbx-marks');
  SBX_MARKS.forEach((m, i) => {
    const lab = el('label', 'sbx-check');
    const c = el('input'); c.type = 'checkbox'; c.checked = !!(f.markings & (1 << i));
    c.addEventListener('change', () => { f.markings = c.checked ? f.markings | (1 << i) : f.markings & ~(1 << i); soft(); });
    lab.append(c, el('span', null, m));
    marks.append(lab);
  });
  misc.append(sbxField('Markings', marks));
  body.append(misc);
  const pid = `0x${(f.personality >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
  body.append(el('div', 'const sbx-tabnote', `Personality ${pid}. The Gender buttons on the Main tab change its low byte; nature and shininess are held through it.`));
}

function renderSandboxDetail() {
  const d = $('#sbx-detail');
  if (!d) return;
  d.textContent = '';
  SBX_LIVE = {};
  if (SBX.message) d.append(el('div', `note sbx-msg ${SBX.message.kind}`, SBX.message.text));

  const bar = el('div', 'sbx-bar');
  const seg = el('div', 'seg');
  for (const [id, label] of [['mon', 'Pokémon'], ['bag', 'Items'], ['trainer', 'Trainer']]) {
    const b = el('button', SBX.pane === id ? 'on' : null, label);
    b.addEventListener('click', () => { SBX.pane = id; renderSandboxDetail(); });
    seg.append(b);
  }
  bar.append(seg);
  bar.append(el('div', 'grow'));
  if (SBX.pane === 'mon') {
    const sd = el('button', 'btn ghost', 'Showdown…');
    sd.disabled = !SBX.parsed || !!SBX.error;
    sd.addEventListener('click', sbxShowdownDialog);
    bar.append(sd);
  }
  d.append(bar);

  if (SBX.pane === 'bag') { renderSandboxBag(d); return; }
  if (SBX.pane === 'trainer') { renderSandboxTrainer(d); return; }

  const entry = SBX.sel && sbxEntryAt(SBX.sel);
  if (!SBX.sel) {
    const box = el('div', 'empty');
    box.innerHTML = SBX.error ? esc(SBX.error)
      : 'Click a slot. A Pokémon opens in the editor; an empty slot makes a new one.';
    d.append(box);
    return;
  }

  d.append(el('div', 'sbx-head'));
  renderSandboxHead(d);

  if (SBX.askSwitch) {
    const n = el('div', 'note sbx-msg warn sbx-ask');
    n.append(el('div', null, 'This edit has not been set. What should happen to it?'));
    const row = el('div', 'row');
    const go = SBX.askSwitch;
    const set = el('button', 'btn', 'Set it, then open');
    set.addEventListener('click', () => { if (sbxSetForm()) sbxSelect(go); });
    const drop = el('button', 'btn ghost', 'Discard it');
    drop.addEventListener('click', () => sbxSelect(go));
    const stay = el('button', 'btn ghost', 'Stay here');
    stay.addEventListener('click', () => { SBX.askSwitch = null; renderSandboxDetail(); });
    row.append(set, drop, stay);
    n.append(row);
    d.append(n);
  }

  if (entry && !SBX.form) {
    d.append(el('div', 'note', entry.mon.isEgg && entry.mon.checksumOk
      ? 'Eggs are not edited, but they can be moved, cloned and deleted.'
      : 'This Pokémon fails its own checksum (a Bad Egg). It can only be deleted: right-click its slot.'));
    return;
  }

  const f = SBX.form;
  const tabs = el('div', 'sbx-tabs');
  for (const [id, label] of SBX_TABS) {
    const b = el('button', SBX.tab === id ? 'on' : null, label);
    b.addEventListener('click', () => { SBX.tab = id; renderSandboxDetail(); });
    tabs.append(b);
  }
  d.append(tabs);
  const body = el('div', 'sbx-tabbody');
  const soft = () => sbxSoft();
  if (SBX.tab === 'main') sbxTabMain(body, f, soft);
  else if (SBX.tab === 'stats') sbxTabStats(body, f, soft);
  else if (SBX.tab === 'moves') sbxTabMoves(body, f, soft);
  else if (SBX.tab === 'met') sbxTabMet(body, f, soft);
  else sbxTabOt(body, f, soft);
  d.append(body);
  d.append(el('div', 'sbx-summary'));
  sbxSoft();
}

/** The change list, what looks off, and Set. */
function renderSandboxSummary() {
  const d = $('#sbx-detail');
  const box = d && $('.sbx-summary', d);
  if (!box || !SBX.form) return;
  const f = SBX.form;
  box.textContent = '';
  const { lines, invalid, warnings } = sbxDiff();
  if (!f.isNew && lines.length) box.append(el('h3', null, `Changes — ${lines.length}`));
  for (const l of lines) box.append(el('div', 'sbx-change', l));
  for (const l of invalid) {
    if (f.isNew && f.speciesId == null) continue;
    box.append(el('div', 'sbx-change bad', l));
  }
  if (warnings.length) {
    box.append(el('h3', null, 'Looks off'));
    for (const l of warnings) box.append(el('div', 'sbx-change warn', l));
  }
  const actions = el('div', 'row sbx-actions');
  const slot = targetLabel(SBX.sel);
  const set = el('button', 'btn', f.isNew ? `Add to ${slot}` : `Set in ${slot}`);
  set.disabled = invalid.length > 0 || (!f.isNew && !lines.length) || SBX.busy;
  set.addEventListener('click', sbxSetForm);
  const reset = el('button', 'btn ghost', 'Reset');
  reset.disabled = !lines.length && !invalid.length;
  reset.addEventListener('click', () => {
    SBX.form = JSON.parse(JSON.stringify(SBX.orig));
    SBX.askSwitch = null;
    renderSandboxDetail();
  });
  actions.append(set, reset);
  box.append(actions);
  if (f.isNew && f.speciesId != null) {
    box.append(el('div', 'const', 'A new Pokémon is not a catch: the run lists it as made in the Sandbox and it claims no area.'));
  }
  if (lines.some((l) => l.startsWith('Species'))) {
    box.append(el('div', 'note',
      'Changing species keeps the level (the experience is set to that level on the new '
      + 'species\' growth curve), the ability SLOT, the moves and any nickname. The run\'s record follows it.'));
  }
  if (lines.some((l) => l.startsWith('Nature'))) {
    box.append(el('div', 'note',
      'Written the way a mint is: the stats follow the new nature; the summary screen\'s '
      + 'memo still names the one it was caught with.'));
  }
}

/* ── rendering: the bag and the trainer ───────────────────────────── */

function sbxPocketRows(member) {
  const bag = SBX.parsed && SBX.parsed.bag;
  if (!bag) return [];
  const rows = member === 'pc' ? bag.pcItems : bag.slots.filter((s) => s.member === member);
  return rows.map((r) => ({ itemId: r.itemId, quantity: r.quantity }));
}

function renderSandboxBag(d) {
  const bag = SBX.parsed && SBX.parsed.bag;
  if (!bag || !bag.keyAgreed) {
    d.append(el('div', 'note', 'The bag could not be read reliably from this save, so it cannot be edited.'));
    return;
  }
  const B = D.savelayout.bag;
  if (!SBX.bagForm || SBX.bagForm.member !== SBX.member) {
    const rows = sbxPocketRows(SBX.member);
    SBX.bagForm = { member: SBX.member, rows, orig: JSON.stringify(rows) };
  }
  const form = SBX.bagForm;
  const pockets = [...B.pockets.map((p) => [p.member, String(p.pocket).replace(/^POCKET_/, '').replace(/_/g, ' ').toLowerCase()]), ['pc', 'pc']];
  const seg = el('div', 'seg sbx-pockets');
  for (const [m, label] of pockets) {
    const b = el('button', SBX.member === m ? 'on' : null, label);
    b.addEventListener('click', () => { SBX.member = m; renderSandboxDetail(); });
    seg.append(b);
  }
  d.append(seg);
  const info = SBX.member === 'pc' ? B.pcItems : B.pockets.find((p) => p.member === SBX.member);
  const pocket = SBX.member === 'pc' ? null : info.pocket;
  const dl = document.getElementById('sbx-dl-pocket');
  if (dl) {
    dl.textContent = '';
    const frag = document.createDocumentFragment();
    for (const it of (D.items || [])) {
      if (it.id <= 0 || (pocket && it.pocket !== pocket)) continue;
      const label = sbxLabel('item', it.id);
      if (!sbxResolve('item', label)) continue;
      const o = document.createElement('option'); o.value = label; frag.append(o);
    }
    dl.append(frag);
  }
  const list = el('div', 'sbx-bag');
  const summary = el('div', 'sbx-summary');
  const problems = () => {
    const bad = [];
    form.rows.forEach((r) => {
      if (r.itemId == null) bad.push('an item is not one the ROM has');
      else if (r.itemId && !(Number.isInteger(r.quantity) && r.quantity >= 1 && r.quantity <= SAVW_MAX_ITEM_QUANTITY)) bad.push(`quantities must be 1–${SAVW_MAX_ITEM_QUANTITY}`);
    });
    return [...new Set(bad)];
  };
  const drawSummary = () => {
    summary.textContent = '';
    const bad = problems();
    for (const l of bad) summary.append(el('div', 'sbx-change bad', l));
    const cleaned = form.rows.filter((r) => r.itemId !== 0);
    const changed = JSON.stringify(cleaned) !== form.orig;
    const actions = el('div', 'row sbx-actions');
    const set = el('button', 'btn', 'Set this pocket');
    set.disabled = !changed || bad.length > 0 || SBX.busy;
    set.addEventListener('click', () => {
      const label = `${SBX.member === 'pc' ? 'PC items' : `Bag, ${pockets.find(([m]) => m === SBX.member)[1]}`}: ${cleaned.length} item${cleaned.length === 1 ? '' : 's'}`;
      if (sbxQueue({ kind: 'bag', member: SBX.member, slots: cleaned }, label)) renderSandbox();
    });
    const reset = el('button', 'btn ghost', 'Reset');
    reset.addEventListener('click', () => { SBX.bagForm = null; renderSandboxDetail(); });
    actions.append(set, reset);
    summary.append(actions);
  };
  const draw = () => {
    list.textContent = '';
    form.rows.forEach((r, i) => {
      const row = el('div', 'sbx-bagrow');
      const pick = sbxPicker('item', r.itemId, (id) => { r.itemId = id; drawSummary(); }, 'sbx-dl-pocket');
      const qty = sbxNumber(r.quantity, 1, SAVW_MAX_ITEM_QUANTITY, (v) => { r.quantity = v; drawSummary(); });
      const x = el('button', 'btn ghost', '✕');
      x.title = 'Remove';
      x.addEventListener('click', () => { form.rows.splice(i, 1); draw(); drawSummary(); });
      row.append(pick, qty, x);
      list.append(row);
    });
  };
  draw();
  d.append(el('div', 'count sbx-tabnote', `${form.rows.length} of ${info.slots} slots used`));
  d.append(list);
  const add = el('button', 'btn ghost', '+ Add an item');
  add.disabled = form.rows.length >= info.slots;
  add.addEventListener('click', () => {
    form.rows.push({ itemId: 0, quantity: 1 });
    draw(); drawSummary();
    const last = list.lastElementChild && list.lastElementChild.querySelector('input');
    if (last) last.focus();
  });
  d.append(add);
  d.append(summary);
  drawSummary();
}

function renderSandboxTrainer(d) {
  const p = SBX.parsed;
  if (!p || p.error) { d.append(el('div', 'empty', 'No save to edit.')); return; }
  const t = p.trainer;
  if (!SBX.trainerForm) {
    SBX.trainerForm = {
      name: t.name, gender: t.gender === 'female' ? 1 : 0, money: t.money, coins: t.coins,
      boxes: p.boxes.map((b) => b.name),
    };
  }
  const f = SBX.trainerForm;
  const grid = el('div', 'sbx-grid');
  const L = D.savelayout;
  const name = el('input');
  name.type = 'text'; name.autocomplete = 'off'; name.spellcheck = false;
  name.maxLength = L.constants.PLAYER_NAME_LENGTH;
  name.value = f.name;
  const summary = el('div', 'sbx-summary');
  const draw = () => {
    summary.textContent = '';
    const ops = []; const bad = [];
    const op = { kind: 'trainer' }; const lines = [];
    if (f.name !== t.name) {
      if (!encodeName(f.name, L.charmap, L.terminator, L.constants.PLAYER_NAME_LENGTH)) bad.push(`the name must be 1–${L.constants.PLAYER_NAME_LENGTH} characters, in the game's alphabet`);
      else { op.name = f.name; lines.push(`Name: ${t.name} → ${f.name}`); }
    }
    if (f.gender !== (t.gender === 'female' ? 1 : 0)) { op.gender = f.gender; lines.push(`Gender: ${f.gender ? 'female' : 'male'}`); }
    if (f.money !== t.money) {
      if (!(Number.isInteger(f.money) && f.money >= 0 && f.money <= SAVW_MAX_MONEY)) bad.push(`money must be 0–${SAVW_MAX_MONEY}`);
      else { op.money = f.money; lines.push(`Money: ${t.money} → ${f.money}`); }
    }
    if (f.coins !== t.coins) {
      if (!(Number.isInteger(f.coins) && f.coins >= 0 && f.coins <= SAVW_MAX_COINS)) bad.push(`coins must be 0–${SAVW_MAX_COINS}`);
      else { op.coins = f.coins; lines.push(`Coins: ${t.coins} → ${f.coins}`); }
    }
    if (lines.length) ops.push([op, `Trainer: ${lines.join('; ')}`]);
    f.boxes.forEach((n, i) => {
      if (n === p.boxes[i].name) return;
      if (!encodeName(n, L.charmap, L.terminator, L.storage.boxNames.entryBytes - 1)) { bad.push(`box ${i + 1}: the name must be 1–${L.storage.boxNames.entryBytes - 1} characters`); return; }
      ops.push([{ kind: 'boxName', box: i + 1, name: n }, `Box ${i + 1} renamed "${n}"`]);
    });
    for (const [, l] of ops) summary.append(el('div', 'sbx-change', l));
    for (const l of bad) summary.append(el('div', 'sbx-change bad', l));
    const actions = el('div', 'row sbx-actions');
    const set = el('button', 'btn', 'Set');
    set.disabled = !ops.length || bad.length > 0 || SBX.busy;
    set.addEventListener('click', () => {
      for (const [o, l] of ops) if (!sbxQueue(o, l)) return;
      renderSandbox();
    });
    const reset = el('button', 'btn ghost', 'Reset');
    reset.addEventListener('click', () => { SBX.trainerForm = null; renderSandboxDetail(); });
    actions.append(set, reset);
    summary.append(actions);
  };
  name.addEventListener('input', () => { f.name = name.value; draw(); });
  grid.append(sbxField('Name', name));
  grid.append(sbxField('Gender', sbxSelectOf([[0, 'Male'], [1, 'Female']], f.gender, (v) => { f.gender = v; draw(); })));
  grid.append(sbxField('Money', sbxNumber(f.money, 0, SAVW_MAX_MONEY, (v) => { f.money = v; draw(); })));
  grid.append(sbxField('Coins', sbxNumber(f.coins, 0, SAVW_MAX_COINS, (v) => { f.coins = v; draw(); })));
  d.append(grid);
  d.append(el('div', 'const sbx-tabnote',
    `Trainer ID ${t.trainerId}, Secret ID ${t.secretId} · played ${t.playTime.hours}:${String(t.playTime.minutes).padStart(2, '0')}. `
    + 'The IDs are not editable here: the tracker knows a playthrough by them, and the League and Champion teams are drawn from them.'));
  d.append(el('h3', null, 'Box names'));
  const names = el('div', 'sbx-boxnames');
  f.boxes.forEach((n, i) => {
    const inp = el('input');
    inp.type = 'text'; inp.autocomplete = 'off'; inp.spellcheck = false;
    inp.maxLength = L.storage.boxNames.entryBytes - 1;
    inp.value = n;
    inp.addEventListener('input', () => { f.boxes[i] = inp.value; draw(); });
    names.append(sbxField(`Box ${i + 1}`, inp));
  });
  d.append(names);
  d.append(summary);
  draw();
}

function renderSandbox() {
  if (!$('#tab-sandbox')) return;
  renderSandboxAside();
  renderSandboxBox();
  renderSandboxDetail();
}

/** Called with every re-render of the app, which follows every save read. */
function sandboxFollowSave() {
  const tab = $('#tab-sandbox');
  if (!tab || !tab.classList.contains('on') || SBX.busy) return;
  const st = (typeof SYNC !== 'undefined' && SYNC.status) || null;
  if (!st || st.mtimeMs == null || st.mtimeMs === SBX.mtimeMs) return;
  // The save moved on underneath the form. With nothing typed the grid simply
  // follows it; with an edit in progress the form is kept, and pending changes
  // are re-applied to the new file.
  sbxLoad({ keepForm: sbxFormDirty() }).catch(() => {});
}

function sbxOnKey(ev) {
  const tab = $('#tab-sandbox');
  if (!tab || !tab.classList.contains('on') || SBX.busy || document.getElementById('dialog')) return;
  if (ev.target.closest && ev.target.closest('input, textarea, select')) return;
  const t = SBX.sel ? sbxTarget(SBX.sel) : null;
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod && ev.key.toLowerCase() === 'z') { ev.preventDefault(); sbxUndo(); return; }
  if (!t) return;
  if (mod && ev.key.toLowerCase() === 'c') { ev.preventDefault(); sbxDoCopy(t); } else if (mod && ev.key.toLowerCase() === 'v') {
    ev.preventDefault(); sbxDoPaste(t);
  } else if (ev.key === 'Delete') { ev.preventDefault(); sbxDoDelete(t); }
}

function initSandbox() {
  if (!$('#tab-sandbox')) return;
  const fill = (id, labels) => {
    const dl = document.getElementById(id);
    if (!dl) return;
    dl.textContent = '';
    const frag = document.createDocumentFragment();
    for (const l of labels) { const o = document.createElement('option'); o.value = l; frag.append(o); }
    dl.append(frag);
  };
  const N = sbxNames();
  fill('sbx-dl-species', N.species.labels);
  fill('sbx-dl-item', ['(none)', ...N.item.labels]);
  fill('sbx-dl-move', ['(none)', ...N.move.labels]);

  const btn = $('#tabs button[data-tab="sandbox"]');
  if (btn) btn.addEventListener('click', () => { sbxLoad({ keepForm: sbxFormDirty() }).catch(() => {}); });
  const reload = $('#sbx-reload');
  if (reload) reload.addEventListener('click', () => { SBX.message = null; sbxLoad({ keepForm: sbxFormDirty() }).catch(() => {}); });
  const q = $('#sbx-q');
  if (q) q.addEventListener('input', renderSandboxBox);
  document.addEventListener('pointermove', sbxPointerMove);
  document.addEventListener('pointerup', sbxPointerUp);
  document.addEventListener('pointercancel', sbxDragEnd);
  document.addEventListener('keydown', sbxOnKey);
  document.addEventListener('pointerdown', (ev) => {
    if (!(ev.target.closest && ev.target.closest('#sbx-menu'))) sbxCloseMenu();
  });
  renderSandbox();
}
window.initSandbox = initSandbox;
window.renderSandbox = renderSandbox;
