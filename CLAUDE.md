# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a Devvit web application that implements a retro NES-style game console for Reddit with AI-powered game generation. It features authentic 8-bit graphics, a QuickJS sandbox for dynamic game execution, and LLM integration for procedural game creation.

## Architecture

### Key Components
- **Client** (`src/client/`): NES console emulator with HTML5 Canvas rendering
- **Server** (`src/server/`): Express.js backend with AI game generation and Redis state
- **Shared** (`src/shared/`): Game schema validation, prompts, and shared utilities
- **Scripts** (`scripts/`): AI model testing and game generation tools

### Core Systems
- **NES Console**: 128×128 viewport, 4-bit color, 8×8 sprites/tiles; layers: background → tilemap (up to 256×256, persistent) → legacy tiles[] → sprites → text (16×16 HUD grid)
- **QuickJS Engine**: Sandboxed JavaScript execution for user-generated games
- **AI Generation**: Async job-based OpenAI/Gemini integration for game creation
- **Game Schema**: Validation system for sprites, palettes, and game logic
- **Audio System**: 8-slot NES-style sound effects plus a music sequencer for songs declared in `resources().music`; 4 channels (pulse1, pulse2, triangle, noise)
- **Leaderboard**: Redis-based high score tracking with top 10 display
- **Draft System**: Persistent game drafts with version history and job recovery

### Build System
- Uses Vite for both client and server builds with WebAssembly support
- Client builds to `dist/client/` (includes QuickJS WASM)
  - `splash.html`: Game creation/selection interface (default entry point)
  - `index.html`: Main game console interface (game entry point)
- Server builds to `dist/server/index.cjs` (Node.js bundle)
- Devvit configuration (`devvit.json`) defines entry points and API key settings
  - Default entry: `splash.html` (regular height, inline)
  - Game entry: `index.html` (tall height)
  - Direct launch: `_direct_launch` → `index.html`, so games opened from Featured/Play Again/category feeds on mobile skip the splash

## Essential Commands

### Development
- `npm run dev`: Concurrent development mode (client watch + server watch + devvit playtest)
- `npm run dev:client`: Client-only watch mode
- `npm run dev:server`: Server-only watch mode
- `npm run dev:devvit`: Devvit playtest mode only
- `npm run testbed`: Build and run local testbed server for testing without Devvit
- `npm run testbed:dev`: Testbed development mode with watch mode
- `npm run dev:client:testbed`: Build testbed client in watch mode

### Building & Deployment
- `npm run build`: Build both client and server for production
- `npm run build:client`: Build client only
- `npm run build:server`: Build server only
- `npm run build:client:testbed`: Build testbed client
- `npm run deploy`: Build and upload to Reddit (does not publish)
- `npm run launch`: Full pipeline - build, deploy, and publish for review
- `npm run type-check`: TypeScript compilation check

### Authentication
- `npm run login`: Authenticate CLI with Reddit account

### Testing & Scripts
- `node scripts/test-generation.js --model "openai/gpt-4o-mini" --prompt "snake game"`: Test AI generation
- `node scripts/test-generation.js --models "openai/gpt-4o-mini,anthropic/claude-3.5-sonnet"`: Test multiple models
- Set `OPENROUTER_API_KEY` environment variable for testing

## Core Architecture Patterns

### AI Game Generation Flow (Async Job-Based)
1. User provides natural language game description
2. Client calls `POST /api/game/generate` → receives jobId
3. Server creates job in Redis via `src/server/job-manager.js`
4. Client polls `GET /api/jobs/:jobId` for status updates
5. On first poll, server starts OpenAI Responses API request
6. Subsequent polls check OpenAI completion status
7. When the model answers, the response is parsed by `src/shared/game-prompt.js` (markdown → JSON + JavaScript)
8. Code tools: edits, fixes and reviews change the game by calling `replace_code`/`view_code`/`search_code`/`write_code` (`src/shared/code-tools.js`) instead of writing it again; only new games come back as a full ```javascript block. Each poll that finds tool calls applies them to `workingCode` on the job and sends the results back (`submitToolOutputs`, up to `MAX_TOOL_ROUNDS`). Only the poll that claims a finished response (`jobManager.claimResponse`) acts on it, so overlapping polls can't apply edits twice or start a job twice. Edit prompts don't paste the sample games: the tools can read them as `pong.js`/`platformer.js` (`SAMPLE_FILES` in `game-prompt.js`) and the prompt lists their functions (`outlineCode`). The game being edited is `game.js`; above `FULL_GAME_MAX_CHARS` it gets an outline too and the model reads it with the tools, so edits don't grow the prompt
9. Smoke test: `HeadlessGameRunner.smokeTest()` runs the game with scripted input; if it fails to start, the error goes back to the model as a fix request (`MAX_FIX_ATTEMPTS`)
10. Screenshot review: once it runs, 3 screenshots (title, play, end; 512×512) go back to the model (`createReviewPrompt`), which replies `LOOKS GOOD` or fixes the game with the code tools; a revision that fails the smoke test, or a failed review call, keeps the reviewed game (`reviewedGame` on the job). Polls report `reviewing: true` meanwhile
11. When complete, game code returned to client and loaded into the QuickJS sandbox

### QuickJS Game Execution
New games set `metadata().memory = 1` and draw through console memory (see Console Memory below); the sample games in `src/shared/test-games/` show the current style and are part of the generation prompt. Older games use the JSON state format below, which still works:
```javascript
function metadata() {
  return { title: "Game Title", description: "...", controls: [...] };
}

