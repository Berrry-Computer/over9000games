import express from "express";
import {
  createServer,
  context,
  getServerPort,
  media,
  reddit,
  redis,
  settings,
} from "@devvit/web/server";
import { createPost } from "./core/post.js";
import { JobManager } from "./job-manager.js";
import { DraftManager } from "./draft-manager.js";
import { getTestGameCode, getAvailableTestGames } from "../shared/test-games/server-loader.js";
import { generateScreenshot } from "./screenshot-renderer.js";
import { runCodeTools, MAX_TOOL_ROUNDS } from "../shared/code-tools.js";
import { SAMPLE_FILES } from "../shared/game-prompt.js";

const app = express();

// Initialize job manager
const jobManager = new JobManager(redis);

// Initialize draft manager
const draftManager = new DraftManager(redis);

// Follow-up turns allowed when a generated game fails to start
const MAX_FIX_ATTEMPTS = 2;
// getResponse() results that move a job on (anything else means OpenAI is still working)
const FINISHED_STATUSES = ['tool_calls', 'needs_review', 'needs_fix', 'completed', 'failed'];


// Middleware for JSON body parsing
// Drafts send every version of the game (up to 10, each up to ~80KB of code), so allow more than the 100KB default
app.use(express.json({ limit: '5mb' }));
// Middleware for URL-encoded body parsing
app.use(express.urlencoded({ extended: true }));
// Middleware for plain text body parsing
app.use(express.text());

const router = express.Router();

// Creating and editing games costs model calls: logged-in users only, and a few per hour
const GENERATIONS_PER_HOUR = 10;

async function checkGenerationAllowed(res) {
  const userId = context.userId;
  if (!userId) {
    res.status(401).json({ status: "error", message: "Log in to create games" });
    return null;
  }
  const key = `ratelimit:generate:${userId}:${Math.floor(Date.now() / 3600000)}`;
  const count = await redis.incrBy(key, 1);
  if (count === 1) await redis.expire(key, 3600);
  if (count > GENERATIONS_PER_HOUR) {
    res.status(429).json({ status: "error", message: "Too many games this hour, try again later" });
    return null;
  }
  return userId;
}

