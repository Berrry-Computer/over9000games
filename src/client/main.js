import { navigateTo, showLoginPrompt } from "@devvit/web/client";
import { getGameRunner } from "./game-runner.js";
import { debugPanel } from "./debug-panel.js";
import { isSoundEnabled, setSoundEnabled } from "./audio/audio-manager.js";

const titleElement = document.getElementById("title");
const scoresListElement = document.getElementById("scores-list"); // Legacy, may be removed

// Game creation elements
const gameCreationElement = document.getElementById("game-creation");
const gamePublishingElement = document.getElementById("game-publishing");
const devMenuElement = document.getElementById("dev-menu");

const gameDescriptionElement = document.getElementById("game-description");
const publishTitleElement = document.getElementById("publish-title");
const highScoreCommentElement = document.getElementById("high-score-comment");
const commentMessageElement = document.getElementById("comment-message");

const generationStatusElement = document.getElementById("generation-status");
const publishingStatusElement = document.getElementById("publishing-status");
const commentStatusElement = document.getElementById("comment-status");

const publishCurrentButton = document.getElementById("btn-publish-current");
const editActionsElement = document.getElementById("edit-actions");
const gameCreationTitleElement = document.getElementById("game-creation-title");
const gameCreationSubtitleElement = document.getElementById("game-creation-subtitle");
const undoEditButton = document.getElementById("btn-undo-edit");
const redoEditButton = document.getElementById("btn-redo-edit");

// Draft list elements
const draftListModal = document.getElementById("draft-list-modal");
const draftListElement = document.getElementById("draft-list");

// Current game state
let currentGameData = null;
let isLoggedIn = false;
let isTestGame = false;

// Edit state management
let editHistory = {
  versions: [],
  currentIndex: -1
};
let isEditMode = false;

// Draft state management
let currentDraftId = null;
let draftSyncTimer = null;
const DRAFT_SYNC_DELAY = 2000; // Debounce draft saves by 2 seconds

let currentPostId = null;
let currentUsername = null;
let gameRunner;
let currentHighScores = [];

function initializeConsole() {
  try {
    gameRunner = getGameRunner("console-canvas");
    console.log("Game runner created");
    gameRunner.onGameLoaded = () => updateInfoLine();

    // Connect debug panel to game runner
    gameRunner.setDebugPanelRef(debugPanel);
  } catch (error) {
    console.error("Failed to initialize game runner:", error);
  }
}

async function fetchInitialData() {
  try {
    const response = await fetch("/api/init");
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    const data = await response.json();

    if (data.type === "homepage") {
      // Testbed mode - render test game gallery
      console.log("Testbed mode - rendering game gallery");
      renderHomepage(data.testGames);
    } else if (data.type === "init") {
      currentPostId = data.postId;
      currentUsername = data.username;
      currentHighScores = data.highScores;
      isLoggedIn = !!data.loggedIn;

      if (data.gameDefinition && data.gameDefinition.gameCode) {
        // Store the game data for restart functionality
        currentGameData = data.gameDefinition;

        // Load all games via QuickJS runner
        console.log("Loading initial game from Redis...");
        await gameRunner.loadCode(data.gameDefinition.gameCode, {
          isPublished: data.gameDefinition.isPublished
        });
        console.log("Game loaded and started successfully");
        updateEditButtonState(true); // Game exists, show "EDIT"
      } else {
        console.log("No game definition in init response");
        gameRunner.showMessage("Create a game\nto start!", "NO GAME");
        updateEditButtonState(false); // Show "CREATE" button

        // Check if there are any generating drafts that need recovery
        await recoverGeneratingDrafts();
      }

      // Back from logging in: reopen the form with what they typed before,
      // or save the score they logged in for
      reopenPromptAfterLogin();
      submitPendingScore().catch(err => console.error('Error saving score after login:', err));
    } else {
      console.error("Invalid response type from /api/init", data);
      gameRunner.showMessage("Failed to load\ngame data", "ERROR");
    }
  } catch (error) {
    console.error("Error fetching initial data:", error);
    gameRunner.showMessage("Connection error", "ERROR");
  }
}

function renderHomepage(testGames) {
  // Hide action buttons (not needed in homepage mode)
  document.querySelector(".action-bar").style.display = "none";

  // Create homepage UI
  const consoleScreen = document.getElementById("console-screen");
  consoleScreen.innerHTML = `
    <div class="testbed-homepage">
      <div class="homepage-header">
        <h1>RES-9000 TEST GAMES</h1>
        <p>Select a game to test font tile rendering</p>
      </div>
      <div class="test-game-gallery">
        ${testGames.map(game => `
          <div class="test-game-card" data-game="${game.name}">
            <h3>${game.title}</h3>
            <p>${game.description}</p>
            <button class="play-btn">PLAY</button>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  // Add click handlers for play buttons
  document.querySelectorAll('.test-game-card').forEach(card => {
    card.querySelector('.play-btn').addEventListener('click', () => {
      const gameName = card.dataset.game;
      loadTestGameFromHomepage(gameName);
    });
  });
}

async function loadTestGameFromHomepage(gameName) {
  // Restore normal UI
  const consoleScreen = document.getElementById("console-screen");
  consoleScreen.innerHTML = `
    <canvas id="console-canvas" width="128" height="128"></canvas>
    <canvas id="sprite-canvas" width="128" height="256" style="display: none;"></canvas>
  `;
  document.querySelector(".action-bar").style.display = "flex";

  // Reinitialize game runner with new canvases
  gameRunner = getGameRunner("console-canvas");
  gameRunner.onGameLoaded = () => updateInfoLine();

  // Load the test game
  await loadTestGame(gameName);
}




