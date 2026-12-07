/**
 * src/scripts/diagnose-gate-contracts.js
 *
 * Diagnostic tool. Reads the Gate contracts and tickers endpoints,
 * groups contracts by all available fields, and prints what
 * distinguishes crypto contracts from equity / ETF / leveraged
 * contracts.
 *
 * This script never modifies any project file. It only writes a
 * single diagnostic report to data/gate-contracts-diagnostic.json.
 */

import fs from 'node:fs';
import path from 'node:path';

const GATE_BASE_URL =
  'https://api.gateio.ws/api/v4';

const DATA_DIR = path.resolve('data');
const REPORT_FILE = path.join(
  DATA_DIR,
  'gate-contracts-diagnostic.json'
);

const KNOWN_STOCKS = [
  'GEELY_USDT',
  'ACCELINK_USDT',
  'KIOXIA_USDT',
  'SUNGROW_USDT',
  'ZHIPUHKD_USDT',
  'CIFR_USDT',
  'INTW_USDT',
  'LENOVO_USDT',
  'HYGON_USDT',
  'SINOCERA_USDT',
  'YJTECH_USDT',
  'SHITECH_USDT',
  'HIMS_USDT',
  'MCHP_USDT',
  'KORU_USDT',
  'AMEC_USDT',
  'SSTECH_USDT',
  'CSOPSKHYNIX2L_USDT',
  'NVDA_USDT',
  'TSLA_USDT',
  'AAPL_USDT',
  'MSFT_USDT',
  'AMZN_USDT',
  'GOOGL_USDT',
  'META_USDT'
];

const KNOWN_CRYPTO = [
  'BTC_USDT',
  'ETH_USDT',
  'SOL_USDT',
  'BNB_USDT',
  'XRP_USDT',
  'DOGE_USDT',
  'ADA_USDT',
  'AVAX_USDT',
  'LINK_USDT',
  'MATIC_USDT',
  'DOT_USDT',
  'TON_USDT',
  'TRX_USDT',
  'SHIB_USDT',
  'PEPE_USDT'
];

function ensureDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