router.get("/api/init", async (_req, res) => {
  const { postId } = context;

  // Handle test game postIds (e.g., test_pong)
  if (postId && postId.startsWith('test_')) {
    const gameName = postId.replace('test_', '');
    console.log(`Loading test game: ${gameName}`);

    try {
      const gameCode = getTestGameCode(gameName);
      const username = await reddit.getCurrentUsername();

      res.json({
        type: "init",
        postId: postId,
        username: username ?? "anonymous",
        loggedIn: !!context.userId,
        gameDefinition: {
          gameCode,
          isPublished: false // Test games are not published
        }
      });
      return;
    } catch (error) {
      console.error(`Error loading test game ${gameName}:`, error);
      res.status(400).json({
        status: "error",
        message: `Test game not found: ${gameName}`
      });
      return;
    }
  }

  // Testbed/homepage mode - return test game gallery (legacy, not used anymore)
  if (!postId || postId === "testbed" || postId === "homepage") {
    console.log("Testbed mode detected - returning test game gallery");

    // Get available test games dynamically
    const availableGames = getAvailableTestGames();
    const testGames = availableGames.map(name => {
      // Get game code to extract metadata
      const gameCode = getTestGameCode(name);

      // Parse metadata from game code (look for metadata() function)
      const metadataMatch = gameCode.match(/return\s*{[\s\S]*?title:\s*["']([^"']+)["'][\s\S]*?description:\s*["']([^"']+)["']/);

      const title = metadataMatch ? metadataMatch[1] : name.charAt(0).toUpperCase() + name.slice(1);
      const description = metadataMatch ? metadataMatch[2] : `Test game: ${name}`;

      return { name, title, description };
    });

    res.json({
      type: "homepage",
      testGames
    });
    return;
  }

  try {
    const [gameCode, metadataStr, username] = await Promise.all([
      redis.get(`game:${postId}:code`),
      redis.get(`game:${postId}:metadata`),
      reddit.getCurrentUsername(),
    ]);

    let gameDefinition;
    if (gameCode) {
      gameDefinition = { gameCode, isPublished: true };
    }

    // Parse stored metadata if available
    let metadata = null;
    if (metadataStr) {
      try {
        metadata = JSON.parse(metadataStr);
      } catch (e) {
        console.error("Failed to parse metadata:", e);
      }
    }

    // Get screenshot URL from metadata
    const screenshotUrl = metadata?.screenshotUrl || null;

    res.json({
      type: "init",
      postId: postId,
      username: username ?? "anonymous",
      loggedIn: !!context.userId,
      gameDefinition,
      metadata: {
        ...metadata,
        screenshotUrl,
        title: metadata?.title || "over9000games",
      },
    });
  } catch (error) {
    console.error(`API Init Error for post ${postId}:`, error);
    let errorMessage = "Unknown error during initialization";
    if (error instanceof Error) {
      errorMessage = `Initialization failed: ${error.message}`;
    }
    res.status(400).json({ status: "error", message: errorMessage });
  }
});

router.post("/api/game/generate", async (req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const { description, model } = req.body;
    if (!description) {
      res.status(400).json({
        status: "error",
        message: "Game description is required",
      });
      return;
    }

    if (!await checkGenerationAllowed(res)) return;

    // Use gpt-6.2-sol by default unless overridden for testing or by the request body.
    const isTestbed = context.subredditName === 'testbed';
    const defaultModel = process.env.TEST_MODEL || 'gpt-6.2-sol';
    const selectedModel = model || defaultModel;
    console.log(`Model selection: subreddit=${context.subredditName}, isTestbed=${isTestbed}, using=${selectedModel}`);

    // Create async job for background processing
    const result = await jobManager.createJob(
      postId,
      description,
      context.userId || 'anonymous',
      { model: selectedModel }
    );

    console.log(`Created job ${result.jobId} for: ${description.substring(0, 50)}...`);

    // Create draft with "generating" status to track this generation
    const userId = context.userId || 'anonymous';
    const draftResult = await draftManager.createDraft(userId, {
      title: 'Generating...',
      description,
      status: 'generating',
      jobId: result.jobId,
      generationModel: selectedModel
    });

    console.log(`Created draft ${draftResult.draftId} for job ${result.jobId}`);

    res.json({
      type: "generate_async",
      jobId: result.jobId,
      draftId: draftResult.draftId,
      status: result.status,
      model: result.model,
      estimatedTime: result.estimatedTime
    });
  } catch (error) {
    console.error(`Error creating generation job for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: `Failed to create generation job: ${error.message}`,
    });
  }
});

router.post("/api/game/edit", async (req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const { description, previousGame, draftId } = req.body;
    if (!description) {
      res.status(400).json({
        status: "error",
        message: "Edit description is required",
      });
      return;
    }

    if (!previousGame) {
      res.status(400).json({
        status: "error",
        message: "Previous game data is required for editing",
      });
      return;
    }

    if (!await checkGenerationAllowed(res)) return;

    // Use gpt-6.2-sol by default unless overridden for testing.
    const isTestbed = context.subredditName === 'testbed';
    const defaultModel = process.env.TEST_MODEL || 'gpt-6.2-sol';
    console.log(`Edit model selection: subreddit=${context.subredditName}, isTestbed=${isTestbed}, using=${defaultModel}`);

    // Create async job for editing (also background now)
    const result = await jobManager.createJob(
      postId,
      description,
      context.userId || 'anonymous',
      { previousGame: JSON.stringify(previousGame), model: defaultModel }
    );

    console.log(`Created edit job ${result.jobId} for: ${description.substring(0, 50)}...`);

    // Update existing draft to "generating" status, or create new one
    const userId = context.userId || 'anonymous';
    let resultDraftId = draftId;

    if (draftId) {
      // Update existing draft with new job reference
      await draftManager.updateGenerationStatus(userId, draftId, {
        status: 'generating',
        jobId: result.jobId
      });
      console.log(`Updated draft ${draftId} to generating status for job ${result.jobId}`);
    } else {
      // Create new draft if none provided
      const draftResult = await draftManager.createDraft(userId, {
        title: 'Generating...',
        description,
        status: 'generating',
        jobId: result.jobId,
        generationModel: defaultModel
      });
      resultDraftId = draftResult.draftId;
      console.log(`Created draft ${resultDraftId} for edit job ${result.jobId}`);
    }

    res.json({
      type: "generate_async",
      jobId: result.jobId,
      draftId: resultDraftId,
      status: result.status,
      model: result.model,
      estimatedTime: result.estimatedTime
    });
  } catch (error) {
    console.error(`Error editing game for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: `Failed to edit game: ${error.message}`,
    });
  }
});

// New endpoint for checking job status
router.post("/api/jobs/:jobId/cancel", async (req, res) => {
  try {
    const job = await jobManager.getJob(req.params.jobId);
    if (!job || !context.userId || job.userId !== context.userId) {
      res.status(404).json({ status: "error", message: "Job not found" });
      return;
    }
    if (job.status !== 'completed' && job.status !== 'failed') {
      await jobManager.markJobFailed(job.id, new Error('Cancelled'));
    }
    res.json({ status: "cancelled" });
  } catch (error) {
    console.error(`Error cancelling job ${req.params.jobId}:`, error);
    res.status(500).json({ status: "error", message: error.message });
  }
});

