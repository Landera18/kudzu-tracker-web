/* Kudzu AI switch-in predictor.
 *
 * Which Pokémon the trainer sends out next, as the ROM decides it. Every Kudzu trainer carries
 * AI_FLAG_SMART_TRAINER (AI_FLAG_SMART_MON_CHOICES), so in singles the choice is GetBestMonNull
 * (src/battle_ai_switch.c): Pokémon Null's switch-in table, ported here line for line.
 *
 *   Every healthy bench Pokémon gets one score, and the highest comes in:
 *     +5  outspeeds you and OHKOs (a priority move counts as outspeeding; so does yours: if your priority
 *         move OHKOs it, it does not outspeed you unless its own move has more priority)
 *     +4  OHKOs you moving second, even if you would OHKO it first
 *     +3  outspeeds you and KOs in no more hits than you need to KO it
 *     +2  moves second and KOs in fewer hits than you need
 *     +1  outspeeds you
 *      0  otherwise
 *     -1  moves second and you OHKO it
 *     Imposter Ditto +3, Wynaut / Wobbuffet +2, Palafin (Zero) +4, as in Null.
 *     A Support Pokémon that isn't at -1 gets +2 10% of the time. The prediction shows the usual 90% result and
 *     says so in the reason; Support = IsSupportMoveset (src/battle_ai_util.c), see isSupport below.
 *   "If it switches out" (mid-battle) it takes your hit on the way in: -2 if that OHKOs it, -1 if it moves
 *   second and that 2HKOs it, and it only switches to a score of 0 or more.
 *   After a KO with nothing above 0 it sends the one that does the most damage without being OHKO'd.
 *   Ties go to the Pokémon FURTHEST DOWN the party (Kudzu's boss teams are built for that: the ace sits in
 *   slot 2). The party strip lists the bench in that order, so the first one listed wins a tie.
 *
 *   Your hits on it: your best move's median roll, after entry hazards, with Leftovers / Black Sludge /
 *   status / weather ticking and Focus Sash / Sturdy / a healing berry counted. Its hits on you: its own
 *   median roll too, so the pick is always one name. Explosion-type moves, Final Gambit, OHKO moves and a
 *   move that still has to charge don't count as its attacks here, as they don't count as KOs when it picks
 *   a move.
 *
 * A Mega Stone holder is weighed as its BASE form, because that is what the ROM does (see benchFrom): the
 * Mega copy the data export adds for the calculator is never a candidate.
 *
 * Not modelled: Wish / Healing Wish / Lunar Dance arriving with the switch-in (healInfo), Truant, doubles
 * (the ROM uses its older routine there), AI_FLAG_ACE_POKEMON, which no Kudzu trainer sets, and a Pokémon
 * that has ALREADY Mega Evolved this battle and then switched out - its party slot holds the Mega species
 * until the battle ends, so the ROM would weigh it as the Mega, and this still weighs the base form.
 */
