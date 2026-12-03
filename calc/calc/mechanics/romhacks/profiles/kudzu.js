"use strict";
exports.__esModule = true;

var helpers_1 = require("../helpers");

// Ogerpon's mask forms (mask-holding AND Tera) all share the exact in-game ability name
// "Embody Aspect" in this hack (unlike the calc's own upstream Ogerpon data, which disambiguates
// via names like "Embody Aspect (Wellspring)"), so which stat gets boosted has to be determined
// from the species name instead of the ability string. Covers both the original Tera-locked
// abilities and the mask-holding "hidden slot" hybrids (which also carry Water Absorb/Mold
// Breaker/Sturdy/Defiant in their primary ability slot - only the stat-boost half of those
// hybrids is modeled here, not the absorb/ignore/survive half).
// The party file can also spell the constant out ("Embody Aspect Cornerstone Held"), so any
// ability starting with "Embody Aspect" counts. The mask-holding forms (not the -Tera ones)
// carry the *_HELD hybrids: the stat boost PLUS the mask form's own ability (Teal Defiant,
// Wellspring Water Absorb, Hearthflame Mold Breaker, Cornerstone Sturdy; battle_util.c
// 2443 / 3692 / 5037 / 8367). After the boost the calc carries on with that ability, so
// Mold Breaker, Water Absorb and Sturdy all work.
function applyOgerponEmbodyAspect(source) {
    if (!source || !source.ability || source.ability.indexOf("Embody Aspect") !== 0 ||
        !source.name || source.name.indexOf("Ogerpon") !== 0)
        return;
    var hybrid;
    if (source.name.indexOf("Wellspring") !== -1) {
        source.boosts.spd = Math.min(6, source.boosts.spd + 1);
        hybrid = "Water Absorb";
    }
    else if (source.name.indexOf("Hearthflame") !== -1) {
        source.boosts.atk = Math.min(6, source.boosts.atk + 1);
        hybrid = "Mold Breaker";
    }
    else if (source.name.indexOf("Cornerstone") !== -1) {
        source.boosts.def = Math.min(6, source.boosts.def + 1);
        hybrid = "Sturdy";
    }
    else {
        source.boosts.spe = Math.min(6, source.boosts.spe + 1);
        hybrid = "Defiant";
    }
    if (source.name.indexOf("-Tera") === -1)
        source.ability = hybrid;
}

// Illuminate in Kudzu lowers each foe's Sp. Atk by 1 on switch-in, through the Intimidate
// script (battle_util.c 3530, battle_scripts_1.s BattleScript_IlluminateActivates): Inner
// Focus / Own Tempo / Oblivious / Scrappy prevent it, Guard Dog gets +1 Attack instead (the
// shared Intimidate-in-reverse path), Clear Body / White Smoke / Full Metal Body / Clear
// Amulet block it, Mirror Armor bounces it back, and Contrary / Simple / Defiant /
// Competitive react as to any stat drop. Uses the same "ability on" toggle as Intimidate.
function clampBoost(v) { return Math.max(-6, Math.min(6, v)); }
function applyIlluminate(source, target) {
    if (!source || !target || !source.hasAbility('Illuminate') || !source.abilityOn)
        return;
    if (target.hasAbility('Inner Focus', 'Own Tempo', 'Oblivious', 'Scrappy'))
        return;
    if (target.hasAbility('Guard Dog')) {
        target.boosts.atk = clampBoost(target.boosts.atk + 1);
        return;
    }
    if (target.hasAbility('Clear Body', 'White Smoke', 'Full Metal Body') || target.hasItem('Clear Amulet'))
        return;
    if (target.hasAbility('Mirror Armor')) {
        if (!source.hasAbility('Clear Body', 'White Smoke', 'Full Metal Body') && !source.hasItem('Clear Amulet'))
            source.boosts.spa = clampBoost(source.boosts.spa - 1);
        return;
    }
    if (target.hasAbility('Contrary')) {
        target.boosts.spa = clampBoost(target.boosts.spa + 1);
        return;
    }
    target.boosts.spa = clampBoost(target.boosts.spa - (target.hasAbility('Simple') ? 2 : 1));
    if (target.hasAbility('Defiant'))
        target.boosts.atk = clampBoost(target.boosts.atk + 2);
    if (target.hasAbility('Competitive'))
        target.boosts.spa = clampBoost(target.boosts.spa + 2);
}

