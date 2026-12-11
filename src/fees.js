/**
 * Kalshi's published fee schedule (kalshi-fee-schedule.pdf, effective 7 July 2026):
 *
 *   taker fees = round up(M x 0.07   x C x P x (1 - P))
 *   maker fees = round up(M x 0.0175 x C x P x (1 - P))
 *
 * P is the contract price in dollars, C the number of contracts, M the series multiplier. The round up is not
 * a plain ceiling: the fee plus the position cost (C x P) is rounded up to a cent, and the fee is the rest.
 * That distinction matters at the edges. One contract at 1 cent has a raw fee of $0.000693, but the published
 * table charges $0.01, because $0.010693 rounds up to $0.02 all in. The tests replay the schedule's own table.
 *
 * The schedule's cent rounding is the published table for a non-direct member. A direct member's balance is
 * rounded to $0.0001 instead, so `exact` is reported alongside the rounded figure for anyone doing their own
 * arithmetic. The fee curve peaks at 50 cents and falls to a cent at the extremes.
 */
export const TAKER_RATE = 0.07;
export const MAKER_RATE = 0.0175;

const COMPUTABLE_TYPES = new Set(['quadratic', 'quadratic_with_maker_fees', 'quadratic_with_combo_maker_fees']);

const round6 = (value) => Math.round(value * 1e6) / 1e6;

/**
 * Builds the fee model for one series. `quadratic` is the normal case: a taker fee and no maker fee.
 * `quadratic_with_maker_fees` adds maker fees at the same multiplier, and `quadratic_with_combo_maker_fees`
 * only adds them on combo markets (the KXMVE tickers), which is what Kalshi's own fee pages describe.
 */
export function feeModel(series, marketTicker = null) {
    const feeType = String(series?.fee_type ?? 'quadratic');
    const multiplier = Number(series?.fee_multiplier ?? 1);
    const safeMultiplier = Number.isFinite(multiplier) ? multiplier : 1;
    const isCombo = /^KXMVE/i.test(String(marketTicker ?? ''));
    const makerFeeMultiplier = feeType === 'quadratic_with_maker_fees'
        ? safeMultiplier
        : feeType === 'quadratic_with_combo_maker_fees' && isCombo ? safeMultiplier : 0;
    return {
        feeType,
        feeMultiplier: safeMultiplier,
        makerFeeMultiplier,
        computable: COMPUTABLE_TYPES.has(feeType),
    };
}

/** The unrounded fee: M x rate x C x P x (1 - P), in dollars. */
export function feeExact({ rate, multiplier, contracts, price }) {
    return multiplier * rate * contracts * price * (1 - price);
}

/** The fee as the schedule's table prints it: fee plus position cost rounded up to a cent. */
export function feeRounded({ rate, multiplier, contracts, price }) {
    // No multiplier means no fee. Without this, rounding the position cost alone would invent one.
    if (!(multiplier > 0)) return 0;
    const exact = feeExact({ rate, multiplier, contracts, price });
    const positionCost = contracts * price;
    const cents = Math.ceil((exact + positionCost) * 100 - 1e-9);
    return round6(cents / 100 - positionCost);
}

/**
 * The price the fee is quoted at. Kalshi quotes in cents, so a midpoint between a 5 cent bid and a 6 cent ask is
 * not a price anyone can trade at, and rounding a position cost of 5.5 cents up to a cent invents half a cent of
 * fee. The ask is what a taker buying YES pays, and buying NO at 1 - bid is the same product P x (1 - P).
 */
export function feePriceFor(market) {
    if (Number.isFinite(market?.yesAsk)) return { price: round6(market.yesAsk), priceBasis: 'yes_ask' };
    if (Number.isFinite(market?.yesBid)) return { price: round6(market.yesBid), priceBasis: 'yes_bid' };
    if (Number.isFinite(market?.impliedProbability)) {
        return { price: round6(market.impliedProbability / 100), priceBasis: 'implied_probability' };
    }
    return { price: null, priceBasis: null };
}

function feePair(model, price, contracts) {
    const taker = { rate: TAKER_RATE, multiplier: model.feeMultiplier, contracts, price };
    const maker = { rate: MAKER_RATE, multiplier: model.makerFeeMultiplier, contracts, price };
    return {
        takerFee: feeRounded(taker),
        takerFeeExact: round6(feeExact(taker)),
        makerFee: feeRounded(maker),
        makerFeeExact: round6(feeExact(maker)),
    };
}

/**
 * The fee fields for one market row, priced at that row's own implied probability. Rows with no usable price
 * still get the fee type and multiplier, but no estimate, because guessing a price would make up a number.
 */
export function feeDetail(model, { price = null, priceBasis = null, contracts = 1 } = {}) {
    const base = {
        available: model.computable,
        feeType: model.feeType,
        feeMultiplier: model.feeMultiplier,
        makerFeeMultiplier: model.makerFeeMultiplier,
    };
    if (!model.computable) {
        return {
            ...base,
            reason: `This series uses Kalshi's "${model.feeType}" fee type, which does not follow the 0.07 x price x (1 - price) formula. Check the series fee schedule before trading on it.`,
        };
    }
    if (price === null || !Number.isFinite(price) || price <= 0 || price >= 1) {
        return {
            ...base,
            price: null,
            reason: 'This row has no usable price, so it carries no fee estimate. Fees peak at 50 cents and fall to 1 cent at the edges.',
        };
    }
    const one = feePair(model, price, contracts);
    const hundred = feePair(model, price, 100);
    return {
        ...base,
        price,
        priceBasis: priceBasis ?? null,
        contracts,
        takerFeePerContract: one.takerFee,
        takerFeeExactPerContract: one.takerFeeExact,
        makerFeePerContract: one.makerFee,
        makerFeeExactPerContract: one.makerFeeExact,
        takerFeePer100Contracts: hundred.takerFee,
        makerFeePer100Contracts: hundred.makerFee,
        formula: 'round_up(multiplier x rate x contracts x price x (1 - price)); taker rate 0.07, maker rate 0.0175',
        rounding: 'fee plus position cost rounded up to a cent, as Kalshi prints it for a non-direct member',
        scheduleVersion: 'Kalshi fee schedule, effective 2026-07-07',
    };
}

/** The same arithmetic across the price range, so a buyer can price a fill at any level without rerunning. */
export function feeCurve(model, { stepCents = 5, contracts = 1 } = {}) {
    if (!model.computable) return [];
    const step = Math.max(1, Math.round(stepCents));
    const points = [];
    for (let cents = step; cents <= 100 - step; cents += step) {
        const price = round6(cents / 100);
        const pair = feePair(model, price, contracts);
        points.push({
            price,
            takerFeePerContract: pair.takerFee,
            makerFeePerContract: pair.makerFee,
        });
    }
    return points;
}

/** Kalshi returns settlement sources on the series as name and URL objects. Names are deduplicated. */
export function settlementSourcesFrom(series) {
    const list = series?.settlement_sources;
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        const name = typeof item === 'string' ? item : item?.name;
        if (!name) continue;
        const key = String(name).trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ name: String(name).trim(), url: typeof item === 'string' ? null : item?.url ?? null });
    }
    return out;
}