(function (root) {
    "use strict";
    var STORAGE_KEY = "kudzuAiSwitch";
    var HITS_TO_KO_NEVER = 100; // battle_ai_main.h: a move that can't add up to a KO by repeating it (Super Fang, ...)
    var H = null;
    var state = { mode: "ko", open: true, last: null };

    function isKudzu() { return typeof TITLE !== "undefined" && TITLE === "Kudzu" && typeof backup_data !== "undefined" && backup_data && backup_data.ai; }
    function load() {
        try { var s = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"); if (s.mode) state.mode = s.mode; if (s.open === false) state.open = false; } catch (e) { /* ignore */ }
    }
    function save() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ mode: state.mode, open: state.open })); } catch (e) { /* ignore */ } }

    // GetSwitchinHazardsDamage
    function hazardDamage(b, field) {
        var hold = H.hold(b), max = b.maxHp, dmg = 0, s = b.side;
        if (b.ability === "Magic Guard") return 0;
        var boots = hold === "HEAVY_DUTY_BOOTS";
        function stealth(type) {
            var mult = 1;
            b.types.forEach(function (dt) { mult *= H.chartMult(type, dt, field); });
            return Math.max(1, Math.floor(max * mult / 8));
        }
        if (s.isSR && !boots) dmg += stealth("Rock");
        if (s.steelsurge && !boots) dmg += stealth("Steel");
        if (s.spikes && !boots && H.isGrounded(b, field)) dmg += Math.max(1, Math.floor(max / ((5 - s.spikes) * 2)));
        if (s.tspikes && !boots && H.isGrounded(b, field) && !b.status && !H.hasType(b, "Poison") && !H.hasType(b, "Steel")
            && ["Immunity", "Poison Heal", "Comatose"].indexOf(b.ability) === -1) {
            dmg += Math.max(1, Math.floor(max / (s.tspikes === 1 ? 8 : 16)));
        }
        return dmg;
    }
    // GetSwitchinWeatherImpact (positive = damage, negative = healing)
    function weatherImpact(b, field) {
        if (!H.weatherActive(field)) return 0;
        var hold = H.hold(b), max = b.maxHp, a = b.ability, v = 0;
        if (hold !== "SAFETY_GOGGLES" && a !== "Magic Guard" && a !== "Overcoat") {
            // Hail chips everything but Ice types, sandstorm everything but Rock/Ground/Steel. (Until 2026-09-19 the
            // ROM had both type tests the wrong way round and this mirrored it; the two were fixed together.)
            if (H.weatherIs(field, ["Hail"]) && !H.hasType(b, "Ice") && a !== "Snow Cloak" && a !== "Ice Body") v = Math.max(1, Math.floor(max / 16));
            else if (H.weatherIs(field, H.SAND) && !(H.hasType(b, "Rock") || H.hasType(b, "Ground") || H.hasType(b, "Steel"))
                && ["Sand Veil", "Sand Rush", "Sand Force"].indexOf(a) === -1) v = Math.max(1, Math.floor(max / 16));
        }
        if (H.weatherIs(field, H.SUN) && hold !== "UTILITY_UMBRELLA" && (a === "Solar Power" || a === "Dry Skin")) v = Math.max(1, Math.floor(max / 8));
        if (H.weatherIs(field, H.RAIN) && hold !== "UTILITY_UMBRELLA") {
            if (a === "Dry Skin") v = -Math.max(1, Math.floor(max / 8));
            else if (a === "Rain Dish") v = -Math.max(1, Math.floor(max / 16));
        }
        if (H.weatherIs(field, H.ICY) && a === "Ice Body") v = -Math.max(1, Math.floor(max / 16));
        return v;
    }
    function recurringHealing(b) {
        var hold = H.hold(b), max = b.maxHp, heal = 0;
        if (b.ability !== "Klutz") {
            if (hold === "BLACK_SLUDGE" && H.hasType(b, "Poison")) heal = Math.max(1, Math.floor(max / 16));
            else if (hold === "LEFTOVERS") heal = Math.max(1, Math.floor(max / 16));
        }
        if (b.ability === "Poison Heal" && (b.status === "psn" || b.status === "tox")) heal += Math.max(1, Math.floor(max / 8));
        return heal;
    }
    function recurringDamage(b) {
        var hold = H.hold(b), max = b.maxHp;
        if (b.ability === "Magic Guard" || b.ability === "Klutz") return 0;
        if (hold === "BLACK_SLUDGE" && !H.hasType(b, "Poison")) return Math.max(1, Math.floor(max / 8));
        if (hold === "LIFE_ORB" && b.ability !== "Sheer Force") return Math.max(1, Math.floor(max / 10));
        if (hold === "STICKY_BARB") return Math.max(1, Math.floor(max / 8));
        return 0;
    }
    function statusDamage(b, toxicTurn) {
        var max = b.maxHp;
        if (!b.status || b.ability === "Magic Guard") return 0;
        if (b.status === "brn") return Math.max(1, Math.floor(max / 16) >> (b.ability === "Heatproof" ? 1 : 0));
        if (b.status === "psn" && b.ability !== "Poison Heal") return Math.max(1, Math.floor(max / 8));
        if (b.status === "tox" && b.ability !== "Poison Heal") return Math.max(1, Math.floor(max / 16)) * Math.min(15, toxicTurn);
        return 0;
    }
    // GetSwitchinHitsToKO. 0 means the player cannot hurt it at all.
    function switchinHitsToKO(damageTaken, b, pl, field) {
        var max = b.maxHp, hazards = hazardDamage(b, field);
        if (hazards >= b.hp) return 1;
        var startHp = b.hp - hazards, hp = startHp;
        var weather = weatherImpact(b, field), recDmg = recurringDamage(b), recHeal = recurringHealing(b);
        var toxicTurn = (b.toxicCounter || 0) + 1, sDmg = statusDamage(b, toxicTurn);
        if (damageTaken + sDmg + recDmg <= recHeal || damageTaken + sDmg + recDmg === 0) return 0;
        var hold = H.hold(b), param = H.holdParam(b), usedBerry = false, hits = 0;
        var moldBreaker = H.isMoldBreaker(pl);
        var unnerved = pl.ability === "Unnerve" || pl.ability === "As One";
        while (hp > 0 && hits < 100) {
            hp -= damageTaken;
            if (damageTaken >= max && startHp === max && hits < 1 && (hold === "FOCUS_SASH" || (!moldBreaker && b.ability === "Sturdy"))) hp = 1;
            if (hp > 0) hp -= weather;
            if (hp > 0 && b.ability !== "Klutz" && !usedBerry && !(unnerved && b.holdIsBerry)) {
                var heal = 0;
                if (hold === "RESTORE_HP" && hp < max / 2) heal = param;
                else if (hold === "RESTORE_PCT_HP" && hp < max / 2) heal = Math.max(1, Math.floor(max / (param || 4)));
                else if (/^CONFUSE_/.test(hold) && hp < max / 4) heal = Math.max(1, Math.floor(max / (param || 3)));
                if (heal > 0) { hp = Math.min(max, hp + heal); usedBerry = true; }
            }
            if (hp > 0) hp = hp + recHeal - recDmg - sDmg;
            if (b.status === "tox") { toxicTurn++; sDmg = statusDamage(b, toxicTurn); }
            hits++;
        }
        if (!moldBreaker && b.ability === "Disguise" && /^Mimikyu/.test(b.name || "") && !/Busted/.test(b.name || "")) hits++;
        return hits;
    }
    // A move that still has to charge this turn (IsTwoTurnNotSemiInvulnerableMove)
    function mustCharge(cand, m, field) {
        var e = H.eff(m);
        if (e !== "SOLAR_BEAM" && e !== "TWO_TURNS_ATTACK") return false;
        if (H.hold(cand) === "POWER_HERB") return false;
        var cw = m.d && m.d.chargeWeather;
        if (cw === "SUN" && (H.weatherIs(field, H.SUN) || cand.ability === "Mega Sol")) return false;
        if (cw === "RAIN" && H.weatherIs(field, H.RAIN)) return false;
        return true;
    }
    // Its hits to KO the player with one move on the median roll (GetSwitchinHitsToKOPlayer). 0 = no damage.
    function hitsToKOPlayer(dmg, plHp, m, endure) {
        if (!dmg) return 0;
        var hits = Math.ceil(plHp / dmg);
        if (hits > 1 && !H.canMoveRepeatToKO(m)) return HITS_TO_KO_NEVER; // Super Fang and friends never add up to a KO
        if (hits === 1 && endure) hits = 2;                               // Focus Sash / Sturdy on the player
        return hits;
    }

    // ------------------------------------------------------------------
    // One candidate: the numbers Null's table reads.
    function analyse(ctx, species) {
        var cand = ctx.ai, pl = ctx.pl, field = ctx.field;
        // GetMaxDamagePlayerCouldDealToSwitchin / ...Priority... (AI_DEFENDING: the median roll)
        var best = null, bestDmg = 0, bestPri = null, bestPriDmg = 0;
        pl.moves.forEach(function (m) {
            if (!m.present || H.isStatus(m) || H.eff(m) === "FOCUS_PUNCH") return;
            var d = m.sim.med || 0;
            // Super Fang and friends can't add up to a KO (CanMoveRepeatToKO); switchinHitsToKO repeats this damage
            if (!H.canMoveRepeatToKO(m) && d < cand.hp) d = 0;
            if (d > bestDmg) { bestDmg = d; best = m; }
            if (H.movePriority(pl, m, field) > 0 && d > bestPriDmg) { bestPriDmg = d; bestPri = m; }
        });
        var hitsAI = switchinHitsToKO(bestDmg, cand, pl, field);
        var hitsAIPri = switchinHitsToKO(bestPriDmg, cand, pl, field);
        // Your priority move that OHKOs it goes first, unless its own move has more priority
        function movesFirst(m) {
            if (H.whoStrikesFirst(cand, pl, m, best, true, field) !== 1) return false;
            return !(hitsAIPri === 1 && H.whoStrikesFirst(cand, pl, m, bestPri, true, field) !== 1);
        }
        // Its attacks: fewest hits wins, and on equal hits one that moves first
        var bestHits = 0, bestFirst = false, ohko = false, ohkoFast = false, bestDamage = 0;
        cand.moves.forEach(function (m) {
            if (!m.present || H.isStatus(m)) return;
            if (H.isExplosion(m) || H.eff(m) === "FINAL_GAMBIT" || H.eff(m) === "OHKO" || mustCharge(cand, m, field)) return;
            var dmg = (m.effv === 0 || m.blocked) ? 0 : (m.sim.med || 0);
            var hits = hitsToKOPlayer(dmg, pl.hp, m, H.canEndureHit(cand, pl, m));
            if (dmg > bestDamage) bestDamage = dmg;
            if (hits === 0 || hits >= HITS_TO_KO_NEVER) return;
            var first = movesFirst(m);
            if (hits === 1) { ohko = true; if (first) ohkoFast = true; }
            if (!bestHits || hits < bestHits || (hits === bestHits && first && !bestFirst)) { bestHits = hits; bestFirst = first; }
        });
        var faster = bestHits ? bestFirst : movesFirst(null);
        var special = null;
        if (species === "Ditto" && cand.ability === "Imposter") special = { score: 3, why: "Imposter Ditto" };
        else if (species === "Wynaut" || species === "Wobbuffet") special = { score: 2, why: species };
        else if (species === "Palafin" && cand.ability === "Zero to Hero") special = { score: 4, why: "Palafin (Zero)" };
        return { ctx: ctx, hitsAI: hitsAI, bestPlayerMove: best ? best.name : null, bestHits: bestHits, faster: faster,
                 ohko: ohko, ohkoFast: ohkoFast, bestDamage: bestDamage, special: special, support: isSupport(cand) };
    }

    // IsSupportMoveset (src/battle_ai_util.c): at most one attack, none above 75 power, and a move that does a
    // support job. Utility attacks and guaranteed Speed-drop attacks don't count as attacks.
    var SUPPORT_UTILITY = ["Fake Out", "Feint", "Upper Hand", "Endeavor", "Super Fang", "Dragon Tail", "Circle Throw",
        "Knock Off", "Foul Play", "Future Sight", "Bug Bite", "Pollen Puff"];
    var SUPPORT_ROLE = ["SPIKES", "TOXIC_SPIKES", "STEALTH_ROCK", "STICKY_WEB", "REFLECT", "LIGHT_SCREEN", "AURORA_VEIL",
        "SAFEGUARD", "MIST", "TAILWIND", "TRICK_ROOM", "WISH", "HEAL_BELL", "RESTORE_HP", "SOFTBOILED", "ROOST", "MORNING_SUN",
        "SYNTHESIS", "MOONLIGHT", "REST", "LIFE_DEW", "SHORE_UP", "STRENGTH_SAP", "PAIN_SPLIT", "NON_VOLATILE_STATUS", "YAWN",
        "LEECH_SEED", "TAUNT", "ENCORE", "HAZE", "ROAR", "MEMENTO", "HEALING_WISH", "PARTING_SHOT", "BATON_PASS", "SHED_TAIL",
        "WEATHER", "WEATHER_AND_SWITCH", "GRASSY_TERRAIN", "ELECTRIC_TERRAIN", "MISTY_TERRAIN", "PSYCHIC_TERRAIN", "CONFUSE",
        "SWAGGER", "FLATTER", "PERISH_SONG", "MEAN_LOOK", "DESTINY_BOND", "TRICK", "HEAL_PULSE", "DEFOG", "FOLLOW_ME",
        "HELPING_HAND", "SUBSTITUTE"];
    function isSupport(mon) {
        if (mon.ability === "Imposter") return false;
        var attacks = 0, hasRole = false, tooStrong = false;
        mon.moves.forEach(function (m) {
            if (!m.present) return;
            var pow = H.power(m);
            if (!pow) { if (SUPPORT_ROLE.indexOf(H.eff(m)) !== -1) hasRole = true; return; }
            if (SUPPORT_UTILITY.indexOf(m.name) !== -1) return;
            var speedControl = H.fx(m).some(function (f) {
                return (f[0] === "SPD_MINUS_1" || f[0] === "SPD_MINUS_2") && !f[2] && (f[1] === 0 || f[1] >= 100);
            });
            if (speedControl) return;
            if ((m.name === "Surf" || m.name === "Dive") && mon.ability === "Gulp Missile") return;
            if (pow > 75) tooStrong = true;
            attacks++;
        });
        return !tooStrong && attacks <= 1 && hasRole;
    }

    // Null's table (GetNullSwitchinScore). free = after a KO; otherwise it takes the player's hit on the way in.
    function scoreOf(a, free) {
        var s, why;
        if (a.ohko) {
            if (a.ohkoFast) { s = 5; why = "outspeeds and OHKOs"; }
            else { s = 4; why = "OHKOs, moving second"; }
        }
        else if (a.bestHits && a.faster && (a.hitsAI === 0 || a.bestHits <= a.hitsAI)) { s = 3; why = "outspeeds, KOs first"; }
        else if (a.bestHits && !a.faster && (a.hitsAI === 0 || a.bestHits < a.hitsAI)) { s = 2; why = "KOs first, moving second"; }
        else if (a.faster) { s = 1; why = "outspeeds"; }
        else if (a.hitsAI === 1) { s = -1; why = "moves second, OHKO'd"; }
        else { s = 0; why = "no edge"; }
        if (a.special) { s = a.special.score; why = a.special.why; }
        if (a.support && s !== -1) why += "; Support: +2 one time in ten";
        if (!free) {
            if (a.hitsAI === 1) { s -= 2; why += "; OHKO'd coming in"; }
            else if (!a.faster && a.hitsAI === 2) { s -= 1; why += "; 2HKO'd coming in"; }
        }
        return { score: s, why: why };
    }

    // Which one comes in. cands are in party order, so the last of equals is the one furthest down the party.
    // free: after a KO. optional: a mid-battle switch it may skip (it only switches to a score of 0 or more).
    function pick(cands, scores, free, optional) {
        var best = -Infinity, i, pool = [], reason = "score";
        for (i = 0; i < scores.length; i++) if (scores[i].score > best) best = scores[i].score;
        if (!scores.length || (optional && best < 0)) return { index: -1, reason: "none" };
        for (i = 0; i < scores.length; i++) if (scores[i].score === best) pool.push(i);
        if (free && best <= 0) {
            // Nothing above 0 after a KO: the one that does the most damage without being OHKO'd
            var safe = [], maxDmg = -1;
            for (i = 0; i < cands.length; i++) if (cands[i].hitsAI !== 1) safe.push(i);
            if (!safe.length) for (i = 0; i < cands.length; i++) safe.push(i);
            safe.forEach(function (j) { if (cands[j].bestDamage > maxDmg) maxDmg = cands[j].bestDamage; });
            pool = safe.filter(function (j) { return cands[j].bestDamage === maxDmg; });
            reason = "damage";
        }
        return { index: pool[pool.length - 1], reason: reason };
    }

    // ------------------------------------------------------------------
    // The bench: the trainer's REAL party, minus whoever is out and whoever has fainted.
    //
    // A party has six slots. The data export files a Mega Stone (or Primal orb) holder a second time, under
    // its Mega species at sub_index 6, so the calculator can show the transformed stats - the seventh icon
    // in the party strip. That copy is not a seventh Pokémon, and it is not what the AI weighs either:
    // InitializeSwitchinCandidate (src/battle_ai_switch.c) is PokemonToBattleMon(&party[i]) and nothing
    // more - no form-change lookup anywhere in the file - so a stone-holder on the bench is judged as the
    // base form it still is. Left in, the copy competed against its own base form and usually won: a Mega's
    // stats OHKO where the base's do not, and "Starmie-Mega 100%" was a Pokémon the AI cannot send out.
    var PARTY_SIZE = 6;
    function isFormCopy(data) { return !!data && Number(data.sub_index) >= PARTY_SIZE; }
    // "Species (set)[n]" -> "Species (set)", as getTrainerPreviewDataId does in the calculator.
    function dataIdOf(setId) { return typeof setId === "string" ? setId.split("[")[0] : ""; }
    // The copy is the base set duplicated with only its ability and sub_index changed (extract/kudzucalc.py),
    // so everything else says which real slot it was made from. A party can hold two stone-holders.
    function sameMon(a, b) {
        function j(v) { return JSON.stringify(v == null ? null : v); }
        return Number(a.tr_id) === Number(b.tr_id) && Number(a.level) === Number(b.level)
            && (a.item || "") === (b.item || "") && (a.nature || "") === (b.nature || "")
            && (a.nickname || "") === (b.nickname || "")
            && j(a.moves) === j(b.moves) && j(a.ivs) === j(b.ivs) && j(a.evs) === j(b.evs);
    }

    // entries: CURRENT_TRAINER_POKS. lookup: set id -> set data. Returns { bench, formCopies }.
    function benchFrom(entries, currentSetId, lookup, faintedIds) {
        var currentId = dataIdOf(currentSetId);
        var current = lookup(currentId);
        var trId = current ? Number(current.tr_id) : 0;
        var rows = [];
        (entries || []).forEach(function (entry) {
            var setId = Array.isArray(entry) ? entry[0] : entry;
            if (typeof setId !== "string") return;
            var dataId = dataIdOf(setId);
            var data = lookup(dataId);
            if (!data || (trId && Number(data.tr_id) !== trId)) return;
            rows.push({ setId: dataId, rawId: setId, data: data, subIndex: Number(data.sub_index) || 0, species: dataId.split(" (")[0] });
        });
        var real = rows.filter(function (r) { return !isFormCopy(r.data); });
        function baseOf(copy) {
            for (var i = 0; i < real.length; i++) if (sameMon(real[i].data, copy)) return real[i];
            return null;
        }
        // The Pokémon that is out, and the ones that are down, under EITHER of their two entries: loading the
        // Mega as the opponent does not put its base form on the bench, and a fainted Mega is a fainted slot.
        var gone = {};
        gone[currentId] = 1;
        if (isFormCopy(current)) { var b = baseOf(current); if (b) gone[b.setId] = 1; }
        rows.forEach(function (r) {
            if (faintedIds.indexOf(r.setId) === -1 && faintedIds.indexOf(r.rawId) === -1) return;
            gone[r.setId] = 1;
            if (isFormCopy(r.data)) { var base = baseOf(r.data); if (base) gone[base.setId] = 1; }
        });
        var bench = real.filter(function (r) { return !gone[r.setId]; })
            .map(function (r) { return { setId: r.setId, subIndex: r.subIndex, species: r.species }; })
            .sort(function (x, y) { return x.subIndex - y.subIndex; });
        // For the note under the list: which copies were left out, and what they are weighed as instead.
        var formCopies = [];
        rows.forEach(function (r) {
            if (!isFormCopy(r.data)) return;
            var base = baseOf(r.data);
            if (base && !gone[base.setId]) formCopies.push({ species: r.species, base: base.species });
        });
        return { bench: bench, formCopies: formCopies };
    }

    function benchSets() {
        if (typeof CURRENT_TRAINER_POKS === "undefined" || !Array.isArray(CURRENT_TRAINER_POKS)) return { bench: [], formCopies: [] };
        var current = $("#p2 input.set-selector").val() || $(".opposing.set-selector").first().val() || "";
        var lookup = function (id) { return typeof getSetDataBySetId === "function" ? getSetDataBySetId(id) : null; };
        return benchFrom(CURRENT_TRAINER_POKS, current, lookup, typeof fainted !== "undefined" && Array.isArray(fainted) ? fainted : []);
    }

    function predict(mode) {
        if (!H) H = root.KudzuAIEngineCore;
        if (!H || !root.KudzuAIUI || !root.KudzuAIUI.buildModel) return null;
        var free = mode !== "mid";
        var roster = benchSets();
        var bench = roster.bench;
        if (!bench.length) return { mode: mode, candidates: [], reason: "no healthy Pokémon on the bench" };
        if ($("#doubles-format").is(":checked")) return { mode: mode, candidates: [], reason: "doubles use the ROM's simpler routine, which is not modelled" };

        var p1 = createPokemon($("#p1"));
        if (!p1 || !p1.name) return null;
        // The player's Intimidate went off on the Pokémon that is leaving, not on the one coming in.
        if (p1.ability === "Intimidate") p1.abilityOn = false;
        var p1field = createField(), p2field = p1field.clone().swap();
        var base = root.KudzuAIUI.options();
        var o = {};
        Object.keys(base).forEach(function (k) { o[k] = base[k]; });
        o.firstTurn = true; o.aiMagnetRise = false; o.aiFocusEnergy = false; o.protectStreak = 0;

        var cands = [];
        bench.forEach(function (b) {
            var mon;
            try { mon = createPokemon(b.setId); } catch (e) { return; }
            if (!mon || !mon.name) return;
            // A switch-in ability has not happened yet when the AI compares its bench.
            if (mon.ability === "Intimidate") mon.abilityOn = false;
            var results;
            try { results = calculateAllMoves(settings.damageGen, p1.clone(), p1field, mon, p2field, false); }
            catch (e) { console.error("[Kudzu AI switch]", b.setId, e); return; }
            var ctx = root.KudzuAIUI.buildModel(results, o);
            if (!ctx) return;
            var a = analyse(ctx, b.species);
            a.bench = b;
            cands.push(a);
        });
        if (!cands.length) return { mode: mode, candidates: [], reason: "could not calculate the bench" };

        // "If it switches out" is a switch it may skip: it only switches to a score of 0 or more
        var scores = cands.map(function (a) { return scoreOf(a, free); });
        var p = pick(cands, scores, free, !free);
        var out = cands.map(function (a, i) {
            var chosen = i === p.index;
            var why = scores[i].why;
            if (chosen && p.reason === "damage") why = "most damage without being OHKO'd (nothing scores above 0)";
            return {
                setId: a.bench.setId, species: a.bench.species, slot: a.bench.subIndex + 1,
                score: scores[i].score, chance: chosen ? 1 : 0, why: [{ label: why }],
                hitsToKOIt: a.hitsAI, playerBestMove: a.bestPlayerMove
            };
        });
        return { mode: mode, candidates: out, stays: p.index < 0 ? 1 : 0, player: p1.name, playerHp: cands[0].ctx.pl.hp, formCopies: roster.formCopies };
    }

    // ------------------------------------------------------------------
    function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
    function score(s) { return (s > 0 ? "+" : "") + s; }

    function ensureDom() {
        if ($("#kz-switch-panel").length) return;
        var panel = $('<div id="kz-switch-panel" class="kz-switch-panel" role="group" aria-label="AI switch-in prediction">'
            + '<div class="kz-switch-head"><button type="button" class="kz-switch-toggle" aria-expanded="true">Next in</button>'
            // Buttons, not radios in <label>s: this panel sits inside .poke-info, where the calculator's own
            // stylesheet forces every <label> to a fixed 6em width - the two options drew on top of each other.
            + '<span class="kz-switch-modes" role="group" aria-label="When">'
            + '<button type="button" class="kz-switch-mode" data-mode="ko" title="Its Pokémon faints and the AI picks a replacement (a free switch)">after a KO</button>'
            + '<button type="button" class="kz-switch-mode" data-mode="mid" title="It switches out of the Pokémon that is in now, taking a hit on the way in">if it switches out</button>'
            + '</span><span class="kz-switch-note"></span></div><div class="kz-switch-body"></div></div>');
        var anchor = $("#p2 .trainer-preview-mobile-actions").first();
        (anchor.length ? anchor : $(".trainer-pok-list.opposing").first()).after(panel);
        panel.on("click", ".kz-switch-mode", function () { state.mode = $(this).attr("data-mode"); save(); refresh(); });
        panel.on("click", ".kz-switch-toggle", function () { state.open = !state.open; save(); refresh(); });
        panel.on("click", ".kz-switch-row", function () {
            // Load that Pokémon as the opponent, exactly as clicking its sprite does.
            var id = $(this).attr("data-id");
            $(".trainer-pok-list.opposing .trainer-pok").filter(function () { return $(this).attr("data-id") === id; }).first().trigger("click");
        });
    }

    function render(r) {
        var panel = $("#kz-switch-panel");
        panel.find(".kz-switch-mode").each(function () {
            var on = $(this).attr("data-mode") === state.mode;
            $(this).toggleClass("on", on).attr("aria-pressed", on ? "true" : "false");
        });
        panel.toggleClass("collapsed", !state.open);
        panel.find(".kz-switch-toggle").attr("aria-expanded", state.open ? "true" : "false");
        $(".trainer-pok-list.opposing .kz-switch-badge").remove();
        $(".trainer-pok-list.opposing .trainer-pok-container").removeClass("kz-switch-likely");
        var body = panel.find(".kz-switch-body"), note = panel.find(".kz-switch-note");
        var headline = $("#kz-ai-next");
        if (!headline.length && $("#kz-ai-panel .kz-ai-head").length) {
            headline = $('<div id="kz-ai-next" class="kz-ai-next" title="Which Pokémon the AI sends out next - details under the opposing party"></div>');
            $("#kz-ai-panel .kz-ai-head").after(headline);
            headline.on("click", function () {
                var p = document.getElementById("kz-switch-panel");
                if (p && p.scrollIntoView) p.scrollIntoView({ block: "center", behavior: "smooth" });
            });
        }
        if (!r) { body.empty(); note.text(""); headline.empty(); return; }
        if (!r.candidates.length) { body.html('<div class="kz-switch-empty">' + esc(r.reason || "nothing to predict") + "</div>"); note.text(""); headline.empty(); return; }
        // The pick first, then by score; equal scores in tie order (furthest down the party first), as the strip lists them
        var sorted = r.candidates.slice().sort(function (a, b) { return b.chance - a.chance || b.score - a.score || b.slot - a.slot; });
        var top = sorted[0].chance > 0 ? sorted[0] : null;
        headline.html('<span class="kz-ai-next-label">' + (r.mode === "mid" ? "Switches to" : "Next in") + "</span> "
            + (top ? '<span class="kz-ai-next-mon top">' + esc(top.species) + " " + score(top.score) + '</span> <span class="kz-ai-next-why">' + esc(top.why[0].label) + "</span>"
                : '<span class="kz-ai-next-mon">stays in</span>'));
        note.text("vs " + r.player + " at " + r.playerHp + " HP · median damage");
        // Each bench Pokémon's score on the party strip, so the answer is where the eye already is.
        r.candidates.forEach(function (c) {
            var img = $(".trainer-pok-list.opposing .trainer-pok").filter(function () { return $(this).attr("data-id") === c.setId; }).first();
            if (!img.length) return;
            var box = img.closest(".trainer-pok-container");
            box.append('<span class="kz-switch-badge' + (c === top ? " top" : "") + '">' + score(c.score) + "</span>");
            if (c === top) box.addClass("kz-switch-likely");
        });
        if (!state.open) { body.empty(); return; }
        var html = "";
        sorted.forEach(function (c) {
            html += '<div class="kz-switch-row' + (c === top ? " top" : " zero") + '" data-id="' + esc(c.setId) + '" title="Click to load it as the opponent">'
                + '<span class="kz-switch-pct">' + score(c.score) + "</span>"
                + '<span class="kz-switch-name">' + esc(c.species) + (c === top ? " <small>comes in</small>" : "") + "</span>"
                + '<span class="kz-switch-why">' + esc(c.why[0].label) + "</span>"
                + '<span class="kz-switch-meta">' + (c.hitsToKOIt === 0 ? "you cannot hurt it" : "you KO it in " + c.hitsToKOIt + (c.playerBestMove ? " (" + esc(c.playerBestMove) + ")" : ""))
                + "</span></div>";
        });
        if (r.stays > 0) html += '<div class="kz-switch-row top"><span class="kz-switch-pct"></span><span class="kz-switch-name">stays in</span><span class="kz-switch-why">nobody on the bench scores 0 or more</span><span class="kz-switch-meta"></span></div>';
        // The party strip shows a seventh icon that this list does not; say why, once.
        (r.formCopies || []).forEach(function (f) {
            html += '<div class="kz-switch-foot">' + esc(f.species) + " is not a candidate: on the bench the AI weighs "
                + esc(f.base) + " as it is, before it transforms.</div>";
        });
        body.html(html);
    }

    var queued = null;
    function refresh() {
        if (!isKudzu() || !root.KudzuAIUI) { $("#kz-switch-panel").hide(); $(".kz-switch-badge").remove(); $("#kz-ai-next").empty(); return; }
        var o = root.KudzuAIUI.options();
        if (!o.enabled) { $("#kz-switch-panel").hide(); $(".kz-switch-badge").remove(); $("#kz-ai-next").empty(); return; }
        ensureDom();
        $("#kz-switch-panel").show();
        var r = null;
        try { r = predict(state.mode); }
        catch (e) { console.error("[Kudzu AI switch]", e); r = { candidates: [], reason: "prediction error: " + (e && e.message ? e.message : e) }; }
        state.last = r;
        render(r);
    }
    // The party strip is redrawn after a calculation (refresh_next_in is queued), which would wipe the
    // badges; run after it has settled.
    function queueRefresh() {
        if (queued) clearTimeout(queued);
        queued = setTimeout(function () { queued = null; refresh(); }, 60);
    }

    load();
    root.KudzuAISwitch = {
        refresh: refresh, queueRefresh: queueRefresh, predict: predict, last: function () { return state.last; },
        // exposed for the test harness
        _scoreOf: scoreOf, _pick: pick, _isSupport: function (mon) { if (!H) H = root.KudzuAIEngineCore; return isSupport(mon); }, _hitsToKOPlayer: function (dmg, plHp, m, endure) { if (!H) H = root.KudzuAIEngineCore; return hitsToKOPlayer(dmg, plHp, m, endure); },
        _switchinHitsToKO: switchinHitsToKO, _bench: benchFrom,
        _weatherImpact: function (b, field) { if (!H) H = root.KudzuAIEngineCore; return weatherImpact(b, field); }
    };
})(typeof window !== "undefined" ? window : this);