async function loadTestGame(gameName) {
  try {
    const request = { gameName };
    const response = await fetch("/api/game/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    console.log(`Received test game "${gameName}" from server:`, data.gameDefinition);

    if (data.type === "generate") {
      // Store the test game data just like generated games
      currentGameData = {
        ...data.gameDefinition,
        description: `Test game: ${gameName}`
      };

      // Load the raw game code directly into QuickJS
      await gameRunner.loadCode(data.gameDefinition.gameCode, {
        autoStart: true,
        isPublished: currentGameData.isPublished,
        isGenerated: false
      });
      updateEditButtonState(true); // Test game loaded, show "EDIT"
    }
  } catch (error) {
    console.error(`Error loading test game "${gameName}":`, error);
    gameRunner.showMessage(`Failed to load\ntest game`, "ERROR");
  }
}

async function submitScore(score) {
  console.log("submitScore called with:", score, "postId:", currentPostId, "username:", currentUsername, "isPublished:", currentGameData?.isPublished);

  // Skip score submission for unpublished games (generated games and test games)
  if (currentGameData?.isPublished === false) {
    console.log("Score submission skipped - unpublished game (leaderboard disabled)");
    return;
  }

  if (!currentPostId) {
    console.log("Score submission skipped - missing postId");
    return;
  }

  if (!isLoggedIn) {
    // Logged out: offer to log in and save this score, without stopping them from playing on
    if (score > 0) showLoginToSaveScore(score);
    return;
  }

  try {
    const request = { score };
    console.log("submitScore: sending request", request);
    const response = await fetch("/api/score/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });

    console.log("submitScore: response status", response.status);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    console.log("submitScore: response data", data);
    currentHighScores = data.highScores;

    if (data.isHighScore) {
      // Show high score message on leaderboard
      if (gameRunner) {
        gameRunner.setHighScoreMessage(`HIGH SCORE! #${data.newRank}`);
      }

      // Show comment prompt for high scores
      showHighScoreCommentPrompt(score, data.newRank);
    }

  } catch (error) {
    console.error("Error submitting score:", error);
  }
}

async function loadLeaderboard() {
  try {
    console.log("loadLeaderboard: fetching from /api/leaderboard");
    const response = await fetch("/api/leaderboard");
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data = await response.json();
    console.log("loadLeaderboard: received data", data);
    currentHighScores = data.highScores;
    console.log("loadLeaderboard: currentHighScores", currentHighScores);
    updateInfoLine();

    // Show leaderboard on game runner canvas
    if (gameRunner) {
      gameRunner.showLeaderboard(currentHighScores);
    }

  } catch (error) {
    console.error("Error loading leaderboard:", error);
    // Show error on game runner
    if (gameRunner) {
      gameRunner.showLeaderboard([]);
    }
  }
}

// Logged-out players get an optional button at game over. If they log in, the post
// reloads and the score from that run is submitted then.
const PENDING_SCORE_KEY = 'res9000:pendingScore';
const PENDING_SCORE_MAX_AGE_MS = 30 * 60 * 1000;
const loginScoreButton = document.getElementById("btn-login-score");
let scoreToSave = null;

function showLoginToSaveScore(score) {
  scoreToSave = score;
  if (loginScoreButton) loginScoreButton.style.display = "block";
}

function hideLoginToSaveScore() {
  scoreToSave = null;
  if (loginScoreButton) loginScoreButton.style.display = "none";
}

loginScoreButton?.addEventListener("click", (e) => {
  e.stopPropagation(); // a tap on the screen at game over restarts the game
  if (scoreToSave == null) return;
  localStorage.setItem(PENDING_SCORE_KEY, JSON.stringify({
    postId: currentPostId, score: scoreToSave, at: Date.now()
  }));
  showLoginPrompt();
});

// After logging in: submit the score they asked to save
async function submitPendingScore() {
  let pending = null;
  try {
    pending = JSON.parse(localStorage.getItem(PENDING_SCORE_KEY) || 'null');
  } catch {}
  if (!pending || !isLoggedIn) return;
  localStorage.removeItem(PENDING_SCORE_KEY);
  if (pending.postId !== currentPostId || Date.now() - pending.at > PENDING_SCORE_MAX_AGE_MS) return;
  await submitScore(pending.score);
}

// Shared restart logic - reloads game code to reset QuickJS VM
// Used by: RESTART button, Enter key, START button (when game over), canvas tap (when game over)
async function restartGame() {
  hideLoginToSaveScore();
  if (gameRunner && currentGameData?.gameCode) {
    // Reload the game code to completely reset the VM state
    await gameRunner.loadCode(currentGameData.gameCode, {
      autoStart: true,
      isPublished: currentGameData.isPublished,
      isGenerated: gameRunner.isGeneratedGame
    });
  }
}

// Expose functions globally for game runner access
window.loadLeaderboard = loadLeaderboard;
window.submitScore = submitScore;
window.restartCurrentGame = restartGame;  // Expose shared restart function

// What the player types into the create/edit form is kept in localStorage until a
// generation starts with it, so closing the form or logging in doesn't lose it
const PROMPT_KEY = 'res9000:prompt';

function loadSavedPrompt() {
  try {
    return JSON.parse(localStorage.getItem(PROMPT_KEY) || 'null');
  } catch {
    return null;
  }
}

function savePrompt(extra = {}) {
  const text = gameDescriptionElement.value;
  if (!text.trim()) {
    localStorage.removeItem(PROMPT_KEY);
    return;
  }
  localStorage.setItem(PROMPT_KEY, JSON.stringify({
    text, edit: isEditMode, postId: currentPostId, ...extra
  }));
}

function clearSavedPrompt() {
  localStorage.removeItem(PROMPT_KEY);
}

// The saved prompt belongs to this form if it's for the same mode (and the same game when editing)
function savedPromptFor(edit) {
  const saved = loadSavedPrompt();
  if (!saved || saved.edit !== edit) return null;
  if (edit && saved.postId !== currentPostId) return null;
  return saved;
}

// Keep what they typed, then let Reddit ask them to log in
function promptLogin(statusMessage) {
  if (gameCreationElement.style.display === "block") savePrompt({ afterLogin: true });
  if (statusMessage) showGenerationStatus(statusMessage, "error");
  showLoginPrompt();
}

function reopenPromptAfterLogin() {
  const saved = loadSavedPrompt();
  if (!saved?.afterLogin || !isLoggedIn) return;
  localStorage.setItem(PROMPT_KEY, JSON.stringify({ ...saved, afterLogin: false }));
  if (saved.edit) {
    if (saved.postId !== currentPostId || !currentGameData) return;
    startEditMode(); // fills in the saved text
  } else {
    showGameCreation();
  }
}

gameDescriptionElement?.addEventListener("input", () => savePrompt());

function showGameCreation() {
  // Set modal title based on mode
  if (isEditMode) {
    gameCreationTitleElement.textContent = "EDIT GAME";
    gameCreationSubtitleElement.textContent = "Describe your changes and AI will apply them!";
    gameDescriptionElement.placeholder = "make the snake move faster\nadd power-ups\nchange colors\nbigger sprites";
    editActionsElement.style.display = "block";
  } else {
    gameCreationTitleElement.textContent = "CREATE NEW GAME";
    gameCreationSubtitleElement.textContent = "Describe your game and AI will build it!";
    gameDescriptionElement.placeholder = "snake game with power-ups\npong with lasers\nplatformer with coins\nspace shooter with aliens";
    editActionsElement.style.display = "none";
  }

  // Bring back what they typed last time for this form
  if (!gameDescriptionElement.value) {
    const saved = savedPromptFor(isEditMode);
    if (saved) gameDescriptionElement.value = saved.text;
  }

  gameCreationElement.style.display = "block";
  document.body.classList.add("game-creation-active");
  gameDescriptionElement.focus();
}

function showDevMenu() {
  // If leaderboard is showing (paused or game over), close it instead of opening dev menu
  if (gameRunner && gameRunner.state &&
      (gameRunner.state.gameState === 'paused' || gameRunner.state.gameState === 'game_over')) {
    gameRunner.resumeGame();
    return;
  }

  devMenuElement.style.display = "block";
  document.body.classList.add("dev-menu-active");
}


function hideAllModals() {
  gameCreationElement.style.display = "none";
  gamePublishingElement.style.display = "none";
  devMenuElement.style.display = "none";
  highScoreCommentElement.style.display = "none";
  if (draftListModal) {
    draftListModal.style.display = "none";
  }
  const newGameConfirmElement = document.getElementById("new-game-confirm");
  if (newGameConfirmElement) {
    newGameConfirmElement.style.display = "none";
  }
  if (gameRunner) {
    gameRunner.hideLeaderboard();
  }

  document.body.classList.remove(
    "game-creation-active",
    "game-publishing-active",
    "dev-menu-active",
    "high-score-comment-active"
  );
  isEditMode = false;

  // Clear forms
  gameDescriptionElement.value = "";
  publishTitleElement.value = "";
  commentMessageElement.value = "";

  // Re-enable form elements
  gameDescriptionElement.disabled = false;
  publishTitleElement.disabled = false;
  commentMessageElement.disabled = false;

  const generateButton = document.getElementById("btn-generate-game");
  const publishButton = document.getElementById("btn-post-to-reddit");
  const commentButton = document.getElementById("btn-post-comment");

  if (generateButton) {
    generateButton.disabled = false;
    generateButton.classList.remove("disabled");
  }

  if (publishButton) {
    publishButton.disabled = false;
    publishButton.classList.remove("disabled");
  }

  if (commentButton) {
    commentButton.disabled = false;
    commentButton.classList.remove("disabled");
  }

  const skipButton = document.getElementById("btn-skip-comment");
  if (skipButton) {
    skipButton.disabled = false;
    skipButton.classList.remove("disabled");
  }

  // Hide status messages
  generationStatusElement.style.display = "none";
  publishingStatusElement.style.display = "none";
  commentStatusElement.style.display = "none";
}

function showNewGameConfirmation() {
  const newGameConfirmElement = document.getElementById("new-game-confirm");
  if (newGameConfirmElement) {
    newGameConfirmElement.style.display = "block";
  }
}

function hideNewGameConfirmation() {
  const newGameConfirmElement = document.getElementById("new-game-confirm");
  if (newGameConfirmElement) {
    newGameConfirmElement.style.display = "none";
  }
}

function confirmNewGame() {
  // Hide confirmation dialog
  hideNewGameConfirmation();

  // Close the edit modal
  hideAllModals();

  // Just open creation modal - history clearing happens when new game successfully generates
  // (keeps old game playable if user cancels or generation fails)
  showGameCreation();
}

function resetGameState() {
  currentGameData = null;
  if (editActionsElement) editActionsElement.style.display = "none";
  editHistory = { versions: [], currentIndex: -1 };
  isEditMode = false;
  updateEditButtons();
  updateShareButtonState();
}

function showGenerationStatus(message, type = "loading") {
  generationStatusElement.textContent = message;
  generationStatusElement.className = `status-message ${type}`;
  generationStatusElement.style.display = "block";
}

function showPublishingStatus(message, type = "loading") {
  publishingStatusElement.textContent = message;
  publishingStatusElement.className = `status-message ${type}`;
  publishingStatusElement.style.display = "block";
}

let currentJobId = null;
let pollInterval = null;

async function generateGame() {
  const description = gameDescriptionElement.value.trim();

  if (!description) {
    showGenerationStatus("Please describe your game!", "error");
    return;
  }

  // Disable form during generation
  const generateButton = document.getElementById("btn-generate-game");
  const cancelButton = document.getElementById("btn-cancel-creation");

  gameDescriptionElement.disabled = true;
  generateButton.disabled = true;
  generateButton.classList.add("disabled");

  try {
    const endpoint = isEditMode ? "/api/game/edit" : "/api/game/generate";
    const requestBody = isEditMode
      ? { description, previousGame: currentGameData, draftId: currentDraftId }
      : { description }; // Server will select model based on subreddit

    showGenerationStatus("Starting generation...", "loading");

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
    });

    if (response.status === 401) {
      promptLogin("Log in to create games. Your text is saved.");
      resetGenerationForm();
      return;
    }
    if (!response.ok) {
      // 429 (too many games this hour) comes with a message to show
      const body = await response.json().catch(() => null);
      throw new Error(body?.message || `Request failed: ${response.status}`);
    }

    const data = await response.json();

    if (data.type === "generate_async") {
      clearSavedPrompt();
      // Handle async job
      currentJobId = data.jobId;

      // Store draftId from server (draft created with 'generating' status)
      if (data.draftId) {
        currentDraftId = data.draftId;
        console.log(`Generation started, draft created: ${currentDraftId}`);
      }

      showGenerationStatus(
        `Queued for generation (${data.model}) • Est. ${data.estimatedTime}s`,
        "loading"
      );

      // Start polling for job completion
      startJobPolling(data.jobId);

    } else {
      // Handle any legacy sync responses (fallback)
      throw new Error("Expected async response but got sync");
    }

  } catch (error) {
    console.error("Error starting game generation:", error);
    showGenerationStatus(`Error: ${error.message}`, "error");

    // Re-enable form on error
    resetGenerationForm();
  }
}

