import { isAirtableContentUrl, MAX_BYTES, PM_BASE_ID, type AirtableAttachment } from "./plan"

/**
 * The read-only Airtable calls TSK-78 needs, on the founder's token (scopes data.records:read and schema.bases:read, the
 * PM base only): the base's schema, to find the tables and their attachment fields, and record lists limited to those
 * fields. Downloading an attachment's bytes is not an API call. The token goes in the Authorization header and never into
 * a message, a log line or a return value.
 */

export class AirtableError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "AirtableError"
  }
}

export interface AirtableTable {
  id: string
  name: string
  fields: { id: string; name: string; type: string }[]
}

export interface AirtableRawRecord {
  id: string
  fields: Record<string, unknown>
}

export interface AirtableReader {
  tables(): Promise<AirtableTable[]>
  /** Every record of a table (or only `ids`), with only the named fields. */
  records(tableId: string, fields: string[], ids?: string[]): Promise<AirtableRawRecord[]>
}

const API = "https://api.airtable.com/v0"
const TABLE_ID = /^tbl[A-Za-z0-9]{14}$/
const RECORD_ID = /^rec[A-Za-z0-9]{14}$/

export function recordIdFormula(ids: string[]): string {
  for (const id of ids) if (!RECORD_ID.test(id)) throw new Error(`Not an Airtable record id: ${JSON.stringify(id).slice(0, 40)}`)
  return ids.length === 1 ? `RECORD_ID()='${ids[0]}'` : `OR(${ids.map((id) => `RECORD_ID()='${id}'`).join(",")})`
}

export function airtableReader(token: string, opts: { baseId?: string; fetchImpl?: typeof fetch } = {}): AirtableReader {
  if (!token) throw new Error("No Airtable token")
  const baseId = opts.baseId ?? PM_BASE_ID
  const fetchImpl = opts.fetchImpl ?? fetch

  async function get(path: string, params?: URLSearchParams): Promise<unknown> {
    const url = `${API}/${path}${params && [...params].length ? `?${params}` : ""}`
    let res: Response
    try {
      res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" })
    } catch (e) {
      throw new AirtableError(`Airtable could not be reached (${e instanceof Error ? e.name : "error"})`, 502)
    }
    if (!res.ok) {
      let type = ""
      try {
        const body = (await res.json()) as { error?: { type?: string } | string }
        type = typeof body.error === "string" ? body.error : body.error?.type ?? ""
      } catch {}
      throw new AirtableError(`Airtable answered ${res.status}${type ? ` ${type}` : ""} on ${path.split("?")[0]}`, res.status)
    }
    return res.json()
  }

  return {
    async tables() {
      const body = (await get(`meta/bases/${baseId}/tables`)) as { tables?: AirtableTable[] }
      return (body.tables ?? []).map((t) => ({
        id: t.id,
        name: t.name,
        fields: (t.fields ?? []).map((f) => ({ id: f.id, name: f.name, type: f.type })),
      }))
    },
    async records(tableId, fields, ids) {
      if (!TABLE_ID.test(tableId)) throw new Error("Not an Airtable table id")
      const out: AirtableRawRecord[] = []
      let offset: string | undefined
      for (let page = 0; page < 200; page++) {
        const params = new URLSearchParams({ pageSize: "100" })
        for (const f of fields) params.append("fields[]", f)
        if (ids) params.set("filterByFormula", recordIdFormula(ids))
        if (offset) params.set("offset", offset)
        const body = (await get(`${baseId}/${tableId}`, params)) as { records?: AirtableRawRecord[]; offset?: string }
        for (const r of body.records ?? []) out.push({ id: r.id, fields: r.fields ?? {} })
        offset = body.offset
        if (!offset) return out
      }
      throw new AirtableError("Airtable kept paging past 20,000 records", 502)
    },
  }
}

/** An attachment field's value, kept only when it has the shape Airtable documents. */
export function attachmentsOf(value: unknown): AirtableAttachment[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((a) => {
    if (!a || typeof a !== "object") return []
    const o = a as Record<string, unknown>
    if (typeof o.id !== "string" || typeof o.url !== "string") return []
    return [{
      id: o.id,
      url: o.url,
      filename: typeof o.filename === "string" ? o.filename : "",
      size: typeof o.size === "number" ? o.size : 0,
      type: typeof o.type === "string" ? o.type : "",
    }]
  })
}

/**
 * Downloads one attachment from a fresh Airtable URL: https on Airtable's content hosts only, before and after any
 * redirect, and never more than the admin's upload cap.
 */
export async function downloadAttachment(url: string, fetchImpl: typeof fetch = fetch, max = MAX_BYTES): Promise<Uint8Array> {
  if (!isAirtableContentUrl(url)) throw new AirtableError("Not an Airtable content URL", 502)
  let res: Response
  try {
    res = await fetchImpl(url, { cache: "no-store", redirect: "follow" })
  } catch (e) {
    throw new AirtableError(`The file could not be fetched (${e instanceof Error ? e.name : "error"})`, 502)
  }
  if (res.url && !isAirtableContentUrl(res.url)) throw new AirtableError("The file redirected off Airtable", 502)
  if (!res.ok || !res.body) throw new AirtableError(`The file answered ${res.status}`, 502)
  const declared = Number(res.headers.get("content-length") || "0")
  if (declared > max) throw new AirtableError("The file is over the upload cap", 413)
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new AirtableError("The file is over the upload cap", 413)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.byteLength
  }
  return bytes
}
