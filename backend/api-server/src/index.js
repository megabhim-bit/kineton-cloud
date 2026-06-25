const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const dotenv = require('dotenv');
const { createServer } = require('http');
const { v4: uuidv4 } = require('uuid');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const Redis = require('redis');
const winston = require('winston');

dotenv.config();

// Logger
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.json(),
  transports: [
    new winston.transports.File({ filename: 'error.log', level: 'error' }),
    new winston.transports.File({ filename: 'combined.log' }),
    new winston.transports.Console({ format: winston.format.simple() })
  ]
});

// Database connection
const pool = new Pool({
  host: process.env.DB_HOST || 'postgres-service',
  port: 5432,
  database: 'kineton',
  user: 'kineton_admin',
  password: process.env.DB_PASSWORD,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Redis connection
const redisClient = Redis.createClient({
  url: process.env.REDIS_URL || 'redis://redis-service:6379',
  socket: {
    reconnectStrategy: (retries) => Math.min(retries * 100, 3000)
  }
});

redisClient.on('error', (err) => logger.error('Redis error:', err));
redisClient.on('connect', () => logger.info('Redis connected'));

(async () => {
  try {
    await redisClient.connect();
  } catch (err) {
    logger.error('Failed to connect to Redis:', err);
  }
})();

// Initialize app
const app = express();
const server = createServer(app);

// Middleware
app.use(helmet());
app.use(cors({
  origin: process.env.CORS_ORIGIN?.split(',') || ['http://localhost:3000'],
  credentials: true
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Routes
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'api-server',
    timestamp: new Date().toISOString(),
    version: '1.0.0'
  });
});

// POST /api/v1/sessions
app.post('/api/v1/sessions', async (req, res) => {
  try {
    const { userId, tier, sceneId, projectId } = req.body;
    
    if (!userId) {
      return res.status(400).json({ error: 'userId is required' });
    }

    const sessionId = uuidv4();

    // Get user tier limits
    const tierLimits = {
      free: { concurrentSessions: 1, maxDuration: 600, maxResolution: '720p' },
      creator: { concurrentSessions: 2, maxDuration: 3600, maxResolution: '1080p' },
      pro: { concurrentSessions: 5, maxDuration: 10800, maxResolution: '1080p' },
      studio: { concurrentSessions: 10, maxDuration: 86400, maxResolution: '4K' },
      enterprise: { concurrentSessions: 999, maxDuration: 999999, maxResolution: '4K' }
    };

    const limit = tierLimits[tier] || tierLimits.free;

    // Check active sessions
    const activeCount = await pool.query(
      'SELECT COUNT(*) FROM sessions WHERE user_id = $1 AND status = $2',
      [userId, 'active']
    );

    if (parseInt(activeCount.rows[0].count) >= limit.concurrentSessions) {
      return res.status(429).json({
        error: 'Concurrent session limit reached',
        limit: limit.concurrentSessions,
        active: parseInt(activeCount.rows[0].count)
      });
    }

    // Create session in database
    await pool.query(
      `INSERT INTO sessions 
       (id, user_id, tier, scene_id, project_id, status, created_at, expires_at) 
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW() + INTERVAL '1 hour')`,
      [sessionId, userId, tier, sceneId || 'default', projectId || null, 'active']
    );

    // Store in Redis
    await redisClient.set(`session:${sessionId}`, JSON.stringify({
      id: sessionId,
      userId,
      tier,
      sceneId: sceneId || 'default',
      status: 'active',
      startTime: Date.now(),
      expiresAt: Date.now() + 3600000,
      limits: limit
    }), { EX: 3600 });

    logger.info(`Session created: ${sessionId} for user ${userId}`);

    res.json({
      sessionId,
      status: 'active',
      tier,
      sceneId: sceneId || 'default',
      websocketUrl: `wss://tracking.kineton.cloud/session/${sessionId}`,
      previewUrl: `wss://compositor.kineton.cloud/session/${sessionId}`,
      expiresIn: 3600,
      limits: limit
    });

  } catch (error) {
    logger.error('Error creating session:', error);
    res.status(500).json({ error: 'Failed to create session' });
  }
});

// GET /api/v1/sessions/:id
app.get('/api/v1/sessions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    // Check Redis cache first
    const cached = await redisClient.get(`session:${id}`);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    const result = await pool.query(
      'SELECT * FROM sessions WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    logger.error('Error getting session:', error);
    res.status(500).json({ error: 'Failed to get session' });
  }
});

// POST /api/v1/sessions/:id/stop
app.post('/api/v1/sessions/:id/stop', async (req, res) => {
  try {
    const { id } = req.params;

    await pool.query(
      'UPDATE sessions SET status = $1, ended_at = NOW() WHERE id = $2',
      ['terminated', id]
    );

    await redisClient.del(`session:${id}`);

    logger.info(`Session terminated: ${id}`);
    res.json({ status: 'terminated', sessionId: id });
  } catch (error) {
    logger.error('Error ending session:', error);
    res.status(500).json({ error: 'Failed to end session' });
  }
});

// POST /api/v1/sessions/:id/extend
app.post('/api/v1/sessions/:id/extend', async (req, res) => {
  try {
    const { id } = req.params;
    const { duration } = req.body;

    const session = await redisClient.get(`session:${id}`);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const sessionData = JSON.parse(session);
    sessionData.expiresAt += duration * 1000;

    await redisClient.set(`session:${id}`, JSON.stringify(sessionData), { EX: duration });

    res.json({ 
      status: 'extended', 
      sessionId: id, 
      newExpiry: sessionData.expiresAt 
    });
  } catch (error) {
    logger.error('Error extending session:', error);
    res.status(500).json({ error: 'Failed to extend session' });
  }
});

// POST /api/v1/sessions/:id/rendering/start
app.post('/api/v1/sessions/:id/rendering/start', async (req, res) => {
  try {
    const { id } = req.params;
    const { sceneId, renderSettings } = req.body;

    // Queue rendering job via orchestrator
    // Implementation calls orchestrator service
    const jobId = uuidv4();

    res.json({
      jobId,
      sessionId: id,
      status: 'queued',
      estimatedTime: 30
    });
  } catch (error) {
    logger.error('Error starting render:', error);
    res.status(500).json({ error: 'Failed to start rendering' });
  }
});

// GET /api/v1/health
app.get('/api/v1/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Start server
const PORT = process.env.PORT || 8080;
server.listen(PORT, '0.0.0.0', () => {
  logger.info(`API Server running on port ${PORT}`);
});

module.exports = { app, server };
