/* Checks for the switch-in predictor's port of GetBestMonNull (Pokémon Null's switch-in table).
 *
 *   node js/calc_ui/kudzu_ai/kudzu_ai_switch.test.js
 *
 * Only the decision logic is exercised - the parts that are a line-for-line port of
 * src/battle_ai_switch.c and that a refactor could quietly bend. The damage numbers
 * come from the calculator at run time and are not this module's to get right.
 */
"use strict";
var fs = require("fs"), path = require("path"), vm = require("vm");

var sandbox = { console: console, localStorage: { getItem: function () { return null; }, setItem: function () {} } };
sandbox.window = sandbox;
vm.createContext(sandbox);
// the engine core first: the weather checks below run against its real helpers, not a stub
vm.runInContext(fs.readFileSync(path.join(__dirname, "kudzu_ai_engine.js"), "utf8"), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "kudzu_ai_switch.js"), "utf8"), sandbox);
var S = sandbox.KudzuAISwitch;

var failures = 0;
function check(name, got, want) {
    var ok = JSON.stringify(got) === JSON.stringify(want);
    console.log((ok ? "  PASS  " : "  FAIL  ") + name + (ok ? "" : "  got " + JSON.stringify(got) + ", want " + JSON.stringify(want)));
    if (!ok) failures++;
}

console.log("Null's switch-in table (scoreOf):");
// a = what analyse() reads: hitsAI = your hits to KO it (0: you can't hurt it), bestHits = its fewest hits on you
// (0: it can't KO you), faster = it moves first with that attack, ohko / ohkoFast = it OHKOs you (moving first)
function an(o) { return Object.assign({ hitsAI: 3, bestHits: 0, faster: false, ohko: false, ohkoFast: false, bestDamage: 0, special: null }, o); }
function sc(o, free) { return S._scoreOf(an(o), free !== false).score; }
check("+5 outspeeds and OHKOs", sc({ ohko: true, ohkoFast: true, bestHits: 1, faster: true }), 5);
check("+4 OHKOs moving second", sc({ ohko: true, bestHits: 1, hitsAI: 2 }), 4);
check("+4 OHKOs moving second, even if you OHKO it first (as in Null)", sc({ ohko: true, bestHits: 1, hitsAI: 1 }), 4);
check("a Support's reason mentions the +2 chance, its score doesn't move", [sc({ support: true, faster: true }), /one time in ten/.test(S._scoreOf(an({ support: true, faster: true }), true).why)], [1, true]);
check("no Support note at -1", /one time in ten/.test(S._scoreOf(an({ support: true, hitsAI: 1 }), true).why), false);
check("+3 outspeeds and KOs in no more hits than you need", [sc({ faster: true, bestHits: 2, hitsAI: 2 }), sc({ faster: true, bestHits: 2, hitsAI: 3 })], [3, 3]);
check("+1 outspeeds but needs more hits than you", sc({ faster: true, bestHits: 3, hitsAI: 2 }), 1);
check("+2 moves second and KOs in fewer hits", sc({ bestHits: 2, hitsAI: 3 }), 2);
check("0 moves second and needs as many hits as you", sc({ bestHits: 2, hitsAI: 2 }), 0);
check("-1 moves second and you OHKO it", sc({ bestHits: 3, hitsAI: 1 }), -1);
check("you can't hurt it: it wins any race it can start", [sc({ faster: true, bestHits: 5, hitsAI: 0 }), sc({ bestHits: 5, hitsAI: 0 })], [3, 2]);
check("it can't KO you at all: only its speed counts", [sc({ faster: true, hitsAI: 0 }), sc({ hitsAI: 4 })], [1, 0]);
check("Imposter Ditto +3, Wynaut / Wobbuffet +2, Palafin (Zero) +4",
    [sc({ special: { score: 3, why: "" }, hitsAI: 1 }), sc({ special: { score: 2, why: "" } }), sc({ special: { score: 4, why: "" } })], [3, 2, 4]);
check("mid-battle: -2 when your hit on the way in OHKOs it", sc({ ohko: true, ohkoFast: true, bestHits: 1, faster: true, hitsAI: 1 }, false), 3);
check("mid-battle: -1 when it moves second and your hit 2HKOs it", sc({ bestHits: 1, ohko: true, hitsAI: 2 }, false), 3);
check("after a KO there is no switch-in hit", sc({ bestHits: 2, hitsAI: 2, faster: true }), 3);

