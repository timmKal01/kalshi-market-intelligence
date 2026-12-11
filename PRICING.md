# Pricing

Per result, not per run, because one run can return 5 rows or 5,000.

| Event | Price | What it is |
|---|---|---|
| `market-row` | $0.001 | One market: odds, bid/ask, spread, 24h volume, open interest, category |
| `trade-row` | $0.0002 | One public trade |
| `candle-row` | $0.0002 | One OHLC bucket |
| `snapshot-row` | $0.001 | One market re-read during monitor mode |

`note` and `error` rows are free.

## Why these numbers

**Cost.** No proxy and no browser: everything comes from Kalshi's public API, which answers a plain Node fetch. A 500-market discovery run makes 1-2 event requests and costs Apify a few CPU-seconds - roughly $0.002 of platform cost for $0.50 of revenue. Margins are not the constraint here; being priced sanely against a Store where rivals charge cents per row is.

**What the market charges.** Store actors in this niche, as of 2026-12-10:

| Actor | Users | Price |
|---|---|---|
| scrapemint/kalshi-prediction-market-scraper | 218 | $0.003 per "liquid" market row, $0.001 per market row |
| pappy-dev/kalshi-markets | 125 | $0.001 per item |
| bigdavidson/kalshi-weather-markets | 311 | $0.01 actor start, $0.002 per order-book snapshot or trade-history pull |
| lergassy/kalshi-scraper | 116 | pay per event |
| congism/polymarket-kalshi-arb-finder | 903 | $0.05 start, $0.002 per dataset item |

$0.001 per market row matches the leader on the cheap end and undercuts the $0.003 "liquid row" tier, while the 500-market default run still comes to $0.50 - small enough that a free-plan user can try it and large enough that it is worth serving.

**Watch the default.** `maxMarkets` defaults to 500, so a bare run costs about $0.50. That is deliberate: it is the buyer's choice and the input states it. If it turns out to scare people off, the fix is a smaller default, not a cheaper row.

## Things to check after launch

- Whether the 500-market default produces more revenue than a smaller default with more runs.
- Whether monitor mode earns its keep: it charges `snapshot-row` once per market per cycle, so a 60-minute run at 15-minute intervals on 100 markets is 400 rows ($0.40).
- Whether candle-heavy use should carry a separate event, since a single `includeHistoricalCandles` run can produce 200 candles for $0.04 - cheap, but it is the one place a buyer can scale rows without limit.
