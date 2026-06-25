const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const dotenv = require('dotenv');
const { Pool } = require('pg');
const winston = require('winston');

dotenv.config();

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.json(),
  transports: [
    new winston.transports.File({ filename: 'metering-error.log', level: 'error' }),
    new winston.transports.Console({ format: winston.format.simple() })
  ]
});

const pool = new Pool({
  host: process.env.DB_HOST || 'postgres-service',
  port: 5432,
  database: 'kineton',
  user: 'kineton_admin',
  password: process.env.DB_PASSWORD,
});

const app = express();
app.use(helmet());
app.use(cors());
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'metering',
    timestamp: new Date().toISOString()
  });
});

// Endpoint to log session usage
app.post('/api/v1/metering/usage', async (req, res) => {
  try {
    const { sessionId, userId, duration, resolution, dataTransferred } = req.body;
    
    await pool.query(
      `INSERT INTO usage_logs (session_id, user_id, duration, resolution, data_transferred, logged_at)
       VALUES ($1, $2, $3, $4, $5, NOW())`,
      [sessionId, userId, duration, resolution, dataTransferred]
    );

    res.status(201).json({ status: 'logged' });
  } catch (error) {
    logger.error('Error logging usage:', error);
    res.status(500).json({ error: 'Failed to log usage' });
  }
});

const PORT = process.env.PORT || 8083;
app.listen(PORT, '0.0.0.0', () => {
  logger.info(`Metering Service running on port ${PORT}`);
});