console.log("Support check (IsSupportMoveset):");
function mv(name, pow, e, fx) { return { present: true, name: name, d: { pow: pow, e: e || "HIT", fx: fx || [] } }; }
function sup(moves, ability) { return S._isSupport({ ability: ability || "Overgrow", moves: moves }); }
var growl = mv("Growl", 0, "ATTACK_DOWN"), toxic = mv("Toxic", 0, "NON_VOLATILE_STATUS"), rocks = mv("Stealth Rock", 0, "STEALTH_ROCK");
check("one weak attack and Growl is not a Support (an early-game mon)", sup([mv("Scratch", 40), growl]), false);
check("one weak attack and a real support move is", sup([mv("Scratch", 40), toxic]), true);
check("no attacks and a hazard is", sup([rocks]), true);
check("two attacks are not, even with a support move", sup([mv("Scratch", 40), mv("Ember", 40), toxic]), false);
check("an attack above 75 power disqualifies", sup([mv("Flamethrower", 90), toxic]), false);
check("utility attacks don't count as attacks", sup([mv("Knock Off", 65), mv("Scratch", 40), toxic]), true);
check("a guaranteed Speed drop doesn't count as an attack", sup([mv("Rock Tomb", 60, "HIT", [["SPD_MINUS_1", 100, false]]), mv("Scratch", 40), toxic]), true);
check("a 10% Speed drop does", sup([mv("Bubble Beam", 65, "HIT", [["SPD_MINUS_1", 10, false]]), mv("Scratch", 40), toxic]), false);
check("Imposter is never a Support", sup([toxic], "Imposter"), false);

console.log("who comes in (pick):");
// candidates are in party order; scores come from scoreOf
function pk(scores, cands, free, optional) {
    cands = cands || scores.map(function () { return an({}); });
    return S._pick(cands, scores.map(function (s) { return { score: s, why: "" }; }), free !== false, !!optional).index;
}
check("the highest score comes in", pk([1, 5, 3]), 1);
check("a tie goes to the one furthest down the party", pk([5, 3, 5, 2]), 2);
check("after a KO with nothing above 0: the most damage without being OHKO'd",
    pk([0, -1, 0], [an({ bestDamage: 40, hitsAI: 2 }), an({ bestDamage: 90, hitsAI: 1 }), an({ bestDamage: 60, hitsAI: 3 })]), 2);
check("after a KO with everyone OHKO'd: the most damage of all",
    pk([-1, -1], [an({ bestDamage: 70, hitsAI: 1 }), an({ bestDamage: 30, hitsAI: 1 })]), 0);
check("equal damage in the fallback: the one furthest down", pk([0, 0], [an({ bestDamage: 50 }), an({ bestDamage: 50 })]), 1);
check("a mid-battle switch it may skip: nobody at 0 or more, it stays in", pk([-1, -2], null, false, true), -1);
check("a mid-battle switch at 0 goes ahead, furthest down first", pk([0, -1, 0], null, false, true), 2);
check("a forced mid-battle switch takes the best even below 0", pk([-2, -1], null, false, false), 1);

console.log("its hits on you (hitsToKOPlayer):");
var tackle = { d: { e: "HIT" } }, fang = { d: { e: "FIXED_PERCENT_DAMAGE" } };
check("no damage, no hits", S._hitsToKOPlayer(0, 100, tackle, false), 0);
check("hits round up", [S._hitsToKOPlayer(50, 100, tackle, false), S._hitsToKOPlayer(49, 100, tackle, false)], [2, 3]);
check("Focus Sash / Sturdy turn a one-hit KO into two", S._hitsToKOPlayer(120, 100, tackle, true), 2);
check("Super Fang and friends never add up to a KO", [S._hitsToKOPlayer(50, 100, fang, false), S._hitsToKOPlayer(100, 100, fang, false)], [100, 1]);

console.log("GetSwitchinWeatherImpact:");
// 160 max HP, so a sixteenth is 10 and an eighth is 20; positive is damage, negative is healing
function mon(types, o) { return Object.assign({ types: types, maxHp: 160, ability: "", hold: "NONE", itemEnabled: true }, o); }
var hail = { weather: "Hail" }, sand = { weather: "Sand" };
check("hail chips a non-Ice type", S._weatherImpact(mon(["Water"]), hail), 10);
check("hail spares an Ice type", S._weatherImpact(mon(["Ice", "Water"]), hail), 0);
check("sandstorm chips a type that is not Rock, Ground or Steel", S._weatherImpact(mon(["Fire", "Flying"]), sand), 10);
check("sandstorm spares Rock, Ground and Steel",
    [S._weatherImpact(mon(["Rock"]), sand), S._weatherImpact(mon(["Water", "Ground"]), sand), S._weatherImpact(mon(["Steel", "Psychic"]), sand)], [0, 0, 0]);
check("an immune ability spares it", [S._weatherImpact(mon(["Water"], { ability: "Snow Cloak" }), hail),
    S._weatherImpact(mon(["Water"], { ability: "Sand Rush" }), sand), S._weatherImpact(mon(["Water"], { ability: "Magic Guard" }), sand)], [0, 0, 0]);