function startJobPolling(jobId) {
  if (pollInterval) {
    clearInterval(pollInterval);
  }

  let polling = false;
  let failures = 0;
  const MAX_POLL_FAILURES = 5;
  pollInterval = setInterval(async () => {
    // A poll can take longer than the interval (smoke tests, tool calls); don't overlap them
    if (polling) return;
    polling = true;
    try {
      const response = await fetch(`/api/jobs/${jobId}`);

      if (!response.ok) {
        throw new Error(`Status check failed: ${response.status}`);
      }

      const jobData = await response.json();
      failures = 0;

      switch (jobData.status) {
        case 'queued':
          showGenerationStatus("Queued for processing...", "loading");
          break;

        case 'in_progress':
        case 'polling':
          const progress = jobData.progress || 0;
          const remaining = jobData.estimatedRemaining || '?';
          showGenerationStatus(
            jobData.reviewing
              ? "Game works! Checking how it looks..."
              : jobData.fixAttempts
              ? `Game didn't start, fixing (try ${jobData.fixAttempts})...`
              : jobData.toolRounds
              ? `Editing the game (step ${jobData.toolRounds})...`
              : `Generating with ${jobData.model}... ${progress}% • ${remaining}s remaining`,
            "loading"
          );
          break;

        case 'completed':
          clearInterval(pollInterval);
          pollInterval = null;
          currentJobId = null;

          console.log('Job completed with data:', jobData);
          console.log('Game definition exists?', !!jobData.gameDefinition);
          console.log('Game code exists?', !!jobData.gameDefinition?.gameCode);
          console.log('Game code type:', typeof jobData.gameDefinition?.gameCode);
          console.log('Game code length:', jobData.gameDefinition?.gameCode?.length);

          if (jobData.gameDefinition?.gameCode) {
            await handleGenerationComplete(jobData.gameDefinition);
          } else {
            console.error('No game code in response. Full response:', jobData);
            throw new Error("No game code in completed job");
          }
          break;

        case 'failed':
          clearInterval(pollInterval);
          pollInterval = null;
          currentJobId = null;

          showGenerationStatus(`Generation failed: ${jobData.error}`, "error");
          resetGenerationForm();
          break;

        default:
          console.log(`Unknown job status: ${jobData.status}`);
      }

    } catch (error) {
      console.error("Error polling job status:", error);

      // Keep going through a temporary network issue, but not forever
      if (++failures >= MAX_POLL_FAILURES && pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
        currentJobId = null;
        showGenerationStatus(`Lost track of the generation: ${error.message}`, "error");
        resetGenerationForm();
      }
    } finally {
      polling = false;
    }
  }, 3000); // Poll every 3 seconds
}