// Moves whose Sheer Force eligibility in Kudzu differs from the calc's data: an added
// effect qualifies when (chance > 0) != sheerForceOverride (battle_util.c
// MoveIsAffectedBySheerForce). Kudzu's Secret Power has no added effect, the Torque moves
// only lower the user's own stats, Jet Punch has none; Electro Shot is overridden on.
var KUDZU_SHEER_FORCE = {
    'Secret Power': false, 'Blazing Torque': false, 'Wicked Torque': false, 'Noxious Torque': false,
    'Magical Torque': false, 'Combat Torque': false, 'Jet Punch': false,
    'Electro Shot': true, 'Order Up': true
};

function isSoulDewLati(pokemon) {
    return pokemon && pokemon.hasItem('Soul Dew') && pokemon.named('Latias', 'Latios');
}

// Hidden Power, Secret Power and Tera Blast all use EFFECT_HIDDEN_POWER in Kudzu
// (pkmn-np src/data/moves_info.h): the type comes from the IVs with the vanilla 16-type
// formula (battle_main.c GetDynamicMoveType), and -ate abilities / Normalize never change
// it (TrySetAteType returns early for this effect). Secret Power stays Physical, Hidden
// Power Special, and Tera Blast attacks from the higher of Attack and Sp. Atk after stat
// stages, ties going Special (SetDynamicMoveCategory -> GetCategoryBasedOnStats).
var HIDDEN_POWER_TYPES = ['Fighting', 'Flying', 'Poison', 'Ground', 'Rock', 'Bug', 'Ghost', 'Steel',
    'Fire', 'Water', 'Grass', 'Electric', 'Psychic', 'Ice', 'Dragon', 'Dark'];

function isIvTypedMove(move) {
    if (!move || !move.name)
        return false;
    return move.name.indexOf('Hidden Power') === 0 || move.name === 'Secret Power' || move.name === 'Tera Blast';
}

function ivHiddenPowerType(pokemon) {
    var ivs = (pokemon && pokemon.ivs) || {};
    var order = ['hp', 'atk', 'def', 'spe', 'spa', 'spd'];
    var bits = 0;
    for (var i = 0; i < order.length; i++) {
        var iv = ivs[order[i]];
        if (iv === undefined || iv === null || isNaN(iv))
            iv = 31;
        bits |= (iv & 1) << i;
    }
    return HIDDEN_POWER_TYPES[Math.floor(((HIDDEN_POWER_TYPES.length - 1) * bits) / 63)];
}

