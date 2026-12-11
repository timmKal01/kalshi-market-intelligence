import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMarket, passesFilters, enrichOrderbook, seriesFromTicker } from './src/analytics.js';
import { feeModel, feeDetail, feeCurve, feePriceFor, feeRounded, feeExact, settlementSourcesFrom, TAKER_RATE, MAKER_RATE } from './src/fees.js';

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

// Kalshi's fee schedule table, 100 contracts, printed per price. This is the check that the rounding rule is
// right and not just the 0.07 x P x (1-P) formula: the fee plus position cost is rounded up to a cent.
test('replays the published fee schedule table for 100 contracts', () => {
    const table = {
        0.01: 0.07, 0.05: 0.34, 0.10: 0.63, 0.15: 0.90, 0.20: 1.12, 0.25: 1.32, 0.30: 1.47,
        0.35: 1.60, 0.40: 1.68, 0.45: 1.74, 0.50: 1.75, 0.55: 1.74, 0.60: 1.68, 0.65: 1.60,
        0.70: 1.47, 0.75: 1.32, 0.80: 1.12, 0.85: 0.90, 0.90: 0.63, 0.95: 0.34, 0.99: 0.07,
    };
    for (const [price, expected] of Object.entries(table)) {
        const fee = feeRounded({ rate: TAKER_RATE, multiplier: 1, contracts: 100, price: Number(price) });
        assert.equal(fee, expected, `100 contracts at ${price}`);
    }
    assert.equal(feeRounded({ rate: TAKER_RATE, multiplier: 1, contracts: 1, price: 0.5 }), 0.02);
    assert.equal(feeRounded({ rate: TAKER_RATE, multiplier: 1, contracts: 1, price: 0.01 }), 0.01);
});

test('reads the series fee type and multiplier the way Kalshi labels them', () => {
    assert.deepEqual(feeModel({ fee_type: 'quadratic', fee_multiplier: 1 }, 'KXCPI-26JAN'), {
        feeType: 'quadratic', feeMultiplier: 1, makerFeeMultiplier: 0, computable: true,
    });
    assert.equal(feeModel({ fee_type: 'quadratic_with_maker_fees', fee_multiplier: 1 }, 'KXCPI-26JAN').makerFeeMultiplier, 1);
    assert.equal(feeModel({ fee_type: 'quadratic', fee_multiplier: 0 }, 'KXBTCY-26DEC31').feeMultiplier, 0);
    assert.equal(feeModel({ fee_type: 'quadratic_with_combo_maker_fees', fee_multiplier: 1 }, 'KXMVECROSSCATEGORY-1').makerFeeMultiplier, 1);
    assert.equal(feeModel({ fee_type: 'quadratic_with_combo_maker_fees', fee_multiplier: 1 }, 'KXHIGHNY-1').makerFeeMultiplier, 0);
    assert.equal(feeModel({ fee_type: 'flat', fee_multiplier: 1 }).computable, false);
});

test('a series with a zero multiplier charges nothing, and an unpriced row gets no invented estimate', () => {
    const free = feeModel({ fee_type: 'quadratic', fee_multiplier: 0 });
    const detail = feeDetail(free, { price: 0.5 });
    assert.equal(detail.takerFeePerContract, 0);
    assert.equal(detail.makerFeePerContract, 0);

    const unpriced = feeDetail(feeModel({ fee_type: 'quadratic', fee_multiplier: 1 }), { price: null });
    assert.equal(unpriced.price, null);
    assert.equal(unpriced.takerFeePerContract, undefined);
    assert.match(unpriced.reason, /no usable price/);
});

test('prices the fee at the row price and per 100 contracts', () => {
    const detail = feeDetail(feeModel({ fee_type: 'quadratic', fee_multiplier: 1 }), { price: 0.42, priceBasis: 'yes_bid_ask_midpoint' });
    assert.equal(detail.takerFeePerContract, 0.02);
    assert.equal(detail.takerFeePer100Contracts, 1.71);
    assert.equal(detail.makerFeePerContract, 0);
    assert.equal(detail.feeMultiplier, 1);

    const makerSeries = feeDetail(feeModel({ fee_type: 'quadratic_with_maker_fees', fee_multiplier: 1 }), { price: 0.42 });
    assert.equal(makerSeries.makerFeePer100Contracts, 0.43);
});

test('the fee curve covers 5 to 95 cents and matches the per-price fee', () => {
    const model = feeModel({ fee_type: 'quadratic', fee_multiplier: 1 });
    const curve = feeCurve(model);
    assert.equal(curve.length, 19);
    assert.equal(curve[0].price, 0.05);
    assert.equal(curve.at(-1).price, 0.95);
    for (const point of curve) {
        assert.equal(point.takerFeePerContract, feeRounded({ rate: TAKER_RATE, multiplier: 1, contracts: 1, price: point.price }));
    }
    // The unrounded fee peaks at 50 cents, but a single contract rounds to 2 cents anywhere from 20 to 80 cents.
    assert.equal(feeExact({ rate: TAKER_RATE, multiplier: model.feeMultiplier, contracts: 1, price: 0.5 }), 0.0175);
    const peak = curve.filter((point) => point.takerFeePerContract === 0.02);
    assert.equal(peak[0].price, 0.2);
    assert.equal(peak.at(-1).price, 0.8);
    assert.equal(feeCurve(feeModel({ fee_type: 'flat' })).length, 0);
});

test('quotes the fee at a tradeable price and never invents a maker fee', () => {
    const market = normalizeMarket({ ticker: 'KXCOLLATZ-35-27JAN01', yes_bid_dollars: '0.05', yes_ask_dollars: '0.06' });
    assert.equal(market.impliedProbability, 5.5);
    const { price, priceBasis } = feePriceFor(market);
    assert.equal(price, 0.06);
    assert.equal(priceBasis, 'yes_ask');

    const noFee = feeDetail(feeModel({ fee_type: 'quadratic', fee_multiplier: 0 }), { price, priceBasis });
    assert.equal(noFee.takerFeePerContract, 0);
    assert.equal(noFee.makerFeePerContract, 0);
    assert.equal(noFee.takerFeePer100Contracts, 0);

    const paid = feeDetail(feeModel({ fee_type: 'quadratic', fee_multiplier: 1 }), { price, priceBasis });
    assert.equal(paid.takerFeePerContract, 0.01);
    assert.equal(paid.makerFeePerContract, 0);
    assert.equal(paid.takerFeePer100Contracts, 0.4);
    assert.equal(feeRounded({ rate: TAKER_RATE, multiplier: 0, contracts: 1, price: 0.5 }), 0);
});

test('settlement sources keep their names and links, without duplicates', () => {
    const series = {
        settlement_sources: [
            { name: 'Annals of Mathematics', url: 'https://annals.math.princeton.edu/' },
            { name: 'annals of mathematics ', url: 'https://example.com' },
            { name: 'Reuters', url: 'https://www.reuters.com/' },
            { name: '' },
        ],
    };
    assert.deepEqual(settlementSourcesFrom(series), [
        { name: 'Annals of Mathematics', url: 'https://annals.math.princeton.edu/' },
        { name: 'Reuters', url: 'https://www.reuters.com/' },
    ]);
    assert.deepEqual(settlementSourcesFrom({}), []);
});
