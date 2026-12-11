import { Actor, log } from 'apify';
import { KalshiClient } from './kalshi-client.js';
import { normalizeMarket, passesFilters, enrichOrderbook, seriesFromTicker } from './analytics.js';
import { feeModel, feeDetail, feeCurve, feePriceFor, settlementSourcesFrom } from './fees.js';

const DEFAULTS = {
    mode: 'discovery', baseUrl: 'https://external-api.kalshi.com/trade-api/v2', marketStatus: 'open',
    maxMarkets: 500, maxPages: 20, pageSize: 200, requestDelayMs: 250, maxRetries: 4,
    maxSpread: 1, minVolume: 0, minOpenInterest: 0, tradesPerMarket: 100, sortBy: 'volume_24h',
    candlePeriodMinutes: 60, monitorIntervalSeconds: 900, monitorDurationMinutes: 60,
    orderbookDepth: 10, outputFormat: 'json',
    includeFees: false, includeFeeCurve: false, includeSettlementSources: false,
};
const MODES = ['discovery', 'event', 'series', 'ticker', 'trades', 'history', 'monitor'];
const MARKET_MODES = ['discovery', 'event', 'series', 'ticker', 'monitor'];
const CANDLE_PERIODS = [1, 60, 1440];
/** Category lookups for ticker mode are capped so a long ticker list cannot spend the whole time limit. */
const MAX_EVENT_LOOKUPS = 50;

// Charge events, named to match the actor's pay-per-event pricing exactly.
const CHARGE = { market: 'market-row', trade: 'trade-row', candle: 'candle-row', snapshot: 'snapshot-row' };

const charges = { market: 0, trade: 0, candle: 0, snapshot: 0 };
let rowCount = 0;

/** Pushes rows and charges for them in one go, so a run that fails later still bills what it returned. */
async function push(rows, chargeFor = null) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    if (!list.length) return;
    await Actor.pushData(list);
    rowCount += list.length;
    if (chargeFor && CHARGE[chargeFor]) {
        charges[chargeFor] += list.length;
        try { await Actor.charge({ eventName: CHARGE[chargeFor], count: list.length }); }
        catch (error) { log.warning(`Could not charge ${CHARGE[chargeFor]}: ${error.message}`); }
    }
}
const freeRow = (rowType, fields) => ({ rowType, source: 'Kalshi', collectedAt: new Date().toISOString(), ...fields });
function sumCharges() { return Object.values(charges).reduce((a, b) => a + b, 0); }

/** One series read serves every market in that series, so fees, the fee curve and settlement sources cost one request per series. */
const seriesDetailCache = new Map();
const wantsSeriesDetail = (config) => Boolean(config.includeFees || config.includeFeeCurve || config.includeSettlementSources);

await Actor.init();

try {
    await run();
} catch (error) {
    log.exception(error, 'Actor failed');
    throw error;
} finally {
    await Actor.exit();
}

