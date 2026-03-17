/**
 * SQLite database for Carvana vehicle tracking
 * WHY: File-based DB — zero config, persists monthly snapshots without external services
 */
const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'carvana.db');

// WHY: Ensure data directory exists before opening DB
const fs = require('fs');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL'); // WHY: WAL mode — better concurrent read performance
db.pragma('foreign_keys = ON');

// Create tables
db.exec(`
  CREATE TABLE IF NOT EXISTS vehicles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id TEXT NOT NULL,
    vin TEXT,
    year INTEGER,
    make TEXT NOT NULL,
    model TEXT NOT NULL,
    trim TEXT,
    price INTEGER NOT NULL,
    mileage INTEGER,
    exterior_color TEXT,
    body_style TEXT,
    image_url TEXT,
    carvana_url TEXT,
    scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
    scrape_month TEXT NOT NULL  -- WHY: YYYY-MM format for monthly grouping
  );

  CREATE INDEX IF NOT EXISTS idx_vehicles_month ON vehicles(scrape_month);
  CREATE INDEX IF NOT EXISTS idx_vehicles_price ON vehicles(price DESC);
  CREATE INDEX IF NOT EXISTS idx_vehicles_vehicle_id_month ON vehicles(vehicle_id, scrape_month);

  CREATE TABLE IF NOT EXISTS scrape_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT,
    vehicle_count INTEGER DEFAULT 0,
    status TEXT DEFAULT 'running'  -- running, completed, failed
  );

  -- WHY: Track vehicles that disappear between scrapes — proxy for "sold"
  CREATE TABLE IF NOT EXISTS monthly_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scrape_month TEXT NOT NULL UNIQUE,
    total_listed INTEGER DEFAULT 0,
    estimated_sold INTEGER DEFAULT 0,
    avg_price INTEGER DEFAULT 0,
    median_price INTEGER DEFAULT 0,
    highest_price INTEGER DEFAULT 0,
    total_inventory INTEGER DEFAULT 0  -- Carvana's reported total inventory count
  );
`);

/**
 * Insert a batch of vehicles for the current month
 */
function insertVehicles(vehicles, scrapeMonth) {
  const insert = db.prepare(`
    INSERT INTO vehicles (vehicle_id, vin, year, make, model, trim, price, mileage, exterior_color, body_style, image_url, carvana_url, scrape_month)
    VALUES (@vehicleId, @vin, @year, @make, @model, @trim, @price, @mileage, @exteriorColor, @bodyStyle, @imageUrl, @carvanaUrl, @scrapeMonth)
  `);

  const tx = db.transaction((items) => {
    for (const v of items) {
      insert.run({
        vehicleId: v.vehicleId || '',
        vin: v.vin || null,
        year: v.year || null,
        make: v.make || 'Unknown',
        model: v.model || 'Unknown',
        trim: v.trim || null,
        price: v.price || 0,
        mileage: v.mileage || null,
        exteriorColor: v.exteriorColor || null,
        bodyStyle: v.bodyStyle || null,
        imageUrl: v.imageUrl || null,
        carvanaUrl: v.carvanaUrl || null,
        scrapeMonth: scrapeMonth,
      });
    }
  });

  tx(vehicles);
}

/**
 * Get the top N highest-priced vehicles for a given month
 */
function getTopVehicles(month, limit = 10) {
  return db.prepare(`
    SELECT * FROM vehicles
    WHERE scrape_month = ?
    ORDER BY price DESC
    LIMIT ?
  `).all(month, limit);
}

/**
 * Get the single highest-priced vehicle for a given month
 */
function getHighestPriced(month) {
  return db.prepare(`
    SELECT * FROM vehicles
    WHERE scrape_month = ?
    ORDER BY price DESC
    LIMIT 1
  `).get(month);
}

/**
 * Get average price by make/model for a given month
 */
function getAveragePrices(month) {
  return db.prepare(`
    SELECT make, model, COUNT(*) as count,
           ROUND(AVG(price)) as avg_price,
           MIN(price) as min_price,
           MAX(price) as max_price
    FROM vehicles
    WHERE scrape_month = ?
    GROUP BY make, model
    ORDER BY avg_price DESC
  `).all(month);
}

/**
 * Get all available months
 */
function getAvailableMonths() {
  return db.prepare(`
    SELECT DISTINCT scrape_month, COUNT(*) as vehicle_count
    FROM vehicles
    GROUP BY scrape_month
    ORDER BY scrape_month DESC
  `).all();
}

/**
 * Get top 10 most listed vehicles (by count) for a month — proxy for "most sold"
 * WHY: Carvana doesn't publish sold data — high inventory turnover = high demand
 */
function getTopModels(month, limit = 10) {
  return db.prepare(`
    SELECT make, model, year, COUNT(*) as listing_count,
           ROUND(AVG(price)) as avg_price,
           MIN(price) as min_price,
           MAX(price) as max_price
    FROM vehicles
    WHERE scrape_month = ?
    GROUP BY make, model, year
    ORDER BY listing_count DESC
    LIMIT ?
  `).all(month, limit);
}

/**
 * Record a scrape run
 */
function startScrapeRun() {
  const result = db.prepare('INSERT INTO scrape_runs (status) VALUES (?)').run('running');
  return result.lastInsertRowid;
}

function completeScrapeRun(runId, vehicleCount, status = 'completed') {
  db.prepare(`
    UPDATE scrape_runs SET completed_at = datetime('now'), vehicle_count = ?, status = ?
    WHERE id = ?
  `).run(vehicleCount, status, runId);
}

function getLastScrapeRun() {
  return db.prepare('SELECT * FROM scrape_runs ORDER BY id DESC LIMIT 1').get();
}

/**
 * Get monthly stats for the last N months — total listed, estimated sold, avg price
 */
function getMonthlyStats(limit = 12) {
  return db.prepare(`
    SELECT
      scrape_month,
      COUNT(*) as total_listed,
      ROUND(AVG(price)) as avg_price,
      MAX(price) as highest_price,
      MIN(price) as lowest_price,
      COUNT(DISTINCT make || ' ' || model) as unique_models
    FROM vehicles
    GROUP BY scrape_month
    ORDER BY scrape_month DESC
    LIMIT ?
  `).all(limit);
}

/**
 * Compute estimated sold — vehicles that appeared in month N but not in month N+1
 * WHY: Carvana doesn't publish sold data — disappearance from inventory is the best proxy
 */
function getEstimatedSold(month) {
  // Find the next month
  const [y, m] = month.split('-').map(Number);
  const nextDate = new Date(y, m, 1); // month is 0-indexed so m is already next month
  const nextMonth = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}`;

  const result = db.prepare(`
    SELECT COUNT(*) as sold_count FROM vehicles v1
    WHERE v1.scrape_month = ?
    AND v1.vehicle_id NOT IN (
      SELECT vehicle_id FROM vehicles WHERE scrape_month = ?
    )
  `).get(month, nextMonth);

  return result?.sold_count || 0;
}

/**
 * Get full 12-month breakdown with estimated sold
 */
function getMonthlyBreakdown(limit = 12) {
  const stats = getMonthlyStats(limit);
  return stats.map(s => ({
    ...s,
    estimated_sold: getEstimatedSold(s.scrape_month),
  }));
}

module.exports = {
  db,
  insertVehicles,
  getTopVehicles,
  getHighestPriced,
  getAveragePrices,
  getAvailableMonths,
  getTopModels,
  startScrapeRun,
  completeScrapeRun,
  getLastScrapeRun,
  getMonthlyStats,
  getEstimatedSold,
  getMonthlyBreakdown,
};