router.get("/api/jobs/:jobId", async (req, res) => {
  const { jobId } = req.params;
  const { postId } = context;

  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const job = await jobManager.getJob(jobId);

    if (!job) {
      res.status(404).json({
        status: "error",
        message: "Job not found",
      });
      return;
    }

    // Verify job belongs to this post or this user (drafts are per user, so a
    // generating draft can be reopened from another post)
    const ownsJob = job.userId && job.userId !== 'anonymous' && job.userId === context.userId;
    if (job.postId !== postId && !ownsJob) {
      res.status(403).json({
        status: "error",
        message: "Access denied",
      });
      return;
    }

    // If job is queued, start the OpenAI background request (once, even if polls overlap)
    if (job.status === 'queued' && await jobManager.claimResponse(jobId, 'start')) {
      try {
        const apiKey = await settings.get('openAIKey');
        if (!apiKey) {
          await jobManager.markJobFailed(jobId, new Error('OpenAI API key not configured'));
          job.status = 'failed';
          job.error = 'OpenAI API key not configured';
        } else {
          const { ResponsesAPI } = await import('./responses-api.js');
          const responsesAPI = new ResponsesAPI(apiKey);

          // Start the background request
          const previousGame = job.previousGame ? JSON.parse(job.previousGame) : null;
          const response = await responsesAPI.createResponse(job.description, job.model, previousGame);

          // Update job with OpenAI response ID; edits change the previous game with the code tools
          const workingCode = previousGame?.gameCode || '';
          await jobManager.markJobPolling(jobId, response.id, workingCode);
          job.status = 'polling';
          job.openaiResponseId = response.id;
          job.workingCode = workingCode;
          console.log(`Job ${jobId} started with OpenAI response ${response.id}`);
        }
      } catch (startError) {
        console.error(`Error starting job ${jobId}:`, startError);
        await jobManager.markJobFailed(jobId, startError);
        job.status = 'failed';
        job.error = startError.message;
      }
    }

    // IMPORTANT: If job is polling, also check OpenAI status right now
    // This way we don't rely on a background worker that might be killed
    if (job.status === 'polling' && job.openaiResponseId) {
      let claimedResponseId = null;
      try {
        const apiKey = await settings.get('openAIKey');
        if (apiKey) {
          const { ResponsesAPI } = await import('./responses-api.js');
          const responsesAPI = new ResponsesAPI(apiKey);

          const checkOptions = {
            reviewed: job.reviewed === '1',
            workingCode: job.workingCode || '',
            reviewedCode: job.reviewedGame?.gameCode || ''
          };
          let openaiStatus = await responsesAPI.getResponse(job.openaiResponseId, checkOptions);

          // The response is done: only the poll that claims it moves the job on
          if (FINISHED_STATUSES.includes(openaiStatus.status)) {
            if (await jobManager.claimResponse(jobId, job.openaiResponseId)) {
              claimedResponseId = job.openaiResponseId;
            } else {
              openaiStatus = { status: 'in_progress' }; // another poll is handling it
            }
          }

          if (openaiStatus.status === 'tool_calls') {
            // Apply the model's code edits and send back the results for its next turn
            const { code, outputs } = runCodeTools(checkOptions.workingCode, openaiStatus.calls, SAMPLE_FILES);
            const toolRounds = parseInt(job.toolRounds || '0') + 1;
            if (toolRounds <= MAX_TOOL_ROUNDS) {
              const next = await responsesAPI.submitToolOutputs(job.openaiResponseId, job.model, outputs);
              await jobManager.markJobToolRound(jobId, next.id, code, toolRounds);
              job.openaiResponseId = next.id;
              job.workingCode = code;
              job.toolRounds = String(toolRounds);
              openaiStatus = { status: 'in_progress' };
            } else {
              // Too many turns: test the code as it is now
              console.log(`Job ${jobId} reached ${MAX_TOOL_ROUNDS} tool rounds, testing the current code`);
              openaiStatus = await responsesAPI.checkGame('', { ...checkOptions, workingCode: code });
              if (openaiStatus.status === 'needs_fix') {
                // The conversation ends on unanswered tool calls, so it can't be asked for a fix
                openaiStatus = { status: 'failed', error: `The game still didn't work after ${MAX_TOOL_ROUNDS} rounds of edits: ${openaiStatus.error}` };
              }
            }
          }

          if (openaiStatus.status === 'needs_review') {
            // The game works: show the model screenshots so it can fix how it looks
            try {
              const review = await responsesAPI.createReviewResponse(job.openaiResponseId, job.model, openaiStatus.screenshots);
              await jobManager.markJobReviewing(jobId, review.id, openaiStatus.gameDefinition);
              job.openaiResponseId = review.id;
              job.reviewed = '1';
              console.log(`Job ${jobId} reviewing screenshots`);
            } catch (reviewError) {
              console.error(`Job ${jobId} review request failed, keeping the game:`, reviewError);
              openaiStatus.status = 'completed';
            }
          }

          if (openaiStatus.status === 'completed') {
            // Update job with completed game (the reviewed version when the review kept it)
            const gameDefinition = openaiStatus.keepPrevious ? job.reviewedGame : openaiStatus.gameDefinition;
            await jobManager.markJobCompleted(jobId, gameDefinition);
            job.status = 'completed';
            job.gameDefinition = gameDefinition;
            console.log(`Job ${jobId} completed via client-driven polling`);
          } else if (openaiStatus.status === 'needs_fix') {
            // Game didn't start - ask the model to fix it in the same conversation
            const fixAttempts = parseInt(job.fixAttempts || '0');
            if (fixAttempts < MAX_FIX_ATTEMPTS) {
              const fix = await responsesAPI.createFixResponse(job.openaiResponseId, job.model, openaiStatus.error);
              await jobManager.markJobFixing(jobId, fix.id, fixAttempts + 1, openaiStatus.error, openaiStatus.code);
              job.workingCode = openaiStatus.code;
              job.openaiResponseId = fix.id;
              job.fixAttempts = String(fixAttempts + 1);
              console.log(`Job ${jobId} fix attempt ${fixAttempts + 1}: ${openaiStatus.error}`);
            } else {
              const error = new Error(`Generated game failed to start after ${fixAttempts} fix attempts: ${openaiStatus.error}`);
              await jobManager.markJobFailed(jobId, error);
              job.status = 'failed';
              job.error = error.message;
            }
          } else if (openaiStatus.status === 'failed' && job.reviewedGame) {
            // The review itself failed, but the game it was looking at works
            console.error(`Job ${jobId} review failed (${openaiStatus.error}), keeping the reviewed game`);
            await jobManager.markJobCompleted(jobId, job.reviewedGame);
            job.status = 'completed';
            job.gameDefinition = job.reviewedGame;
          } else if (openaiStatus.status === 'failed') {
            // Update job as failed
            await jobManager.markJobFailed(jobId, new Error(openaiStatus.error));
            job.status = 'failed';
            job.error = openaiStatus.error;
            console.log(`Job ${jobId} failed via client-driven polling`);
          }
          // If still in progress, just continue
        }
      } catch (pollError) {
        console.error(`Error checking OpenAI status for job ${jobId}:`, pollError);
        // Don't fail the request, just log the error; the next poll retries the response
        if (claimedResponseId) {
          await jobManager.releaseResponse(jobId, claimedResponseId).catch(() => {});
        }
      }
    }

    const response = {
      jobId,
      status: job.status,
      model: job.model,
      createdAt: parseInt(job.createdAt),
      fromThisPost: job.postId === postId,
    };

    // Add progress for in-progress jobs
    if (job.status === 'in_progress' || job.status === 'polling') {
      response.progress = job.progress;
      response.fixAttempts = parseInt(job.fixAttempts || '0');
      response.reviewing = job.reviewed === '1';
      response.toolRounds = parseInt(job.toolRounds || '0');
      response.estimatedRemaining = Math.max(0,
        jobManager.getEstimatedTime(job.model) - Math.floor((Date.now() - parseInt(job.startedAt || job.createdAt)) / 1000)
      );
    }

    // Add result for completed jobs
    if (job.status === 'completed' && job.gameDefinition) {
      response.gameDefinition = job.gameDefinition;
    }

    // Add error for failed jobs
    if (job.status === 'failed' && job.error) {
      response.error = job.error;
    }

    res.json(response);
  } catch (error) {
    console.error(`Error getting job status ${jobId}:`, error);
    res.status(500).json({
      status: "error",
      message: `Failed to get job status: ${error.message}`,
    });
  }
});

