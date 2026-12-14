import { randomUUID } from "node:crypto";
export { loadEnv } from "./load-env.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

const SECRET_KEYS = ["password", "token", "secret", "authorization", "apiKey", "accessKey", "credential"];

export function createCorrelationId(): string {
  return randomUUID();
}

export function redactValue(key: string, value: unknown): unknown {
  if (SECRET_KEYS.some((k) => key.toLowerCase().includes(k.toLowerCase()))) {
    return "[REDACTED]";
  }
  if (typeof value === "string" && value.length > 5000) {
    return `${value.slice(0, 64)}…[truncated ${value.length} chars]`;
  }
  return value;
}

export function redactObject(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactObject(value as Record<string, unknown>);
    } else {
      out[key] = redactValue(key, value);
    }
  }
  return out;
}

export function log(level: LogLevel, message: string, fields: Record<string, unknown> = {}): void {
  const entry = {
    level,
    message,
    ts: new Date().toISOString(),
    ...redactObject(fields),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (message: string, fields?: Record<string, unknown>) => log("debug", message, fields),
  info: (message: string, fields?: Record<string, unknown>) => log("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => log("warn", message, fields),
  error: (message: string, fields?: Record<string, unknown>) => log("error", message, fields),
};
