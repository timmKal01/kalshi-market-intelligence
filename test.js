import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMarket, passesFilters, enrichOrderbook, seriesFromTicker } from './src/analytics.js';

test('normalizes market and calculates midpoint probability', () => {
    const market = normalizeMarket({ ticker: 'T1', yes_bid_dollars: '0.40', yes_ask_dollars: '0.50', volume_fp: '100', open_interest_fp: '20' });
    assert.equal(market.impliedProbability, 45);
    assert.equal(market.spread, 0.1);
    assert.equal(market.probabilityMethod, 'yes_bid_ask_midpoint');
});

test('filters by volume and keyword', () => {
    const market = normalizeMarket({ ticker: 'BTC-1', title: 'Bitcoin above threshold?', volume: 500, open_interest: 50 });
    assert.equal(passesFilters(market, { minVolume: 100, keywords: ['bitcoin'], maxSpread: 1 }), true);
    assert.equal(passesFilters(market, { minVolume: 1000, maxSpread: 1 }), false);
});

test('derives visible liquidity from order book only', () => {
    const market = normalizeMarket({ ticker: 'T2' });
    const result = enrichOrderbook(market, { orderbook_fp: { yes_dollars: [['0.60', '10']], no_dollars: [['0.30', '20']] } });
    assert.equal(result.liquidity.available, true);
    assert.equal(result.yesAsk, 0.7);
});

// The API never puts series_ticker on a market object, which used to leave history mode, candles and the
// category filter permanently empty. The ticker prefix is the series.
test('derives the series ticker from the market ticker', () => {
    assert.equal(seriesFromTicker('KXBTCD-26DEC1013-T57299.99'), 'KXBTCD');
    assert.equal(seriesFromTicker('KXHIGHNY-26DEC09-T55'), 'KXHIGHNY');
    assert.equal(seriesFromTicker('KXMVECROSSCATEGORY-S2026RJGMWTOL7EW5B26G-SADRSHX2H'), 'KXMVECROSSCATEGORY');
    assert.equal(seriesFromTicker('NODASHES'), null);
    assert.equal(seriesFromTicker(null), null);
});

test('fills seriesTicker from the ticker when the API omits it', () => {
    const market = normalizeMarket({ ticker: 'KXHIGHNY-26DEC09-T55', yes_bid_dollars: '0.10', yes_ask_dollars: '0.20' });
    assert.equal(market.seriesTicker, 'KXHIGHNY');
    assert.equal(market.rowType, 'market');
    const explicit = normalizeMarket({ ticker: 'KXHIGHNY-26DEC09-T55', series_ticker: 'OTHER' });
    assert.equal(explicit.seriesTicker, 'OTHER');
});

test('filters by category once it is attached from the series', () => {
    const crypto = { ...normalizeMarket({ ticker: 'KXBTCD-26DEC1013-T57299.99' }), category: 'Crypto' };
    const weather = { ...normalizeMarket({ ticker: 'KXHIGHNY-26DEC09-T55' }), category: 'Climate and Weather' };
    assert.equal(passesFilters(crypto, { maxSpread: 1, categories: ['crypto'] }), true);
    assert.equal(passesFilters(weather, { maxSpread: 1, categories: ['crypto'] }), false);
});

test('matches a subtitle from the yes/no sub titles', () => {
    const market = normalizeMarket({ ticker: 'A-B-C', yes_sub_title: 'Yes, above 57,299.99' });
    assert.equal(market.subtitle, 'Yes, above 57,299.99');
});