router.post("/api/game/test", async (req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const { gameName = 'simple-movement' } = req.body;

    // Validate game name
    const availableGames = getAvailableTestGames();
    if (!availableGames.includes(gameName)) {
      res.status(400).json({
        status: "error",
        message: `Invalid game name. Available: ${availableGames.join(', ')}`,
      });
      return;
    }

    const gameCode = getTestGameCode(gameName);
    const testGameDefinition = { gameCode, isPublished: false };

    console.log(`Loaded test game "${gameName}" (${gameCode.length} chars)`);

    res.json({
      type: "generate",
      gameDefinition: testGameDefinition,
    });
  } catch (error) {
    console.error(`Error loading test game for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: `Failed to load test game: ${error.message}`,
    });
  }
});

router.post("/api/score/submit", async (req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const { score } = req.body;
    const username = await reddit.getCurrentUsername();

    if (!username || typeof score !== "number") {
      res.status(400).json({
        status: "error",
        message: "Valid score and username required",
      });
      return;
    }

    const leaderboardKey = `leaderboard:${postId}`;
    const playerDataKey = `player:${postId}:${username}`;

    console.log(`Score submission: postId=${postId}, username=${username}, score=${score}`);
    console.log(`Using keys: leaderboardKey=${leaderboardKey}, playerDataKey=${playerDataKey}`);

    // Execute Redis operations individually (Devvit Redis may not support multi)
    try {
      // Get current player score if exists
      const currentScore = await redis.zScore(leaderboardKey, username);
      console.log(`Current score check: currentScore=${currentScore}`);

      // Only update if new score is higher than current score (or player doesn't exist)
      let scoreWasUpdated = false;
      if (!currentScore || score > currentScore) {
        console.log(`Adding/updating score: ${username} -> ${score} in ${leaderboardKey}`);
        // Add/update score in sorted set
        await redis.zAdd(leaderboardKey, { member: username, score });
        console.log(`zAdd completed`);

        // Store player metadata
        await redis.hSet(playerDataKey, {
          username,
          score: score.toString(),
          timestamp: new Date().toISOString(),
          lastUpdated: Date.now().toString()
        });
        console.log(`Player metadata stored`);
        scoreWasUpdated = true;
      } else {
        console.log(`Score not updated: new=${score} <= current=${currentScore}`);
      }

      // Get player's rank (descending - highest scores first)
      const descendingRank = await redis.zRank(leaderboardKey, username);
      const totalPlayers = await redis.zCard(leaderboardKey);
      console.log(`Post-update: descendingRank=${descendingRank}, totalPlayers=${totalPlayers}`);

      // Convert to 1-based rank (0-9 → 1-10 for top 10)
      const playerRank = descendingRank !== undefined ? descendingRank + 1 : null;

      // Only show "NEW HIGH SCORE" if score was actually updated AND player is in top 10
      const isHighScore = scoreWasUpdated && playerRank !== null && playerRank <= 10;

      res.json({
        type: "score",
        newRank: playerRank,
        isHighScore,
      });
    } catch (redisError) {
      console.error(`Redis error for post ${postId}:`, redisError);
      throw redisError; // Re-throw to be caught by outer catch
    }
  } catch (error) {
    console.error(`Error submitting score for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: "Failed to submit score",
    });
  }
});