async function handleGenerationComplete(gameDefinition) {
  try {
    if (isEditMode) {
      // Store the edited game with the edit description
      currentGameData = {
        ...gameDefinition,
        description: gameDescriptionElement.value.trim()
      };

      // Save new version to history (will trigger draft sync)
      saveToEditHistory(currentGameData);
      updateEditButtons();

    } else {
      // Store the generated game and initialize edit history
      currentGameData = {
        ...gameDefinition,
        description: gameDescriptionElement.value.trim()
      };

      // Reset edit history (draft already created on server with 'generating' status)
      editHistory = { versions: [], currentIndex: -1 };

      // Save to local history and sync (this updates draft status to 'draft')
      saveToEditHistory(currentGameData);
      updateEditButtons();
    }

    // Load and show the game
    await showGeneratedGame();
    updateShareButtonState();
    updateEditButtonState(true); // Game now exists, show "EDIT"

  } catch (error) {
    console.error("Error handling completed generation:", error);
    showGenerationStatus(`Error loading game: ${error.message}`, "error");
    resetGenerationForm();
  }
}

function resetGenerationForm() {
  gameDescriptionElement.disabled = false;

  const generateButton = document.getElementById("btn-generate-game");
  generateButton.disabled = false;
  generateButton.classList.remove("disabled");

  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }

  currentJobId = null;
}

function cancelGeneration() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }

  if (currentJobId) {
    const jobId = currentJobId;
    const draftId = currentDraftId;
    const wasEdit = isEditMode;
    console.log(`Cancelling job ${jobId}`);
    currentJobId = null;

    // Stop the job on the server and take the draft out of "Generating..."
    (async () => {
      await fetch(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
      if (!draftId) return;
      if (wasEdit && editHistory.versions.length > 0) {
        await syncDraftToServer(); // back to the game as it was before the edit
      } else {
        await deleteDraft(draftId); // a new game that never got made
      }
    })().catch(err => console.error('Error cancelling generation:', err));
  }

  showGenerationStatus("Generation cancelled", "error");
  resetGenerationForm();
  savePrompt(); // the text is still in the box: keep it if they close the form
}

async function reloadGameInPlace() {
  try {
    // Load the game code without showing modals or status
    // Keep existing published/generated state
    await gameRunner.loadCode(currentGameData.gameCode, {
      autoStart: true,
      isPublished: currentGameData.isPublished,
      isGenerated: gameRunner.isGeneratedGame
    });
  } catch (error) {
    console.error("Error reloading game:", error);
  }
}

async function showGeneratedGame() {
  try {
    showGenerationStatus("Loading your game", "loading");

    // Log the full generated game code for debugging
    console.log("=== GENERATED GAME CODE START ===");
    console.log(currentGameData.gameCode);
    console.log("=== GENERATED GAME CODE END ===");
    console.log("Game code length:", currentGameData.gameCode?.length || "undefined");
    console.log("Game code type:", typeof currentGameData.gameCode);
    console.log("First 200 chars of code:", currentGameData.gameCode?.substring(0, 200));

    // Load the game into the main console with options
    await gameRunner.loadCode(currentGameData.gameCode, {
      autoStart: true,
      isPublished: currentGameData.isPublished,
      isGenerated: true
    });

    // Hide the creation modal and return to main view
    hideAllModals();

  } catch (error) {
    console.error("Error loading generated game:", error);
    showGenerationStatus(`Error loading game: ${error.message}`, "error");
  }
}


function showGamePublishing() {
  gamePublishingElement.style.display = "block";
  document.body.classList.add("game-publishing-active");
  publishTitleElement.focus();

  // Use game metadata title as default (editable)
  if (!publishTitleElement.value) {
    const metadataTitle = gameRunner?.gameDefinition?.metadata?.title;
    publishTitleElement.value = metadataTitle || 'New Game';
  }
}

function showGamePublishingFromMain() {
  if (!gameRunner || !gameRunner.isGeneratedGame || !currentGameData) {
    return;
  }

  showGamePublishing();
}

async function publishGameToReddit() {
  const title = publishTitleElement.value.trim();

  if (!title) {
    showPublishingStatus("Please give your game a title!", "error");
    return;
  }

  // Disable form during publishing
  const publishButton = document.getElementById("btn-post-to-reddit");

  publishTitleElement.disabled = true;
  publishButton.disabled = true;
  publishButton.classList.add("disabled");

  try {
    showPublishingStatus("Creating Reddit post", "loading");

    // Use metadata description (AI-generated game description) for post content
    const metadataDescription = gameRunner?.gameDefinition?.metadata?.description || '';

    const response = await fetch("/api/post/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        gameDescription: metadataDescription,
        gameCode: currentGameData.gameCode
      }),
    });

    if (response.status === 401) {
      showLoginPrompt();
      throw new Error("Log in to post your game");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || `Post creation failed: ${response.status}`);
    }

    const postData = await response.json();

    if (postData.success) {
      showPublishingStatus(`Game posted successfully! Redirecting to post`, "success");

      // Delete the draft since it's now published
      if (currentDraftId) {
        try {
          await deleteDraft(currentDraftId);
          console.log(`Deleted draft ${currentDraftId} after publishing`);
        } catch (err) {
          console.error('Failed to delete draft after publishing:', err);
        }
      }

      // Redirect to the new post after 2 seconds
      setTimeout(() => {
        navigateTo(postData.postUrl);
      }, 2000);
    } else {
      throw new Error(postData.error || "Failed to create post");
    }

  } catch (error) {
    console.error("Error publishing game:", error);
    showPublishingStatus(`Error: ${error.message}`, "error");

    // Re-enable form on error
    publishTitleElement.disabled = false;
    publishButton.disabled = false;
    publishButton.classList.remove("disabled");
  }
}

// High Score Comment Functions
let pendingCommentScore = null;

function showHighScoreCommentPrompt(score, rank) {
  // Update modal title and subtitle
  const titleElement = document.getElementById("high-score-title");
  const subtitleElement = document.getElementById("high-score-subtitle");

  if (titleElement) {
    titleElement.textContent = `HIGH SCORE! #${rank}`;
  }
  if (subtitleElement) {
    subtitleElement.textContent = `Share your score of ${score}? It's posted from your account.`;
  }

  pendingCommentScore = score;
  commentMessageElement.value = "";
  commentMessageElement.placeholder = "Optional. Leave empty to reply under the high scores thread.";

  // Show the modal
  highScoreCommentElement.style.display = "block";
  document.body.classList.add("high-score-comment-active");
  commentMessageElement.focus();
}