var kudzuProfile = (0, helpers_1.makeProfile)({
    id: "kudzu",
    // The page runs Kudzu on the gen 8 engine (initialize.js: SPECIES/SPECIES_BY_ID stop
    // at index 8), so a gen-9-only profile never matched and none of these hooks ran.
    gens: [8, 9],
    titleMatchers: [
        { equals: "Kudzu" },
        { includes: "Kudzu" }
    ],
    // Toxic Boost is 2x Attack while poisoned (Pokemon Champions buff), applied with the
    // Attack-stat modifiers in pkmn-np battle_util.c; gen789.js skips its 1.5x power boost.
    toxicBoostAttackMod: true,
    // B_SOUL_DEW_BOOST = GEN_3: base Latias / Latios (not Megas) get 1.5x power on Special
    // moves and 1.5x Sp. Def (battle_util.c 6949 / 7498); gen789.js skips its Gen 7 rule.
    soulDewGen3: true,
    // Transistor is 1.3x (GetConfig(B_TRANSISTOR_BOOST) >= GEN_9) although the page runs gen 8.
    transistorGen9: true,
    // Water Shuriken is 20 BP for every user in moves_info.h.
    waterShurikenFromData: true,
    // B_GALE_WINGS = GEN_6: no full-HP requirement.
    galeWingsAnyHp: true,
    // KUDZU_SHEER_FORCE decides Jet Punch / Order Up instead of gen789.js's name check.
    sheerForceFromData: true,
    // gen789.js keeps -ate abilities, Normalize and Tera off these moves.
    isIvTypedMove: isIvTypedMove,
    hooks: {
        beforeStats: [
            function (ctx) {
                applyOgerponEmbodyAspect(ctx.attacker);
                applyOgerponEmbodyAspect(ctx.defender);
                // Set the IV type before gen789.js reads move.type, so nothing downstream
                // (-ate checks, Weather Ball style switches) sees the data table's Normal.
                if (isIvTypedMove(ctx.move))
                    ctx.move.type = ivHiddenPowerType(ctx.attacker);
                applyIlluminate(ctx.attacker, ctx.defender);
                applyIlluminate(ctx.defender, ctx.attacker);
                if (ctx.move && Object.prototype.hasOwnProperty.call(KUDZU_SHEER_FORCE, ctx.move.name))
                    ctx.move.secondaries = KUDZU_SHEER_FORCE[ctx.move.name];
            }
        ],
        basePowerMods: [
            function (ctx, bpMods) {
                if (isSoulDewLati(ctx.attacker) && ctx.move.category === 'Special') {
                    bpMods.push(6144);
                    ctx.desc.attackerItem = ctx.attacker.item;
                }
                return bpMods;
            }
        ],
        defenseMods: [
            function (ctx, dfMods) {
                if (isSoulDewLati(ctx.defender) && !ctx.state.hitsPhysical) {
                    dfMods.push(6144);
                    ctx.desc.defenderItem = ctx.defender.item;
                }
                return dfMods;
            }
        ],
        afterMoveType: [
            function (ctx) {
                var move = ctx.move, attacker = ctx.attacker;
                if (!isIvTypedMove(move))
                    return;
                // Re-assert over the engine's Tera Blast -> Tera type and Hidden Power
                // switch-in quirks: in Kudzu the IVs always decide.
                move.type = ivHiddenPowerType(attacker);
                if (move.name === 'Secret Power')
                    move.category = 'Physical';
                else if (move.name === 'Tera Blast')
                    move.category = attacker.stats.atk > attacker.stats.spa ? 'Physical' : 'Special';
                else
                    move.category = 'Special';
            }
        ],
        criticalHit: [
            function (ctx, isCritical) {
                // Leaf Guard, Magma Armor and Water Veil block critical hits like Battle Armor
                // (IsCritBlockingAbility in pkmn-np battle_util.c). Mold Breaker has
                // already blanked the defender's ability by this point.
                if (isCritical && ctx.defender && ctx.defender.hasAbility('Leaf Guard', 'Magma Armor', 'Water Veil'))
                    return false;
                return isCritical;
            }
        ],
        attackMods: [
            function (ctx, atMods) {
                var attacker = ctx.attacker, move = ctx.move;
                if (attacker.hasAbility('Toxic Boost') && attacker.hasStatus('psn', 'tox') &&
                    move.category === 'Physical') {
                    atMods.push(8192);
                    ctx.desc.attackerAbility = attacker.ability;
                }
                return atMods;
            }
        ],
        finalMods: [
            function (ctx, finalMods) {
                // Piercing Drill: contact moves that bypass protection this way only deal 1/4 damage.
                if (ctx.state.piercingDrillBypass) {
                    finalMods.push(1024);
                    ctx.desc.attackerAbility = ctx.attacker.ability;
                }
                return finalMods;
            }
        ]
    }
});
exports.kudzuProfile = kudzuProfile;
