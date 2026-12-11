# Kalshi Scraper: Live Odds, Order Book and Candles

Kalshi prediction market data with no Kalshi account and no API key. This actor reads Kalshi's official public Trade API and returns live odds as implied probability, YES and NO bid and ask, spread, 24 hour volume, open interest, visible order book depth, public trades and historical candles.

![How it fits together](https://raw.githubusercontent.com/timmKal01/kalshi-market-intelligence/master/how-it-fits-together.svg)

![How it works: one run, one market row, the visible order book, then the dataset](https://raw.githubusercontent.com/timmKal01/kalshi-market-intelligence/master/assets/demo-how-it-works.gif)

## Three things that make it different

**It finds real markets.** Paginating Kalshi's raw market list is a trap: the first 30,000 open markets we sampled were all zero volume `KXMVE` combo markets. This actor reads Kalshi's events instead, where the actual markets live, and each event also carries the category and series ticker, so you get both for free. A bare run returns the 500 open markets that traded the most in the last 24 hours, with zero combo noise.

**Liquidity is measured, not guessed.** Turn on `includeOrderbook` and every row carries real level counts, contract counts and notional from Kalshi's public order book. The actor never infers depth from volume, which is the number every other Kalshi scraper shows you and the one that tells you nothing about whether you can actually get filled.

**Nothing needs credentials.** No login, no API key, no proxy, no browser. It reads the same public endpoints a Kalshi web page reads.

## What you get

- Implied probability from the YES bid and ask midpoint, with `probabilityMethod` telling you when it fell back to last price or a one sided quote.
- YES and NO bid and ask in dollars, plus spread.
- 24 hour volume, cumulative volume and open interest.
- Visible order book depth, optionally.
- Public trades per market.
- Candles at 1, 60 or 1440 minutes over any window.
- Category, series ticker, status, open and close time, and the market rules.
- Trading fees, optionally: Kalshi's own fee type and multiplier for the series, the taker and maker fee per contract at the row's price, and the full curve from 5 to 95 cents.
- Settlement sources, optionally: the name and link of every source that settles the series, as Kalshi lists them.
- Monitor mode that re reads the selected markets on an interval and writes one timestamped snapshot each cycle.

## Input

| Field | Type | Default | What it does |
|---|---|---|---|
| `mode` | select | `discovery` | `discovery`, `event`, `series`, `ticker`, `trades`, `history` or `monitor` |
| `marketStatus` | select | `open` | `open`, `unopened`, `closed`, `settled` or `all` |
| `keywords` | string list | none | Case insensitive search across ticker, title, subtitle, event and rules |
| `categories` | string list | none | Local filter such as `Sports`, `Elections`, `Crypto`, `Economics` |
| `tickers` | string list | none | Market tickers, for `ticker` mode and to narrow any mode |
| `eventTickers` | string list | none | Event tickers, for `event` mode |
| `seriesTickers` | string list | none | Series tickers, for `series` mode |
| `minVolume` | integer | `0` | Keep markets with at least this cumulative volume |
| `minOpenInterest` | integer | `0` | Keep markets with at least this open interest |
| `maxSpread` | number | `1` | Keep markets whose YES spread is at most this many dollars |
| `onlyPriced` | boolean | `false` | Drop markets with no usable YES price |
| `sortBy` | select | `volume_24h` | Which markets to keep when more match than `maxMarkets`: `volume_24h`, `volume`, `open_interest`, `close_time` or `none` |
| `maxMarkets` | integer | `500` | Rows per run |
| `includeOrderbook` | boolean | `false` | Add visible order book depth to each market row |
| `orderbookDepth` | integer | `10` | Levels per side |
| `includeFees` | boolean | `false` | Add the series fee type, multiplier and the fee per contract and per 100 contracts at the row's price |
| `includeFeeCurve` | boolean | `false` | Add the same fee at every 5 cents from 5 to 95 cents; implies `includeFees` |
| `includeSettlementSources` | boolean | `false` | Add the name and link of each source that settles the series |
| `includeTrades` | boolean | `false` | Add public trades per market |
| `tradesPerMarket` | integer | `100` | Trades per market |
| `includeHistoricalCandles` | boolean | `false` | Add candles per market |
| `candlePeriodMinutes` | integer | `60` | Kalshi supports `1`, `60` and `1440` |
| `historyStart`, `historyEnd` | text | last 7 days | ISO dates for the candle window |
| `monitorIntervalSeconds` | integer | `900` | Wait between monitor cycles |
| `monitorDurationMinutes` | integer | `60` | How long monitor mode runs |
| `snapshotEnabled` | boolean | `true` | Keep timestamped snapshots in the persistent store |
| `outputFormat` | select | `json` | `json`, or also `csv` or `both` in the key value store |

### Example: the busiest markets that are still open

```json
{
  "mode": "discovery",
  "marketStatus": "open",
  "sortBy": "volume_24h",
  "maxMarkets": 100,
  "includeOrderbook": true
}
```

### Example: one event, with hourly candles

```json
{
  "mode": "event",
  "eventTickers": ["KXNEXTSPEAKER-31"],
  "includeHistoricalCandles": true,
  "candlePeriodMinutes": 60
}
```

### Example: watch specific markets every 15 minutes

```json
{
  "mode": "monitor",
  "tickers": ["KXNEXTSPEAKER-31-HJEF", "KXNEXTSPEAKER-31-APRE"],
  "monitorIntervalSeconds": 900,
  "monitorDurationMinutes": 120
}
```

### Example: markets with fees and settlement sources

```json
{
  "mode": "discovery",
  "maxMarkets": 50,
  "includeFees": true,
  "includeFeeCurve": true,
  "includeSettlementSources": true
}
```

## Output

One row per market, trade, candle or snapshot. Every row has a `rowType`.

```json
{
  "rowType": "market",
  "source": "Kalshi",
  "marketTicker": "KXNEXTSPEAKER-31-HJEF",
  "eventTicker": "KXNEXTSPEAKER-31",
  "seriesTicker": "KXNEXTSPEAKER",
  "title": "Will Hakeem Jeffries be the next Speaker of the House?",
  "category": "Elections",
  "status": "active",
  "yesBid": 0.99,
  "yesAsk": 1,
  "noBid": 0,
  "noAsk": 0.01,
  "lastPrice": 0.995,
  "impliedProbability": 99.55,
  "probabilityMethod": "yes_bid_ask_midpoint",
  "spread": 0.01,
  "volume": 1769668.47,
  "volume24h": 26556.94,
  "openInterest": 1126843.2,
  "liquidity": {
    "available": true,
    "measurement": "visible_orderbook_depth",
    "yesBidLevels": 4,
    "noBidLevels": 2,
    "yesBidContracts": 1200,
    "noBidContracts": 640
  },
  "openTime": "2026-11-04T15:00:00Z",
  "closeTime": "2027-01-03T15:00:00Z",
  "collectedAt": "2026-12-10T17:35:02.769Z"
}
```

Row types:

- `market`: one market with prices, probability, volume and open interest
- `trade`: one public trade, with the market ticker attached
- `candle`: one OHLC bucket with bid, ask, volume and open interest
- `snapshot`: a market re read during monitor mode, with `snapshotCycle`
- `note`: a free row that explains why a run returned nothing
- `error`: a free row for one input that could not be read, such as a mistyped ticker

### Fees and settlement sources

With `includeFees` on, each market row carries the fee the series actually charges. This is arithmetic from Kalshi's published schedule, effective 7 July 2026, not an estimate:

```json
"fees": {
  "available": true,
  "feeType": "quadratic",
  "feeMultiplier": 1,
  "makerFeeMultiplier": 0,
  "price": 0.06,
  "priceBasis": "yes_ask",
  "takerFeePerContract": 0.01,
  "takerFeeExactPerContract": 0.003948,
  "makerFeePerContract": 0,
  "takerFeePer100Contracts": 0.4,
  "makerFeePer100Contracts": 0,
  "formula": "round_up(multiplier x rate x contracts x price x (1 - price)); taker rate 0.07, maker rate 0.0175",
  "rounding": "fee plus position cost rounded up to a cent, as Kalshi prints it for a non-direct member",
  "scheduleVersion": "Kalshi fee schedule, effective 2026-07-07",
  "curve": [
    { "price": 0.05, "takerFeePerContract": 0.01, "makerFeePerContract": 0 },
    { "price": 0.5, "takerFeePerContract": 0.02, "makerFeePerContract": 0 },
    { "price": 0.95, "takerFeePerContract": 0.01, "makerFeePerContract": 0 }
  ]
}
```

- The fee is priced at the YES ask, because a midpoint between a 5 cent bid and a 6 cent ask is not a price anyone can trade at, and rounding a 5.5 cent position cost up to a cent would invent half a cent of fee. `priceBasis` says which quote was used.
- `quadratic` series charge a taker fee and no maker fee. `quadratic_with_maker_fees` charges both. A series whose multiplier is 0 charges nothing, and the row says 0 rather than a rounded position cost.
- The rounding is Kalshi's own table rounding: the fee plus the position cost is rounded up to a cent. That is why one contract at 5 cents costs a full cent, and why `takerFeeExactPerContract` is there for anyone reconciling a direct member balance, which rounds to $0.0001 instead.
- A fee type that does not follow the formula, such as `flat`, gets the fee type but no invented number.
- The curve is the same arithmetic at every 5 cents from 5 to 95 cents, so a fill can be priced at any level without another run.

With `includeSettlementSources` on, each market row carries the series' settlement sources exactly as Kalshi lists them:

```json
"settlementSources": [
  { "name": "The Economist", "url": "https://www.economist.com/" },
  { "name": "Reuters", "url": "https://www.reuters.com/" }
]
```

Fees and settlement sources cost one request per series, not per market, and the result is reused across the run. A series that cannot be read leaves the field unavailable on its own rows and never fails the run.

Snapshot history lives in the named key value store `kalshi-market-intelligence-history`, one record per market, so it survives between runs. `RUN-METADATA` in the same store records what the run did, including Kalshi's exchange status.

## How it works

1. Discovery pages `/events?status=...&with_nested_markets=true` and collects the markets nested inside each event. Kalshi's own market pagination is newest first and dominated by combo markets, which is why this path is used instead.
2. Every market is normalised to dollars, a midpoint probability, spread, volume and open interest. The series ticker comes from the market ticker prefix, because Kalshi does not put `series_ticker` on a market object.
3. Your filters run locally, then rows are sorted and cut down to `maxMarkets`.
4. Optional extras are fetched per market: order book, trades and candles. Fees and settlement sources are fetched once per series instead, because every market in a series shares them.
5. Requests are paced, time out after 30 seconds, and retry only on rate limits, server errors and network failures. A 404 or a 400 is treated as an answer, not something to retry.

Only Kalshi's documented public endpoints are used. No login, no cookies, no proxy, no headless browser.

## Limits worth knowing

- Kalshi rejects candle windows that are too long, such as 1 minute candles over 7 days or hourly candles over a year. The window is trimmed automatically instead of failing.
- A market that never traded has no candles. You get a free `note` row instead of an empty result.
- `volume` is Kalshi's cumulative contract count, not executable size. Use `liquidity` from the order book for that.
- `settled` markets are limited to what Kalshi keeps on the live endpoint. Very old settled markets may need a ticker that Kalshi still serves.
- Monitor mode holds the run open, so keep `monitorDurationMinutes` at or under the timeout you have set for the actor.
- Fee figures are Kalshi's published schedule applied to the row's price. Your own fill can differ: direct members round to $0.0001, and a series can change its fee multiplier, so the row also carries the schedule version it was computed from.

## Pricing

Pay per result, not per run: `market-row` $0.001, `trade-row` $0.0002, `candle-row` $0.0002 and `snapshot-row` $0.001. Free rows (`note` and `error`) are never charged. A default 500 market discovery run costs about $0.50, and a 100 market run with an order book costs about $0.10.

## Feedback

Issues and feature requests are welcome on the Issues tab. If a Kalshi endpoint changes shape, open an issue with the ticker and we will fix it.

## License

MIT. See `LICENSE`.

This actor is an independent, community built integration. It is not affiliated with or endorsed by Kalshi.
