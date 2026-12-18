/**
 * Offline. The admin feature map (lib/admin-feature-map.ts; TSK-86) covers the whole admin and cannot go stale silently,
 * the way admin-route-roles.test.ts keeps the role matrix exact:
 *  1. every page under app/admin and every route under app/api/admin is in exactly one area;
 *  2. every page, redirect, folder and outside route an area names still exists, and each folder covers a route;
 *  3. every area has a walkthrough journey or a written reason for having none, each journey has its spec file
 *     (e2e/walkthrough/<id>.spec.ts) walking that area, and every spec file is an area's journey;
 *  4. who opens each page comes from ADMIN_PAGE_ROLES, and the sidebar agrees with it;
 *  5. docs/admin-feature-map.md is what scripts/admin-feature-map.ts generates from the map.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { ADMIN_AREAS, areaOfPage, areaOfRoute, folderCovers, pageRolesOf } from "../admin-feature-map"
import { renderFeatureMap } from "../../scripts/admin-feature-map"

const ROOT = join(__dirname, "..", "..")
const PAGES = join(ROOT, "app", "admin")
const API = join(ROOT, "app", "api", "admin")

function walk(dir: string, file: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, file))
    else if (name === file) out.push(p)
  }
  return out
}

const toPath = (base: string, file: string) => relative(base, file).split(sep).slice(0, -1).join("/")
const pages = walk(PAGES, "page.tsx").map((f) => ["/admin", toPath(PAGES, f)].filter(Boolean).join("/"))
const routes = walk(API, "route.ts").map((f) => toPath(API, f))

test("every admin page is in exactly one area", () => {
  assert.ok(pages.length > 30, `found ${pages.length} pages`)
  for (const page of pages) {
    const claims = ADMIN_AREAS.filter((a) => a.pages.includes(page) || a.redirects.includes(page))
    assert.equal(claims.length, 1, `${page}: in ${claims.length} areas (${claims.map((a) => a.id).join(", ") || "none"}); add it to lib/admin-feature-map.ts`)
    assert.equal(areaOfPage(page), claims[0])
  }
})

test("every admin API route is in an area", () => {
  assert.ok(routes.length > 100, `found ${routes.length} routes`)
  for (const route of routes) assert.ok(areaOfRoute(route), `app/api/admin/${route}: in no area; add its folder to lib/admin-feature-map.ts`)
})

test("nothing an area names is gone, and no two areas claim the same thing", () => {
  const seenPages = new Map<string, string>()
  const seenFolders = new Map<string, string>()
  for (const area of ADMIN_AREAS) {
    for (const page of [...area.pages, ...area.redirects]) {
      assert.ok(pages.includes(page), `${area.id}: ${page} is gone`)
      assert.ok(!seenPages.has(page), `${page} is in ${seenPages.get(page)} and ${area.id}`)
      seenPages.set(page, area.id)
    }
    for (const folder of area.api) {
      assert.ok(routes.some((r) => folderCovers(folder, r)), `${area.id}: app/api/admin/${folder} covers no route`)
      assert.ok(!seenFolders.has(folder), `${folder} is in ${seenFolders.get(folder)} and ${area.id}`)
      seenFolders.set(folder, area.id)
      // A folder that owns no route (every route under it is owned by a longer folder) is dead weight.
      assert.ok(routes.some((r) => areaOfRoute(r) === area && folderCovers(folder, r)), `${area.id}: ${folder} owns no route`)
    }
    for (const folder of area.publicApi) {
      assert.ok(existsSync(join(ROOT, "app", "api", folder)), `${area.id}: app/api/${folder} is gone`)
      assert.ok(!folder.startsWith("admin"), `${area.id}: ${folder} belongs in api, not publicApi`)
    }
  }
})

test("every area is walked, or says why not", () => {
  const ids = new Set<string>()
  for (const area of ADMIN_AREAS) {
    assert.ok(!ids.has(area.id), `duplicate area id ${area.id}`)
    ids.add(area.id)
    assert.match(area.id, /^[a-z][a-z-]*$/)
    if ("id" in area.journey) assert.match(area.journey.id, /^[a-z][a-z-]*$/, area.id)
    else assert.ok(area.journey.notWalked.trim().length > 20, `${area.id}: a reason, in a sentence`)
    assert.ok(area.actions.length > 0, `${area.id}: at least one action`)
    assert.ok(area.pages.length > 0 || area.api.length > 0, `${area.id}: a page or a route`)
  }
})

test("every journey has its spec, and every spec is a journey", () => {
  const dir = join(ROOT, "e2e", "walkthrough")
  const specs = readdirSync(dir).filter((n) => n.endsWith(".spec.ts")).map((n) => n.replace(/\.spec\.ts$/, ""))
  const journeys = ADMIN_AREAS.flatMap((a) => ("id" in a.journey ? [{ area: a.id, journey: a.journey.id }] : []))
  for (const { area, journey } of journeys) {
    assert.ok(specs.includes(journey), `${area}: its journey e2e/walkthrough/${journey}.spec.ts is missing`)
    const source = readFileSync(join(dir, `${journey}.spec.ts`), "utf8")
    assert.match(source, new RegExp(`(walkArea|area)\\("${area}"`), `e2e/walkthrough/${journey}.spec.ts does not walk the ${area} area`)
  }
  for (const spec of specs) {
    assert.ok(journeys.some((j) => j.journey === spec), `e2e/walkthrough/${spec}.spec.ts is no area's journey in lib/admin-feature-map.ts`)
  }
})

test("page roles come from ADMIN_PAGE_ROLES, and a founder page's area names a founder action", () => {
  for (const area of ADMIN_AREAS) {
    for (const page of area.pages) {
      const roles = pageRolesOf(page)
      if (roles === "founder") {
        assert.ok(area.actions.some((a) => a.kind === "founder"), `${area.id}: ${page} is a founder page, so the area lists a founder action`)
      }
    }
  }
})

test("an area in a sidebar group has its main page linked in the sidebar", () => {
  const sidebar = readFileSync(join(ROOT, "components", "admin", "AdminSidebar.tsx"), "utf8")
  for (const area of ADMIN_AREAS) {
    const linked = sidebar.includes(`href: "${area.pages[0]}"`)
    if (area.sidebar) assert.ok(linked, `${area.id}: says sidebar "${area.sidebar}", but AdminSidebar.tsx has no link to ${area.pages[0]}`)
    else if (area.pages.length > 0) assert.ok(!linked, `${area.id}: AdminSidebar.tsx links ${area.pages[0]}; name its sidebar group`)
  }
})

test("docs/admin-feature-map.md is generated from the map", () => {
  const file = join(ROOT, "docs", "admin-feature-map.md")
  assert.ok(existsSync(file), "run: tsx scripts/admin-feature-map.ts --write")
  assert.equal(readFileSync(file, "utf8"), renderFeatureMap(), "docs/admin-feature-map.md is stale; run: tsx scripts/admin-feature-map.ts --write")
})
