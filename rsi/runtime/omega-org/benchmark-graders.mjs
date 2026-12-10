import { fileURLToPath } from "node:url";

const isNumeric = (value) => {
  const number = Number(String(value).replace(/[$%,]/g, ""));
  return String(value).trim() !== "" && !isNaN(number);
};
const numericValue = (value) => Number(String(value).replace(/[$%,]/g, ""));
const GAIA_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g;
const gaiaIsRawFloat = (value) => {
  const text = String(value).trim();
  return !!text && Number.isFinite(Number(text));
};
const gaiaNumber = (value) => {
  const number = Number(String(value).replace(/[$%,]/g, ""));
  return Number.isFinite(number) ? number : Infinity;
};
const gaiaString = (value, removePunctuation = true) => {
  const noSpaces = String(value == null ? "" : value).replace(/\s/g, "");
  return (removePunctuation ? noSpaces.replace(GAIA_PUNCTUATION, "") : noSpaces).toLowerCase();
};

export function gaiaScore(modelAnswer, groundTruth) {
  const answer = modelAnswer == null ? "None" : String(modelAnswer);
  const gold = String(groundTruth);
  if (gaiaIsRawFloat(gold)) return gaiaNumber(answer) === Number(gold);
  if (/[,;]/.test(gold)) {
    const expected = gold.split(/[,;]/);
    const actual = answer.split(/[,;]/);
    if (expected.length !== actual.length) return false;
    return expected.every((value, index) => gaiaIsRawFloat(value)
      ? gaiaNumber(actual[index]) === Number(value)
      : gaiaString(actual[index], false) === gaiaString(value, false));
  }
  return gaiaString(answer, true) === gaiaString(gold, true);
}

export function numericMatch(modelAnswer, groundTruth, tolerance = 0.005) {
  if (isNumeric(groundTruth) && isNumeric(modelAnswer)) {
    const gold = numericValue(groundTruth);
    const answer = numericValue(modelAnswer);
    return gold === 0 ? answer === 0 : Math.abs(answer - gold) / Math.abs(gold) <= tolerance;
  }
  return gaiaScore(modelAnswer, groundTruth);
}

export function answerNumbers(text) {
  const output = [];
  const seen = new Set();
  const add = (value) => {
    if (!Number.isFinite(value)) return;
    const key = String(Math.round(value * 1e6) / 1e6);
    if (!seen.has(key)) {
      seen.add(key);
      output.push(value);
    }
  };
  const parse = (token) => {
    const raw = String(token || "");
    const accountingNegative = /^\s*\(\s*\$?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*\)\s*$/.test(raw);
    const explicitNegative = /^\s*\(?\s*-\s*\$?\s*\d/.test(raw);
    const textNegative = /^\s*\(?\s*negative\s+\$?\s*\d/i.test(raw);
    const stripped = raw.replace(/[()+$%,]/g, "").replace(/[a-zA-Z]+/g, "").trim();
    const value = Number(stripped);
    if (stripped === "" || isNaN(value)) return null;
    return explicitNegative || textNegative || accountingNegative ? -Math.abs(value) : value;
  };
  const pattern = /(\(?\s*(?:[-+]\s*|\bnegative\s+)?\$?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*\)?)\s*(billion|million|thousand|bn\b|mm\b|m\b|basis\s+points|bps|percentage\s+points|x\b|days\b)?/gi;
  let match;
  while ((match = pattern.exec(String(text || ""))) !== null) {
    const value = parse(match[1]);
    if (value === null) continue;
    add(value);
    const unit = String(match[2] || "").toLowerCase();
    if (/(billion|bn\b)/.test(unit)) add(value * 1000);
    if (/(million|mm\b|m\b)/.test(unit)) add(value / 1000);
    if (/thousand/.test(unit)) add(value / 1000000);
  }
  return output;
}

export function financeMatch(answerText, groundTruth) {
  const gold = Array.isArray(groundTruth) ? groundTruth : [groundTruth];
  if (!gold.length) return false;
  const numbers = answerNumbers(answerText);
  const used = new Array(numbers.length).fill(false);
  for (const expected of gold) {
    const value = Number(expected);
    if (isNaN(value)) continue;
    let hit = -1;
    for (let index = 0; index < numbers.length; index += 1) {
      if (used[index]) continue;
      const actual = numbers[index];
      if (value === 0 ? Math.abs(actual) <= 0.005 : Math.abs(actual - value) / Math.abs(value) <= 0.005) {
        hit = index;
        break;
      }
    }
    if (hit < 0) return false;
    used[hit] = true;
  }
  return true;
}

// THE ARC CHECKER (C3b step 2a; moved unchanged from oracle-router.mjs, where it compared inline). Only the grading
// service calls it, with the train pairs and test outputs it holds for the task; the runner never sees test outputs.
// A program's train outputs must reproduce every train output exactly (JSON equality per grid).
export function arcTrainReproduced(trainPairs, trainOut) {
  return !!trainOut && trainPairs.every((p, i) => trainOut[i] && JSON.stringify(trainOut[i]) === JSON.stringify(p.output));
}
// Held-out test outputs: one grid per test input, every one equal to its reference grid.
export function arcGridsMatch(got, want) {
  return Array.isArray(got) && Array.isArray(want) && want.length === got.length
    && want.every((g, i) => got[i] != null && JSON.stringify(got[i]) === JSON.stringify(g));
}

function runSelftest() {
  const cases = [
    gaiaScore("New York", "new-york"),
    numericMatch("100.4", "100", 0.005),
    financeMatch("$1.00 million and (2.0)", [0.001, -2]),
    !financeMatch("10", [10, 10]),
    answerNumbers("negative $3 million").includes(-0.003),
    arcTrainReproduced([{ input: [[1]], output: [[2]] }], [[[2]]]) && !arcTrainReproduced([{ input: [[1]], output: [[2]] }], [[[1]]]),
    arcGridsMatch([[[4]]], [[[4]]]) && !arcGridsMatch([[[4]], null], [[[4]], [[5]]]) && !arcGridsMatch([[[4]]], [[[4]], [[5]]]),
  ];
  const pass = cases.filter(Boolean).length;
  console.log("[benchmark-graders-selftest] " + pass + " pass / " + (cases.length - pass) + " fail");
  return pass === cases.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