function resources() {
  return { sprites: [...], palette: [...], sounds: {...} };
}

function update(deltaTime, input) {
  // Game logic here
  return {
    sprites: [{spriteId: 0, x: 10, y: 20, flipH: false, flipV: false}],
    tiles: [{x: 5, y: 3, tileId: 2}],
    scroll: {x: 0, y: 0},
    background: 0,
    score: 100,
    sounds: [{slotId: 0, soundId: 'jump', channel: 'pulse1', note: 'C4', duration: 0.2, envelope: 'soft'}],
    gameOver: false
  };
}
```

### NES Console Rendering
- Display: 128×128 viewport; `resources().tilemap` levels up to 256×256 tiles, edited with `bg` and scrolled by `scroll`/`bgScroll`; `text` layer for HUD ignores scroll
- Sprites: Hex string arrays defining 8×8 pixel graphics with direct palette indexing
- State-based: Games return state objects, console processes and renders
- Shared state and renderer: `ConsoleState` + `ConsoleRenderer` draw the client canvas, server screenshots and golden-frame tests with the same code
- Performance: Single-pass canvas rendering with pre-compiled sprite sheets

### Devvit Integration
App registers subreddit menu for moderators (`/internal/menu/post-create`) and automatically creates posts on install (`onAppInstall`). Server accesses Reddit context via `@devvit/web/server` for user/post identification.

## API Endpoints

### Game Generation (Async Job-Based)
- `POST /api/game/generate`: Create async AI generation job (returns jobId)
- `POST /api/game/edit`: Create async game editing job (returns jobId)
- `GET /api/jobs/:jobId`: Poll job status and retrieve completed game
- `POST /api/game/test`: Load test game by name for development

### Leaderboard & Scores
- `POST /api/score/submit`: Submit player score to Redis leaderboard
- `GET /api/leaderboard`: Fetch top 10 high scores for current post

### Draft Management
- `GET /api/drafts`: List user's drafts (max 20 per user)
- `POST /api/drafts`: Create new draft
- `GET /api/drafts/:draftId`: Get specific draft with version history
- `PUT /api/drafts/:draftId`: Update draft (creates new version, max 10 versions)
- `DELETE /api/drafts/:draftId`: Delete draft
- `POST /api/drafts/:draftId/publish`: Publish draft as a Reddit post

### Post Management
- `POST /api/post/create`: Create shareable game post with screenshot, posted as the user (`runAs: 'USER'`, needs `SUBMIT_POST` in `devvit.json` and `userGeneratedContent`); the moderator menu's "Create a new post" still posts as the app
- `POST /api/comment/post`: Share a high score as the user (`runAs: 'USER'`) after they press POST SCORE: with no message it replies to the post's stickied app comment (`game:{postId}:scoresCommentId`, created on first use); with a message it's top-level. Reddit app review requires this
- `GET /api/init`: Initialize application state and user context

### App Integration
- `POST /internal/on-app-install`: App installation handler
- `POST /internal/menu/post-create`: Create new game post from subreddit menu
- `POST /internal/menu/migrate-screenshots`: Generate screenshots for old posts (moderator only)
- `POST /internal/menu/cleanup-jobs`: Delete generation jobs older than 30 days (moderator only; jobs are otherwise kept forever, `job_queue` indexes them by creation time)
- `POST /api/admin/migrate-screenshots`: Admin endpoint for screenshot migration

## Development Notes

### Environment Setup
- Requires Node.js 22+ and Reddit developer account via `npm run login`
- Configure API keys in Devvit settings: `openAIKey` and `geminiKey` (secrets)
- For testing: Set `OPENROUTER_API_KEY` environment variable

### Local Testing
- `npm run dev`: Full development mode with live reload and playtest
- Uses development subreddit `over9000games_dev` for testing
- `npm run testbed`: Local testbed server for testing without Devvit environment
- QuickJS games run in sandboxed environment with memory/execution limits

### Game Development Workflow
1. Test AI generation: `node scripts/test-generation.js --model "openai/gpt-4o-mini" --prompt "your game idea"`
2. Generated games saved to `./generated-games/` directory
3. Manual games can be placed in `src/shared/test-games/` for testing
4. Use browser dev tools to debug QuickJS execution errors

### Architecture Considerations
- Games must be self-contained (no external dependencies)
- Sprite data uses hex string format for direct palette index mapping
- All rendering deferred through command system (no direct canvas access)
- State persistence handled by Redis with post-specific namespacing

### TypeScript Configuration
Project uses ES modules (`"type": "module"`) with separate tsconfig for client/server/shared. Vite handles WASM integration for QuickJS in client build.

### Key File Locations
- **Server Entry**: `src/server/index.js` - Express server with API routes and Devvit integration
- **Client Entry**: `src/client/main.js` - Main game console client
- **Splash Entry**: `src/client/splash-main.js` - Game creation/selection splash screen
- **Job Management**: `src/server/job-manager.js` - Redis-based async job queue
- **Draft Management**: `src/server/draft-manager.js` - Game draft persistence with version history
- **Responses API**: `src/server/responses-api.js` - OpenAI Responses API integration
- **Game Schema Validation**: `src/shared/game-schema.js` - Validates sprites, metadata, and game structure
- **QuickJS Game Runner**: `src/client/game-runner.js` - Client-side sandboxed game execution
- **Headless Game Runner**: `src/server/headless-game-runner.js` - Server-side game runner for screenshots
- **Screenshot Renderer**: `src/server/screenshot-renderer.js` - PNG screenshot generation
- **Console State**: `src/shared/console-state.js` - Video layers (tilemap, tiles, sprites, text) and resource validation
- **Console Renderer**: `src/shared/console-renderer.js` - Pixel renderer shared by client and server
- **Music Sequencer**: `src/shared/music.js` - Song parsing and note scheduling
- **Game Parsing**: `src/shared/game-prompt.js` - Parses LLM markdown responses
- **Game Runner Common**: `src/shared/game-runner-common.js` - Shared game execution logic
- **Audio Manager**: `src/client/audio/audio-manager.js` - NES-style audio system
- **Bitmap Font**: `src/shared/bitmap-font.js` - Pre-rendered font sprite generation
- **Post Management**: `src/server/core/post.js` - Reddit post creation and management
- **Test Games**: `src/shared/test-games/` - Manual test games for development (pong.js, platformer.js)
- **Testbed**: `src/testbed/` - Local testing environment with Devvit mocks
- **Generation Testing**: `scripts/test-generation.js` - AI model testing script (`--edit game.js --prompt "change"` tests edits with the code tools)
- **Golden Frames**: `scripts/golden-frames.js` - Checks old games still render pixel-identical to the original client (`--check scripts/goldens.json` for the examples)
- **Console Tests**: `scripts/test-console.js` - Tilemap, text layer, memory regions, PAL, LINE_SCROLL and music sequencer checks
- **Code Tools**: `src/shared/code-tools.js` - Tools the model edits games with, shared by the server and `test-generation.js`; tests in `scripts/test-code-tools.js`

### Game Development Constraints
- **Sprite Limits**: Maximum 64 sprites on screen, 8×8 pixels each, cleared each frame
- **Sprite Flipping**: Sprites support `flipH` and `flipV` properties for horizontal/vertical mirroring
- **Font Sprites**: Pre-rendered font available at sprite IDs 0x100+; the `text` layer takes strings directly
- **Tile System**: `resources().tilemap` is kept by the console and edited with `bg: [{x, y, tileId}]`; legacy `tiles[]` (128×16, cleared each frame) still works for old games but is no longer taught in the prompt
- **Color Palette**: Maximum 16 colors per game (4-bit)
- **Audio Slots**: 8 sound slots, 4 channels (pulse1, pulse2, triangle, noise)
- **Audio Features**: Sound IDs prevent restart, envelope presets (sharp/soft/fade/sustain), pulse `duty`, noise `period` 0-15 and modes (random/periodic), per-frame `arp`/`vol` macros, `vibrato`, exponential sweeps, `loop`; songs take the same voice options per track, `[ ... ]xN` repeats, and a K/S/H/O drum kit on noise tracks. Noise without `period` keeps the old generator so older games sound the same
- **QuickJS Sandbox**: No external dependencies; the client interrupts loading after 2s and any `update()` call after 250ms (`LOAD_BUDGET_MS`/`UPDATE_BUDGET_MS` in `game-runner.js`) and stops the game
- **Console Memory**: games with `metadata().memory = 1` draw by writing global Int16Arrays (`OAM`, `TEXT`, `BG`, `REGS`, `PAL` RGB555 palette overrides, `LINE_SCROLL` per-scanline tilemap offsets for parallax/raster effects; layout in `MEMORY_REGIONS` in `game-runner-common.js`) and return only score/sounds/music; the buffer header lists each region's id, offset and length so regions can be added. Helpers like `spr()`/`print()` live in the sample games, not the console. Games without `memory` return state objects (JSON) and render exactly as before
- **State-Based Rendering**: no direct canvas access
- **Camera System**: `scroll` moves sprites and the tilemap in both directions; `bgScroll` overrides the tilemap scroll; `textScroll` offsets the text layer
- **Lives System**: If implementing lives, trigger game over when lives reach 0 (not below 0) to avoid stuck states where player can't respawn

### Gotchas
- **Keys**: X = A button, Z = B button (Space pause, Enter restart, Esc close menu)
- **Touch controls**: pointer events on `.controls` track each finger (`setupTouchControls` in `game-runner.js`), so the D-pad and A/B work together; a thumb between A and B presses both; taps shorter than a frame are latched until `update()` has seen them. Keyboard and touch are kept apart (`inputSources`)
- **QuickJS build**: the client imports only `@jitl/quickjs-wasmfile-release-sync` (via `quickjs-emscripten-core`); `getQuickJS()` bundles all four variants, each named `emscripten-module.wasm`, and a rebuild can then serve the wrong one ("LinkError: import function must be callable"). The server uses `@jitl/quickjs-singlefile-cjs-release-sync`
- **Logged-out players**: can play, but generate/edit return 401 (and are limited to `GENERATIONS_PER_HOUR` per user) and drafts need login; the client then calls `showLoginPrompt()`. The create/edit prompt text is kept in `localStorage` (`res9000:prompt`) until a job starts, and the form reopens with it after login. At game over they get an optional LOG IN TO SAVE SCORE button; the score is kept in `res9000:pendingScore` and submitted when the post reloads logged in
- **Sound opt-in**: sound is off until the player presses SOUND in the action bar (Reddit app review); no AudioContext is created before that. The choice is kept in `localStorage` (`res9000:sound`) and gated in `AudioManager` (`isSoundEnabled`/`setEnabled`)
- **Audio**: sounds and music notes are dropped while the AudioContext isn't running (a suspended context's clock stands still, so queued notes would all play at once on resume); pausing suspends the context
- **Text backing**: `REG_TEXT_BG` boxes every text cell including the HUD and persists; samples dim the scene with `PAL` behind title text instead
- **Testbed**: reads the sample games at startup; restart it after editing them. Client changes need `npm run build:client:testbed`
- **Releasing**: `devvit publish` asks interactively about the source upload (needs a terminal), zips the repo using the root `.gitignore`, and files the version for review. Keep `devvit`/`@devvit/web` on the latest version, and `docs/TERMS.md`/`docs/PRIVACY.md` (linked from the app listing) accurate to what the server stores and sends to OpenAI
- **Sample size**: both samples are pasted into every new-game prompt (platformer ~80KB), so keep them lean; edits read them with the code tools instead

### Debugging Tips
- Use browser dev tools to debug QuickJS execution errors
- Check console logs for game generation and parsing errors
- Generated games saved to `./generated-games/` for inspection
- Game validation errors show specific sprite/palette issues

### Git Commit Guidelines
- **NEVER use `git add -A` or `git add .`** - always add specific files explicitly
- Review staged files before committing to avoid adding debug/temp files
- Untracked files like `gemini-*.txt`, `*.md` debug notes should not be committed