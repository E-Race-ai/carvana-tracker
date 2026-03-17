/**
 * API routes for Carvana tracker
 */
const express = require('express');
const router = express.Router();
const {
  getTopVehicles,
  getHighestPriced,
  getAveragePrices,
  getAvailableMonths,
  getTopModels,
  getLastScrapeRun,
  getMonthlyBreakdown,
} = require('../db');
const { scrape } = require('../scraper');

/**
 * GET /api/months — list all months with data
 */
router.get('/months', (req, res) => {
  const months = getAvailableMonths();
  res.json(months);
});

/**
 * GET /api/leaderboard?month=YYYY-MM&limit=10
 * Top highest-priced vehicles for a month
 */
router.get('/leaderboard', (req, res) => {
  const month = req.query.month || getCurrentMonth();
  const limit = Math.min(parseInt(req.query.limit) || 10, 100);
  const vehicles = getTopVehicles(month, limit);
  const highest = getHighestPriced(month);
  res.json({ month, highest, vehicles });
});

/**
 * GET /api/top-models?month=YYYY-MM
 * Top 10 most-listed models (proxy for most sold)
 */
router.get('/top-models', (req, res) => {
  const month = req.query.month || getCurrentMonth();
  const models = getTopModels(month);
  res.json({ month, models });
});

/**
 * GET /api/averages?month=YYYY-MM
 * Average prices by make/model
 */
router.get('/averages', (req, res) => {
  const month = req.query.month || getCurrentMonth();
  const averages = getAveragePrices(month);
  res.json({ month, averages });
});

/**
 * GET /api/monthly-breakdown — 12-month summary with totals and estimated sold
 */
router.get('/monthly-breakdown', (req, res) => {
  const breakdown = getMonthlyBreakdown(12);
  res.json({ breakdown });
});

/**
 * GET /api/status — last scrape run info
 */
router.get('/status', (req, res) => {
  const lastRun = getLastScrapeRun();
  res.json({ lastRun });
});

/**
 * POST /api/scrape — trigger a new scrape (admin action)
 */
let scrapeInProgress = false;
router.post('/scrape', async (req, res) => {
  if (scrapeInProgress) {
    return res.status(429).json({ error: 'Scrape already in progress' });
  }
  scrapeInProgress = true;
  res.json({ message: 'Scrape started', status: 'running' });

  // WHY: Run scrape async — don't block the response
  try {
    const count = await scrape();
    console.log(`[api] Scrape completed: ${count} vehicles`);
  } catch (err) {
    console.error('[api] Scrape failed:', err.message);
  } finally {
    scrapeInProgress = false;
  }
});

function getCurrentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

module.exports = router;
