const num = (...values) => {
    for (const value of values) {
        if (value !== undefined && value !== null && value !== '') {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return null;
};

/**
 * Kalshi market tickers are `SERIES-EVENTSUFFIX-STRIKE`, and the API does not put `series_ticker` on a market
 * object. The prefix is the series ticker (checked against the event's own `series_ticker` on a sample), which
 * saves one request per market.
 */
export function seriesFromTicker(ticker) {
    const text = String(ticker ?? '');
    const dash = text.indexOf('-');
    return dash > 0 ? text.slice(0, dash) : null;
}

export function normalizeMarket(raw, collectedAt = new Date().toISOString()) {
    const yesBid = raw.yes_bid_dollars != null ? num(raw.yes_bid_dollars) : centsToDollars(raw.yes_bid);
    const yesAsk = raw.yes_ask_dollars != null ? num(raw.yes_ask_dollars) : centsToDollars(raw.yes_ask);
    const noBid = raw.no_bid_dollars != null ? num(raw.no_bid_dollars) : centsToDollars(raw.no_bid);
    const noAsk = raw.no_ask_dollars != null ? num(raw.no_ask_dollars) : centsToDollars(raw.no_ask);
    const lastPrice = raw.last_price_dollars != null ? num(raw.last_price_dollars) : centsToDollars(raw.last_price);
    const midpoint = yesBid !== null && yesAsk !== null ? (yesBid + yesAsk) / 2 : null;
    const probability = midpoint ?? (lastPrice !== null ? lastPrice : yesBid ?? yesAsk);
    const spread = yesBid !== null && yesAsk !== null ? round(Math.max(0, yesAsk - yesBid)) : null;
    const volume = num(raw.volume_fp, raw.volume) ?? 0;
    const openInterest = num(raw.open_interest_fp, raw.open_interest) ?? 0;
    return {
        rowType: 'market', source: 'Kalshi', marketTicker: raw.ticker ?? null,
        eventTicker: raw.event_ticker ?? null, seriesTicker: raw.series_ticker ?? seriesFromTicker(raw.ticker),
        title: raw.title ?? null, subtitle: raw.subtitle ?? raw.yes_sub_title ?? raw.no_sub_title ?? null,
        category: raw.category ?? raw._seriesCategory ?? null, seriesTags: raw._seriesTags ?? raw.tags ?? [],
        status: raw.status ?? null, result: raw.result ?? null,
        yesBid, yesAsk, noBid, noAsk, lastPrice,
        impliedProbability: probability === null ? null : round(probability * 100, 4),
        probabilityMethod: midpoint !== null ? 'yes_bid_ask_midpoint' : lastPrice !== null ? 'last_traded_price' : probability !== null ? 'best_available_yes_quote' : null,
        spread, volume, volume24h: num(raw.volume_24h_fp, raw.volume_24h), openInterest,
        liquidity: { available: false, measurement: 'not_collected', note: 'Order-book depth is not inferred from volume or open interest.' },
        openTime: raw.open_time ?? null, closeTime: raw.close_time ?? null,
        expirationTime: raw.expiration_time ?? raw.expected_expiration_time ?? null,
        latestExpirationTime: raw.latest_expiration_time ?? null,
        rulesPrimary: raw.rules_primary ?? null, rulesSecondary: raw.rules_secondary ?? null,
        collectedAt, rawSourceUpdatedAt: raw.updated_time ?? raw.updated_at ?? null,
    };
}
function centsToDollars(value) { const n = num(value); return n === null ? null : n / 100; }
function round(value, places = 6) { return Number(value.toFixed(places)); }

export function passesFilters(market, input) {
    if ((market.volume ?? 0) < (input.minVolume ?? 0)) return false;
    if ((market.openInterest ?? 0) < (input.minOpenInterest ?? 0)) return false;
    if (input.onlyPriced && market.impliedProbability === null) return false;
    if (market.spread !== null && market.spread > (input.maxSpread ?? 1)) return false;
    const keywords = (input.keywords ?? []).map((x) => String(x).toLowerCase()).filter(Boolean);
    const haystack = [market.marketTicker, market.eventTicker, market.seriesTicker, market.title, market.subtitle, market.rulesPrimary, market.rulesSecondary, market.category, ...(market.seriesTags ?? [])].join(' ').toLowerCase();
    if (keywords.length && !keywords.some((word) => haystack.includes(word))) return false;
    const categories = (input.categories ?? []).map((x) => String(x).toLowerCase()).filter(Boolean);
    if (categories.length && !categories.some((category) => String(market.category ?? '').toLowerCase().includes(category) || (market.seriesTags ?? []).some((tag) => String(tag).toLowerCase().includes(category)))) return false;
    return true;
}

export function enrichOrderbook(market, payload) {
    const book = payload.orderbook_fp ?? payload.orderbook ?? payload;
    const yes = normalizeLevels(book.yes_dollars ?? book.yes ?? []);
    const no = normalizeLevels(book.no_dollars ?? book.no ?? []);
    const yesBid = yes[0]?.price ?? null;
    const noBid = no[0]?.price ?? null;
    const yesAsk = noBid === null ? null : round(1 - noBid);
    const spread = yesBid !== null && yesAsk !== null ? Math.max(0, yesAsk - yesBid) : market.spread;
    const depth = (levels) => levels.reduce((sum, level) => sum + level.price * level.quantity, 0);
    return { ...market, yesBid: yesBid ?? market.yesBid, yesAsk: yesAsk ?? market.yesAsk,
        noBid: noBid ?? market.noBid, noAsk: yesBid === null ? market.noAsk : round(1 - yesBid), spread,
        liquidity: { available: true, measurement: 'visible_orderbook_depth', yesBidLevels: yes.length, noBidLevels: no.length,
            yesBidContracts: yes.reduce((s, x) => s + x.quantity, 0), noBidContracts: no.reduce((s, x) => s + x.quantity, 0),
            yesBidNotional: round(depth(yes)), noBidNotional: round(depth(no)) } };
}
function normalizeLevels(levels) {
    if (!Array.isArray(levels)) return [];
    return levels.map((level) => {
        if (Array.isArray(level)) return { price: Number(level[0]), quantity: Number(level[1]) };
        return { price: Number(level.price_dollars ?? level.price), quantity: Number(level.quantity_fp ?? level.quantity) };
    }).filter((x) => Number.isFinite(x.price) && Number.isFinite(x.quantity)).sort((a, b) => b.price - a.price);
}
