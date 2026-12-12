# human

Co-op top-down sandbox: one shared map, a few friends, and almost nothing in your hands. The server owns the world; everyone plays in the same persistent room, gathers resources, crafts tools, builds a base, and digs the ground looking for ore.

Work in progress (v0.1.17). The first phase goes up to copper.

![player digging near coal seams](docs/captura.png)

## What is in the game

- **Endless map**: the world grows as you explore. Each side gains a new band when someone gets close to the edge.
- **Islands and sea**: deep ocean separates the lands. You can only reach the islands by boat; on foot the water blocks you.
- **Biomes**: open plains, forests, deserts and mountain ranges. Each region is large and has its own ground color and resources.
- **Mountain ranges** with rock walls, snow peaks and very high ground, already made with caves inside them in mind.
- **Turn the map view** by 90° with `Q`, the **Rotate** button, or the two arrows under the minimap (clockwise and anti-clockwise). The world does not change; only the view turns. The minimap turns with it.
- **Drag the map** with the middle mouse button to look around the explored land. The character keeps walking; moving with `W A S D` brings the view back to it.
- World generated with continuous relief, coast, plains, forests, deserts, hills and rock.
- Several players in the same room, with an invite link, chat and a world saved on disk.
- Resource gathering with animation, tools and work time.
- Crafting chain: rope, stone hatchet, pickaxe, plank, brick, charcoal, copper bar, wire, hammer and boat.
- **Boat**: crosses the sea and reaches the islands. Get in and out with `V` or the **Boat** button.
- Buildings: campfire, workbench, floor, wall, shared chest and a furnace that smelts copper.
- Eras and discoveries: Hands → Stone → Fire → Ceramics → Copper.
- **Terrain editing**: dig the ground tile by tile (up to 10 cuts). Fill gives the soil back into a hole, or places a dirt block on open ground (up to 2 high). A placed block lifts the ground, so you can walk and stand on it, and digging it gives the soil back.
- **Buried ore**: hidden coal and copper seams up to 7 cuts deep. The deeper the seam, the more ore it gives. A prospecting sign warns you when a seam is near.
- **New rules for trees and stones**: cutting a tree gives wood and 3 saplings, but it does not grow back. A planted sapling becomes a new tree. Loose stone and ore do not come back either.
- Keyboard and mouse on desktop; on iPhone, touch, pinch to zoom and on-screen buttons.

## Unity client (parallel port)

`unity/` holds a Unity 6.7 LTS client that plays the same world as the browser, in the same room: isometric ground, resources, buildings, players, inventory, crafting, building, digging and chat. The browser game is untouched; this is the port to try side by side. Steps to open it, the controls and what is still missing are in `unity/README.md`.

## Requirements

- Node.js 20 or newer (tested with Node 24).
- npm 10 or newer.
- A browser with WebGL 2 (Chrome, Safari, Firefox). On iPhone, an up-to-date Safari.

## Install and run in development

```bash
git clone https://github.com/brodrigos/human.git
cd human
npm ci
npm run dev
```

Open `http://localhost:3000`.

`npm run dev` starts two processes:

| Process | Port | What it does |
| --- | --- | --- |
| Vite | 3000 | Serves the client and reloads on save. Forwards `/ws` to the server. |
| Game server | 3001 | Authoritative simulation, WebSocket on `/ws` and files in the `data/` folder. |

To play on an iPhone on the same Wi-Fi network, open `http://YOUR-COMPUTER-IP:3000`. Vite already listens on `0.0.0.0`.

## Build and production

```bash
npm run build   # checks the types and builds the client into dist/
npm start       # serves dist/ and the WebSocket on the same port
```

By default the server uses port `3001`. To change it:

```bash
PORT=8080 npm start
```

Open `http://localhost:8080`. In production, put a reverse proxy (Caddy, Nginx) in front and forward the `/ws` path too, with WebSocket support. Without it the game opens but does not connect.

The server has a health check at `GET /health`, which answers `{"ok":true,"rooms":[...]}`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Client and server together, with reload. |
| `npm run dev:client` | Only Vite on port 3000. |
| `npm run dev:server` | Only the server, with reload, on port 3001. |
| `npm run build` | `tsc --noEmit` then `vite build`. |
| `npm start` | Production server, serves `dist/`. |
| `npm run typecheck` | Type check only. |