async function gateFetchSimple(endpoint) {
  const url = `${GATE_BASE_URL}${endpoint}`;
  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'GateDiagnostic/1.0'
    }
  });

  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} on ${endpoint}`
    );
  }

  return await response.json();
}

function pickFirst(value) {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value;
}

function getFieldNames(items) {
  const fields = new Set();
  for (const item of items) {
    if (item && typeof item === 'object') {
      for (const key of Object.keys(item)) {
        fields.add(key);
      }
    }
  }
  return [...fields].sort();
}

function groupByField(items, field) {
  const map = new Map();
  for (const item of items) {
    const value = item[field];
    const key = String(value);
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(item.name ?? item.contract);
  }
  return map;
}

function summarizeField(items, field) {
  const map = groupByField(items, field);
  const summary = [];
  for (const [value, symbols] of map) {
    summary.push({
      value,
      count: symbols.length,
      exampleSymbols: symbols.slice(0, 5)
    });
  }
  summary.sort((a, b) => b.count - a.count);
  return summary;
}

function diffSamples(contracts) {
  const stockSamples = KNOWN_STOCKS
    .map(name => contracts.find(c => c.name === name))
    .filter(Boolean);

  const cryptoSamples = KNOWN_CRYPTO
    .map(name => contracts.find(c => c.name === name))
    .filter(Boolean);

  return {
    stocks: stockSamples.map(c => ({
      name: c.name,
      ...c
    })),
    crypto: cryptoSamples.map(c => ({
      name: c.name,
      ...c
    }))
  };
}

function detectPotentialDiscriminator(contracts) {
  const stockContracts = contracts.filter(c =>
    KNOWN_STOCKS.includes(c.name)
  );

  const cryptoContracts = contracts.filter(c =>
    KNOWN_CRYPTO.includes(c.name)
  );

  if (!stockContracts.length || !cryptoContracts.length) {
    return {
      found: false,
      reason:
        'Insufficient reference samples to compare fields.'
    };
  }

  const allFields = getFieldNames([
    ...stockContracts,
    ...cryptoContracts
  ]);

  const candidates = [];

  for (const field of allFields) {
    const stockValues = new Set(
      stockContracts.map(c => String(c[field]))
    );

    const cryptoValues = new Set(
      cryptoContracts.map(c => String(c[field]))
    );

    const overlap = [...stockValues].filter(v =>
      cryptoValues.has(v)
    );

    const stockOnly = [...stockValues].filter(
      v => !cryptoValues.has(v)
    );

    const cryptoOnly = [...cryptoValues].filter(
      v => !stockValues.has(v)
    );

    if (
      stockOnly.length > 0 &&
      cryptoOnly.length > 0
    ) {
      candidates.push({
        field,
        stockValues: [...stockValues],
        cryptoValues: [...cryptoValues],
        stockOnly,
        cryptoOnly,
        overlap,
        separationQuality:
          overlap.length === 0 ? 'PERFECT' : 'PARTIAL'
      });
    }
  }

  return {
    found: candidates.length > 0,
    candidates
  };
}

function countByCategory(contracts) {
  const knownStocks = new Set(KNOWN_STOCKS);
  const knownCrypto = new Set(KNOWN_CRYPTO);

  let stockCount = 0;
  let cryptoCount = 0;
  let unknownCount = 0;

  for (const contract of contracts) {
    if (knownStocks.has(contract.name)) {
      stockCount++;
    } else if (knownCrypto.has(contract.name)) {
      cryptoCount++;
    } else {
      unknownCount++;
    }
  }

  return {
    knownStocks: stockCount,
    knownCrypto: cryptoCount,
    unknown: unknownCount,
    total: contracts.length
  };
}

async function main() {
  console.log(
    '\n======================================================'
  );
  console.log('🔍 Gate Contracts Diagnostic');
  console.log(
    '======================================================'
  );

  console.log(
    '\n[1/4] Fetching /futures/usdt/contracts...'
  );
  const contracts =
    await gateFetchSimple(
      '/futures/usdt/contracts'
    );

  if (!Array.isArray(contracts)) {
    throw new Error(
      'Contracts response is not an array.'
    );
  }

  console.log(
    `>>> Received ${contracts.length} contracts.`
  );

  console.log(
    '\n[2/4] Fetching /futures/usdt/tickers...'
  );
  const tickers =
    await gateFetchSimple(
      '/futures/usdt/tickers'
    );

  if (!Array.isArray(tickers)) {
    throw new Error(
      'Tickers response is not an array.'
    );
  }

  console.log(
    `>>> Received ${tickers.length} tickers.`
  );

  console.log(
    '\n[3/4] Comparing stock contracts with crypto contracts...'
  );

  const samples = diffSamples(contracts);

  console.log(
    `>>> Found ${samples.stocks.length} stock samples, ${samples.crypto.length} crypto samples.`
  );

  const categories =
    countByCategory(contracts);

  console.log(
    `>>> Category coverage: ${categories.knownStocks} stocks, ${categories.knownCrypto} crypto, ${categories.unknown} unknown.`
  );

  console.log(
    '\n[4/4] Scanning fields for a discriminator...'
  );

  const discriminator =
    detectPotentialDiscriminator(contracts);

  if (discriminator.found) {
    console.log(
      '\n>>> DISCRIMINATOR FOUND.\n'
    );

    for (
      const candidate of discriminator.candidates
    ) {
      console.log(
        `Field: ${candidate.field}`
      );
      console.log(
        `  Stock-only values : ${JSON.stringify(candidate.stockOnly)}`
      );
      console.log(
        `  Crypto-only values: ${JSON.stringify(candidate.cryptoOnly)}`
      );
      console.log(
        `  Overlap           : ${JSON.stringify(candidate.overlap)}`
      );
      console.log(
        `  Quality           : ${candidate.separationQuality}`
      );
      console.log('');
    }
  } else {
    console.log(
      '\n>>> No clear single-field discriminator was found.'
    );
    console.log(
      '>>> The blacklist approach remains the primary method.'
    );
  }

  const contractFields =
    getFieldNames(contracts);

  const tickerFields =
    getFieldNames(tickers);

  console.log(
    '\n--- Contract fields ---'
  );
  console.log(
    contractFields.join(', ')
  );

  console.log(
    '\n--- Ticker fields ---'
  );
  console.log(
    tickerFields.join(', ')
  );

  const report = {
    generatedAt: new Date().toISOString(),
    counts: {
      contracts: contracts.length,
      tickers: tickers.length,
      categories
    },
    contractFields,
    tickerFields,
    samples,
    discriminator,
    fieldSummaries: {}
  };

  for (const field of contractFields) {
    try {
      report.fieldSummaries[field] =
        summarizeField(contracts, field);
    } catch {
      report.fieldSummaries[field] = [];
    }
  }

  ensureDir(REPORT_FILE);

  fs.writeFileSync(
    REPORT_FILE,
    JSON.stringify(report, null, 2),
    'utf8'
  );

  console.log(
    `\n>>> Full diagnostic saved to ${REPORT_FILE}`
  );
  console.log(
    '======================================================\n'
  );
}

main().catch(error => {
  console.error(
    '\n[DIAGNOSTIC] FATAL ERROR:',
    error
  );
  process.exit(1);
});