async function run() {
    const input = await Actor.getInput() ?? {};
    const config = { ...DEFAULTS, ...input };
    config.candlePeriodMinutes = snapPeriod(config.candlePeriodMinutes);
    const startedAt = new Date().toISOString();
    const client = new KalshiClient(config);
    const store = await Actor.openKeyValueStore('kalshi-market-intelligence-history');

    try {
        validateInput(config);
    } catch (error) {
        // Bad input is the buyer's mistake, not a broken run: one uncharged row and a normal exit.
        await push(freeRow('error', { error: error.message }));
        await saveMetadata(store, { config, startedAt, markets: 0, exchangeStatus: null });
        return;
    }

    let rawMarkets = [];

    if (config.mode === 'discovery' || config.mode === 'monitor') {
        rawMarkets = await discoverMarkets(client, config);
    } else if (config.mode === 'ticker') {
        for (const ticker of config.tickers) {
            try {
                const result = await client.getMarket(ticker);
                rawMarkets.push(result.market ?? result);
            } catch (error) {
                await push(freeRow('error', { marketTicker: ticker, error: `Could not read this market: ${error.message}` }));
            }
        }
    } else if (config.mode === 'event') {
        for (const ticker of config.eventTickers) {
            try {
                const result = await client.getEvent(ticker, true);
                const event = result.event ?? result;
                const nested = (event.markets ?? result.markets ?? []).map((market) => ({ ...market, _seriesCategory: event.category ?? null }));
                rawMarkets.push(...nested);
            } catch (error) {
                await push(freeRow('error', { eventTicker: ticker, error: `Could not read this event: ${error.message}` }));
            }
        }
    } else if (config.mode === 'series') {
        for (const seriesTicker of config.seriesTickers) {
            try {
                const series = await client.getSeries(seriesTicker);
                const category = (series.series ?? series).category ?? null;
                const markets = await client.listMarkets({ status: config.marketStatus, seriesTicker, limit: config.pageSize, maxPages: config.maxPages, maxItems: Math.max(config.maxMarkets, 200) });
                rawMarkets.push(...markets.map((market) => ({ ...market, _seriesCategory: category })));
            } catch (error) {
                await push(freeRow('error', { seriesTicker, error: `Could not read this series: ${error.message}` }));
            }
        }
    } else if (config.mode === 'trades') {
        const tickers = config.tickers?.length ? config.tickers : [null];
        for (const ticker of tickers) {
            try {
                const trades = await client.getTrades({ ticker, limit: config.tradesPerMarket, maxPages: config.maxPages });
                await push(trades.map((trade) => ({ rowType: 'trade', source: 'Kalshi', marketTicker: trade.ticker ?? ticker, collectedAt: new Date().toISOString(), ...trade })), 'trade');
            } catch (error) {
                await push(freeRow('error', { marketTicker: ticker, error: `Could not read trades: ${error.message}` }));
            }
        }
    } else if (config.mode === 'history') {
        for (const ticker of config.tickers) {
            try {
                const marketResponse = await client.getMarket(ticker);
                const market = marketResponse.market ?? marketResponse;
                await collectCandles(client, ticker, market.series_ticker ?? seriesFromTicker(ticker), config);
            } catch (error) {
                await push(freeRow('error', { marketTicker: ticker, error: `Could not read candles: ${error.message}` }));
            }
        }
    }

    if (MARKET_MODES.includes(config.mode)) {
        if (config.mode === 'ticker' && config.categories?.length) await annotateCategories(client, rawMarkets);
        const selectedTickers = new Set(config.tickers ?? []);
        let normalized = rawMarkets.map((raw) => normalizeMarket(raw)).filter((market) => passesFilters(market, config));
        if (selectedTickers.size) normalized = normalized.filter((market) => selectedTickers.has(market.marketTicker));
        normalized = sortMarkets(normalized, config.sortBy).slice(0, config.maxMarkets);
        if (wantsSeriesDetail(config)) normalized = await addSeriesDetail(client, normalized, config);

        if (config.mode === 'monitor') {
            const deadline = Date.now() + config.monitorDurationMinutes * 60_000;
            let cycle = 0;
            if (!normalized.length) {
                await push(freeRow('note', { note: 'Monitor mode found no markets to watch.', hint: 'Loosen the filters or change marketStatus.', mode: config.mode }));
                await saveMetadata(store, { config, startedAt, markets: 0, exchangeStatus: null });
                return;
            }
            do {
                cycle += 1;
                const stamp = new Date().toISOString();
                const fresh = cycle === 1 ? normalized : await refreshMarkets(client, normalized, config);
                const snapshot = fresh.map((market) => ({ ...market, rowType: 'snapshot', snapshotCycle: cycle, collectedAt: stamp }));
                await push(snapshot, 'snapshot');
                if (config.snapshotEnabled) {
                    for (const market of snapshot) await persistSnapshot(store, market, 500);
                }
                await Actor.setStatusMessage(`Monitoring cycle ${cycle}; ${snapshot.length} markets captured`);
                if (Date.now() + config.monitorIntervalSeconds * 1000 > deadline) break;
                await delay(config.monitorIntervalSeconds * 1000);
            } while (Date.now() < deadline);
        } else {
            if (config.includeOrderbook) normalized = await addOrderbooks(client, normalized, config);
            for (const market of normalized) {
                await push(market, 'market');
                if (config.snapshotEnabled) await persistSnapshot(store, { ...market, rowType: 'snapshot' }, 500);
                if (config.includeTrades && market.marketTicker) {
                    try {
                        const trades = await client.getTrades({ ticker: market.marketTicker, limit: config.tradesPerMarket, maxPages: config.maxPages });
                        await push(trades.map((trade) => ({ rowType: 'trade', source: 'Kalshi', marketTicker: market.marketTicker, collectedAt: new Date().toISOString(), ...trade })), 'trade');
                    } catch (error) {
                        await push(freeRow('error', { marketTicker: market.marketTicker, error: `Could not read trades: ${error.message}` }));
                    }
                }
                if (config.includeHistoricalCandles && market.marketTicker) {
                    const seriesTicker = market.seriesTicker ?? seriesFromTicker(market.marketTicker);
                    try { await collectCandles(client, market.marketTicker, seriesTicker, config); }
                    catch (error) { await push(freeRow('error', { marketTicker: market.marketTicker, error: `Could not read candles: ${error.message}` })); }
                }
            }
        }
    }

    if (rowCount === 0) {
        await push(freeRow('note', {
            note: 'Nothing matched this run.',
            hint: 'No market matched the filters. Lower minVolume or minOpenInterest, widen maxSpread, or drop keywords and categories.',
            mode: config.mode, marketStatus: config.marketStatus,
        }));
    }

    if (config.outputFormat === 'csv' || config.outputFormat === 'both') await exportDatasetCsv(store);
    let exchangeStatus;
    try { exchangeStatus = await client.getExchangeStatus(); } catch (error) { log.warning(`Could not retrieve exchange status: ${error.message}`); }
    await saveMetadata(store, { config, startedAt, markets: rawMarkets.length, exchangeStatus: exchangeStatus ?? null });
    log.info(`Kalshi Market Intelligence finished: ${rowCount} rows, ${sumCharges()} charged`);
}