function showCommentStatus(message, type = "loading") {
  commentStatusElement.textContent = message;
  commentStatusElement.className = `status-message ${type}`;
  commentStatusElement.style.display = "block";
}

async function postHighScoreComment() {
  const message = commentMessageElement.value.trim();

  // Disable form during submission
  const commentButton = document.getElementById("btn-post-comment");
  const skipButton = document.getElementById("btn-skip-comment");

  commentMessageElement.disabled = true;
  commentButton.disabled = true;
  commentButton.classList.add("disabled");
  skipButton.disabled = true;

  try {
    showCommentStatus("Posting comment...", "loading");

    const response = await fetch("/api/comment/post", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, score: pendingCommentScore }),
    });

    if (!response.ok) {
      throw new Error(`Failed to post comment: ${response.status}`);
    }

    const data = await response.json();

    if (data.success) {
      showCommentStatus("Comment posted successfully!", "success");

      // Close modal after 1.5 seconds and reload leaderboard
      setTimeout(async () => {
        hideAllModals();
        // Reload leaderboard to show updated scores
        await loadLeaderboard();
      }, 1500);
    } else {
      throw new Error(data.message || "Failed to post comment");
    }

  } catch (error) {
    console.error("Error posting comment:", error);
    showCommentStatus(`Error: ${error.message}`, "error");

    // Re-enable form on error
    commentMessageElement.disabled = false;
    commentButton.disabled = false;
    commentButton.classList.remove("disabled");
    skipButton.disabled = false;
  }
}


// Event Listeners
document.getElementById("btn-new-game")?.addEventListener("click", () => {
  showGameCreation();
});

// RESTART button uses shared restart logic
document.getElementById("btn-restart-game")?.addEventListener("click", async (e) => {
  const button = e.currentTarget;
  if (button.disabled) return;

  button.disabled = true;
  try {
    await restartGame();
  } finally {
    button.disabled = false;
  }
});

// START button handler - uses shared pause/resume logic
document.getElementById("btn-pause")?.addEventListener("click", async (e) => {
  const button = e.currentTarget;
  if (button.disabled) return;

  button.disabled = true;
  try {
    await handlePauseResume();
  } finally {
    button.disabled = false;
  }
});

// Update edit button text based on whether game exists
function updateEditButtonState(hasGame) {
  const btn = document.getElementById("btn-edit-game");
  if (btn) {
    btn.textContent = hasGame ? "EDIT" : "CREATE";
  }
}

// Update share button disabled state
function updateShareButtonState() {
  // Only generated games can be shared
  const canShare = gameRunner && gameRunner.isGeneratedGame && currentGameData;

  const btn = document.getElementById("btn-publish-current");
  if (btn) {
    btn.disabled = !canShare;
    btn.classList.toggle("disabled", !canShare);
  }
}

// Handle post button
const handleShare = () => {
  // Guard: only allow sharing generated games (button should be disabled anyway)
  if (!gameRunner || !gameRunner.isGeneratedGame || !currentGameData) {
    return;
  }

  // pauseGame now auto-shows leaderboard by default
  if (gameRunner) {
    gameRunner.pauseGame();
  }
  showGamePublishing();
};
document.getElementById("btn-publish-current")?.addEventListener("click", handleShare);

// Sound is off until the player turns it on, and they can turn it off again at any time
const soundButton = document.getElementById("btn-sound");
const SPEAKER_ON = '<svg viewBox="0 0 8 8" aria-hidden="true"><path fill="currentColor" d="M3 1h1v6H3V6H2V5H0V3h2V2h1zM5 2h1v1h1v2H6v1H5V5h1V3H5z"/></svg>';
const SPEAKER_OFF = '<svg viewBox="0 0 8 8" aria-hidden="true"><path fill="currentColor" d="M3 1h1v6H3V6H2V5H0V3h2V2h1zM5 3h1v1h1V3h1v1H7v1h1v1H7V5H6v1H5V5h1V4H5z"/></svg>';
function renderSoundButton(on) {
  if (!soundButton) return;
  soundButton.innerHTML = on ? SPEAKER_ON : SPEAKER_OFF;
  const label = on ? "Sound on" : "Sound off";
  soundButton.title = label;
  soundButton.setAttribute("aria-label", label);
  soundButton.classList.toggle("on", on);
  soundButton.setAttribute("aria-pressed", String(on));
}

// Title and best score above the screen
const infoTitleElement = document.getElementById("info-title");
const infoBestElement = document.getElementById("info-best");
function updateInfoLine() {
  const title = gameRunner?.gameDefinition?.metadata?.title || "";
  if (infoTitleElement) infoTitleElement.textContent = title.toUpperCase();
  const best = currentHighScores?.[0]?.score;
  if (infoBestElement) {
    infoBestElement.innerHTML = best ? `BEST <b>${Number(best).toLocaleString("en-US")}</b>` : "";
  }
}
renderSoundButton(isSoundEnabled());
soundButton?.addEventListener("click", () => {
  const on = !isSoundEnabled();
  if (gameRunner?.audioManager) {
    gameRunner.audioManager.setEnabled(on);
  } else {
    setSoundEnabled(on);
  }
  renderSoundButton(on);
});

// Helper function to check if click is on action buttons
function isClickOnControlButton(target) {
  return target.closest(
    "#btn-edit-game, #btn-publish-current, #btn-restart-game, #btn-menu"
  );
}

// Shared pause/resume/restart logic for START button and canvas tap
async function handlePauseResume() {
  if (!gameRunner) return;

  console.log('[handlePauseResume] State:', {
    gameState: gameRunner.state.gameState
  });

  // Restart game if it's over (uses shared restart logic)
  if (gameRunner.state.gameState === 'game_over') {
    console.log('[handlePauseResume] Restarting game (game over)');
    await restartGame();
    return;
  }

  // Resume if paused
  if (gameRunner.state.gameState === 'paused') {
    console.log('[handlePauseResume] Resuming game (paused)');
    gameRunner.resumeGame();
  } else {
    // Pause and show leaderboard
    console.log('[handlePauseResume] Pausing game');
    gameRunner.pauseGame();

    // Use existing loadLeaderboard function to fetch and display
    await loadLeaderboard();
  }
}

// Console screen tap to pause/resume and show leaderboard
const consoleScreen = document.getElementById("console-screen");
consoleScreen?.addEventListener("click", async (e) => {
  // Auto-enable audio on any console tap
  if (gameRunner?.audioManager) {
    gameRunner.audioManager.tryResume();
  }

  // Check if click is on control buttons - don't handle if clicking those
  if (isClickOnControlButton(e.target)) {
    return; // Let button handlers take over
  }

  // Use shared pause/resume logic
  await handlePauseResume();
});

// Document-wide tap outside console also resumes (except control buttons)
document.addEventListener("click", (e) => {
  if (!gameRunner || gameRunner.state.gameState === 'game_over') return;

  // Don't handle if already handled by console-screen
  if (consoleScreen?.contains(e.target)) {
    return;
  }

  // Don't resume on control buttons
  if (isClickOnControlButton(e.target)) {
    return;
  }

  // Don't resume if clicking inside modals/menus
  const inModal = e.target.closest(
    ".game-creation, .game-publishing, .dev-menu, .prompt-modal"
  );
  if (inModal) {
    return;
  }

  // Only resume if paused (tapping outside to dismiss leaderboard)
  if (gameRunner.state.gameState === 'paused') {
    gameRunner.resumeGame();
  }
}, true); // Use capture phase to catch clicks early

