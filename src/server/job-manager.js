import { randomUUID } from 'crypto';

export class JobManager {
  constructor(redis) {
    this.redis = redis;
  }

  async createJob(postId, description, userId, options = {}) {
    const jobId = randomUUID();

    const job = {
      id: jobId,
      postId,
      description,
      userId,
      model: options.model || 'gpt-6.1-sol',
      status: 'queued',
      priority: String(options.priority || 0),
      createdAt: Date.now().toString()
    };

    // Add previousGame if it exists (for edit operations)
    if (options.previousGame) {
      job.previousGame = options.previousGame;
    }

    // Store job details
    await this.redis.hSet(`job:${jobId}`, job);

    // Add to queue using sorted set (timestamp as score for FIFO)
    await this.redis.zAdd('job_queue', { member: jobId, score: Date.now() });

    console.log(`Created job ${jobId} for user ${userId} with model ${job.model}`);

    return {
      jobId,
      status: 'queued',
      model: job.model,
      estimatedTime: this.getEstimatedTime(job.model)
    };
  }

  async getJob(jobId) {
    const job = await this.redis.hGetAll(`job:${jobId}`);

    if (!job.id) {
      return null;
    }

    // Parse stored JSON fields
    if (job.gameDefinition) {
      try {
        job.gameDefinition = JSON.parse(job.gameDefinition);
      } catch (e) {
        console.error(`Failed to parse gameDefinition for job ${jobId}:`, e);
      }
    }

    if (job.reviewedGame) {
      try {
        job.reviewedGame = JSON.parse(job.reviewedGame);
      } catch (e) {
        console.error(`Failed to parse reviewedGame for job ${jobId}:`, e);
      }
    }

    // Calculate progress for in-progress jobs
    if (job.status === 'in_progress' || job.status === 'polling') {
      job.progress = this.calculateProgress(job);
    }

    return job;
  }

  async updateJob(jobId, updates) {
    // Convert objects to JSON strings for Redis storage
    const processedUpdates = { ...updates };
    if (processedUpdates.gameDefinition && typeof processedUpdates.gameDefinition === 'object') {
      processedUpdates.gameDefinition = JSON.stringify(processedUpdates.gameDefinition);
    }

    await this.redis.hSet(`job:${jobId}`, processedUpdates);
    console.log(`Updated job ${jobId}:`, Object.keys(updates));
  }

  // workingCode: the game the code tools edit (the previous game for edits, empty for a new game)
  async markJobPolling(jobId, openaiResponseId, workingCode = '') {
    await this.updateJob(jobId, {
      status: 'polling',
      openaiResponseId,
      workingCode
    });
  }

  // Only one poll may act on a finished OpenAI response (apply its tool calls, ask for a fix...);
  // overlapping polls would otherwise apply the same edits twice
  async claimResponse(jobId, openaiResponseId) {
    const key = `job:${jobId}:claimed:${openaiResponseId}`;
    const count = await this.redis.incrBy(key, 1);
    if (count === 1) await this.redis.expire(key, 24 * 60 * 60);
    return count === 1;
  }

  // Let the next poll retry a response whose handling failed
  async releaseResponse(jobId, openaiResponseId) {
    await this.redis.del(`job:${jobId}:claimed:${openaiResponseId}`);
  }

  // The model called code tools: keep the edited code and wait for its next turn
  async markJobToolRound(jobId, openaiResponseId, workingCode, toolRounds) {
    await this.updateJob(jobId, {
      openaiResponseId,
      workingCode,
      toolRounds: String(toolRounds)
    });
  }

  async markJobFixing(jobId, openaiResponseId, fixAttempts, lastError, workingCode) {
    await this.updateJob(jobId, {
      status: 'polling',
      openaiResponseId,
      fixAttempts: String(fixAttempts),
      lastError,
      workingCode
    });
  }

  // The game works and the model is looking at its screenshots; keep the game in case the review breaks it
  async markJobReviewing(jobId, openaiResponseId, gameDefinition) {
    await this.updateJob(jobId, {
      status: 'polling',
      openaiResponseId,
      reviewed: '1',
      reviewedGame: JSON.stringify(gameDefinition),
      workingCode: gameDefinition.gameCode
    });
  }

  async markJobCompleted(jobId, gameDefinition) {
    await this.updateJob(jobId, {
      status: 'completed',
      gameDefinition,
      completedAt: Date.now().toString()
    });

    // Remove from active jobs
    await this.redis.zRem('active_jobs', [jobId]);
    console.log(`Job ${jobId} completed successfully`);
  }

  async markJobFailed(jobId, error) {
    await this.updateJob(jobId, {
      status: 'failed',
      error: error.message || error.toString(),
      completedAt: Date.now().toString()
    });

    // Remove from active jobs
    await this.redis.zRem('active_jobs', [jobId]);
    console.log(`Job ${jobId} failed:`, error.message);
  }

  // Delete jobs created before olderThanMs, oldest first, at most `limit` per call.
  // job_queue holds every job by creation time, so it doubles as the index.
  async cleanupOldJobs(olderThanMs, limit = 200) {
    const cutoff = Date.now() - olderThanMs;
    const old = await this.redis.zRange('job_queue', 0, cutoff, {
      by: 'score',
      limit: { offset: 0, count: limit }
    });
    const jobIds = old.map(entry => entry.member);

    for (const jobId of jobIds) {
      await this.redis.del(`job:${jobId}`);
    }
    if (jobIds.length) {
      await this.redis.zRem('job_queue', jobIds);
      await this.redis.zRem('active_jobs', jobIds);
    }

    const remaining = await this.redis.zCard('job_queue');
    return { deleted: jobIds.length, more: jobIds.length === limit, remaining };
  }

  calculateProgress(job) {
    const now = Date.now();
    const startTime = parseInt(job.startedAt || job.createdAt);
    const elapsed = now - startTime;

    const estimatedTotal = this.getEstimatedTime(job.model) * 1000; // Convert to ms
    const progress = Math.min(Math.floor((elapsed / estimatedTotal) * 100), 95);

    return progress;
  }

  getEstimatedTime(model) {
    // Based on testbed data: avg 165s, median 164s, 90th percentile 265s
    return 180; // seconds (gpt-6.1-sol - 3 minutes, covers ~85% of cases)
  }
}