async function saveMetadata(store, { config, startedAt, markets, exchangeStatus }) {
    await store.setValue('RUN-METADATA', {
        actor: 'Kalshi Market Intelligence', versionNumber: '0.2.0', mode: config.mode,
        startedAt, finishedAt: new Date().toISOString(), marketsRead: markets, rows: rowCount, charged: charges,
        exchangeStatus, note: 'Dataset records are the primary output. CSV is an additional best-effort export.',
    });
}

/**
 * Discovery goes through events, not markets. `/markets?status=open` is paginated newest-first and the first
 * 30,000 rows are all KXMVE combo markets with no volume, which is useless output. Events carry real markets,
 * and each event also carries the series ticker and the category, so nothing extra has to be fetched.
 */
async function discoverMarkets(client, config) {
    const wanted = Math.max(config.maxMarkets * 4, 2000);
    const events = await client.listEvents({ status: config.marketStatus, maxPages: config.maxPages, maxMarkets: wanted });
    const markets = [];
    for (const event of events) {
        for (const market of event.markets ?? []) {
            markets.push({
                ...market,
                series_ticker: event.series_ticker ?? seriesFromTicker(market.ticker),
                _seriesCategory: event.category ?? null,
            });
        }
    }
    return markets;
}

/** Ticker mode has no event in hand, so the category costs one lookup per event, capped. */
async function annotateCategories(client, markets) {
    const cache = new Map();
    for (const market of markets) {
        const eventTicker = market.event_ticker;
        if (!eventTicker || cache.has(eventTicker)) continue;
        if (cache.size >= MAX_EVENT_LOOKUPS) break;
        try {
            const response = await client.getEvent(eventTicker, false);
            cache.set(eventTicker, (response.event ?? response).category ?? null);
        } catch { cache.set(eventTicker, null); }
    }
    for (const market of markets) {
        if (!market._seriesCategory) market._seriesCategory = cache.get(market.event_ticker) ?? null;
    }
}

function sortMarkets(markets, sortBy) {
    if (sortBy === 'volume_24h') return markets.sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0) || (b.volume ?? 0) - (a.volume ?? 0));
    if (sortBy === 'open_interest') return markets.sort((a, b) => (b.openInterest ?? 0) - (a.openInterest ?? 0));
    if (sortBy === 'close_time') return markets.sort((a, b) => String(a.closeTime ?? '').localeCompare(String(b.closeTime ?? '')));
    if (sortBy === 'volume') return markets.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
    return markets;
}

/** One series read serves every market in that series, so feed, fees and fee curve cost one request per series. */
async function addSeriesDetail(client, markets, config) {
    const results = [];
    for (const market of markets) {
        const seriesTicker = market.seriesTicker ?? seriesFromTicker(market.marketTicker);
        let cached = seriesTicker ? seriesDetailCache.get(seriesTicker) : null;
        // A failed lookup is retried after five minutes, because monitor runs can last an hour and a rate limit
        // early in the run should not cost every later snapshot its fees.
        if (cached?.failed && Date.now() - (cached.failedAt ?? 0) > 300_000) cached = null;
        if (seriesTicker && !cached) {
            try {
                const response = await client.getSeries(seriesTicker);
                cached = { series: response.series ?? response };
            } catch (error) {
                log.warning(`Series detail unavailable for ${seriesTicker}: ${error.message}`);
                cached = { failed: error.message, failedAt: Date.now() };
            }
            seriesDetailCache.set(seriesTicker, cached);
        }
        if (!seriesTicker) cached = { failed: 'No series ticker could be worked out for this market.' };

        const extra = {};
        if (config.includeFees || config.includeFeeCurve) {
            if (cached.failed) {
                extra.fees = { available: false, reason: `The series fee schedule could not be read: ${cached.failed}` };
            } else {
                const model = feeModel(cached.series, market.marketTicker);
                const { price, priceBasis } = feePriceFor(market);
                extra.fees = feeDetail(model, { price, priceBasis });
                if (config.includeFeeCurve) extra.fees.curve = feeCurve(model);
            }
        }
        if (config.includeSettlementSources) {
            extra.settlementSources = cached.failed ? [] : settlementSourcesFrom(cached.series);
        }
        results.push({ ...market, ...extra });
    }
    return results;
}