document.getElementById("btn-menu")?.addEventListener("click", showDevMenu);
document.getElementById("btn-close-dev-menu")?.addEventListener("click", hideAllModals);

// Game creation flow event listeners
document.getElementById("btn-generate-game")?.addEventListener("click", generateGame);
document.getElementById("btn-cancel-creation")?.addEventListener("click", () => {
  // Cancel generation if in progress
  if (currentJobId && pollInterval) {
    cancelGeneration();
  } else {
    hideAllModals();
  }
});

// Game publishing event listeners
document.getElementById("btn-post-to-reddit")?.addEventListener("click", publishGameToReddit);
document.getElementById("btn-back-to-game")?.addEventListener("click", hideAllModals);


// Test game buttons
// Simple movement test removed - not scorable

document.getElementById("btn-test-pong")?.addEventListener("click", () => {
  hideAllModals();
  loadTestGame("pong");
});

document.getElementById("btn-test-platformer")?.addEventListener("click", () => {
  hideAllModals();
  loadTestGame("platformer");
});


// Game preview event listeners
document.getElementById("btn-play-preview")?.addEventListener("click", () => {
  if (previewGameRunner) {
    previewGameRunner.startGame();
  }
});
document.getElementById("btn-regenerate")?.addEventListener("click", () => {
  // Regenerate with same description
  generateGame();
});
document.getElementById("btn-modify")?.addEventListener("click", showGameModification);
document.getElementById("btn-start-over")?.addEventListener("click", () => {
  hideAllModals();
  showGameCreation();
});
document.getElementById("btn-love-it")?.addEventListener("click", showGamePublishing);

// Game modification event listeners (removed - buttons don't exist in current UI)

// High score comment event listeners
document.getElementById("btn-post-comment")?.addEventListener("click", postHighScoreComment);
document.getElementById("btn-skip-comment")?.addEventListener("click", async () => {
  hideAllModals();
  // Show leaderboard when skipping comment
  await loadLeaderboard();
});

// Edit control event listeners
const handleEdit = async () => {
  // If no game exists, check for drafts first
  if (!currentGameData) {
    const drafts = await fetchDraftList();
    if (drafts?.length > 0) {
      await showDraftList();
    } else {
      showGameCreation();
    }
    return;
  }

  if (gameRunner) {
    // pauseGame now auto-shows leaderboard by default
    gameRunner.pauseGame();
  }
  startEditMode();
};
document.getElementById("btn-edit-game")?.addEventListener("click", handleEdit);
document.getElementById("btn-undo-edit")?.addEventListener("click", undoEdit);
document.getElementById("btn-redo-edit")?.addEventListener("click", redoEdit);
document.getElementById("btn-new-game-edit")?.addEventListener("click", showNewGameConfirmation);

// New game confirmation listeners
document.getElementById("btn-confirm-new-game")?.addEventListener("click", confirmNewGame);
document.getElementById("btn-cancel-new-game")?.addEventListener("click", hideNewGameConfirmation);

// Draft list listeners
document.getElementById("btn-close-drafts")?.addEventListener("click", hideDraftList);
document.getElementById("btn-new-draft")?.addEventListener("click", () => {
  hideDraftList();
  showGameCreation();
});
document.getElementById("btn-show-drafts")?.addEventListener("click", () => {
  hideAllModals();
  showDraftList();
});

// Custom game event for score submission
document.addEventListener("gameOver", (event) => {
  const finalScore = event.detail.score;
  submitScore(finalScore);
});


// Game over events are now handled via canvas overlay instead of modal

// Mobile keyboard handling
function setupMobileKeyboardHandling() {
  // Re-query on each call since elements might be added dynamically
  const textInputs = document.querySelectorAll('textarea, input[type="text"]');

  textInputs.forEach(input => {
    input.addEventListener('focus', () => {
      // Add class to detect keyboard visibility
      setTimeout(() => {
        const modal = input.closest('.game-creation, .game-modification, .game-publishing');
        if (modal) {
          modal.classList.add('keyboard-visible');
        }
      }, 300); // Wait for keyboard animation
    });

    input.addEventListener('blur', () => {
      // Remove keyboard visibility class
      const modal = input.closest('.game-creation, .game-modification, .game-publishing');
      if (modal) {
        modal.classList.remove('keyboard-visible');
      }
    });

    // Add Cmd+Enter / Ctrl+Enter handler to submit the parent form
    input.addEventListener('keydown', (e) => {
      const isAcceptShortcut = e.key === 'Enter' && (e.metaKey || e.ctrlKey);
      if (!isAcceptShortcut) return;

      e.preventDefault();

      // Find which modal this input belongs to and trigger appropriate action
      if (input === gameDescriptionElement) {
        const generateButton = document.getElementById('btn-generate-game');
        if (generateButton && !generateButton.disabled) {
          generateButton.click();
        }
      } else if (input === publishTitleElement) {
        const publishButton = document.getElementById('btn-post-to-reddit');
        if (publishButton && !publishButton.disabled) {
          publishButton.click();
        }
      } else if (input === commentMessageElement) {
        const commentButton = document.getElementById('btn-post-comment');
        if (commentButton && !commentButton.disabled) {
          commentButton.click();
        }
      }
    });
  });

  // Handle visual viewport changes (modern approach)
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      const focusedElement = document.activeElement;
      if (focusedElement && (focusedElement.tagName === 'TEXTAREA' || focusedElement.tagName === 'INPUT')) {
        const modal = focusedElement.closest('.game-creation, .game-modification, .game-publishing');
        if (modal) {
          if (window.visualViewport.height < window.innerHeight * 0.8) {
            modal.classList.add('keyboard-visible');
          } else {
            modal.classList.remove('keyboard-visible');
          }
        }
      }
    });
  }
}

// Edit history management
function saveToEditHistory(gameData) {
  // Remove any versions after current index (when doing undo then new edit)
  editHistory.versions = editHistory.versions.slice(0, editHistory.currentIndex + 1);

  // Add new version
  editHistory.versions.push(JSON.parse(JSON.stringify(gameData)));
  editHistory.currentIndex = editHistory.versions.length - 1;

  // Keep only last 10 versions to save memory
  if (editHistory.versions.length > 10) {
    editHistory.versions.shift();
    editHistory.currentIndex--;
  }

  // Save to localStorage (backup) and schedule server sync
  localStorage.setItem('editHistory', JSON.stringify(editHistory));
  scheduleDraftSync();
}

function updateEditButtons() {
  const canUndo = editHistory.currentIndex > 0;
  const canRedo = editHistory.currentIndex < editHistory.versions.length - 1;

  if (undoEditButton) {
    undoEditButton.disabled = !canUndo;
    undoEditButton.classList.toggle("disabled", !canUndo);
  }
  if (redoEditButton) {
    redoEditButton.disabled = !canRedo;
    redoEditButton.classList.toggle("disabled", !canRedo);
  }
}

