'use strict';
// Kits offered on the selection screen. inv: [slot, itemId, count]. armor: tier per piece [head, chest, legs, boots] (0 = none).
// Edit freely - the client just applies what the server sends.
const A = (tier) => [tier, tier, tier, tier];
const armorSlots = (a) => a.map((t, s) => (t ? [36 + s, 20 + (t - 1) * 4 + s, 1] : null)).filter(Boolean);
function kit(id, name, desc, icon, armor, inv, extra = {}) {
  return { id, name, desc, icon, armor, totems: extra.totems | 0, inv: armorSlots(armor).concat(inv), summary: extra.summary || '' };
}
const KIT_LIST = [
  kit('classic', 'Classic', 'Mace, spear, wind charges, leather armour', 17, A(1),
    [[0, 17, 1], [1, 18, 64], [2, 52, 1], [3, 19, 16], [4, 50, 8], [5, 3, 64], [6, 59, 16]], { summary: 'Mace - Spear - Wind charges' }),
  kit('mace', 'Mace Smasher', 'Diamond armour, mace + wind charges. Fall on them.', 17, A(4),
    [[0, 17, 1], [1, 18, 64], [2, 19, 16], [3, 57, 1], [4, 50, 8], [5, 3, 64], [45, 51, 1], [6, 59, 16]], { totems: 1, summary: 'Mace - 64 wind - totem' }),
  kit('windmace', 'Wind Mace', 'Every smash launches you back up (Wind Burst).', 58, [3, 2, 3, 3].map((t) => t),
    [[0, 58, 1], [1, 18, 64], [2, 19, 16], [3, 57, 1], [4, 50, 8], [5, 3, 64], [45, 51, 1], [6, 59, 16]], { totems: 1, summary: 'Wind Mace - 64 wind - totem' }),
  kit('spear', 'Lancer', 'Lunge spear and sword, gold armour.', 52, A(3),
    [[0, 52, 1], [1, 57, 1], [2, 18, 32], [3, 19, 16], [4, 50, 8], [5, 3, 64], [6, 59, 16]], { summary: 'Lunge spear - Sword' }),
  kit('elytra', 'Sky Diver', 'Elytra + 128 fireworks, mace to smash from the sky.', 53, [4, 0, 4, 4],
    [[37, 53, 1], [0, 17, 1], [1, 54, 64], [2, 54, 64], [3, 57, 1], [4, 18, 32], [5, 19, 8], [6, 50, 8], [7, 3, 64], [8, 59, 16]],
    { summary: 'Elytra - 128 fireworks - Mace' }),
  kit('archer', 'Archer', 'Bow with 128 arrows, sword and pearls.', 55, A(2),
    [[0, 55, 1], [1, 57, 1], [2, 56, 64], [3, 56, 64], [4, 19, 16], [5, 18, 16], [6, 50, 8], [7, 3, 64], [8, 59, 16]], { summary: 'Bow - 128 arrows - Sword' }),
  kit('duelist', 'Duelist', 'Sword, golden apples, totem. Skill only.', 57, A(4),
    [[0, 57, 1], [1, 50, 16], [2, 19, 8], [3, 3, 64], [45, 51, 1], [4, 59, 16]], { totems: 1, summary: 'Sword - apples - totem' }),
  kit('builder', 'Builder', 'Lots of blocks, sword and pearls.', 3, A(1),
    [[0, 57, 1], [1, 3, 64], [2, 7, 64], [3, 9, 64], [4, 10, 64], [5, 6, 64], [6, 19, 16], [7, 50, 8], [8, 18, 16], [9, 59, 32]], { summary: 'Blocks - Sword - Pearls' }),
  kit('everything', 'Everything', 'All weapons and tools in one kit.', 58, A(4),
    [[0, 17, 1], [1, 58, 1], [2, 52, 1], [3, 57, 1], [4, 55, 1], [5, 18, 64], [6, 19, 64], [7, 50, 8], [8, 3, 64], [9, 54, 64], [10, 54, 64], [11, 56, 64], [12, 53, 1], [13, 51, 1], [14, 51, 1], [45, 51, 1], [15, 59, 16]], { totems: 3, summary: 'Everything' }),
];
// the elytra kit carries a diamond chestplate in the bag: id = 20 + 3*4 + 1 = 33
KIT_LIST.find((k) => k.id === 'elytra').inv = KIT_LIST.find((k) => k.id === 'elytra').inv.filter((e) => e[0] !== 9).concat([[9, 33, 1]]);
const KITS = {}; for (const k of KIT_LIST) KITS[k.id] = k;
module.exports = { KITS, KIT_LIST, DEFAULT_KIT: 'classic' };