async function addOrderbooks(client, markets, config) {
    const results = [];
    for (const market of markets) {
        try {
            const book = await client.getOrderbook(market.marketTicker, config.orderbookDepth);
            results.push(enrichOrderbook(market, book));
        } catch (error) {
            const authLimited = error.status === 401 || error.status === 403;
            log.warning(`Order book unavailable for ${market.marketTicker}: ${error.message}`);
            results.push({ ...market, liquidity: { available: false, measurement: 'not_collected', reason: authLimited ? 'endpoint_requires_authorization' : 'request_failed', message: error.message } });
        }
    }
    return results;
}

async function collectCandles(client, ticker, seriesTicker, config) {
    if (!seriesTicker) {
        await push(freeRow('error', { marketTicker: ticker, error: 'No series ticker could be worked out for this market.' }));
        return;
    }
    const end = config.historyEnd ? Date.parse(config.historyEnd) : Date.now();
    const start = config.historyStart ? Date.parse(config.historyStart) : end - 7 * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error('historyStart and historyEnd must be valid ISO dates, and the start must come before the end.');
    const payload = await client.getCandles({ seriesTicker, ticker, startTs: Math.floor(start / 1000), endTs: Math.floor(end / 1000), period: config.candlePeriodMinutes });
    const candles = payload.candlesticks ?? payload.candles ?? payload.data?.candlesticks ?? [];
    if (!candles.length) {
        await push(freeRow('note', { marketTicker: ticker, seriesTicker, note: 'Kalshi returned no candles for this market and window. A market that never traded has none.', windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString() }));
        return;
    }
    await push(candles.map((candle) => ({ rowType: 'candle', source: 'Kalshi', marketTicker: ticker, seriesTicker, periodMinutes: config.candlePeriodMinutes, collectedAt: new Date().toISOString(), ...candle })), 'candle');
}

async function refreshMarkets(client, previous, config) {
    const refreshed = [];
    for (const old of previous) {
        try { const result = await client.getMarket(old.marketTicker); refreshed.push(normalizeMarket(result.market ?? result)); }
        catch (error) { log.warning(`Refresh failed for ${old.marketTicker}: ${error.message}`); }
    }
    const filtered = refreshed.filter((market) => passesFilters(market, config));
    return wantsSeriesDetail(config) ? addSeriesDetail(client, filtered, config) : filtered;
}

async function persistSnapshot(store, snapshot, maxHistory) {
    const key = `HISTORY-${safeKey(snapshot.marketTicker)}`;
    const history = await store.getValue(key) ?? [];
    history.push(snapshot);
    if (history.length > maxHistory) history.splice(0, history.length - maxHistory);
    await store.setValue(key, history);
}

async function exportDatasetCsv(store) {
    const dataset = await Actor.openDataset();
    const all = await dataset.getData({ limit: 100000 });
    if (!all.items?.length) return;
    const headers = [...new Set(all.items.flatMap((item) => Object.keys(item)))];
    const escape = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
    const csv = [headers.map(escape).join(','), ...all.items.map((item) => headers.map((key) => escape(typeof item[key] === 'object' ? JSON.stringify(item[key]) : item[key])).join(','))].join('\n');
    await store.setValue('OUTPUT.csv', csv, { contentType: 'text/csv; charset=utf-8' });
}

function snapPeriod(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 60;
    return CANDLE_PERIODS.reduce((best, period) => (Math.abs(period - n) < Math.abs(best - n) ? period : best), 60);
}

function validateInput(config) {
    if (!MODES.includes(config.mode)) throw new Error(`Unsupported mode: ${config.mode}. Use one of ${MODES.join(', ')}.`);
    if (!Number.isInteger(config.maxMarkets) || config.maxMarkets < 1) throw new Error('maxMarkets must be a positive integer.');
    if (config.mode === 'ticker' && !config.tickers?.length) throw new Error('Ticker mode needs at least one market ticker in "tickers".');
    if (config.mode === 'event' && !config.eventTickers?.length) throw new Error('Event mode needs at least one event ticker in "eventTickers".');
    if (config.mode === 'series' && !config.seriesTickers?.length) throw new Error('Series mode needs at least one series ticker in "seriesTickers".');
    if (config.mode === 'history' && !config.tickers?.length) throw new Error('History mode needs at least one market ticker in "tickers".');
    if (!/^https:\/\//.test(config.baseUrl)) throw new Error('baseUrl must use HTTPS.');
}
function safeKey(value) { return String(value ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100); }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
