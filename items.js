export default {
  DT: 0.02, SPEED: 7, JUMP: 9.5, GRAVITY: 32, TERMINAL: 78, REACH_HIT: 3.4, REACH_BLOCK: 5.6,
  CY: [0, 0.9, 1.75],
  MACE: { ID: 17, BASE: 5, MIN_FALL: 1.5, COOLDOWN: 1000, REACH: 4.0, KB_H: 11, KB_UP: 8.5 },
  SPEAR: { ID: 52, BASE: 5, REACH: 4.6, CD: 900, LUNGE: 3, HIT_EXTRA: 3.5, KB: 10 },
  SWORD: { ID: 57, DMG: 4, CD: 625 },
  WMACE: { ID: 58, V: 22.5, UP: 12.5, BONUS: 1.5 },
  BOW: { ID: 55, ARROW: 56, VMAX: 48, VMIN: 18, GRAV: 16 },
  WIND: { ID: 18, SPEED: 28, LIFE: 3.5, CD: 450, R: 3.0, KB: 16, DIRECT: 1 },
  PEARL: { ID: 19, SPEED: 38, GRAV: 18, LIFE: 8 },
  PIECE_PTS: [[1, 3, 2, 1], [2, 6, 5, 2], [2, 5, 3, 1], [3, 8, 6, 3]],
  maceBonus: (f) => (f <= 3 ? 0.34 * f : 1.02 + 2.9 * (f - 3)),
  wcd(h) { return h === 57 ? 625 : h === 52 ? 900 : h === 58 ? 450 : h === 17 ? 1000 : 450; },
};