function undoEdit() {
  if (editHistory.currentIndex > 0) {
    editHistory.currentIndex--;
    currentGameData = JSON.parse(JSON.stringify(editHistory.versions[editHistory.currentIndex]));
    updateEditButtons();
    localStorage.setItem('editHistory', JSON.stringify(editHistory));
    scheduleDraftSync();

    // Show the prompt that will take you to the NEXT version (not the prompt that created current version)
    const nextVersion = editHistory.versions[editHistory.currentIndex + 1];
    gameDescriptionElement.value = nextVersion?.description || currentGameData.description || "";

    // Reload the game with previous version (keep modal open)
    reloadGameInPlace();
  }
}

function redoEdit() {
  if (editHistory.currentIndex < editHistory.versions.length - 1) {
    editHistory.currentIndex++;
    currentGameData = JSON.parse(JSON.stringify(editHistory.versions[editHistory.currentIndex]));
    updateEditButtons();
    localStorage.setItem('editHistory', JSON.stringify(editHistory));
    scheduleDraftSync();

    // Show the prompt that created this version (the one we just redid to)
    gameDescriptionElement.value = currentGameData.description || "";

    // Reload the game with next version (keep modal open)
    reloadGameInPlace();
  }
}

function startEditMode() {
  if (!currentGameData) {
    return;
  }

  isEditMode = true;

  // Initialize edit history if starting fresh (editing existing game)
  if (editHistory.versions.length === 0) {
    saveToEditHistory(currentGameData);
  }

  updateEditButtons();
  showGameCreation();
}

// ============================================================
// Draft Management
// ============================================================

/**
 * Create a new draft on the server after game generation
 */
async function createDraft(gameData) {
  const response = await fetch('/api/drafts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: gameData.metadata?.title || 'Untitled Game',
      description: gameData.description || '',
      gameData: {
        gameCode: gameData.gameCode,
        description: gameData.description,
        metadata: gameData.metadata
      }
    })
  });

  if (!response.ok) {
    throw new Error(`Failed to create draft: ${response.status}`);
  }

  const result = await response.json();
  currentDraftId = result.draftId;
  console.log(`Created draft: ${currentDraftId}`);
  return result;
}

/**
 * Sync edit history to server (debounced)
 */
function scheduleDraftSync() {
  if (!currentDraftId) return;

  if (draftSyncTimer) {
    clearTimeout(draftSyncTimer);
  }

  draftSyncTimer = setTimeout(syncDraftToServer, DRAFT_SYNC_DELAY);
}

/**
 * Immediately sync draft to server
 */
async function syncDraftToServer() {
  if (!currentDraftId || editHistory.versions.length === 0) return;

  // Get title from current version's metadata
  const currentVersion = editHistory.versions[editHistory.currentIndex];
  const title = currentVersion?.metadata?.title;

  const response = await fetch(`/api/drafts/${currentDraftId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      versions: editHistory.versions,
      currentIndex: editHistory.currentIndex,
      title,
      status: 'draft' // Mark as 'draft' (clears 'generating' status)
    })
  });

  if (!response.ok) {
    throw new Error(`Failed to sync draft: ${response.status}`);
  }

  console.log(`Draft synced: ${currentDraftId}`);
}

/**
 * Fetch a draft from the server without changing the current game
 */
async function fetchDraft(draftId) {
  const response = await fetch(`/api/drafts/${draftId}`);
  if (!response.ok) {
    throw new Error(`Failed to load draft: ${response.status}`);
  }
  return response.json();
}

/**
 * Make a fetched draft the current one (edit history and current game)
 */
function applyDraft(draft) {
  currentDraftId = draft.id;

  // Restore edit history
  editHistory.versions = draft.versions || [];
  editHistory.currentIndex = draft.currentIndex;

  // Set current game data from current version
  if (editHistory.versions.length > 0 && editHistory.currentIndex >= 0) {
    currentGameData = JSON.parse(JSON.stringify(
      editHistory.versions[editHistory.currentIndex]
    ));
  }

  console.log(`Loaded draft: ${draft.id} with ${editHistory.versions.length} versions`);
}

/**
 * Load a draft from the server
 */
async function loadDraft(draftId) {
  const draft = await fetchDraft(draftId);
  applyDraft(draft);
  return draft;
}

/**
 * Fetch list of user's drafts
 */
async function fetchDraftList() {
  const response = await fetch('/api/drafts');
  if (response.status === 401) {
    return null; // logged out: no drafts
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch drafts: ${response.status}`);
  }

  const data = await response.json();
  return data.drafts || [];
}

/**
 * Delete a draft
 */
async function deleteDraft(draftId) {
  const response = await fetch(`/api/drafts/${draftId}`, {
    method: 'DELETE'
  });

  if (!response.ok) {
    throw new Error(`Failed to delete draft: ${response.status}`);
  }

  if (currentDraftId === draftId) {
    currentDraftId = null;
  }

  console.log(`Deleted draft: ${draftId}`);
}

/**
 * Mark current draft as published
 */
