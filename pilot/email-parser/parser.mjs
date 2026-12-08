/**
 * MacMillan Pier Digital Twin — Vendor Alarm Email Parser (Phase 4E)
 *
 * Pure ES module with zero third-party dependencies and zero Node-only APIs so
 * the exact same module runs inside Node.js 22 CLI/tests and Cloudflare Email Workers.
 */

export const ASSET_SENSOR_MAP = Object.freeze({
  "elec-switchgear-approach": "scada:swgr-approach-01",
  "elec-panel-harbormaster": "scada:panel-hm-01",
  "elec-panel-south-pier": "scada:panel-south-01",
  "elec-panel-thead": "scada:panel-thead-01",
  "elec-pedestal-north-marina": "scada:ped-nmarina-01",
  "elec-pedestal-south-marina": "scada:ped-smarina-01",
  "ice-machine-thead": "scada:ice-plant-01",
  "storage-container-east-1": null,
  "storage-container-east-2": null,
  "water-valve-approach": null,
  "water-valve-marina": null,
  "water-valve-thead": null,
  "sewer-vault-headworks": "scada:sewer-headworks-01",
  "sewer-pump-harbormaster": "scada:sewer-hm-pump-01",
  "crane-approach-bumpout": null,
  "crane-main-pier": null,
  "crane-thead-east": null,
  "water-main-pier": null,
  "water-branch-north-finger": null,
  "sewer-force-main-pier": null,
  "elec-feeder-main": "scada:feeder-main-01",
  "elec-feeder-thead-ice": "scada:feeder-thead-01",
});

const VALID_STATUSES = new Set([
  "good",
  "warning",
  "not_working",
  "alarm",
  "comm_lost",
  "unknown",
]);