router.get("/api/leaderboard", async (_req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const leaderboardKey = `leaderboard:${postId}`;
    console.log(`Leaderboard fetch: postId=${postId}, key=${leaderboardKey}`);

    // Get top 10 players from sorted set
    const topPlayers = await redis.zRange(leaderboardKey, 0, 9, {
      by: 'rank',
      reverse: true
    });

    console.log("leaderboard: topPlayers raw data:", topPlayers);

    // Format leaderboard data - just username and score
    const highScores = topPlayers.map(playerEntry => ({
      username: playerEntry.member,
      score: playerEntry.score
    }));

    res.json({
      type: "leaderboard",
      highScores,
    });
  } catch (error) {
    console.error(`Error loading leaderboard for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: "Failed to load leaderboard",
    });
  }
});

// Score comments follow Reddit's review rules: posted as the user, only after
// they press the button. Generic score lines go as replies to one stickied
// app comment per post; a message the player wrote may be top-level.
async function getScoresCommentId(postId) {
  const key = `game:${postId}:scoresCommentId`;
  const existing = await redis.get(key);
  if (existing) return existing;

  // Only one poll creates the sticky; others wait for its id
  const lockKey = `${key}:lock`;
  const gotLock = await redis.set(lockKey, "1", {
    nx: true,
    expiration: new Date(Date.now() + 30000),
  });
  if (!gotLock) {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const id = await redis.get(key);
      if (id) return id;
    }
    throw new Error("Timed out waiting for the scores comment");
  }

  const comment = await reddit.submitComment({
    id: postId,
    text: "🏆 **High scores** — reply here to share yours. Score replies are posted by players and can be deleted by them.",
    runAs: "APP",
  });
  try {
    await comment.distinguish(true);
  } catch (error) {
    console.error(`Could not sticky scores comment on ${postId}:`, error);
  }
  await redis.set(key, comment.id);
  return comment.id;
}

router.post("/api/comment/post", async (req, res) => {
  const { postId } = context;
  if (!postId) {
    res.status(400).json({
      status: "error",
      message: "postId is required",
    });
    return;
  }

  try {
    const message = String(req.body.message || "").trim();
    const score = Number(req.body.score);

    if (!message && !Number.isFinite(score)) {
      res.status(400).json({
        status: "error",
        message: "A message or score is required",
      });
      return;
    }

    if (message) {
      // The player wrote something: top-level comment, as the player
      const text = Number.isFinite(score) ? `${message}\n\n*Score: ${score}*` : message;
      await reddit.submitComment({ id: postId, text, runAs: "USER" });
      console.log(`Top-level score comment posted to post ${postId}`);
    } else {
      // Generic score line: reply to the stickied scores comment, as the player
      const parentId = await getScoresCommentId(postId);
      await reddit.submitComment({
        id: parentId,
        text: `Scored ${score}! 🎮`,
        runAs: "USER",
      });
      console.log(`Score reply posted under ${parentId} on post ${postId}`);
    }

    res.json({
      success: true,
      message: "Comment posted successfully"
    });

  } catch (error) {
    console.error(`Error posting comment for post ${postId}:`, error);
    res.status(500).json({
      status: "error",
      message: "Failed to post comment",
    });
  }
});

router.post("/api/post/create", async (req, res) => {
  try {
    const { title, message, gameCode, gameDescription } = req.body;

    if (!title || !gameCode) {
      return res.status(400).json({
        success: false,
        error: "Title and game code are required"
      });
    }

    // The post is made from the player's account, so they have to be logged in
    if (!context.userId) {
      return res.status(401).json({
        success: false,
        error: "Log in to post your game"
      });
    }

    // Generate screenshot server-side
    let screenshotUrl = null;
    try {
      console.log("Generating screenshot server-side...");
      const screenshotDataUri = await generateScreenshot(gameCode, 60);

      // Upload to Reddit media with retries for transient errors
      let uploadResult = null;
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          uploadResult = await media.upload({
            url: screenshotDataUri,
            type: 'png'
          });
          if (uploadResult?.mediaUrl) break;
        } catch (uploadError) {
          lastError = uploadError;
          if (attempt < 3 && uploadError.message?.includes('Service Unavailable')) {
            console.log(`Upload attempt ${attempt} failed, retrying in ${attempt * 2}s...`);
            await new Promise(r => setTimeout(r, attempt * 2000));
          } else {
            throw uploadError;
          }
        }
      }

      if (uploadResult?.mediaUrl) {
        screenshotUrl = uploadResult.mediaUrl;
        console.log("Screenshot uploaded successfully:", uploadResult.mediaUrl);
      }
    } catch (screenshotError) {
      console.error("Failed to generate/upload screenshot:", screenshotError);
      // Continue without screenshot rather than failing the entire post
    }

    // Post opens on the inline splash.html entry, which expands into the game entry.
    // It's posted as the player (they pressed POST TO REDDIT); Reddit requires the
    // content they made to be passed as userGeneratedContent for that
    const postText = gameDescription || message || "AI-powered retro game.";
    const post = await reddit.submitCustomPost({
      subredditName: context.subredditName,
      title: title,
      runAs: "USER",
      userGeneratedContent: { text: `${title}\n\n${postText}` },
      textFallback: { text: postText },
      ...(screenshotUrl ? { styles: { shareImageUrl: screenshotUrl } } : {}),
    });

    if (!post?.id) {
      throw new Error("Failed to create post - no post ID returned");
    }

    // Store game code and metadata separately in Redis
    await redis.set(`game:${post.id}:code`, gameCode);
    await redis.set(`game:${post.id}:metadata`, JSON.stringify({
      title,
      message,
      gameDescription,
      screenshotUrl,
      createdAt: new Date().toISOString(),
      creator: await reddit.getCurrentUsername()
    }));
    // Initialize leaderboard as sorted set (no need to create empty sorted set)
    // Redis sorted sets are created automatically when first member is added

    console.log(`Created new game post: ${post.id} with title: ${title}`);

    res.json({
      success: true,
      postId: post.id,
      postUrl: `https://reddit.com/r/${context.subredditName}/comments/${post.id}`
    });

  } catch (error) {
    console.error("Error creating game post:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Failed to create post"
    });
  }
});

