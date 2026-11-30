// Evaluate arithmetic unit formulas without executing metadata as JavaScript.
function convertDisplayValue(formula, value) {
  if (typeof formula !== "string" || formula.length > 256)
    throw new Error("Invalid unit formula");
  const tokens =
    formula.match(/value|pi|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[()+*/-]|\S/gi) ??
    [];
  let cursor = 0;
  function primary() {
    const token = tokens[cursor++];
    if (token === "+") return primary();
    if (token === "-") return -primary();
    if (token === "(") {
      const result = expression();
      if (tokens[cursor++] !== ")") throw new Error("Invalid unit formula");
      return result;
    }
    if (token === "value") return value;
    if (token === "pi") return Math.PI;
    if (!token || !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(token))
      throw new Error("Unsupported unit formula");
    return Number(token);
  }
  function product() {
    let result = primary();
    while (tokens[cursor] === "*" || tokens[cursor] === "/") {
      const operator = tokens[cursor++];
      const right = primary();
      result = operator === "*" ? result * right : result / right;
    }
    return result;
  }
  function expression() {
    let result = product();
    while (tokens[cursor] === "+" || tokens[cursor] === "-") {
      const operator = tokens[cursor++];
      const right = product();
      result = operator === "+" ? result + right : result - right;
    }
    return result;
  }
  const result = expression();
  if (cursor !== tokens.length || !Number.isFinite(result))
    throw new Error("Invalid unit conversion");
  return result;
}

function displayZone(zone, metadata = {}) {
  const display =
    metadata.displayUnits ??
    (metadata.units === "K"
      ? { formula: "value - 273.15", symbol: "°C" }
      : undefined);
  if (!display) return { zone, units: metadata.units };
  try {
    const symbol = display.symbol || display.targetUnit;
    if (!symbol) throw new Error("Missing display unit");
    return {
      zone: {
        ...zone,
        lower: Number.isFinite(zone.lower)
          ? convertDisplayValue(display.formula, zone.lower)
          : undefined,
        upper: Number.isFinite(zone.upper)
          ? convertDisplayValue(display.formula, zone.upper)
          : undefined,
      },
      units: symbol,
    };
  } catch {
    // Unsupported formulas retain both the original bounds and original unit.
    return { zone, units: metadata.units };
  }
}

// Match Signal K Server src/zones.ts: first half-open match, equal bounds,
// then an upper-bound fallback (2.38+). Never select by message wording.
function matchingZone(zones, value) {
  if (
    !Number.isFinite(value) ||
    !Array.isArray(zones) ||
    zones.some(
      (zone) =>
        !zone ||
        typeof zone !== "object" ||
        typeof zone.state !== "string" ||
        (zone.lower !== undefined && !Number.isFinite(zone.lower)) ||
        (zone.upper !== undefined && !Number.isFinite(zone.upper)) ||
        (zone.lower !== undefined &&
          zone.upper !== undefined &&
          zone.lower > zone.upper),
    )
  )
    return undefined;
  let selected;
  let atUpper;
  for (const zone of zones) {
    const { lower = -Infinity, upper = Infinity } = zone;
    if (value < lower) continue;
    if (value < upper || (value === lower && value === upper)) {
      selected = zone;
      break;
    }
    if (value === upper && !atUpper) atUpper = zone;
  }
  selected ??= atUpper;
  return selected ?? null;
}

function selectZone(zones, value, state) {
  const selected = matchingZone(zones, value);
  return selected?.state === state ? selected : undefined;
}

// Conditions come from receipt snapshots, never by parsing notification prose.
// generatedZone is the snapshot written by versions 0.11.0 and 0.11.1.
function formatAlertCondition(sample, metadata = {}, value = sample?.value) {
  const condition = sample?.condition ?? sample?.generatedZone;
  if (!condition) return undefined;
  const unitsMetadata = { ...metadata, units: sample.units ?? metadata.units };
  const { zone, units } = displayZone(condition, unitsMetadata);
  const number = (value) => String(Number(value.toFixed(3)));
  const lower = Number.isFinite(zone.lower) ? number(zone.lower) : undefined;
  const upper = Number.isFinite(zone.upper) ? number(zone.upper) : undefined;
  const range =
    lower === undefined && upper === undefined
      ? "Any value"
      : lower === undefined
        ? `≤ ${upper}`
        : upper === undefined
          ? `≥ ${lower}`
          : lower === upper
            ? lower
            : `${lower}–${upper}`;
  const reading = Number.isFinite(value)
    ? displayZone({ lower: value }, unitsMetadata)
    : undefined;
  return `Condition: ${range}${units ? ` ${units}` : ""}${reading ? ` · Reading: ${number(reading.zone.lower)}${reading.units ? ` ${reading.units}` : ""}` : ""}`;
}

// The server and browser share exactly the same conversion implementation.
if (typeof module !== "undefined" && module.exports)
  module.exports = {
    convertDisplayValue,
    displayZone,
    selectZone,
    formatAlertCondition,
  };