function stripHtml(raw) {
  return String(raw || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTimestampIso(receivedAt) {
  if (receivedAt instanceof Date && Number.isFinite(receivedAt.getTime())) {
    return receivedAt.toISOString();
  }
  if (typeof receivedAt === "number" && Number.isFinite(receivedAt)) {
    return new Date(receivedAt).toISOString();
  }
  if (typeof receivedAt === "string" && receivedAt.trim()) {
    const parsed = Date.parse(receivedAt);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function formatActor(from) {
  const clean = String(from || "").trim();
  if (!clean) return "Email Parser";
  const angleMatch = clean.match(/<([^>]+)>/);
  const addr = angleMatch ? angleMatch[1].trim() : clean;
  return `Email (${addr})`;
}

function buildCombinedText(email) {
  const subject = String(email?.subject || "").trim();
  const rawText = String(email?.text || "").trim();
  const body = rawText || stripHtml(email?.html || "");
  return {
    subject,
    body,
    combined: [subject, body].filter(Boolean).join("\n").trim(),
  };
}

function summarizeMessage(subject, body, fallback) {
  const candidate = subject || body.split(/\r?\n/)[0] || fallback;
  const clean = String(candidate || fallback).replace(/\s+/g, " ").trim();
  return clean.length > 220 ? `${clean.slice(0, 217)}...` : clean;
}

function detectRecovery(text) {
  if (!text) return false;
  if (/\b(?:not\s+normal|abnormal|not\s+ok|failed\s+to\s+clear|reset\s+required)\b/i.test(text)) {
    return false;
  }
  return /\b(?:cleared|clear|resolved|restored|recovered|return(?:ed)?\s+to\s+normal|back\s+to\s+normal|normal\s+operation|alarm\s+off|deactivated|reset\s+complete|ok)\b/i.test(
    text
  );
}

function parseStructuredTagMatches(email) {
  const { subject, body, combined } = buildCombinedText(email);
  if (!combined) return [];

  const tagRegex =
    /\[ASSET:([a-z0-9-]+)\](?:[^\r\n]*?)\bSTATUS=(good|warning|alarm|not_working|comm_lost|unknown)\b([^\r\n]*)/gi;
  const events = [];
  const timestamp = normalizeTimestampIso(email?.receivedAt);
  const actor = formatActor(email?.from);

  let match;
  while ((match = tagRegex.exec(combined)) !== null) {
    const assetId = match[1].trim().toLowerCase();
    const status = match[2].trim().toLowerCase();
    if (!VALID_STATUSES.has(status)) continue;

    const tail = match[3] || "";
    const sensorOverride = tail.match(/\bSENSOR=([^\s\]]+)/i)?.[1]?.trim();
    const sensorId =
      sensorOverride !== undefined
        ? sensorOverride === "null"
          ? null
          : sensorOverride
        : Object.prototype.hasOwnProperty.call(ASSET_SENSOR_MAP, assetId)
        ? ASSET_SENSOR_MAP[assetId]
        : null;

    const msgQuoted = tail.match(/\bMSG="([^"]+)"/i)?.[1] || tail.match(/\bMESSAGE="([^"]+)"/i)?.[1];
    const cleanTail = tail
      .replace(/\bSENSOR=[^\s\]]+/gi, "")
      .replace(/\b(?:MSG|MESSAGE)="[^"]+"/gi, "")
      .trim();

    const fallbackMsg = `Email tag status=${status} for ${assetId}`;
    const message = msgQuoted || cleanTail || summarizeMessage(subject, body, fallbackMsg);

    events.push({
      asset_id: assetId,
      sensor_id: sensorId,
      status,
      metrics: {
        Source: "Structured Email Tag",
        Status: status.toUpperCase(),
      },
      message,
      timestamp,
      actor,
    });
  }

  return events;
}

function parseSewerHeadworksEmail(email) {
  const { subject, body, combined } = buildCombinedText(email);
  if (!combined) return null;

  const isHarbormasterOnly =
    /\bharbormaster\b/i.test(combined) && !/\bheadworks\b|\bps_pier\b|\bsewer-vault-headworks\b/i.test(combined);
  if (isHarbormasterOnly) return null;

  const mentionsSewerVault =
    /\b(?:sewer-vault-headworks|headworks|ps_pier|wet\s*well|wet-well|vacuum\s*sewer|sewer\s*(?:pump|vault|lift|station)|lag\s*pump|high[- ]?water\s*float)\b/i.test(
      combined
    );
  if (!mentionsSewerVault) return null;

  const isRecovery = detectRecovery(combined);
  const isAlarm =
    !isRecovery &&
    /\b(?:high[- ]?wet[- ]?well|wet[- ]?well\s*high|high[- ]?(?:water|level)|float\s*(?:switch|alarm)|pump\s*(?:fault|fail(?:ure)?|trip|overload|alarm)|lag\s*pump|overflow|surcharge|power\s*fail(?:ure)?|alarm|fault)\b/i.test(
      combined
    );
  const isWarning =
    !isRecovery &&
    !isAlarm &&
    /\b(?:warning|caution|seal\s*(?:check|warn(?:ing)?|moisture)|elevated\s*level)\b/i.test(combined);

  if (!isRecovery && !isAlarm && !isWarning) return null;

  const levelMatch = combined.match(/(?:wet\s*well|level)[:\s=]+(\d+(?:\.\d+)?)\s*(?:ft|')/i);
  const wetWellStr = levelMatch
    ? `${levelMatch[1]} ft`
    : isRecovery
    ? "2.1 ft"
    : isAlarm
    ? "6.8 ft"
    : "4.4 ft";

  const status = isRecovery ? "good" : isAlarm ? "alarm" : "warning";
  const metrics =
    status === "good"
      ? { "Wet Well": wetWellStr, Pumps: "Standby", Seal: "OK" }
      : status === "alarm"
      ? { "Wet Well": wetWellStr, Pumps: "LAG ALARM", Seal: "CHECK" }
      : { "Wet Well": wetWellStr, Pumps: "Lead Run", Seal: "CHECK" };

  return {
    asset_id: "sewer-vault-headworks",
    sensor_id: ASSET_SENSOR_MAP["sewer-vault-headworks"],
    status,
    metrics,
    message: summarizeMessage(
      subject,
      body,
      status === "good"
        ? "Headworks pump vault alarm cleared"
        : "Headworks wet well / pump fault alarm"
    ),
    timestamp: normalizeTimestampIso(email?.receivedAt),
    actor: formatActor(email?.from),
  };
}

function parseIcePlantEmail(email) {
  const { subject, body, combined } = buildCombinedText(email);
  if (!combined) return null;

  const mentionsIcePlant =
    /\b(?:ice-machine-thead|ice\s*(?:machine|plant|maker|bin|house)|condenser\s*(?:high[- ]?pressure|head\s*pressure|fault)|refrigeration\s*(?:unit|fault|alarm|trip))\b/i.test(
      combined
    );
  if (!mentionsIcePlant) return null;

  const isRecovery = detectRecovery(combined);
  const isWarningOnly =
    !isRecovery &&
    (/\b(?:bin\s*low|low\s*bin|capacity\s*low|warning|caution)\b/i.test(combined) &&
      !/\b(?:high[- ]?(?:head\s*)?pressure|condenser\s*(?:high|fault|trip|alarm)|compressor\s*(?:fault|trip|fail|lockout)|over[- ]?temp|halted|shutdown|critical|alarm)\b/i.test(
        combined
      ));
  const isAlarm =
    !isRecovery &&
    !isWarningOnly &&
    /\b(?:high[- ]?(?:head\s*)?pressure|condenser\s*(?:high|fault|trip|alarm)|compressor\s*(?:fault|trip|fail|lockout|alarm)|over[- ]?temp|high\s*temp|refrigeration\s*(?:fault|halted|shutdown|alarm)|bin\s*(?:fault|alarm)|alarm|fault|trip)\b/i.test(
      combined
    );

  if (!isRecovery && !isWarningOnly && !isAlarm) return null;

  const tempMatch = combined.match(/(?:bin\s*)?temp(?:erature)?[:\s=]+(-?\d+(?:\.\d+)?)\s*(?:°?\s*F)/i);
  const binMatch = combined.match(/bin(?:\s*level)?[:\s=]+(\d+(?:\.\d+)?)\s*%/i);

  const status = isRecovery ? "good" : isAlarm ? "alarm" : "warning";
  const tempStr = tempMatch
    ? `${tempMatch[1]} °F`
    : status === "good"
    ? "18 °F"
    : status === "alarm"
    ? "39 °F"
    : "26 °F";
  const binStr = binMatch
    ? `${binMatch[1]}%`
    : status === "good"
    ? "85%"
    : status === "alarm"
    ? "22%"
    : "20%";
  const compStr = status === "good" ? "Normal" : status === "alarm" ? "FAULT" : "WARNING";

  return {
    asset_id: "ice-machine-thead",
    sensor_id: ASSET_SENSOR_MAP["ice-machine-thead"],
    status,
    metrics: {
      Temp: tempStr,
      Bin: binStr,
      Compressor: compStr,
    },
    message: summarizeMessage(
      subject,
      body,
      status === "good"
        ? "T-Head ice plant refrigeration normal"
        : status === "warning"
        ? "T-Head ice plant warning condition"
        : "T-Head ice plant high condenser pressure / bin fault"
    ),
    timestamp: normalizeTimestampIso(email?.receivedAt),
    actor: formatActor(email?.from),
  };
}

function parseTheadPanelEmail(email) {
  const { subject, body, combined } = buildCombinedText(email);
  if (!combined) return null;

  const explicitlyOtherElec =
    /\b(?:approach\s*switchgear|elec-switchgear-approach|harbormaster\s*(?:distribution\s*)?panel|elec-panel-harbormaster|south\s*pier\s*(?:distribution\s*)?panel|elec-panel-south-pier|marina\s*(?:power\s*)?pedestal)\b/i.test(
      combined
    ) && !/\b(?:t[- ]?head|elec-panel-thead)\b/i.test(combined);
  if (explicitlyOtherElec) return null;

  const mentionsTheadElec =
    /\b(?:elec-panel-thead|t[- ]?head\s*(?:elec(?:tric(?:al)?)?|substation|panel|breaker|feeder|power)|(?:substation|panel).*t[- ]?head|(?:main\s*)?breaker\s*trip(?:ped)?|phase\s*(?:fault|loss|imbalance)|ground\s*fault)\b/i.test(
      combined
    );
  if (!mentionsTheadElec) return null;

  const isRecovery =
    detectRecovery(combined) ||
    /\b(?:breaker\s*closed|power\s*restored|energized)\b/i.test(combined);
  const isAlarm =
    !isRecovery &&
    /\b(?:trip(?:ped)?|breaker\s*(?:open|tripped|fault)|phase\s*(?:fault|loss|imbalance)|ground\s*fault|under[- ]?voltage|power\s*(?:loss|outage|fail)|arc\s*fault|alarm|fault)\b/i.test(
      combined
    );
  const isWarning =
    !isRecovery &&
    !isAlarm &&
    /\b(?:warning|caution|high\s*load|overload)\b/i.test(combined);

  if (!isRecovery && !isAlarm && !isWarning) return null;

  const voltMatch = combined.match(/(\d{2,3})\s*V(?:AC|olt)?\b/i);
  const loadMatch = combined.match(/(\d{1,4})\s*A(?:mp)?\b/i);

  const status = isRecovery ? "good" : isAlarm ? "alarm" : "warning";
  const voltageStr = voltMatch ? `${voltMatch[1]} V` : status === "alarm" ? "0 V" : "480 V";
  const loadStr = loadMatch ? `${loadMatch[1]} A` : status === "alarm" ? "0 A" : "64 A";
  const breakerStr = status === "alarm" ? "TRIPPED" : "Closed";

  return {
    asset_id: "elec-panel-thead",
    sensor_id: ASSET_SENSOR_MAP["elec-panel-thead"],
    status,
    metrics: {
      Voltage: voltageStr,
      Load: loadStr,
      Breaker: breakerStr,
    },
    message: summarizeMessage(
      subject,
      body,
      status === "good"
        ? "T-Head electrical substation power restored"
        : "T-Head electrical panel breaker trip / phase fault"
    ),
    timestamp: normalizeTimestampIso(email?.receivedAt),
    actor: formatActor(email?.from),
  };
}

/**
 * Ordered list of default vendor and structured-tag email alarm parsing rules.
 */
export const DEFAULT_EMAIL_RULES = [
  {
    id: "structured-asset-tag",
    description: "Structured [ASSET:<asset_id>] STATUS=<good|warning|alarm|not_working> tag",
    match(email) {
      const events = parseStructuredTagMatches(email);
      if (events.length === 0) return null;
      return events.length === 1 ? events[0] : events;
    },
  },
  {
    id: "sewer-vault-headworks",
    description: "Headworks wet-well high water / vacuum & pump fault alerts",
    match: parseSewerHeadworksEmail,
  },
  {
    id: "ice-machine-thead",
    description: "T-Head commercial ice plant condenser pressure / bin alerts",
    match: parseIcePlantEmail,
  },
  {
    id: "elec-panel-thead",
    description: "T-Head electrical substation breaker trip / phase fault alerts",
    match: parseTheadPanelEmail,
  },
];

function normalizeCustomRuleOutput(raw, email) {
  if (!raw || typeof raw !== "object") return null;
  const assetId = String(raw.asset_id ?? raw.assetId ?? "").trim();
  const status = String(raw.status ?? "alarm").trim().toLowerCase();
  if (!assetId || !VALID_STATUSES.has(status)) return null;
  const sensorId =
    raw.sensor_id !== undefined
      ? raw.sensor_id
      : Object.prototype.hasOwnProperty.call(ASSET_SENSOR_MAP, assetId)
      ? ASSET_SENSOR_MAP[assetId]
      : null;
  return {
    asset_id: assetId,
    sensor_id: sensorId,
    status,
    metrics: raw.metrics && typeof raw.metrics === "object" ? raw.metrics : {},
    message: String(raw.message || email?.subject || `${assetId} status=${status}`),
    timestamp: normalizeTimestampIso(raw.timestamp ?? email?.receivedAt),
    actor: String(raw.actor || formatActor(email?.from)),
  };
}

/**
 * Parse an incoming alarm or recovery email into normalized relay event(s) or null.
 *
 * @param {{ subject?: string, text?: string, html?: string, from?: string, receivedAt?: string | number | Date }} email
 * @param {Array<object>} [rules]
 */
export function parseAlarmEmail(email, rules = DEFAULT_EMAIL_RULES) {
  if (!email || typeof email !== "object") return null;
  const activeRules = Array.isArray(rules) ? rules : DEFAULT_EMAIL_RULES;

  for (const rule of activeRules) {
    if (!rule) continue;
    if (typeof rule.match === "function") {
      const matched = rule.match(email);
      if (!matched) continue;
      if (Array.isArray(matched)) {
        const normalized = matched
          .map((item) => normalizeCustomRuleOutput(item, email))
          .filter(Boolean);
        if (normalized.length > 0) {
          return normalized.length === 1 ? normalized[0] : normalized;
        }
      } else {
        const normalized = normalizeCustomRuleOutput(matched, email);
        if (normalized) return normalized;
      }
      continue;
    }

    // Declarative regex rule support: { asset_id, pattern, status, recoveryPattern, message }
    if (rule.pattern instanceof RegExp && rule.asset_id) {
      const { subject, body, combined } = buildCombinedText(email);
      if (rule.pattern.test(combined)) {
        const isRec =
          rule.recoveryPattern instanceof RegExp
            ? rule.recoveryPattern.test(combined)
            : detectRecovery(combined);
        const status = isRec ? "good" : rule.status || "alarm";
        return normalizeCustomRuleOutput(
          {
            asset_id: rule.asset_id,
            sensor_id: rule.sensor_id,
            status,
            metrics: rule.metrics || {},
            message: rule.message || summarizeMessage(subject, body, `${rule.asset_id} ${status}`),
          },
          email
        );
      }
    }
  }

  return null;
}

/**
 * Parse an alarm email and, when matched, POST it to `${relayUrl}/api/ingest`.
 *
 * @param {{
 *   relayUrl: string,
 *   ingestToken?: string,
 *   email: { subject?: string, text?: string, html?: string, from?: string, receivedAt?: string | number | Date },
 *   rules?: Array<object>,
 *   fetchFn?: typeof fetch
 * }} params
 */
export async function ingestParsedEmail({
  relayUrl,
  ingestToken = "",
  email,
  rules = DEFAULT_EMAIL_RULES,
  fetchFn = globalThis.fetch,
}) {
  const parsed = parseAlarmEmail(email, rules);
  if (!parsed) {
    return {
      ok: true,
      matched: false,
      sentCount: 0,
      events: [],
    };
  }

  const events = Array.isArray(parsed) ? parsed : [parsed];
  const cleanRelayUrl = String(relayUrl || "").replace(/\/+$/, "");
  if (!cleanRelayUrl) {
    throw new Error("relayUrl is required to ingest parsed email events");
  }
  if (typeof fetchFn !== "function") {
    throw new Error("No fetch implementation available");
  }

  const headers = {
    "Content-Type": "application/json",
  };
  if (ingestToken) {
    headers.Authorization = `Bearer ${ingestToken}`;
  }

  const res = await fetchFn(`${cleanRelayUrl}/api/ingest`, {
    method: "POST",
    headers,
    body: JSON.stringify({ events }),
  });

  if (!res || !res.ok) {
    const statusCode = res?.status ?? 0;
    let errText = "";
    try {
      if (typeof res?.text === "function") {
        errText = (await res.text()).slice(0, 200);
      }
    } catch {
      // Ignore response read failure
    }
    return {
      ok: false,
      matched: true,
      sentCount: 0,
      status: statusCode,
      events,
      error: `Relay HTTP ${statusCode}${errText ? `: ${errText}` : ""}`,
    };
  }

  return {
    ok: true,
    matched: true,
    sentCount: events.length,
    status: res.status ?? 200,
    events,
  };
}
