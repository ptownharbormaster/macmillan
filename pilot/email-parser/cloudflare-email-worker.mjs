/**
 * MacMillan Pier Digital Twin — Cloudflare Email Routing Worker (Phase 4E)
 *
 * Receives vendor alarm emails (Mission Communications, High Tide Technologies,
 * Eaton, ice plant alerts, or structured [ASSET:...] tags), extracts plain text
 * with zero dependencies, parses normalized telemetry events via `parseAlarmEmail`,
 * and pushes them via HTTPS POST to `${env.RELAY_URL}/api/ingest`.
 *
 * Required Cloudflare Worker secrets / vars:
 *   - RELAY_URL    (e.g. https://macmillan-relay.example.workers.dev)
 *   - INGEST_TOKEN (write-only Bearer token accepted by relay /api/ingest)
 * Optional vars:
 *   - FORWARD_UNMATCHED_TO / FORWARD_ALL_TO (verified destination address)
 */

import { parseAlarmEmail } from "./parser.mjs";

function decodeQuotedPrintable(raw) {
  return String(raw || "")
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeBase64Utf8(raw) {
  const cleaned = String(raw || "").replace(/\s+/g, "");
  if (!cleaned) return "";
  try {
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return raw;
  }
}

function splitHeadersAndBody(rawPart) {
  const sep = rawPart.match(/\r?\n\r?\n/);
  if (!sep || sep.index === undefined) {
    return { headerBlock: "", body: rawPart };
  }
  return {
    headerBlock: rawPart.slice(0, sep.index),
    body: rawPart.slice(sep.index + sep[0].length),
  };
}

function getHeaderValue(headerBlock, name) {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:\\s*(.+)$`, "im");
  const match = unfolded.match(re);
  return match ? match[1].trim() : "";
}

function decodeTransferBody(body, transferEncoding) {
  const enc = String(transferEncoding || "").toLowerCase();
  if (enc.includes("quoted-printable")) {
    return decodeQuotedPrintable(body);
  }
  if (enc.includes("base64")) {
    return decodeBase64Utf8(body);
  }
  return body;
}

/**
 * Extract readable plain text (and optional HTML fallback) from a raw RFC 5322 email.
 */
export function extractBodyFromRawEmail(rawEmail) {
  const { headerBlock, body } = splitHeadersAndBody(String(rawEmail || ""));
  const contentType = getHeaderValue(headerBlock, "Content-Type") || "text/plain";
  const transferEnc = getHeaderValue(headerBlock, "Content-Transfer-Encoding");

  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    const decoded = decodeTransferBody(body, transferEnc);
    if (/text\/html/i.test(contentType)) {
      return { text: "", html: decoded };
    }
    return { text: decoded, html: "" };
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const segments = body.split(`--${boundary}`);
  let plainText = "";
  let htmlText = "";

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === "--") continue;
    const nested = extractBodyFromRawEmail(seg.replace(/^\r?\n/, ""));
    if (nested.text && !plainText) {
      plainText = nested.text;
    }
    if (nested.html && !htmlText) {
      htmlText = nested.html;
    }
    if (plainText) break;
  }

  return { text: plainText, html: htmlText };
}

export default {
  /**
   * Cloudflare Email Routing entrypoint.
   *
   * @param {{ from: string, to: string, headers: Headers, raw: ReadableStream, forward?: (rcpt: string) => Promise<void> }} message
   * @param {{ RELAY_URL?: string, INGEST_TOKEN?: string, FORWARD_ALL_TO?: string, FORWARD_UNMATCHED_TO?: string }} env
   * @param {{ waitUntil?: (p: Promise<unknown>) => void }} _ctx
   */
  async email(message, env, _ctx) {
    const subject = message?.headers?.get?.("subject") || "";
    const receivedAt = message?.headers?.get?.("date") || new Date().toISOString();
    const from = message?.from || message?.headers?.get?.("from") || "";

    let rawEmailText = "";
    if (message?.raw) {
      rawEmailText = await new Response(message.raw).text();
    }

    const { text, html } = extractBodyFromRawEmail(rawEmailText);
    const parsed = parseAlarmEmail({
      subject,
      text,
      html,
      from,
      receivedAt,
    });

    if (env?.FORWARD_ALL_TO && typeof message?.forward === "function") {
      await message.forward(env.FORWARD_ALL_TO);
    }

    if (!parsed) {
      console.log(
        JSON.stringify({
          level: "info",
          event: "email_unmatched",
          from,
          subject,
        })
      );
      if (
        !env?.FORWARD_ALL_TO &&
        env?.FORWARD_UNMATCHED_TO &&
        typeof message?.forward === "function"
      ) {
        await message.forward(env.FORWARD_UNMATCHED_TO);
      }
      return;
    }

    const relayBase = String(env?.RELAY_URL || "").replace(/\/+$/, "");
    if (!relayBase) {
      console.error("[cloudflare-email-worker] Missing env.RELAY_URL; cannot forward alarm.");
      return;
    }

    const events = Array.isArray(parsed) ? parsed : [parsed];
    const headers = {
      "Content-Type": "application/json",
    };
    if (env?.INGEST_TOKEN) {
      headers.Authorization = `Bearer ${env.INGEST_TOKEN}`;
    }

    const res = await fetch(`${relayBase}/api/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify({ events }),
    });

    if (!res.ok) {
      const errSnippet = await res.text().catch(() => "");
      console.error(
        `[cloudflare-email-worker] Relay ingest failed (${res.status}): ${errSnippet.slice(0, 200)}`
      );
      return;
    }

    console.log(
      JSON.stringify({
        level: "info",
        event: "email_ingested",
        count: events.length,
        assets: events.map((e) => ({ asset_id: e.asset_id, status: e.status })),
      })
    );
  },
};