## Environment variables

| Name | Default | Use |
| --- | --- | --- |
| `PORT` | `3001` | HTTP and WebSocket port of the production server. |

## World saving

Each room is saved to `data/rooms/<room>.json` every 30 seconds and when a player leaves. The file holds the map seed, the current world size, the dig cuts, the seams already found, the planted trees, the gathered resources, the buildings, the discoveries, the chests, the furnaces, the boat and the inventories.

The map grows on the server and each client rebuilds the new ground from the same seed. That keeps the world the same for everyone, even after it grows a lot.

To start a new world, delete the room file with the server stopped. The `data/rooms/` folder is in `.gitignore`.

## How to play

When the game opens, type a name and a room. Use the **Copy invite** button to send the room link to your friends: anyone who enters through the link lands in the same world.

### Keyboard and mouse

| Control | Action |
| --- | --- |
| `W A S D` or arrows | Walk (up goes up the screen, also after a view turn) |
| Right click | Walk to a point |
| Left click | Gather resource · use building |
| Wheel | Zoom |
| `C` | Crafting |
| `B` | Build |
| `E` | Dig mode |
| `R` | Fill mode |
| `P` | Plant mode |
| `V` | Get in or out of the boat |
| `Q` | Turn the map view 90° |
| `Enter` | Chat |
| `Esc` | Close panel or cancel |
| `H` | Help |

### Touch (iPhone)

- Tap the ground to walk there, or tap a resource to gather it.
- Drag to pan the camera and pinch to zoom.
- The **Craft**, **Build**, **Dig**, **Plant**, **Boat**, **Rotate**, **Chat** and **?** buttons are on screen.

### Digging and finding ore

1. Make a stone pickaxe (sticks, stone and rope) to mine rock and seams.
2. Tap **Dig** (or press `E`) and tap a tile near you. Each hit lowers the ground a little and gives **1 Soil** (or **1 Stone**, on rock ground).
3. When you dig the first level, a "Sign of ... nearby" warning may appear. Dig the tiles around it to find the seam.
4. When the cut reaches the depth of the seam, the tile turns into rock and gives the ore: coal or copper.
5. **Filling** (or `R`) costs 1 Soil. On a hole it gives back one cut. On open ground it places a dirt block, up to 2 blocks high. The ground rises with the pile, so you can climb on it. Dig a block to get the soil back.
6. Each tile takes up to 10 cuts. The ground near water stops going down, so the water does not come in: deep pits stay high on the hill.
7. A deep seam gives more: a seam at depth 3 or more gives 2 ore per tile; at depth 6 or more it gives 3. Nearby deep cuts form a trench to cross the hill.

### Trees, stones and saplings

- A cut tree gives 2 Wood, 1 Stick and 3 Saplings. It does not grow back.
- Press `P` (or tap **Plant**) and tap empty grass, forest or hill. It costs 1 sapling and a tree grows.
- You cannot plant in a hole: fill it first.
- Loose stone, coal, copper and iron also do not come back after you take them.

### Boat and islands

1. Make a workbench (8 Wood and 4 Stone).
2. Craft a **Boat** at the workbench: 10 Wood and 3 Rope.
3. Stand on a beach with water up to 3 tiles away and press `V` (or tap **Boat**). You get in the boat.
4. At sea, walk with `W A S D`, by tapping the map, or by right-clicking. Gathering, digging and building are blocked while you are in the boat.
5. When you reach an island, press `V` again. You step out on the first free ground near the boat.
6. The boat stays in your inventory: it is not lost in the water. To go back, get in again near the shore.

Iron already appears on the map, but it needs a bronze pickaxe: that is for the next phase.

## Project structure

```
index.html          Game page and interface text
src/                Client
  main.ts           Entry point, player input, network and modes
  render.ts         Isometric 2.5D renderer, player, holes and buildings
  state.ts          Local state and application of server ticks
  ui.ts             Panels, hotbar, chat, toasts and help
  net.ts            WebSocket with reconnect
  style.css         Interface style
  terrainGL.ts      WebGL terrain layer
server/             Server
  index.ts          HTTP, WebSocket and tick loop
  sim.ts            Room: world, players, gathering, digging, crafting, save
shared/             Code shared by both sides
  constants.ts      Simulation constants and ranges
  data.ts           Items, recipes, buildings, eras
  types.ts          Types and client/server messages
  worldgen.ts       World generation, relief and buried seams
docs/captura.png    Image used in this README
```

