/**
 * Carvana inventory scraper using Playwright
 * WHY: Carvana's API is behind Cloudflare — headless browser is the only reliable
 * way to access their vehicle inventory data without a paid third-party service.
 *
 * Strategy: Navigate to Carvana's search page sorted by highest price,
 * intercept the API responses that contain vehicle JSON data,
 * and store results in SQLite for monthly leaderboard tracking.
 */
const { chromium } = require('playwright');
const { insertVehicles, startScrapeRun, completeScrapeRun } = require('./db');

// WHY: YYYY-MM format for monthly grouping — all scrapes in a calendar month aggregate together
function getCurrentMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Build a Carvana search URL sorted by highest price
 * WHY: Carvana encodes filters as base64 JSON in the cvnaid parameter
 */
function buildSearchUrl(page = 1) {
  const filters = {
    filters: {},
    sortBy: 'HighestPrice',
  };
  const encoded = Buffer.from(JSON.stringify(filters)).toString('base64');
  return `https://www.carvana.com/cars/filters?cvnaid=${encoded}&page=${page}`;
}

/**
 * Parse vehicle data from the page DOM
 * WHY: Primary approach — the screenshot confirms Carvana renders vehicle cards
 * with year/make/model in headings, price as "$XXX,XXX", and mileage as "XXk miles"
 */
async function parseVehiclesFromPage(page) {
  return await page.evaluate(() => {
    const vehicles = [];
    const seen = new Set();

    // WHY: Find all links to vehicle pages — each card links to /vehicle/{id}
    const allLinks = document.querySelectorAll('a[href*="/vehicle/"]');
    allLinks.forEach(link => {
      const href = link.getAttribute('href') || '';
      const idMatch = href.match(/\/vehicle\/(\d+)/);
      if (!idMatch || seen.has(idMatch[1])) return;
      seen.add(idMatch[1]);

      // Walk up to find the containing card
      const card = link.closest('[class*="tile"], [class*="card"], [class*="result"], section, article')
                   || link.parentElement?.parentElement?.parentElement || link.parentElement;
      if (!card) return;

      const text = card.innerText || '';
      const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

      // WHY: Parse price — first $-prefixed number, e.g. "$127,990"
      const priceMatch = text.match(/\$([\d,]+)/);
      const price = priceMatch ? parseInt(priceMatch[1].replace(/,/g, '')) : 0;

      // WHY: Parse year/make/model — pattern "2024 Land Rover Range Rover"
      let year = null, make = 'Unknown', model = 'Unknown';
      for (const line of lines) {
        const ymm = line.match(/^(20\d{2})\s+(\S+)\s+(.+)$/);
        if (ymm) {
          year = parseInt(ymm[1]);
          make = ymm[2];
          model = ymm[3];
          break;
        }
      }

      // WHY: Parse mileage — "21k miles" or "8k miles" or "21,000 miles"
      const mileageMatch = text.match(/([\d,.]+)\s*k?\s*miles?/i);
      let mileage = null;
      if (mileageMatch) {
        const raw = mileageMatch[1].replace(/,/g, '');
        mileage = text.includes('k miles') || text.includes('k mile')
          ? Math.round(parseFloat(raw) * 1000)
          : parseInt(raw);
      }

      // WHY: Parse trim — line after year/make/model, e.g. "P530 Autobiography LWB · 21k miles"
      let trim = null;
      for (const line of lines) {
        if (line.match(/·/) && !line.includes('$')) {
          trim = line.split('·')[0].trim();
          break;
        }
      }

      // Image — first img in the card
      const img = card.querySelector('img');
      const imageUrl = img?.src || img?.getAttribute('data-src') || null;

      if (price > 0) {
        vehicles.push({
          vehicleId: idMatch[1],
          year, make, model, trim, price, mileage,
          carvanaUrl: `https://www.carvana.com/vehicle/${idMatch[1]}`,
          imageUrl,
        });
      }
    });

    return vehicles;
  });
}

/**
 * Main scrape function
 * WHY: Uses two strategies — intercept API responses (preferred) and DOM parsing (fallback)
 */