router.post("/internal/on-app-install", async (_req, res) => {
  try {
    const post = await createPost();

    res.json({
      status: "success",
      message: `Post created in subreddit ${context.subredditName} with id ${post.id}`,
    });
  } catch (error) {
    console.error("Error creating post on app install:", error);
    res.json({
      status: "warning",
      message: "App installed, but automatic post creation failed",
    });
  }
});

router.post("/internal/menu/post-create", async (_req, res) => {
  try {
    const post = await createPost();

    res.json({
      navigateTo: `https://reddit.com/r/${context.subredditName}/comments/${post.id}`,
    });
  } catch (error) {
    console.error(`Error creating post: ${error}`);
    res.status(400).json({
      status: "error",
      message: "Failed to create post",
    });
  }
});

router.post("/internal/menu/migrate-screenshots", async (_req, res) => {
  try {
    console.log("Starting screenshot migration from menu...");

    // Get posts from the subreddit using Reddit API
    const posts = await reddit.getNewPosts({
      subredditName: context.subredditName,
      limit: 100
    }).all();

    // Filter to posts that have game code in Redis
    const gamePostIds = [];
    for (const post of posts) {
      const gameCode = await redis.get(`game:${post.id}:code`);
      if (gameCode) {
        gamePostIds.push(post.id);
      }
    }

    console.log(`Found ${gamePostIds.length} posts with game code`);

    let updated = 0;
    let skipped = 0;
    let errors = 0;

    for (const postId of gamePostIds) {
      try {
        // Get metadata to check if screenshot exists
        const metadataStr = await redis.get(`game:${postId}:metadata`);
        let metadata = null;

        if (metadataStr) {
          try {
            metadata = JSON.parse(metadataStr);
          } catch (e) {
            // Invalid JSON
          }
        }

        // Skip if screenshot already exists
        if (metadata?.screenshotUrl) {
          console.log(`Skipping post ${postId} - screenshot already exists`);
          skipped++;
          continue;
        }

        // Get game code
        const gameCode = await redis.get(`game:${postId}:code`);
        if (!gameCode) {
          errors++;
          continue;
        }

        // Generate screenshot
        console.log(`Generating screenshot for post ${postId}...`);
        const screenshotDataUri = await generateScreenshot(gameCode, 60);

        // Upload to Reddit media with retries for transient errors
        let uploadResult = null;
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            uploadResult = await media.upload({
              url: screenshotDataUri,
              type: 'png'
            });
            if (uploadResult?.mediaUrl) break;
          } catch (uploadError) {
            lastError = uploadError;
            if (attempt < 3 && uploadError.message?.includes('Service Unavailable')) {
              console.log(`Upload attempt ${attempt} failed, retrying in ${attempt * 2}s...`);
              await new Promise(r => setTimeout(r, attempt * 2000));
            } else {
              throw uploadError;
            }
          }
        }

        if (!uploadResult?.mediaUrl) {
          throw lastError || new Error("Upload failed");
        }

        // Update metadata
        const updatedMetadata = {
          ...metadata,
          screenshotUrl: uploadResult.mediaUrl,
          screenshotGeneratedAt: new Date().toISOString()
        };

        await redis.set(`game:${postId}:metadata`, JSON.stringify(updatedMetadata));
        updated++;

        console.log(`Screenshot generated for post ${postId}`);

      } catch (error) {
        errors++;
        console.error(`Error processing post ${postId}:`, error);
      }
    }

    const message = `Migration complete: ${updated} updated, ${skipped} skipped, ${errors} errors`;
    console.log(message);

    // Menu endpoints must return valid UiResponse (only navigateTo is supported, or empty object)
    // Results are logged to console - check devvit logs for details
    res.json({});

  } catch (error) {
    console.error("Migration error:", error);
    // Return empty response since toast is not a valid UiResponse key
    res.json({});
  }
});

