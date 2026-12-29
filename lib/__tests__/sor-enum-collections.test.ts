/**
 * Offline. The system-of-record loader writes each list in `enums.json` to the collection of the same name, so the
 * names it accepts are fixed here in code (scripts/sor/enum-collections.ts), and any other name refuses the load.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ENUM_COLLECTIONS, unknownEnumCollections } from "../../scripts/sor/enum-collections"

test("only the six dropdown lists are accepted", () => {
  assert.deepEqual([...ENUM_COLLECTIONS].sort(), [
    "commercial_models",
    "credit_roles",
    "operating_statuses",
    "production_categories",
    "request_types",
    "threshold_subjects",
  ])
  assert.deepEqual(unknownEnumCollections([...ENUM_COLLECTIONS]), [])
  assert.deepEqual(unknownEnumCollections(["credit_roles", "another_list", "__proto__", "Credit_Roles"]), ["another_list", "__proto__", "Credit_Roles"])
})

test("the loader refuses an unknown list before it plans a write", () => {
  const load = readFileSync(join(__dirname, "../../scripts/sor/load.ts"), "utf8")
  const refuse = load.indexOf("unknownEnumCollections(Object.keys(enums))")
  assert.ok(refuse > 0, "load.ts does not ask")
  assert.ok(refuse < load.indexOf("planned.push({ collection: name, rows })"))
  assert.match(load.slice(refuse, refuse + 200), /failures\.push/)
})
