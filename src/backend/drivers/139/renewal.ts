import { DOMParser } from "@xmldom/xmldom"
import { getDb, saveDb } from "../../internal/model/db"

const DAY = 86_400_000
export const RENEW_WINDOW = 15 * DAY
const RETRY_DELAY = 12 * 3_600_000
const pending = new Map<string, Promise<RenewalResult>>()

type RenewalResult = "skipped" | "renewed" | "failed" | "superseded"

export function authorizationInfo(value: string) {
  const authorization = String(value || "")
    .trim()
    .replace(/^Basic\s+/i, "")
  try {
    const [client, account, token, ...extra] = atob(authorization).split(":")
    const expires = Number(token?.split("|")[3])
    if (
      !client ||
      !/^\d{5,20}$/.test(account) ||
      extra.length ||
      !Number.isSafeInteger(expires) ||
      expires <= 0
    )
      return null
    return { authorization, client, account, token, expires }
  } catch {
    return null
  }
}

export function is139Storage(storage: any): boolean {
  const name = String(storage.driver || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
  return ["139", "139yun", "caiyun", "hecaiyun"].includes(name)
}

const additionOf = (storage: any): any =>
  typeof storage.addition === "string"
    ? JSON.parse(storage.addition || "{}")
    : { ...(storage.addition || {}) }
const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

// Use the same upstream renewal protocol as the Go 139 driver. Never log a
// response body: both success and failure responses can contain credentials.
export async function refresh139Authorization(
  authorization: string,
): Promise<string> {
  const old = authorizationInfo(authorization)
  if (!old) throw new Error("invalid_authorization")
  const response = await fetch(
    "https://aas.caiyun.feixin.10086.cn/tellin/authTokenRefresh.do",
    {
      method: "POST",
      headers: { "Content-Type": "application/xml", Accept: "application/xml" },
      body: `<root><token>${xmlEscape(old.token)}</token><account>${xmlEscape(old.account)}</account><clienttype>656</clienttype></root>`,
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    },
  )
  if (!response.ok) throw new Error("upstream_http_error")
  const xml = await response.text()
  if (xml.length > 65_536 || /<!DOCTYPE|<!ENTITY/i.test(xml))
    throw new Error("invalid_refresh_response")
  const doc = new DOMParser({
    onError() {
      throw new Error("invalid_refresh_response")
    },
  }).parseFromString(xml, "text/xml")
  const value = (name: string) =>
    doc.getElementsByTagName(name)[0]?.textContent?.trim()
  if (value("return") !== "0" || !value("token"))
    throw new Error("upstream_refresh_rejected")
  const next = btoa(`${old.client}:${old.account}:${value("token")}`)
  const info = authorizationInfo(next)
  if (!info || info.expires <= old.expires || info.expires <= Date.now())
    throw new Error("refresh_did_not_extend_expiry")
  return next
}

export async function maintain139Authorization(
  storage: any,
  env?: any,
  now = Date.now(),
): Promise<RenewalResult> {
  if (!is139Storage(storage) || storage.disabled) return "skipped"
  const addition = additionOf(storage)
  if (addition.type === "share") return "skipped"
  const info = authorizationInfo(addition.authorization)
  if (!info || info.expires <= now) return "failed"
  if (info.expires - now > RENEW_WINDOW) return "skipped"
  const state = addition.authorization_renewal
  // Metadata is tied to the exact authorization, so a manual replacement
  // never inherits an old token's retry delay.
  if (state?.expires_at === info.expires && state?.retry_after > now) {
    return state.last_result === "failed" ? "failed" : "skipped"
  }
  const key = `${storage.id}:${info.authorization}`
  const existing = pending.get(key)
  if (existing) return existing
  const task = (async (): Promise<RenewalResult> => {
    let next: string | undefined
    try {
      next = await refresh139Authorization(info.authorization)
    } catch {
      // Retain the still-valid credential and retry later. Listing must not
      // become unavailable just because an early refresh attempt failed.
    }
    const db = await getDb(env)
    const current = db.storages?.find((s: any) => s.id === storage.id)
    if (!current || current.disabled || !is139Storage(current))
      return "superseded"
    const latest = additionOf(current)
    if (
      authorizationInfo(latest.authorization)?.authorization !==
      info.authorization
    )
      return "superseded"
    if (next) latest.authorization = next
    latest.authorization_renewal = {
      expires_at: authorizationInfo(latest.authorization)!.expires,
      attempted_at: now,
      retry_after: now + RETRY_DELAY,
      last_result: next ? "renewed" : "failed",
    }
    const priorAddition = current.addition
    const priorModified = current.modified
    current.addition = JSON.stringify(latest)
    current.modified = new Date(now).toISOString()
    try {
      if (!(await saveDb(db, env))) throw new Error("renewal_not_persisted")
    } catch (error) {
      current.addition = priorAddition
      current.modified = priorModified
      throw error
    }
    // Invalidate driver-cache keys on the caller's snapshot too.
    storage.addition = current.addition
    storage.modified = current.modified
    if (!next) console.warn("[139] automatic renewal failed; retry scheduled")
    return next ? "renewed" : "failed"
  })()
  pending.set(key, task)
  try {
    return await task
  } finally {
    if (pending.get(key) === task) pending.delete(key)
  }
}

export async function maintain139Storages(env?: any) {
  const db = await getDb(env)
  const result = { renewed: 0, failed: 0, skipped: 0, superseded: 0 }
  for (const storage of db.storages || []) {
    if (!is139Storage(storage) || storage.disabled) continue
    try {
      result[await maintain139Authorization(storage, env)]++
    } catch {
      result.failed++
    }
  }
  return result
}