async function scrape() {
  const scrapeMonth = getCurrentMonth();
  const runId = startScrapeRun();
  console.log(`[scraper] Starting scrape for ${scrapeMonth} (run #${runId})`);

  let allVehicles = [];
  let browser;

  try {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1440, height: 900 },
    });

    const page = await context.newPage();

    // WHY: Intercept API responses to capture raw JSON vehicle data (more reliable than DOM parsing)
    const interceptedVehicles = [];
    page.on('response', async (response) => {
      const url = response.url();
      if (
        (url.includes('inventory') || url.includes('vehicles') || url.includes('search')) &&
        response.headers()['content-type']?.includes('application/json')
      ) {
        try {
          const json = await response.json();
          // Try to find vehicle array in various response structures
          const results = json.inventory?.results || json.results || json.vehicles || json.data?.results || [];
          if (Array.isArray(results) && results.length > 0) {
            console.log(`[scraper] Intercepted ${results.length} vehicles from ${url.substring(0, 80)}...`);
            for (const item of results) {
              const v = item.vehicle || item;
              interceptedVehicles.push({
                vehicleId: String(v.stockNumber || v.id || v.vehicleId || ''),
                vin: v.vin || null,
                year: v.year || null,
                make: v.make || 'Unknown',
                model: v.model || 'Unknown',
                trim: v.trim || null,
                price: v.pricing?.price || v.price || v.listPrice || 0,
                mileage: v.mileage || null,
                exteriorColor: v.exteriorColor || null,
                bodyStyle: v.bodyStyle || null,
                imageUrl: v.images?.hero || v.images?.front || v.imageUrl || v.heroImageUrl || null,
                carvanaUrl: v.stockNumber ? `https://www.carvana.com/vehicle/${v.stockNumber}` : null,
              });
            }
          }
        } catch (e) {
          // Not JSON or parsing failed — ignore
        }
      }
    });

    // WHY: 5 pages × ~20 vehicles = ~100 highest-priced vehicles — enough for a good leaderboard
    const PAGES_TO_SCRAPE = 5;
    for (let pageNum = 1; pageNum <= PAGES_TO_SCRAPE; pageNum++) {
      const url = buildSearchUrl(pageNum);
      console.log(`[scraper] Loading page ${pageNum}/${PAGES_TO_SCRAPE}...`);

      try {
        // WHY: Use 'domcontentloaded' instead of 'networkidle' — Carvana streams
        // background requests indefinitely which causes networkidle to timeout
        await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: 30000,
        });

        // WHY: Wait for vehicle cards to render — Carvana is a SPA, content loads async
        await page.waitForTimeout(6000);

        // WHY: Scroll down to trigger lazy-loading of more vehicle cards
        for (let s = 0; s < 5; s++) {
          await page.evaluate(() => window.scrollBy(0, 800));
          await page.waitForTimeout(1500);
        }

        // Try DOM parsing
        const domVehicles = await parseVehiclesFromPage(page);
        if (domVehicles.length > 0) {
          console.log(`[scraper] Parsed ${domVehicles.length} vehicles from DOM on page ${pageNum}`);
        }

        // Merge DOM-parsed vehicles (only if we didn't get them from API interception)
        for (const v of domVehicles) {
          if (v.price > 0 && !interceptedVehicles.find(iv => iv.vehicleId === v.vehicleId)) {
            interceptedVehicles.push(v);
          }
        }
      } catch (err) {
        console.error(`[scraper] Page ${pageNum} failed:`, err.message);
        if (pageNum === 1) {
          // WHY: If the first page fails, Cloudflare likely blocked us — take a screenshot for debugging
          await page.screenshot({ path: 'debug-screenshot.png' }).catch(() => {});
          console.log('[scraper] Debug screenshot saved to debug-screenshot.png');
        }
      }
    }

    allVehicles = interceptedVehicles;
    console.log(`[scraper] Total vehicles collected: ${allVehicles.length}`);

    if (allVehicles.length > 0) {
      insertVehicles(allVehicles, scrapeMonth);
      console.log(`[scraper] Inserted ${allVehicles.length} vehicles for ${scrapeMonth}`);
    }

    completeScrapeRun(runId, allVehicles.length, 'completed');
  } catch (err) {
    console.error('[scraper] Fatal error:', err);
    completeScrapeRun(runId, allVehicles.length, 'failed');
  } finally {
    if (browser) await browser.close();
  }

  return allVehicles.length;
}

// Run directly if called as a script
if (require.main === module) {
  scrape().then(count => {
    console.log(`[scraper] Done. ${count} vehicles scraped.`);
    process.exit(0);
  }).catch(err => {
    console.error('[scraper] Fatal:', err);
    process.exit(1);
  });
}

module.exports = { scrape };
