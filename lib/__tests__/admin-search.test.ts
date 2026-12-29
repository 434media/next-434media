// The admin's searches find a person or a company by what someone would type (lib/admin-search.ts). Invented names.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { searchMatcher, searchSections, type SearchItem } from "../admin-search"

const finds = (query: string, ...fields: unknown[]) => searchMatcher(query)(fields)

test("a person is found by first name, last name, email or company", () => {
  const pim = ["Charles Placeholder", "drpim@example.com", "The Sample Works"]
  for (const q of ["Placeholder", "placeholder", "Charles Placeholder", "placeholder charles", "drpim", "drpim@example.com", "Sample", "placeholder sample"]) {
    assert.ok(finds(q, ...pim), q)
  }
  assert.ok(!finds("Someone Placeholder", ...pim), "every word has to be found")
})

test("a short name finds the full one, and the reverse", () => {
  assert.ok(finds("Charlie Placeholder", "Charles Placeholder"))
  assert.ok(finds("Charles Placeholder", "Charlie Placeholder"))
  assert.ok(finds("alex", "Alejandro Placeholder"))
  assert.ok(!finds("Charlie Placeholder", "Charlotte Placeholder"))
  assert.ok(!finds("alexander", "Alexandra Placeholder"), "two full names that share a short one stay apart")
  assert.ok(!finds("ted", "Theodoreson Works"), "the full name has to be a whole word")
})

test("a company is found with or without its space", () => {
  assert.ok(finds("SampleWorks", "The Sample Works"))
  assert.ok(finds("sample works", "SampleWorks LLC"))
  assert.ok(finds("sample-works", "The Sample Works"))
  assert.ok(!finds("worksona", "Sample Works", "Ona"), "two fields are never run together")
  assert.ok(!finds("abc", "A B Center"), "three letters are too few to match across spaces")
})

test("accents don't count either way, and an empty field is skipped", () => {
  assert.ok(finds("nunez", "Pim Núñez"))
  assert.ok(finds("Núñez", "Pim Nunez"))
  assert.ok(finds("nunez pim", "Pim Núñez"), "in any order")
  assert.ok(finds("pim", undefined, null, 7, "Pim"))
  assert.ok(finds("  ", "anything"))
})

const item = (section: string, label: string, more: Partial<SearchItem> = {}): SearchItem => ({ section, label, search: [], ...more })

test("a record past the first thirty is still found", () => {
  const items = Array.from({ length: 200 }, (_, i) => item("People", `Person ${i}`)).concat(item("People", "Ona Lastone"))
  assert.deepEqual(searchSections(items, "lastone", { limit: 30 }).map((s) => s.items.map((i) => i.label)), [["Ona Lastone"]])
})

test("a long section says how many more there are", () => {
  const items = Array.from({ length: 42 }, (_, i) => item("Tasks", `Call ${i}`))
  const [tasks] = searchSections(items, "call", { limit: 30 })
  assert.equal(tasks.items.length, 30)
  assert.equal(tasks.more, 12)
  assert.equal(searchSections(items, "call 41", { limit: 30 })[0].more, 0)
})

test("a reference typed whole comes first, past any number of longer ones", () => {
  const items = Array.from({ length: 60 }, (_, i) => item("Tasks", `Task ${i}`, { ref: `TSK-${100 + i}`, search: `tsk-${100 + i}` })).concat(
    item("Tasks", "The one", { ref: "TSK-1", search: "tsk-1" }),
  )
  assert.equal(searchSections(items, "TSK-1", { limit: 30, ref: "TSK-1" })[0].items[0].label, "The one")
})

test("people and organizations are listed only once something is typed", () => {
  const items = [item("Navigate", "People"), item("People", "Pim", { typedOnly: true })]
  assert.deepEqual(searchSections(items, "", { limit: 30 }).map((s) => s.section), ["Navigate"])
  assert.deepEqual(searchSections(items, "p", { limit: 30 }).map((s) => s.section), ["Navigate", "People"])
})

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

test("the top search reads people and organizations, and opens the record itself", () => {
  const palette = source("components/admin/CommandPalette.tsx")
  for (const url of ["/api/admin/core/people", "/api/admin/core/organizations"]) assert.ok(palette.includes(`"${url}"`), url)
  const page = source("components/admin/people/PeopleWorkspace.tsx")
  for (const param of ["person", "company"]) {
    assert.ok(palette.includes(`/admin/people?${param}=`), `the top search links to ?${param}=`)
    assert.ok(page.includes(`params.get("${param}")`), `the People page opens ?${param}=`)
  }
  assert.ok(!/\.slice\(0, 30\)/.test(palette), "no list is cut before it is searched")
})

test("a search box is 16 px on a phone, so the phone does not zoom in and cut the results off", () => {
  assert.match(source("components/admin/CommandPalette.tsx"), /<input[\s\S]*?className="[^"]*text-\[16px\] sm:text-\[14px\]/)
  assert.match(source("components/admin/people/PeopleWorkspace.tsx"), /Search by name, email or company"\}\s*className="[^"]*text-base sm:text-sm/)
})
