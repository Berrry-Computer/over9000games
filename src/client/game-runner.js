import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
// Only the release-sync build: bundling every variant left several files named emscripten-module.wasm,
// and a rebuild could hand the loader the wrong one (LinkError: import function must be callable)
import releaseSyncVariant from "@jitl/quickjs-wasmfile-release-sync";

// A generated game stuck in a loop would freeze the tab; QuickJS stops it once a call runs past its budget
const LOAD_BUDGET_MS = 2000;   // top-level code and resources()
const UPDATE_BUDGET_MS = 250;  // one update() call; normal frames take a few ms

const MESSAGE_WIDTH = 116; // pixels inside the message box border
const MESSAGE_BOTTOM = 112;

// Split text into lines that fit `width` pixels, breaking at spaces (and inside words longer than a line)
function wrapBitmapText(text, width) {
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (let word of paragraph.split(' ')) {
      while (measureBitmapText(word) > width) {
        let cut = word.length - 1;
        while (cut > 1 && measureBitmapText(word.slice(0, cut)) > width) cut--;
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, cut));
        word = word.slice(cut);
      }
      const next = line ? line + ' ' + word : word;
      if (measureBitmapText(next) > width && line) { lines.push(line); line = word; } else line = next;
    }
    lines.push(line);
  }
  return lines;
}
import { validateGameSchema, sanitizeGameDefinition } from "../shared/game-schema.js";
import { renderBitmapText, renderCenteredBitmapText, measureBitmapText } from "../shared/bitmap-font.js";
import { AudioManager } from "./audio/audio-manager.js";
import { QuickJSGameExecutor, getDefaultPalette } from "../shared/game-runner-common.js";
import { ConsoleState } from "../shared/console-state.js";
import { ConsoleRenderer } from "../shared/console-renderer.js";
import { MusicPlayer } from "../shared/music.js";
import { FrameStats } from "./frame-stats.js";

// Unified game state enum
const GameState = {
  STOPPED: 'stopped',    // No game loaded or game stopped
  RUNNING: 'running',    // Game actively playing
  PAUSED: 'paused',      // Game paused (shows leaderboard)
  GAME_OVER: 'game_over' // Game ended (shows leaderboard with final score)
};

export class GameRunner {
  constructor(canvasId) {
    this.canvas = document.getElementById(canvasId);

    if (!this.canvas) {
      throw new Error("Canvas element not found");
    }

    this.ctx = this.canvas.getContext("2d");
    this.ctx.imageSmoothingEnabled = false;

    this.state = {
      palette: getDefaultPalette(),
      gameState: GameState.STOPPED, // Unified state machine
      score: 0,
      finalScore: 0
    };

    // Video layers (tilemap, tiles, sprites, text) and the shared pixel renderer
    this.console = new ConsoleState();
    this.renderer = new ConsoleRenderer();
    this.frameImage = new ImageData(this.renderer.pixels, 128, 128);

    this.music = new MusicPlayer();
    this.lastDeltaTime = 0;
    this.frameStats = new FrameStats();
    this.frameStats.audioLatency = () => {
      const ctx = this.audioManager?.ctx;
      return ctx ? (ctx.baseLatency || 0) + (ctx.outputLatency || 0) : null;
    };

    this.leaderboardLoading = false;
    this.loadingAnimationFrame = 0;

    this.gameDefinition = null;
    this.inputState = {};
    this.prevInputState = {};
    this.animationId = null;

    // QuickJS properties
    this.vm = null;
    this.QuickJS = null;
    this.runtime = null;
    this.executor = null;
    this.updateFunction = null;
    this.isInitialized = false;
    this.frameCount = 0;
    this.lastFrameTime = 0;
    this.isGeneratedGame = false;

    // Audio system
    this.audioManager = new AudioManager();
    this.audioInitialized = false;

    this.setupInputHandlers();
  }

