import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { domainToASCII, domainToUnicode } from "node:url";

/**
 * Checks if the value is a valid domain.
 * @param {string} value The value to be checked.
 */
export const isValidDomain = (value) => {
  if (typeof value !== "string" || value.length > 253 || /[^a-z0-9.-]/.test(value)) {
    return false;
  }

  const labels = value.split(".");

  if (labels.length < 2) {
    return false;
  }

  const labelRegex = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  const tldRegex = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

  if (!labels.every(label => labelRegex.test(label))) {
    return false;
  }

  if (!tldRegex.test(labels.at(-1))) {
    return false;
  }

  if (!labels.some(label => label.startsWith("xn--"))) return true;

  if (domainToASCII(value) !== value) return false;

  return labels.every(label => {
    if (!label.startsWith("xn--")) return true;
    const decoded = domainToUnicode(label);
    // Some Node builds leave invalid ACE labels unchanged instead of rejecting them.
    return decoded !== label && decoded !== "" && domainToASCII(decoded) === label;
  });
};

/**
 * Extracts all subdomains from a domain including itself.
 * @param {string} domain The domain to be extracted.
 * @returns {string[]}
 */
export const extractDomain = (domain) => {
  const parts = domain.split(".");
  const extractedDomains = [];

  for (let i = 0; i < parts.length; i++) {
    const subdomains = parts.slice(i).join(".");

    extractedDomains.unshift(subdomains);
  }

  return extractedDomains;
};

/**
 * Checks if the value is a comment.
 * @param {string} value The value to be checked.
 */
export const isComment = (value) =>
  value.startsWith("#") ||
  value.startsWith("//") ||
  value.startsWith("!") ||
  value.startsWith("/*") ||
  value.startsWith("*/");

/**
 * Downloads files and concatenates them into one file.
 * @param {string} filePath The path to the file being written to.
 * @param {string[]} urls The URLs to the files to be downloaded.
 */
export const downloadFiles = async (filePath, urls) => {
  // Note: This function used to download files in parallel using `Promise.all`.
  // This was changed to download files sequentially to avoid rate limiting and other issues (servers don't react well to 20+ separate requests in under 1 second).
  for (const url of urls) {
    const response = await fetch(url);
    const writeStream = createWriteStream(filePath, { flags: "a" });

    await pipeline(response.body, writeStream, { end: false });
    writeStream.end("\n");
  }
};

/**
 * @callback onLine
 * @param {string} line The current line.
 * @param {ReturnType<typeof createInterface>} rl The readline interface.
 */

/**
 * Asynchronously reads a file line by line.
 * @param {string} filePath The path to the file.
 * @param {onLine} onLine The callback executed on each line read.
 */
export const readFile = async (filePath, onLine) => {
  try {
    const rl = createInterface({
      input: createReadStream(filePath),
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => onLine(line, rl));

    await once(rl, "close");
  } catch (err) {
    console.error(
      `Error occurred while reading ${basename(filePath)} - ${err.toString()}`
    );
    throw err;
  }
};

/**
 * Memoizes a function
 * @template T The argument type of the function.
 * @template R The return type of the function.
 * @param {(...fnArgs: T[]) => R} fn The function to be memoized.
 */
export const memoize = (fn) => {
  const cache = new Map();

  return (...args) => {
    const key = args.join("-");

    if (cache.has(key)) return cache.get(key);

    const result = fn(...args);

    cache.set(key, result);
    return result;
  };
};

/**
 * Waits for a period of time
 * @param {number} ms The time to wait in milliseconds.
 */
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a message to a Discord-compatible webhook.
 * @param {url|string} url The webhook URL.
 * @param {string} message The message to be sent.
 * @returns {Promise}
 */
async function sendMessageToWebhook(url, message) {
  // Create the payload object with the message
  // The message is provided as 2 different properties to improve compatibility with webhook servers outside Discord
  const payload = { content: message, body: message };

  // Send a POST request to the webhook url with the payload as JSON
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    // Check if the request was successful
    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    } else {
      return true;
    }
  } catch (error) {
    console.error('Error sending message to webhook:', error);
    return false;
  }
}

/**
 * Sends a CGPS notification to a Discord-compatible webhook.
 * Automatically checks if the webhook URL exists.
 * @param {string} msg The message to be sent.
 * @returns {Promise}
 */
export async function notifyWebhook(msg) {
  // Check if the webhook URL exists
  const webhook_url = process.env.DISCORD_WEBHOOK_URL;

  if (webhook_url && webhook_url.startsWith('http')) {
    // Send the message to the webhook
    try {
      await sendMessageToWebhook(webhook_url, `CGPS: ${msg}`);
    } catch (e) {
      console.error('Error sending message to Discord webhook:', e);
    }
  }
  // Not logging the lack of a webhook URL since it's not a feature everyone would use
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_READ_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 120_000;

export class GatewayRequestError extends Error {
  constructor(message, { status, transient = false, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "GatewayRequestError";
    this.status = status;
    this.transient = transient;
    this.retryAfter = retryAfter;
  }
}

const retryAfterMs = (header, now) => {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - now()) : 0;
};

// Retry reads only. A failed write may already have reached Cloudflare.
export const fetchRetry = async (url, options = {}, { sleep = wait, now = Date.now } = {}) => {
  const method = (options.method ?? "GET").toUpperCase();
  const maxAttempts = ["GET", "HEAD"].includes(method) ? MAX_READ_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const timeout = AbortSignal.timeout(30_000);
      const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
      let response;
      try {
        response = await fetch(url, { ...options, method, signal, redirect: "error" });
      } catch (cause) {
        if (options.signal?.aborted || !(cause instanceof TypeError ||
            ["AbortError", "TimeoutError"].includes(cause.name))) throw cause;
        throw new GatewayRequestError(`Cloudflare ${method} network error or timeout`, { transient: true, cause });
      }
      if (!response.ok) {
        const failure = new GatewayRequestError(`Cloudflare ${method} HTTP ${response.status}`, {
          status: response.status, transient: RETRYABLE_HTTP_STATUSES.has(response.status),
          retryAfter: response.headers.get("retry-after"),
        });
        await response.body?.cancel().catch(() => {});
        throw failure;
      }
      return response;
    } catch (error) {
      if (!error.transient || attempt >= maxAttempts || options.signal?.aborted) throw error;
      const delay = Math.max(1000 * 2 ** (attempt - 1), retryAfterMs(error.retryAfter, now));
      if (delay > MAX_RETRY_DELAY_MS) throw error;
      console.warn(`Cloudflare ${method} attempt ${attempt}/${maxAttempts} failed; retrying in ${delay} ms (${error.status ?? "network/timeout"}).`);
      await sleep(delay);
      if (options.signal?.aborted) throw options.signal.reason;
    }
  }
};