The server has the last word: the client only asks for actions and draws the state it gets, at 15 ticks per second.

## Known limits

- This phase goes up to copper. Bronze, iron and electricity still have no tool or recipe.
- There is no audio.
- Saving is one JSON file per room; do not use this project as a large public server without changing the storage.
- No login: the identity is a token in the browser. Do not use it on an open network without access control.

## Versions

- **v0.1.24** — the torch shadow uses the real shape of each tree: a trunk line and the canopy silhouette, stretched away from the flame.
- **v0.1.23** — the torch shadow follows the shape of the object: a round tree canopy throws a round shadow, not a rectangle.
- **v0.1.22** — the torch light flickers, follows the hand, casts shadows from nearby trees and rocks, and no longer washes out the player.
- **v0.1.21** — the HUD shows the hour with a small sun or moon, the night is much darker, and the player carries a torch that lights the ground around them.
- **v0.1.20** — one warm sun with soft shadows, waves with foam on the shore, and a day and night cycle of 8 minutes (`?hora=22` freezes the clock).
- **v0.1.19** — a player on the local network can join: the browser token no longer needs `crypto.randomUUID`, which only exists on https or localhost.
- **v0.1.18** — the wind now moves in two stages: a slow, quiet breeze that never stops, then a short gust a little stronger and faster, then back to the breeze. The trees sway much less than before.
- **v0.1.17** — the minimap has two turn buttons, clockwise and anti-clockwise, and the middle mouse button drags the map to look around; walking brings the view back. `W A S D` now walk up the screen instead of along the isometric diagonal. A cut tree falls in two phases, and gusts of wind sway the trees.
- **v0.1.16** — a cut tree now falls: the trunk and crown tip over in half a second and then vanish, leaving the stump. The side of the fall is fixed per tree.
- **v0.1.15** — trees are much bigger and grow in woods: closed pine woods, old mixed woods and thin stands, with palms on the sand. A placed dirt block lifts the ground, so you can stand on it.
- **v0.1.14** — the fill tool now works on open grass: it drops a dirt block, up to 2 high. Dig a block to get the soil back.
- **v0.1.13** — the grass blades on the rim are gone. The edge is soil and loose earth only.
- **v0.1.12** — the grass and the earth now blend on a ragged, soft edge with no straight line, and the earth is much lighter.
- **v0.1.11** — the hole is lighter and shallower, the dark line on the rim is gone, and loose soil lies in soft clumps and specks on the grass.
- **v0.1.10** — a dug hole now reads as an excavation: a ragged edge, loose soil that spills onto the grass and grass tufts over the lip, instead of a clean moat.
- **v0.1.9** — the descent walls of a hole are bare earth: soil layers and loose specks on the wall, the ground around the pit turns to soil, and no grass shows on the way down.
- **v0.1.8** — the lip of a hole is soft: a wide, faint shadow and a soil edge blend the grass of the next tile into the pit, and the hole covers its whole tile.
- **v0.1.7** — holes dug side by side join into one pit: the walls and the lit lips are drawn only on the open sides, so no rim crosses the inside of a group of holes.
- **v0.1.6** — dug holes now show soil walls, a floor and a lit lip, so they read as holes and not as flat dark diamonds.
- **v0.1.5** — the minimap turns together with the map view, so its north always matches the screen.
- **v0.1.4** — biomes (plains, forests, deserts and snow-capped mountain ranges) and a 90° map view rotation with `Q` or the **Rotate** button.
- **v0.1.3** — the whole game interface is now in English (HUD, panels, help, item names, chat messages and README).
- **v0.1.2** — endless map that grows as you explore, islands you can only reach by boat, and much taller hills.
- **v0.1.1** — trees do not grow back and give 3 saplings; stone and ore do not come back; plant saplings on the ground.
- **v0.1.0** — first release: shared world, gathering, crafting, buildings, furnace, chat and terrain editing with buried seams.

See all versions on the [releases](https://github.com/brodrigos/human/releases) page.