// Also update the API endpoint to use the same approach
// Delete generation jobs older than drafts live (30 days), so no draft still points at them
const JOB_CLEANUP_AGE_MS = 30 * 24 * 60 * 60 * 1000;

router.post("/internal/menu/cleanup-jobs", async (_req, res) => {
  try {
    let deleted = 0;
    let result;
    // A few batches per run; run it again if there are more
    for (let batch = 0; batch < 5; batch++) {
      result = await jobManager.cleanupOldJobs(JOB_CLEANUP_AGE_MS);
      deleted += result.deleted;
      if (!result.more) break;
    }
    const message = `Deleted ${deleted} old jobs, ${result.remaining} left` +
      (result.more ? ' (run again for more)' : '');
    console.log(`Job cleanup: ${message}`);
    res.json({ showToast: message });
  } catch (error) {
    console.error("Job cleanup error:", error);
    res.json({ showToast: `Job cleanup failed: ${error.message}` });
  }
});

router.post("/api/admin/migrate-screenshots", async (req, res) => {
  try {
    const { limit = 10, dryRun = false } = req.body;

    console.log(`Starting screenshot migration (limit: ${limit}, dryRun: ${dryRun})`);

    // Get posts from the subreddit using Reddit API
    const posts = await reddit.getNewPosts({
      subredditName: context.subredditName,
      limit: 100
    }).all();

    // Filter to posts that have game code in Redis
    const gamePostIds = [];
    for (const post of posts) {
      const gameCode = await redis.get(`game:${post.id}:code`);
      if (gameCode) {
        gamePostIds.push(post.id);
      }
    }

    console.log(`Found ${gamePostIds.length} posts with game code`);

    const results = {
      total: gamePostIds.length,
      processed: 0,
      updated: 0,
      skipped: 0,
      errors: [],
      details: []
    };

    let processedCount = 0;

    for (const postId of gamePostIds) {
      if (processedCount >= limit) break;

      try {
        // Get metadata to check if screenshot exists
        const metadataStr = await redis.get(`game:${postId}:metadata`);
        let metadata = null;

        if (metadataStr) {
          try {
            metadata = JSON.parse(metadataStr);
          } catch (e) {
            // Invalid JSON, will regenerate
          }
        }

        // Skip if screenshot already exists
        if (metadata?.screenshotUrl) {
          results.skipped++;
          results.details.push({
            postId,
            status: "skipped",
            reason: "Screenshot already exists"
          });
          continue;
        }

        // Get game code
        const gameCode = await redis.get(`game:${postId}:code`);
        if (!gameCode) {
          results.errors.push({ postId, error: "No game code found" });
          continue;
        }

        processedCount++;

        if (dryRun) {
          results.details.push({
            postId,
            status: "dry-run",
            title: metadata?.title || "Unknown"
          });
          results.processed++;
          continue;
        }

        // Generate screenshot
        console.log(`Generating screenshot for post ${postId}...`);
        const screenshotDataUri = await generateScreenshot(gameCode, 60);

        // Upload to Reddit media
        console.log(`Uploading screenshot for post ${postId}...`);
        const uploadResult = await media.upload({
          url: screenshotDataUri,
          type: 'png'
        });

        if (!uploadResult?.mediaUrl) {
          throw new Error("Upload failed - no media URL returned");
        }

        // Update metadata with screenshot URL
        const updatedMetadata = {
          ...metadata,
          screenshotUrl: uploadResult.mediaUrl,
          screenshotGeneratedAt: new Date().toISOString()
        };

        await redis.set(`game:${postId}:metadata`, JSON.stringify(updatedMetadata));

        results.updated++;
        results.processed++;
        results.details.push({
          postId,
          status: "success",
          title: metadata?.title || "Unknown",
          screenshotUrl: uploadResult.mediaUrl
        });

        console.log(`Screenshot generated for post ${postId}: ${uploadResult.mediaUrl}`);

      } catch (error) {
        results.errors.push({
          postId,
          error: error.message || "Unknown error"
        });
        results.processed++;
        console.error(`Error processing post ${postId}:`, error);
      }
    }

    console.log(`Migration complete: ${results.updated} updated, ${results.skipped} skipped, ${results.errors.length} errors`);

    res.json({
      success: true,
      results
    });

  } catch (error) {
    console.error("Migration error:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Migration failed"
    });
  }
});