check("Safety Goggles spare it, unless the item is disabled",
    [S._weatherImpact(mon(["Water"], { hold: "SAFETY_GOGGLES" }), sand), S._weatherImpact(mon(["Water"], { hold: "SAFETY_GOGGLES", itemEnabled: false }), sand)], [0, 10]);
check("Ice Body heals in hail instead", S._weatherImpact(mon(["Water"], { ability: "Ice Body" }), hail), -10);
check("a sixteenth of tiny HP still costs 1", S._weatherImpact(mon(["Water"], { maxHp: 9 }), sand), 1);
check("no weather, or weather suppressed: nothing", [S._weatherImpact(mon(["Water"]), {}), S._weatherImpact(mon(["Water"]), { weather: "Sand", weatherEffect: false })], [0, 0]);

console.log("the bench (a Mega copy is not a party member):");
// The export files a stone-holder twice: as itself in its real slot, and under its Mega species at
// sub_index 6 with only the ability changed. InitializeSwitchinCandidate reads the party slot as it
// is, so only the first of those is something the AI can weigh - or send out.
function set(tr, sub, item, moves, o) {
    return Object.assign({ tr_id: tr, sub_index: sub, level: 50, item: item || "", nature: "Hardy",
        ivs: { hp: 31 }, evs: {}, moves: moves || ["Tackle"], ability: "Pressure" }, o);
}
var LABEL = " (Lvl 50 Leader Test )";
var starmie = set(7, 1, "Starmieite", ["Surf", "Psychic"], { ability: "Natural Cure" });
var zard = set(7, 3, "Charizardite X", ["Flare Blitz"], { ability: "Blaze" });
var sets = {};
sets["Empoleon" + LABEL] = set(7, 0, "Leftovers");
sets["Starmie" + LABEL] = starmie;
sets["Nidoqueen" + LABEL] = set(7, 2, "Black Sludge");
sets["Charizard" + LABEL] = zard;
sets["Togekiss" + LABEL] = set(7, 4);
sets["Quaquaval" + LABEL] = set(7, 5);
sets["Starmie-Mega" + LABEL] = Object.assign({}, starmie, { sub_index: 6, ability: "Huge Power" });
sets["Charizard-Mega-X" + LABEL] = Object.assign({}, zard, { sub_index: 6, ability: "Tough Claws" });
sets["Pidgey (Lvl 3 Youngster Other )"] = set(9, 0);
function lookup(id) { return sets[id] || null; }
// CURRENT_TRAINER_POKS spells an entry "Species (set)[n]"
var party = Object.keys(sets).map(function (id) { return id + "[" + sets[id].sub_index + "]"; });
function names(r) { return r.bench.map(function (b) { return b.species + ":" + (b.subIndex + 1); }); }

var r = S._bench(party, "Empoleon" + LABEL + "[0]", lookup, []);
check("no Mega copy is a candidate, and the base forms are",
    names(r), ["Starmie:2", "Nidoqueen:3", "Charizard:4", "Togekiss:5", "Quaquaval:6"]);
check("each copy that was left out is named with the form it is weighed as",
    r.formCopies, [{ species: "Starmie-Mega", base: "Starmie" }, { species: "Charizard-Mega-X", base: "Charizard" }]);
check("another trainer's Pokémon are not on this bench",
    names(r).filter(function (n) { return /Pidgey/.test(n); }), []);
r = S._bench(party, "Starmie-Mega" + LABEL + "[6]", lookup, []);
check("with the Mega loaded as the opponent, its base form is not on the bench either",
    names(r), ["Empoleon:1", "Nidoqueen:3", "Charizard:4", "Togekiss:5", "Quaquaval:6"]);
check("and only the OTHER stone-holder's copy is reported", r.formCopies, [{ species: "Charizard-Mega-X", base: "Charizard" }]);
r = S._bench(party, "Charizard-Mega-X" + LABEL + "[6]", lookup, []);
check("two stone-holders: each copy finds its own base form",
    names(r), ["Empoleon:1", "Starmie:2", "Nidoqueen:3", "Togekiss:5", "Quaquaval:6"]);
r = S._bench(party, "Empoleon" + LABEL + "[0]", lookup, ["Starmie-Mega" + LABEL]);
check("a Mega marked fainted takes its slot off the bench",
    names(r), ["Nidoqueen:3", "Charizard:4", "Togekiss:5", "Quaquaval:6"]);
r = S._bench(party, "Empoleon" + LABEL + "[0]", lookup, ["Starmie" + LABEL + "[1]", "Togekiss" + LABEL]);
check("fainted is honoured under either spelling of the id",
    names(r), ["Nidoqueen:3", "Charizard:4", "Quaquaval:6"]);
check("a trainer with no stone-holders is unchanged",
    names(S._bench(["Pidgey (Lvl 3 Youngster Other )[0]"], "", lookup, [])), ["Pidgey:1"]);

console.log(failures ? "\n" + failures + " failure(s)" : "\nall passed");
process.exit(failures ? 1 : 0);
