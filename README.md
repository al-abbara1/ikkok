# PvP Ice Arena – Online Server (WebSocket / WSS, 50 Hz)

## Run
    npm install
    npm start                 # PORT=8080 by default

Replit / Render / Railway / Fly: deploy this folder, they give you `https://…` and terminate TLS, so the
client connects with **wss** automatically (netlink turns https:// into wss://). Own TLS: set `SSL_KEY` and `SSL_CERT`.
Env: `PORT`, `MAPS=default,statue`, `MAX_PLAYERS=0` (0 = unlimited), `QUIET=1`.
`GET /` returns a JSON status (online players, tick time).

In the .sb3, the URL is in sprite **UI** → `netlink_connect URL=…` (change it to your server).
Use `PvP_Ice_Arena_v44_online.sb3` (client patched for kit menu, map sync, batch frames, unlimited players).

## Flow
1. Connect → server sends `kits` (kit list + maps + online count). Client shows the kit/map screen. Nothing spawns yet.
2. Client sends `{t:'join',name,kit,map}` → server: `map`, `kit` (inventory + armour), `hello` (block changes since map start), `pl`, `st`.
3. Simulation 50 Hz (0.02 s). Events (hit, blk, web, loot…) leave the same tick; the snapshot `s` goes to each player every 0.04 s, half of the players on even ticks and half on odd ticks (constant load, no bursts). Client input is sent only on change + 200 ms heartbeat; the server keeps the last state and releases keys after 2.5 s of silence.
   `ps` = the 5 nearest alive players (the client renders 5 remote models), so player count is unlimited.
4. Death → client `respawn` (optional `kit`) → new spawn + kit re-sent. Chat: `!kit <id>`, `!kits`, `!top`, `!players`.

## Client → server
in {k bitmask(1 W,2 A,4 S,8 D,16 jump,32 sneak,64 sprint),yaw,pitch,h held item,e elytra worn} · atk · wind · pearl ·
bd/bc/bs (bow draw/cancel/shoot) · glide · fw · brk{i,j,k} · plc{i,j,k,ty} · heal{n} · respawn · chat{m} · join · ping

## Server → client
kits, map, kit, hello, pl(add/del), st, s, hit, swing, wc/wcx (wind charge/burst), wb (wind-mace burst), pe (pearls),
tp, ar/arland (arrows), blk, chat, totem

## World
Axes x/z horizontal, y up, block = 1 unit, player 0.6×1.8, eye 1.62 (1.27 sneaking). Maps: `default` 112×128×40, `statue` 160×176×88
(`maps/*.bin.gz`: 3 × uint32 W,D,H then bytes, 0 air, else ((type+1)&127)|128). Walk 7 b/s (sprint ×1.6, sneak ×0.35), jump 9.5, gravity 32,
terminal 78. Void below y=-15 kills. Fall damage after 3.2 blocks. Block reach 5.6, 14 block actions/s, blocks need a neighbour, can't place inside players, y=0 unbreakable.

## Items (ids)
1-16 / 101+ blocks · 17 Mace · 18 Wind Charge · 19 Ender Pearl · 20-35 armour (20+(tier-1)*4+slot; tiers leather, iron, gold, diamond) ·
50 Golden Apple · 51 Totem · 52 Spear · 53 Elytra · 54 Firework · 55 Bow · 56 Arrow · 57 Sword · 58 Wind Mace.
Armour points per piece (helm,chest,legs,boots): leather 1/3/2/1, iron 2/6/5/2, gold 2/5/3/1, diamond 3/8/6/3; 4 % each, max 80 %.
* Sword 4 dmg, cooldown 0.625 s; crit (falling) 5.5. Fist 2 / crit 3. Damage scales 0.2+0.8·charge².
* Mace: 5 base, reach 4, cd 1 s. Smash when falling ≥1.5 blocks: + 0.34·f (f≤3) else 1.02+2.9·(f−3); resets fall; big knockback.
* Wind Mace (58): smash from ≥2 blocks (or 3 after a wind-charge boost) +1.5 and Wind Burst launches you back up (no fall damage).
* Spear: 5 dmg, reach 4.6, cd 0.9 s; lunge forward, +1.5 sprinting, +1.5 crit.
* Wind Charge: speed 28, cd 0.45 s, radius 3, knockback 16, 1 direct dmg; self-boost; pushes/destroys pearls.
* Ender Pearl: speed 38, lands on first block/player, teleports to nearest safe spot, 3 dmg to you.
* Bow: charge 1 s, speed 18→48, dmg 2→6.5 (+15 % full), 350 ms hit-immunity. Elytra: glide + fireworks (max 8, 1.25 s each); wall crash dmg.
* Totem: saves you once (hp 2, 1.2 s immunity). Golden Apple/regen heals are sent by client with `heal` (rate-limited 3 HP/s).
* Hits give 0.5 s invulnerability (0.3 s after smash). Kill messages go to chat; death drops go only to the killer (`~D` relay).

## Notes
Inventory contents are client-side as in the original design (the server validates reach, cooldowns, damage, physics, blocks, heal rate, drop relay).
Edit kits in `kits.js`. Tests: `test/` (need ALLOW_DEBUG=1 for the teleport helper).

## v56 additions
* **Inventory authority** – client reports `{t:'inv',tt:{id:count}}`. Valuable items (mace, totem, spear, elytra, armour, cobweb …) can only increase through a grant (kit, confirmed loot claim); anything else is ignored by the server. Held item and off-hand totem are validated and broadcast in every `ps` entry (index 11 held, 13 off-hand=51).
* **Totem** – the server pops it (`totem` message) from the validated count.
* **Shared loot** – `loot{kind:'death'|'throw'}` -> server creates a pile for everybody (`loot`), `claim{id,ty,n}` -> `lootrm` (first claim wins, the loser gets `lootno` and loses the item again). Late joiners receive all piles.
* **Cobweb (item 59)** – place with right click (`web op:add`), slows movement to 15 %, clamps vertical speed (-1.2…2), cancels glide and **cancels fall damage** (also when landing in it mid-tick). Break: 4 s by hand, 0.4 s with a sword (`web op:hit` pings, progress is computed on the server) -> drops a cobweb pile. Late joiners get `webs`.