  async initialize() {
    if (this.isInitialized) return;

    try {
      console.log("Initializing QuickJS game runner...");
      this.QuickJS = await newQuickJSWASMModuleFromVariant(releaseSyncVariant);

      this.runtime = this.QuickJS.newRuntime()//{ variant: RELEASE_SYNC });
      this.deadline = 0;
      this.interrupted = false;
      this.runtime.setInterruptHandler(() => {
        if (!this.deadline || performance.now() <= this.deadline) return false;
        this.interrupted = true;
        return true;
      });
      this.runtime.setModuleLoader((moduleName) => {
        console.log("Module loader called for:", moduleName);
        return "";
      });

      this.vm = this.runtime.newContext();
      this.executor = new QuickJSGameExecutor(this.vm, this.QuickJS);

      this.isInitialized = true;
      console.log("QuickJS game runner initialized successfully");
    } catch (error) {
      console.error("Failed to initialize QuickJS game runner:", error);
      throw error;
    }
  }

  setupInputHandlers() {
    const buttons = ['up', 'down', 'left', 'right', 'a', 'b'];
    const keyMap = {
      'ArrowUp': 'up',
      'ArrowDown': 'down',
      'ArrowLeft': 'left',
      'ArrowRight': 'right',
      'KeyZ': 'b',
      'KeyX': 'a'
    };

    // Keyboard and touch are tracked apart, so lifting a finger can't release a held key
    this.inputSources = { key: {}, touch: {} };
    // A press that starts and ends between two frames is kept until a frame has seen it
    this.latchedInput = {};
    buttons.forEach(btn => {
      this.inputState[btn] = false;
      this.prevInputState[btn] = false;
    });

    const isTyping = () => {
      const el = document.activeElement;
      return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.contentEditable === 'true');
    };

    document.addEventListener('keydown', (e) => {
      const button = keyMap[e.code];
      if (button && !isTyping()) {
        this.audioManager.tryResume(); // Auto-enable audio on keyboard input
        this.setButton('key', button, true);
        e.preventDefault();
      }

      // Handle special keys for pause/restart
      if (!isTyping()) {
        if (e.code === 'Space') {
          this.togglePause();
          e.preventDefault();
        } else if (e.code === 'Enter') {
          if (window.restartCurrentGame) {
            window.restartCurrentGame();
          }
          e.preventDefault();
        }
      }
    });

    document.addEventListener('keyup', (e) => {
      const button = keyMap[e.code];
      if (button) {
        this.setButton('key', button, false);
        if (!isTyping()) e.preventDefault();
      }
    });

    // Keys and fingers held when the page loses focus never get their release event
    const releaseAll = () => {
      buttons.forEach(btn => {
        this.setButton('key', btn, false);
        this.setButton('touch', btn, false);
      });
      this.releaseTouches?.();
    };
    window.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