async function markDraftPublished(postId) {
  if (!currentDraftId) return;

  const response = await fetch(`/api/drafts/${currentDraftId}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ postId })
  });

  if (!response.ok) {
    throw new Error(`Failed to mark draft as published: ${response.status}`);
  }

  console.log(`Draft ${currentDraftId} marked as published`);
}

/**
 * Check for and recover any drafts that were generating when the page closed
 */
async function recoverGeneratingDrafts() {
  try {
    const drafts = await fetchDraftList() || [];
    const generatingDrafts = drafts.filter(d => d.status === 'generating' && d.jobId);

    for (const draft of generatingDrafts) {
      try {
        // Only take over the screen for generations started in this post
        if (await resumeGeneratingDraft(draft.id, { onlyThisPost: true })) {
          return; // Only recover one at a time
        }
      } catch (err) {
        console.error(`Error recovering draft ${draft.id}:`, err);
      }
    }
  } catch (error) {
    console.error('Error checking for generating drafts:', error);
  }
}

/**
 * Show the draft list modal
 */
async function showDraftList() {
  const drafts = await fetchDraftList();
  if (!drafts) {
    promptLogin();
    return;
  }
  renderDraftList(drafts);
  draftListModal.style.display = "block";
}

/**
 * Hide the draft list modal
 */
function hideDraftList() {
  draftListModal.style.display = "none";
}

/**
 * Render drafts in the list
 */
function renderDraftList(drafts) {
  if (!drafts.length) {
    draftListElement.innerHTML = '<div class="draft-empty">No drafts yet</div>';
    return;
  }

  draftListElement.innerHTML = drafts.map(draft => {
    const isGenerating = draft.status === 'generating';
    const statusClass = isGenerating ? ' draft-item-generating' : '';
    const title = isGenerating ? 'Generating...' : escapeHtml(draft.title);
    const meta = isGenerating ? 'In progress' : formatTimeAgo(draft.updatedAt);

    return `
      <div class="draft-item${statusClass}" data-draft-id="${draft.id}" data-status="${draft.status}">
        <div class="draft-item-info">
          <div class="draft-item-title">${title}</div>
          <div class="draft-item-meta">${meta}</div>
        </div>
        <button class="draft-item-delete" data-draft-id="${draft.id}">X</button>
      </div>
    `;
  }).join('');

  // Add click handlers
  draftListElement.querySelectorAll('.draft-item').forEach(item => {
    item.addEventListener('click', async (e) => {
      if (e.target.classList.contains('draft-item-delete')) return;
      const draftId = item.dataset.draftId;
      const status = item.dataset.status;

      if (status === 'generating') {
        // Resume generating draft
        await resumeGeneratingDraft(draftId);
      } else {
        await selectDraft(draftId);
      }
    });
  });

  draftListElement.querySelectorAll('.draft-item-delete').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const draftId = btn.dataset.draftId;
      await deleteDraft(draftId);
      await showDraftList(); // Refresh list
    });
  });
}

/**
 * Resume a generating draft: show the finished game, keep polling a running job,
 * or fall back to the draft's saved game when the job failed or is gone.
 * With onlyThisPost (startup recovery) it changes nothing unless the job was
 * started in this post and is still running or finished. Returns true if it
 * showed the generation or its result.
 */
async function resumeGeneratingDraft(draftId, { onlyThisPost = false } = {}) {
  try {
    const draft = await fetchDraft(draftId);

    let jobData = null;
    if (draft.jobId) {
      const response = await fetch(`/api/jobs/${draft.jobId}`);
      if (response.ok) {
        jobData = await response.json();
      } else {
        console.log(`Job ${draft.jobId} for draft ${draftId} unavailable: ${response.status}`);
      }
    }

    const completed = jobData?.status === 'completed' && jobData.gameDefinition?.gameCode;
    const running = ['queued', 'polling', 'in_progress'].includes(jobData?.status);

    if (onlyThisPost && !(jobData?.fromThisPost && (completed || running))) {
      return false;
    }

    hideDraftList();
    applyDraft(draft);
    // An edit job keeps the draft's earlier versions; its result is appended to them
    const hasVersions = editHistory.versions.length > 0;

    if (completed) {
      isEditMode = hasVersions;
      currentGameData = {
        ...jobData.gameDefinition,
        description: draft.description
      };
      saveToEditHistory(currentGameData); // the sync marks the draft as 'draft' again
      updateEditButtons();
      await showGeneratedGame();
      updateShareButtonState();
      updateEditButtonState(true);
      console.log(`Recovered completed game from draft ${draftId}`);
      return true;
    }

    if (running) {
      isEditMode = hasVersions;
      currentJobId = draft.jobId;
      gameDescriptionElement.value = draft.description || '';
      showGameCreation();
      gameDescriptionElement.disabled = true;
      const generateButton = document.getElementById("btn-generate-game");
      generateButton.disabled = true;
      generateButton.classList.add("disabled");
      showGenerationStatus(`Resuming generation (${jobData.model || 'AI'})...`, "loading");
      startJobPolling(draft.jobId);
      return true;
    }

    // The job failed or is gone
    const reason = jobData?.status === 'failed' ? "Generation failed" : "Generation expired";
    if (hasVersions) {
      // An edit that didn't finish: open the game as it was, and stop showing it as generating
      await selectDraft(draftId, draft);
      await syncDraftToServer().catch(err => console.error('Error clearing generating status:', err));
    } else {
      // Nothing was ever generated: drop the empty draft so it doesn't stay "Generating..."
      gameRunner.showMessage(`${reason}\nTry again`, "ERROR");
      await deleteDraft(draftId).catch(err => console.error('Error deleting failed draft:', err));
    }
    return false;
  } catch (error) {
    console.error('Error resuming generating draft:', error);
    if (!onlyThisPost) gameRunner.showMessage("Error resuming\ngeneration", "ERROR");
    return false;
  }
}

/**
 * Select and load a draft
 */
async function selectDraft(draftId, fetched = null) {
  const draft = fetched || await loadDraft(draftId);
  if (!draft) return;
  if (fetched) applyDraft(fetched);

  hideDraftList();

  // Load the game
  if (currentGameData?.gameCode) {
    await gameRunner.loadCode(currentGameData.gameCode, {
      isPublished: false,
      isGenerated: true  // Drafts are generated games, allow posting
    });
    updateEditButtons();
    updateEditButtonState(true);
    updateShareButtonState();
  }
}

/**
 * Format timestamp as relative time
 */
function formatTimeAgo(timestamp) {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);

  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

/**
 * Escape HTML to prevent XSS
 */
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// Check for force_mobile URL parameter to show touch controls on desktop
function checkForceMobileFlag() {
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('force_mobile') === 'true' || urlParams.get('force_mobile') === '1') {
    document.body.classList.add('force-mobile');
    console.log('🎮 Force mobile mode enabled - touch controls visible on desktop');
  }
}

// Global ESC key handler to close/cancel modals
function setupEscapeKeyHandler() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;

    // Check which modal is open first (priority order)
    // For high score comment modal, always close immediately (even if textarea is focused)
    if (highScoreCommentElement && highScoreCommentElement.style.display !== 'none') {
      // Skip comment
      const skipButton = document.getElementById('btn-skip-comment');
      if (skipButton && !skipButton.disabled) {
        skipButton.click();
        e.preventDefault();
      }
      return;
    }

    // For other modals, check if typing in an input/textarea first
    const activeElement = document.activeElement;
    if (activeElement && (
      activeElement.tagName === 'INPUT' ||
      activeElement.tagName === 'TEXTAREA'
    )) {
      // Just blur the input, don't close modal
      activeElement.blur();
      e.preventDefault();
      return;
    }

    // Check which modal is open and close it (in priority order)
    if (gameCreationElement && gameCreationElement.style.display !== 'none') {
      // Cancel game creation/editing
      const cancelButton = document.getElementById('btn-cancel-creation');
      if (cancelButton && !cancelButton.disabled) {
        cancelButton.click();
        e.preventDefault();
      }
    } else if (gamePublishingElement && gamePublishingElement.style.display !== 'none') {
      // Back from publishing
      const backButton = document.getElementById('btn-back-to-game');
      if (backButton && !backButton.disabled) {
        backButton.click();
        e.preventDefault();
      }
    } else if (devMenuElement && devMenuElement.style.display !== 'none') {
      // Close dev menu
      hideAllModals();
      e.preventDefault();
    } else {
      const newGameConfirmElement = document.getElementById('new-game-confirm');
      if (newGameConfirmElement && newGameConfirmElement.style.display !== 'none') {
        // Cancel new game confirmation
        hideNewGameConfirmation();
        e.preventDefault();
      }
    }
  });
}

// Initialize everything
checkForceMobileFlag();
initializeConsole();
fetchInitialData();
setupMobileKeyboardHandling();
setupEscapeKeyHandler();
updateShareButtonState();