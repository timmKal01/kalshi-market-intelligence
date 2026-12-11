import { constants, sign as cryptoSign } from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RETRYABLE_STATUS = [408, 425, 429, 500, 502, 503, 504];

export class KalshiClient {
    constructor({ baseUrl, requestDelayMs = 250, maxRetries = 4, apiKeyId = process.env.KALSHI_API_KEY_ID, privateKeyPem = process.env.KALSHI_PRIVATE_KEY_PEM }) {
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.requestDelayMs = requestDelayMs;
        this.maxRetries = maxRetries;
        this.apiKeyId = apiKeyId;
        this.privateKeyPem = privateKeyPem?.replaceAll('\\n', '\n');
        this.lastRequestAt = 0;
    }

    async get(path, params = {}, authenticated = false) {
        const url = new URL(`${this.baseUrl}${path}`);
        for (const [key, value] of Object.entries(params)) {
            if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
        }
        let lastError;
        for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
            const wait = Math.max(0, this.requestDelayMs - (Date.now() - this.lastRequestAt));
            if (wait) await sleep(wait);
            this.lastRequestAt = Date.now();
            try {
                const headers = { accept: 'application/json', 'user-agent': 'KalshiMarketIntelligence-ApifyActor/1.0' };
                if (authenticated) Object.assign(headers, this.createAuthHeaders('GET', url.pathname));
                const response = await fetch(url, {
                    method: 'GET',
                    headers,
                    signal: AbortSignal.timeout(30000),
                });
                if (response.ok) return await response.json();
                const body = (await response.text()).slice(0, 1000);
                const error = new Error(`Kalshi API ${response.status} ${response.statusText}: ${body}`);
                error.status = response.status;
                if (response.status === 401 || response.status === 403) throw error;
                if (![408, 425, 429, 500, 502, 503, 504].includes(response.status)) throw error;
                lastError = error;
                const retryAfter = Number(response.headers.get('retry-after'));
                await sleep(retryAfter > 0 ? retryAfter * 1000 : Math.min(15000, 750 * (2 ** attempt)) + Math.random() * 250);
            } catch (error) {
                // Only rate limits, server errors and network failures are worth another try. A 400 or 404 is
                // an answer, and retrying it four times turned a typo into a 20-second stall.
                if (error.status && !RETRYABLE_STATUS.includes(error.status)) throw error;
                lastError = error;
                if (attempt === this.maxRetries) break;
                await sleep(Math.min(15000, 750 * (2 ** attempt)) + Math.random() * 250);
            }
        }
        throw lastError ?? new Error('Kalshi API request failed');
    }

    async listMarkets({ status, seriesTicker, eventTicker, ticker, limit = 200, maxPages = 50, maxItems = 500 }) {        const items = [];
        let cursor;
        for (let page = 0; page < maxPages && items.length < maxItems; page += 1) {
            const params = { limit: Math.min(1000, limit), cursor, status: status && status !== 'all' ? status : undefined,
                series_ticker: seriesTicker, event_ticker: eventTicker, tickers: ticker };
            const data = await this.get('/markets', params);
            const batch = data.markets ?? data.data?.markets ?? [];
            if (!Array.isArray(batch) || batch.length === 0) break;
            items.push(...batch.slice(0, maxItems - items.length));
            cursor = data.cursor ?? data.next_cursor;
            if (!cursor) break;
        }
        return items;
    }

    /**
     * Events, with their markets nested. Event pagination is the only way to get real (non-combo) markets:
     * paginating `/markets` directly returns tens of thousands of zero-volume KXMVE combos first.
     */
    async listEvents({ status, maxPages = 20, maxMarkets = 2000, pageLimit = 200 }) {
        const events = [];
        let marketCount = 0;
        let cursor;
        for (let page = 0; page < maxPages; page += 1) {
            const data = await this.get('/events', {
                limit: Math.min(200, pageLimit), cursor,
                status: status && status !== 'all' ? status : undefined,
                with_nested_markets: true,
            });
            const batch = data.events ?? [];
            if (!Array.isArray(batch) || batch.length === 0) break;
            for (const event of batch) {
                events.push(event);
                marketCount += event.markets?.length ?? 0;
            }
            cursor = data.cursor ?? data.next_cursor;
            if (!cursor || marketCount >= maxMarkets) break;
        }
        return events;
    }

    async getMarket(ticker) {
        try { return await this.get(`/markets/${encodeURIComponent(ticker)}`); }
        catch (error) {
            if (error.status !== 404) throw error;
            return this.get(`/historical/markets/${encodeURIComponent(ticker)}`);
        }
    }
    async getEvent(ticker, nested = true) { return this.get(`/events/${encodeURIComponent(ticker)}`, { with_nested_markets: nested }); }
    async getSeries(ticker) { return this.get(`/series/${encodeURIComponent(ticker)}`); }
    async getTrades({ ticker, limit = 100, maxPages = 5 }) {
        const items = []; let cursor;
        for (let page = 0; page < maxPages; page += 1) {
            const data = await this.get('/markets/trades', { ticker, limit: Math.min(1000, limit), cursor });
            const batch = data.trades ?? data.data?.trades ?? [];
            if (!Array.isArray(batch) || !batch.length) break;
            items.push(...batch);
            cursor = data.cursor ?? data.next_cursor;
            if (!cursor || items.length >= limit) break;
        }
        return items.slice(0, limit);
    }
    async getCandles({ seriesTicker, ticker, startTs, endTs, period }) {
        // Kalshi rejects long windows (1-minute candles over 7 days, hourly over a year) with a 400, so the
        // window is capped up front and then halved until the API accepts it.
        const capDays = period === 1 ? 3 : period === 60 ? 180 : 3650;
        const first = Math.max(startTs, endTs - capDays * 86400);
        const path = `/series/${encodeURIComponent(seriesTicker)}/markets/${encodeURIComponent(ticker)}/candlesticks`;
        const attempt = (start) => this.get(path, { start_ts: start, end_ts: endTs, period_interval: period, include_latest_before_start: true });
        try {
            return await attempt(first);
        } catch (error) {
            if (error.status !== 400) throw error;
            for (const days of [30, 7, 3, 1]) {
                const start = Math.max(startTs, endTs - days * 86400);
                if (start <= first) break;
                try { return await attempt(start); } catch (narrow) { if (narrow.status !== 400) throw narrow; }
            }
            throw error;
        }
    }
    async getOrderbook(ticker, depth = 10) {
        // The public order book answers without credentials; a signed request is only a fallback for accounts
        // that Kalshi decides to authenticate.
        const path = `/markets/${encodeURIComponent(ticker)}/orderbook`;
        try {
            return await this.get(path, { depth });
        } catch (error) {
            const needsAuth = error.status === 401 || error.status === 403;
            if (!needsAuth || !this.apiKeyId || !this.privateKeyPem) throw error;
            return this.get(path, { depth }, true);
        }
    }

    createAuthHeaders(method, requestPath) {
        if (!this.apiKeyId || !this.privateKeyPem) {
            const error = new Error('Kalshi order-book access requires KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PEM Actor environment variables.');
            error.status = 401;
            throw error;
        }
        const timestamp = String(Date.now());
        const message = `${timestamp}${method.toUpperCase()}${requestPath}`;
        const signature = cryptoSign('sha256', Buffer.from(message), {
            key: this.privateKeyPem,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        }).toString('base64');
        return {
            'KALSHI-ACCESS-KEY': this.apiKeyId,
            'KALSHI-ACCESS-SIGNATURE': signature,
            'KALSHI-ACCESS-TIMESTAMP': timestamp,
        };
    }
    async getExchangeStatus() { return this.get('/exchange/status'); }
}