    this.setupTouchControls();
  }

  setButton(source, button, down) {
    this.inputSources[source][button] = down;
    const now = !!(this.inputSources.key[button] || this.inputSources.touch[button]);
    if (now && !this.inputState[button]) this.latchedInput[button] = true;
    this.inputState[button] = now;
  }

  // Every finger on the pad is tracked on its own (pointer events), so the D-pad and A/B
  // work together, a thumb can slide between directions or from B to A, and resting a
  // thumb between A and B presses both.
  setupTouchControls() {
    const controls = document.querySelector('.controls');
    const dpadZone = document.getElementById('dpad-touch-zone');
    const actionArea = document.querySelector('.action-buttons');
    const els = {};
    ['up', 'down', 'left', 'right', 'a', 'b'].forEach(btn => { els[btn] = document.getElementById(`btn-${btn}`); });
    if (!controls || !dpadZone || !actionArea || !els.a || !els.b) return;

    const pointers = new Map(); // pointerId -> { area: 'dpad' | 'ab', x, y }

    const inside = (rect, x, y, pad = 0) =>
      x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
    const center = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, r: r.width / 2 };
    };

    const dpadButtons = (x, y) => {
      const rect = dpadZone.getBoundingClientRect();
      const dx = x - (rect.left + rect.width / 2);
      const dy = y - (rect.top + rect.height / 2);
      const deadzone = Math.max(10, rect.width * 0.07);
      const out = [];
      if (Math.abs(dx) <= deadzone && Math.abs(dy) <= deadzone) return out;
      // Each axis counts once it is at least 40% of the other, giving 8 directions
      if (Math.abs(dy) > Math.abs(dx) * 0.4) out.push(dy < 0 ? 'up' : 'down');
      if (Math.abs(dx) > Math.abs(dy) * 0.4) out.push(dx < 0 ? 'left' : 'right');
      return out;
    };

    const abButtons = (x, y) => {
      const a = center(els.a), b = center(els.b);
      // Position along the line from B to A, and distance from that line
      const vx = a.x - b.x, vy = a.y - b.y;
      const len = Math.hypot(vx, vy) || 1;
      const t = ((x - b.x) * vx + (y - b.y) * vy) / (len * len);
      const off = Math.abs((x - b.x) * vy - (y - b.y) * vx) / len;
      if (t > 0.35 && t < 0.65 && off < a.r) return ['a', 'b'];
      const da = Math.hypot(x - a.x, y - a.y), db = Math.hypot(x - b.x, y - b.y);
      if (Math.min(da, db) > a.r * 1.6) return [];
      return [da <= db ? 'a' : 'b'];
    };

    const areaAt = (x, y) => {
      if (inside(dpadZone.getBoundingClientRect(), x, y)) return 'dpad';
      if (inside(actionArea.getBoundingClientRect(), x, y, 12)) return 'ab';
      return null;
    };

    const update = () => {
      const down = {};
      for (const p of pointers.values()) {
        for (const btn of (p.area === 'dpad' ? dpadButtons : abButtons)(p.x, p.y)) down[btn] = true;
      }
      for (const btn of Object.keys(els)) {
        this.setButton('touch', btn, !!down[btn]);
        els[btn]?.classList.toggle('pressed', !!down[btn]);
      }
    };

    this.releaseTouches = () => { pointers.clear(); update(); };

    controls.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const area = areaAt(e.clientX, e.clientY);
      if (!area) return; // START and empty space keep their normal behaviour
      e.preventDefault();
      this.audioManager.tryResume(); // Auto-enable audio on touch
      try { controls.setPointerCapture(e.pointerId); } catch {}
      pointers.set(e.pointerId, { area, x: e.clientX, y: e.clientY });
      update();
    });
    controls.addEventListener('pointermove', (e) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      e.preventDefault();
      p.x = e.clientX;
      p.y = e.clientY;
      update();
    });
    const end = (e) => {
      if (pointers.delete(e.pointerId)) update();
    };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(evt => controls.addEventListener(evt, end));
    // Long presses must not open a context menu or select text
    controls.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  async loadCode(gameCode, options = {}) {
    const {
      autoStart = true,
      isPublished = false,
      isGenerated = false
    } = options;

    if (!this.isInitialized) {
      await this.initialize();
    }

    // Stop any running game loop before disposing VM
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = null;
    }
    this.state.gameState = GameState.STOPPED;

    if (this.vm) {
      this.vm.dispose();
      this.vm = null;
    }

    // Clear any persistent messages when loading new game
    this.displayMessage = null;
    this.displayTitle = null;

    this.vm = this.runtime.newContext();
    this.executor = new QuickJSGameExecutor(this.vm, this.QuickJS);

    console.log("Loading game code into QuickJS VM...");

    // Store game code for debug panel
    this.gameCode = gameCode;

    // Use shared executor to load game code
    let loaded;
    try {
      this.startBudget(LOAD_BUDGET_MS);
      loaded = this.executor.loadGameCode(gameCode);
    } catch (error) {
      if (this.interrupted) throw new Error(`Game took longer than ${LOAD_BUDGET_MS / 1000}s to load (stuck in a loop?)`);
      throw error;
    } finally {
      this.endBudget();
    }
    const { metadata, resources, updateHandle } = loaded;
    this.updateFunction = updateHandle;

    this.loadGame({
      metadata,
      ...resources,
      gameLogic: null
    });

    console.log("Game loaded successfully:", metadata.title);

    // Update debug panel with game resources
    this.updateDebugPanel();

    // Update debug panel with source code
    if (this.debugPanel) {
      this.debugPanel.setGameCode(gameCode);
    }

    // Apply options
    this.isPublished = isPublished;
    this.isGeneratedGame = isGenerated;
    this.onGameLoaded?.(this);

    if (autoStart) {
      this.startGame();
    }
  }

  loadGame(gameDefinition) {
    this.gameDefinition = gameDefinition;
    this.console = new ConsoleState(gameDefinition);
    this.state.palette = this.console.palette;
    this.renderer.loadResources(gameDefinition.sprites, this.console.palette);
    this.state.score = 0;
    this.resetGame();
  }

  isPressed(button) {
    return this.inputState[button] || this.latchedInput?.[button] || false;
  }

  justPressed(button) {
    return this.isPressed(button) && !(this.prevInputState[button] || false);
  }

  getScore() {
    return this.state.score;
  }

  setScore(score) {
    this.state.score = score;
  }

  addScore(points) {
    this.state.score += points;
  }

  startGame() {
    // Initialize audio in background (non-blocking)
    if (!this.audioInitialized) {
      try {
        this.audioManager.initialize().then(() => {
          this.audioInitialized = true;
          // Resume audio once initialized
          if (this.audioManager.ctx) {
            this.audioManager.resume().catch(err => {
              console.error("Audio resume failed:", err);
            });
          }
        }).catch(error => {
          console.error("Audio initialization failed:", error);
        });
      } catch (error) {
        console.error("Audio initialization failed:", error);
      }
    } else if (this.audioInitialized && this.audioManager.ctx) {
      // Resume audio in background (don't wait for it)
      this.audioManager.resume().catch(err => {
        console.error("Audio resume failed:", err);
      });
    }

    // Start the game immediately
    console.log("Starting game loop, state set to RUNNING");
    this.state.gameState = GameState.RUNNING;
    this.gameLoop();
  }

  stopGame(options = {}) {
    this.state.gameState = GameState.STOPPED;
    this.stopMusic();
    this.hideLeaderboard();
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = null;
    }

    // Optionally show a message after stopping
    if (options.message) {
      this.showMessage(options.message, options.title);
    }
  }

  pauseGame(showLeaderboard = true) {
    this.state.gameState = GameState.PAUSED;
    this.audioManager.suspend();
    if (showLeaderboard) {
      this.showLeaderboardLoading();
    }
  }

  resumeGame() {
    this.state.gameState = GameState.RUNNING;
    this.lastFrameTime = 0; // the first frame after the pause gets dt 0, not the whole pause
    this.audioManager.tryResume();
    this.hideLeaderboard();
    // Game loop should already be running when paused, so no need to restart it
  }

  restartGame() {
    this.resetGame();
    this.startGame();
  }

  togglePause() {
    if (this.state.gameState === GameState.GAME_OVER) return; // Can't pause when game is over

    if (this.state.gameState === GameState.PAUSED) {
      this.resumeGame();
    } else {
      this.pauseGame();
      // Always refresh leaderboard when pausing
      if (window.loadLeaderboard) {
        window.loadLeaderboard();
      }
    }
  }

  resetGame() {
    this.console.reset();
    this.music = new MusicPlayer(this.gameDefinition?.music);
    this.stopMusic();

    this.state.score = 0;
    this.state.gameState = GameState.STOPPED;

    if (this.gameDefinition && this.gameDefinition.initialState) {
      Object.assign(this.state, this.gameDefinition.initialState);
    }

    this.lastFrameTime = 0;
    this.frameCount = 0;
    this.state.finalScore = 0;
    this.leaderboardData = [];
  }

  showLeaderboard(leaderboardData) {
    console.log("showLeaderboard called with:", leaderboardData, "length:", leaderboardData?.length);
    this.leaderboardData = leaderboardData || [];
    this.leaderboardLoading = false;
    console.log("showLeaderboard: set this.leaderboardData to:", this.leaderboardData, "length:", this.leaderboardData.length);

    // Force a render when not in running state (e.g., game over state)
    if (this.state.gameState !== GameState.RUNNING) {
      this.render();
    }
  }

  showLeaderboardLoading() {
    this.leaderboardLoading = true;
    this.leaderboardData = [];

    // Force a render when not in running state (e.g., game over state)
    if (this.state.gameState !== GameState.RUNNING) {
      this.render();
    }
  }

  setHighScoreMessage(message) {
    this.highScoreMessage = message;
  }

  hideLeaderboard() {
    this.leaderboardData = [];
    this.highScoreMessage = null;
  }

  updateScoreDisplay() {
    const gameInfoElement = document.getElementById('game-info');
    if (gameInfoElement && this.state.score !== undefined) {
      gameInfoElement.textContent = `SCORE: ${this.state.score}`;
    }
  }

  handleGameOver() {
    this.state.gameState = GameState.GAME_OVER;
    this.state.finalScore = this.state.score;
    this.stopMusic();

    console.log(`Game Over! Final Score: ${this.state.finalScore}`);

    // Update game info to show game over
    const gameInfoElement = document.getElementById('game-info');
    if (gameInfoElement) {
      gameInfoElement.textContent = `GAME OVER! SCORE: ${this.state.finalScore}`;
      gameInfoElement.style.color = "#ff0000";
    }

    // Auto-show leaderboard loading state on game over
    this.showLeaderboardLoading();

    // Submit score first, then load leaderboard
    if (window.submitScore) {
      window.submitScore(this.state.finalScore).then(() => {
        // Load leaderboard after score submission completes
        if (window.loadLeaderboard) {
          console.log("Calling loadLeaderboard after score submission");
          window.loadLeaderboard();
        }
      });
    } else {
      // If no score submission, just load leaderboard
      if (window.loadLeaderboard) {
        console.log("Calling loadLeaderboard from game over (no score submission)");
        window.loadLeaderboard();
      }
    }
  }


  gameLoop = () => {
    // Only continue loop if game is running or paused (stops completely when stopped or game over without loop)
    if (this.state.gameState === GameState.STOPPED) return;

    const stats = this.frameStats;
    stats.beginFrame();

    // Only update game logic when running
    if (this.state.gameState === GameState.RUNNING) {
      try {
        stats.begin();
        const commands = this.executeGameUpdate();
        stats.end('update');
        stats.begin();
        this.processCommands(commands);
        stats.end('commands');
        stats.begin();
        this.advanceMusic();
        stats.end('music');
      } catch (error) {
        console.error("Game update error:", error);
        this.stopGame({ message: "Game crashed: " + error.message, title: "Error" });
        return;
      }

      this.frameCount++;

      // Update input state AFTER game update to preserve justPressed detection
      this.updateInput();
    }

    // Always render (shows game, paused overlay, or game over overlay)
    stats.begin();
    this.render();
    stats.end('render');
    stats.endFrame();

    // Update debug panel state (throttled to avoid performance impact)
    if (this.debugPanel && this.frameCount % 10 === 0) {
      const { spriteCount, tileCount } = this.console.getStats();
      const perf = stats.summary();

      this.debugPanel.updateState({
        score: this.state.score,
        gameOver: this.state.gameState === GameState.GAME_OVER,
        frame: this.frameCount,
        fps: perf.fps,
        spriteCount,
        tileCount,
        scrollX: this.console.scroll.x,
        scrollY: this.console.scroll.y,
        renderTime: perf.render.avg
      });
    }

    // Continue loop unless stopped
    if (this.state.gameState !== GameState.STOPPED) {
      this.animationId = requestAnimationFrame(this.gameLoop);
    }
  };

  updateInput() {
    // prev is what this frame's update() saw, so a latched tap still counts as released next frame
    Object.keys(this.inputState).forEach(key => {
      this.prevInputState[key] = this.isPressed(key);
    });
    this.latchedInput = {};
  }

  executeGameUpdate() {
    if (!this.executor || !this.updateFunction) return [];

    try {
      const currentTime = performance.now();
      const deltaTime = this.lastFrameTime ? (currentTime - this.lastFrameTime) / 1000 : 0;
      this.lastFrameTime = currentTime;
      this.lastDeltaTime = deltaTime;

      const inputState = this.getInputState();

      // Use shared executor's callUpdate method
      this.startBudget(UPDATE_BUDGET_MS);
      const commands = this.executor.callUpdate(this.updateFunction, deltaTime, inputState);

      return commands;

    } catch (error) {
      // A stuck update() would hit the budget again every frame, so stop the game instead
      if (this.interrupted) throw new Error(`update() ran longer than ${UPDATE_BUDGET_MS}ms (stuck in a loop?)`);
      console.error("Failed to execute game update:", error);
      return {};
    } finally {
      this.endBudget();
    }
  }

  startBudget(ms) {
    this.interrupted = false;
    this.deadline = performance.now() + ms;
  }

  endBudget() {
    this.deadline = 0;
  }

  getInputState() {
    const buttonStates = {
      up: this.isPressed('up'),
      down: this.isPressed('down'),
      left: this.isPressed('left'),
      right: this.isPressed('right'),
      a: this.isPressed('a'),
      b: this.isPressed('b')
    };

    const prevButtonStates = {
      up: this.prevInputState['up'],
      down: this.prevInputState['down'],
      left: this.prevInputState['left'],
      right: this.prevInputState['right'],
      a: this.prevInputState['a'],
      b: this.prevInputState['b']
    };

    return QuickJSGameExecutor.createInputState(buttonStates, prevButtonStates);
  }

  processCommands(commands) {
    if (!commands) return;

    this.console.apply(commands);

    if (commands.music !== undefined && this.music.play(commands.music)) {
      this.audioManager.stopMusic();
    }

    if (commands.score !== undefined) {
      this.setScore(commands.score);
      this.updateScoreDisplay();
    }

    // Process audio commands
    if (this.audioInitialized) {
      const audioCommands = [];

      // Sound commands
      if (commands.sounds && Array.isArray(commands.sounds)) {
        audioCommands.push(...commands.sounds.map(sound => ({
          type: 'sound',
          ...sound
        })));
      }

      // Global audio commands
      if (commands.audio) {
        audioCommands.push({
          type: 'audio',
          ...commands.audio
        });
      }

      if (audioCommands.length > 0) {
        this.audioManager.processCommands(audioCommands);

        // Log audio events to debug panel
        if (this.debugPanel) {
          audioCommands.forEach(cmd => {
            if (cmd.type === 'sound') {
              this.debugPanel.logAudioEvent({
                frame: this.frameCount,
                slotId: cmd.slotId,
                soundId: cmd.soundId,
                channel: cmd.channel,
                note: cmd.note,
                frequency: cmd.frequency,
                duration: cmd.duration,
                envelope: cmd.envelope,
                volume: cmd.volume,
                mode: cmd.mode // for noise channel
              });
            }
          });
        }
      }
    }

    if (commands.gameOver === true) {
      this.handleGameOver();
    }
  }

  advanceMusic() {
    const notes = this.music.advance(this.lastDeltaTime);
    if (this.audioInitialized) {
      notes.forEach(note => this.audioManager.playMusicNote(note));
    }
  }

  stopMusic() {
    this.music.stop();
    this.audioManager.stopMusic();
  }

  showMessage(message, title = null) {
    // Store message to be displayed
    this.displayMessage = message;
    this.displayTitle = title;
    // Force a render to show the message
    this.render();
  }

  render() {
    // If there's a message to display, show it instead of game
    if (this.displayMessage && this.state.gameState === GameState.STOPPED) {
      this.renderMessageOverlay();
      return;
    }

    this.renderer.render(this.console);
    this.ctx.putImageData(this.frameImage, 0, 0);

    // Render leaderboard overlay when paused or game over
    if (this.state.gameState === GameState.PAUSED ||
        this.state.gameState === GameState.GAME_OVER) {
      this.renderLeaderboardOverlay();
    }
  }

  renderMessageOverlay() {
    // Semi-transparent dark overlay
    this.ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
    this.ctx.fillRect(0, 0, 128, 128);

    // Message box background
    this.ctx.fillStyle = '#2d2d2d';
    this.ctx.fillRect(0, 0, 128, 128);

    // Message box border (NES-style)
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, 128, 2); // Top
    this.ctx.fillRect(0, 126, 128, 2); // Bottom
    this.ctx.fillRect(0, 0, 2, 128); // Left
    this.ctx.fillRect(126, 0, 2, 128); // Right

    // Inner border
    this.ctx.fillStyle = '#424242';
    this.ctx.fillRect(2, 2, 124, 2); // Top
    this.ctx.fillRect(2, 124, 124, 2); // Bottom
    this.ctx.fillRect(2, 2, 2, 124); // Left
    this.ctx.fillRect(124, 2, 2, 124); // Right

    const centerX = 64;
    let yPos = 20;

    // Title if provided
    if (this.displayTitle) {
      renderCenteredBitmapText(this.ctx, this.displayTitle, centerX, yPos, '#ffff00', 1);
      yPos += 20;
    }

    // Message text, word-wrapped to the box; whatever doesn't fit is cut at the bottom border
    for (const line of wrapBitmapText(this.displayMessage, MESSAGE_WIDTH)) {
      if (yPos > MESSAGE_BOTTOM) break;
      renderCenteredBitmapText(this.ctx, line, centerX, yPos, '#ffffff', 1);
      yPos += 12;
    }
  }

  renderLeaderboardOverlay() {
    // Semi-transparent dark overlay
    this.ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
    this.ctx.fillRect(0, 0, 128, 128);

    // Leaderboard box background
    this.ctx.fillStyle = '#2d2d2d';
    this.ctx.fillRect(0, 0, 128, 128);

    // Leaderboard box border (NES-style)
    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillRect(0, 0, 128, 2); // Top
    this.ctx.fillRect(0, 126, 128, 2); // Bottom
    this.ctx.fillRect(0, 0, 2, 128); // Left
    this.ctx.fillRect(126, 0, 2, 128); // Right

    // Inner border
    this.ctx.fillStyle = '#424242';
    this.ctx.fillRect(2, 2, 124, 2); // Top
    this.ctx.fillRect(2, 124, 124, 2); // Bottom
    this.ctx.fillRect(2, 2, 2, 124); // Left
    this.ctx.fillRect(124, 2, 2, 124); // Right

    const centerX = 64;

    // Title - show "GAME OVER" if game over, otherwise "HIGH SCORES"
    if (this.state.gameState === GameState.GAME_OVER) {
      renderCenteredBitmapText(this.ctx, 'GAME OVER', centerX, 10, '#ff0000', 1);
      renderCenteredBitmapText(this.ctx, `SCORE: ${this.state.finalScore}`, centerX, 19, '#ffff00', 1);
    } else {
      renderCenteredBitmapText(this.ctx, 'HIGH SCORES', centerX, 10, '#ffff00', 1);
    }

    // High score message if available
    if (this.highScoreMessage) {
      const yPos = this.state.gameState === GameState.GAME_OVER ? 28 : 19;
      renderCenteredBitmapText(this.ctx, this.highScoreMessage, centerX, yPos, '#00ff00', 1);
    }

    // Render scores
    let startY = this.state.gameState === GameState.GAME_OVER ? 36 : 24;
    if (this.highScoreMessage) {
      startY += 10;
    }

    // Check if this is an unpublished game (leaderboard disabled)
    if (this.isPublished === false) {
      renderCenteredBitmapText(this.ctx, 'GAME', centerX, startY + 8, '#ffff00', 1);
      renderCenteredBitmapText(this.ctx, 'NOT SHARED', centerX, startY + 16, '#ffffff', 1);
    } else if (this.leaderboardLoading) {
      // Animate ellipsis every 20 frames (roughly 1/3 second at 60fps)
      this.loadingAnimationFrame = (this.loadingAnimationFrame + 1) % 80;
      const ellipsisCount = Math.floor(this.loadingAnimationFrame / 20);
      const dots = '.'.repeat(ellipsisCount);

      renderCenteredBitmapText(this.ctx, `LOADING${dots}`, centerX, startY + 15, '#ffff00', 1);
    } else if (this.leaderboardData.length === 0) {
      renderCenteredBitmapText(this.ctx, 'NO SCORES YET', centerX, startY + 15, '#ffffff', 1);
      renderCenteredBitmapText(this.ctx, 'BE THE FIRST!', centerX, startY + 25, '#ffffff', 1);
    } else {
      let yPos = startY;
      // Limit to 8 scores to fit within screen with TAP TO RESUME at bottom
      for (let i = 0; i < Math.min(this.leaderboardData.length, 8); i++) {
        const score = this.leaderboardData[i];
        const rank = i + 1;
        const medal = rank.toString();

        // Rank
        renderBitmapText(this.ctx, medal, 6, yPos, '#ffff00', 1);

        // Username (truncated if too long to prevent overlap with score)
        const maxUsernameLength = 6;
        const username = score.username.length > maxUsernameLength ?
          score.username.substring(0, maxUsernameLength) : score.username;
        renderBitmapText(this.ctx, username, 24, yPos, '#ffffff', 1);

        // Score (right-aligned, max 5 digits)
        let scoreText = score.score.toString();
        if (scoreText.length > 5) {
          scoreText = '99999';
        }
        const scoreWidth = scoreText.length * 8;
        renderBitmapText(this.ctx, scoreText, 122 - scoreWidth, yPos, '#00ff00', 1);

        yPos += 10;
      }
    }

    // Draw RESUME button if paused (not game over)
    if (this.state.gameState === GameState.PAUSED) {
      this.renderResumeButton();
    }

  }

  renderResumeButton() {
    // Just render "tap to resume" text without button styling
    const textY = 110;
    renderCenteredBitmapText(this.ctx, 'TAP TO RESUME', 64, textY, '#ffffff', 1);

    // Store bounds for click detection (lower half of screen)
    this.resumeButtonBounds = { x: 0, y: 100, width: 128, height: 28 };
  }

  isResumeButtonClicked(x, y) {
    if (!this.resumeButtonBounds) return false;
    const bounds = this.resumeButtonBounds;
    return x >= bounds.x && x <= bounds.x + bounds.width &&
           y >= bounds.y && y <= bounds.y + bounds.height;
  }

  clear() {
    this.ctx.clearRect(0, 0, 128, 128);
  }

  dispose() {
    if (this.updateFunction) {
      this.updateFunction.dispose();
      this.updateFunction = null;
    }

    if (this.vm) {
      this.vm.dispose();
      this.vm = null;
    }

    if (this.runtime) {
      this.runtime.dispose();
      this.runtime = null;
    }

    // Cleanup audio
    if (this.audioManager) {
      this.audioManager.cleanup();
    }

    this.QuickJS = null;
    this.gameDefinition = null;
    this.isInitialized = false;
  }

  // ==================== DEBUG PANEL INTEGRATION ====================

  getDebugData() {
    return {
      palette: this.state.palette || [],
      sprites: this.gameDefinition?.sprites || [],
      metadata: this.gameDefinition?.metadata || null,
      score: this.state.score,
      gameOver: this.state.gameState === GameState.GAME_OVER,
      frame: this.frameCount,
      scroll: this.console.scroll
    };
  }

  setDebugPanelRef(debugPanel) {
    this.debugPanel = debugPanel;
  }

  updateDebugPanel() {
    if (!this.debugPanel) return;

    // Update sprites and palette
    this.debugPanel.setGameResources(
      this.state.palette,
      this.gameDefinition?.sprites || []
    );
  }
}

let gameRunner = null;

export function getGameRunner(canvasId) {
  if (!gameRunner) {
    gameRunner = new GameRunner(canvasId);
  }
  return gameRunner;
}

export function disposeGameRunner() {
  if (gameRunner) {
    gameRunner.dispose();
    gameRunner = null;
  }
}