// ============================================================
// Draft Management API
// ============================================================

// Helper to wrap async routes and pass errors to middleware
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Helper for auth check
const requireAuth = () => {
  const userId = context.userId;
  if (!userId) {
    const err = new Error("Not authenticated");
    err.status = 401;
    throw err;
  }
  return userId;
};

// List all drafts for current user
router.get("/api/drafts", asyncHandler(async (_req, res) => {
  const userId = requireAuth();
  const drafts = await draftManager.listDrafts(userId);
  res.json({ drafts });
}));

// Create a new draft
router.post("/api/drafts", asyncHandler(async (req, res) => {
  const userId = requireAuth();
  const { title, description, gameData } = req.body;

  if (!gameData?.gameCode) {
    return res.status(400).json({ error: "gameData.gameCode is required" });
  }

  const result = await draftManager.createDraft(userId, { title, description, gameData });
  res.json(result);
}));

// Get a specific draft
router.get("/api/drafts/:draftId", asyncHandler(async (req, res) => {
  const userId = requireAuth();
  const draft = await draftManager.getDraft(userId, req.params.draftId);

  if (!draft) {
    return res.status(404).json({ error: "Draft not found" });
  }
  res.json(draft);
}));

// Update a draft (save version history)
router.put("/api/drafts/:draftId", asyncHandler(async (req, res) => {
  const userId = requireAuth();
  const { versions, currentIndex, title, status } = req.body;

  if (!Array.isArray(versions) || typeof currentIndex !== 'number') {
    return res.status(400).json({ error: "versions array and currentIndex required" });
  }

  const result = await draftManager.updateDraft(userId, req.params.draftId, {
    versions, currentIndex, title, status
  });
  res.json(result);
}));

// Delete a draft
router.delete("/api/drafts/:draftId", asyncHandler(async (req, res) => {
  const userId = requireAuth();
  await draftManager.deleteDraft(userId, req.params.draftId);
  res.json({ deleted: true });
}));

// Mark draft as published
router.post("/api/drafts/:draftId/publish", asyncHandler(async (req, res) => {
  const userId = requireAuth();
  const { postId } = req.body;

  if (!postId) {
    return res.status(400).json({ error: "postId is required" });
  }

  await draftManager.markPublished(userId, req.params.draftId, postId);
  res.json({ published: true, postId });
}));

app.use(router);

// Default error handling middleware
app.use((err, _req, res, _next) => {
  console.error("Unhandled error:", err);
  const status = err.status || 500;
  res.status(status).json({ error: err.message || "Internal server error" });
});

const server = createServer(app);
server.on("error", (err) => console.error(`server error; ${err.stack}`));
server.listen(getServerPort());
