"""Tests for lanes.py against this repository's own CODEOWNERS.
Run from the repository root: python3 -I .github/scripts/test_lanes.py"""

import base64
import importlib.util
import json
import os
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
spec = importlib.util.spec_from_file_location("lanes", os.path.join(HERE, "lanes.py"))
lanes = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lanes)
RULES = lanes.parse_codeowners(open(os.path.join(ROOT, ".github", "CODEOWNERS")).read())
WEBSITE = any(r[3] == "/app/**/*.tsx" for r in RULES)

if WEBSITE:
    EXPECT = {
        "CLAUDE.md": 1, ".claude/settings.json": 1, ".github/workflows/lanes.yml": 1,
        "lib/resend.ts": 1, "app/admin/finance/page.tsx": 1, "lib/auth.ts": 1,
        "components/Header.tsx": 3, "app/work/page.tsx": 3, "app/globals.css": 3,
        "lib/work-records.ts": 3, "public/logo.svg": 3,
        "lib/firestore-tasks.ts": 4, "package.json": 4, "scripts/foo.ts": 4, "app/api/health/route.ts": 4,
        # Agent instructions at any depth, what the build and an install run, and the checks the required job runs.
        "lib/CLAUDE.md": 1, "lib/.claude/settings.json": 1, "app/AGENTS.md": 1, ".mcp.json": 1, ".codex/config.toml": 1,
        "tsconfig.json": 1, "postcss.config.mjs": 1, ".npmrc": 1, ".pnpmfile.cjs": 1, "pnpm-workspace.yaml": 1,
        "patches/x.patch": 1, "scripts/sor/enum-collections.ts": 1, "scripts/sor/verify-types.ts": 1,
        "scripts/verify-work-page.ts": 1, "lib/__tests__/row-approval.test.ts": 1,
        "lib/__tests__/admin-signin-roster.test.ts": 1, "lib/__tests__/security-sweep-2026-10-29.test.ts": 1,
    }
else:
    EXPECT = {
        "CLAUDE.md": 1, ".claude/skills/x/SKILL.md": 1, ".github/workflows/lanes.yml": 1,
        "00 Governing/434_MEDIA_Policy.md": 1, "06 Standards/434_Security_Policy.md": 1,
        "03 Skills/intake/SKILL.md": 1, "05 Run Logs/security/434_Security_Log.md": 1,
        "04 Build/434_System_Map.md": 1, "05 System of Record/seed/rate_card.json": 1,
        "03 Skills/skills-index.json": 4, "03 Skills/deployed-state.jsonl": 4,
        "05 Run Logs/2026-11-17-1627-x.md": 4, "04 Build/434_Four_Lane_Setup.md": 4,
        "05 System of Record/seed/portfolio.json": 4,
    }

HEAD = "abc123"
FOUNDERS = {"434mediamgr"}


def review(login, state="APPROVED", commit=HEAD):
    return {"user": {"login": login}, "state": state, "commit_id": commit}


def judge(paths, reviews=(), comments=(), tripwire=False, patches=None, last_change=""):
    files = [{"filename": p, "status": "modified", "patch": (patches or {}).get(p, "+// ok")} for p in paths]
    return lanes.judge(files, RULES, list(reviews), list(comments), HEAD, FOUNDERS, "434-review[bot]", tripwire, last_change)


class LaneMap(unittest.TestCase):
    def test_expected_lanes(self):
        for path, lane in EXPECT.items():
            self.assertEqual(lanes.lane_of(path, RULES)[0], lane, path)

    def test_pattern_semantics(self):
        self.assertTrue(lanes.pattern_regex("/00*Governing/").match("00 Governing/a/b.md"))
        self.assertFalse(lanes.pattern_regex("/00*Governing/").match("x/00 Governing/a.md"))
        self.assertTrue(lanes.pattern_regex("/app/**/*.tsx").match("app/page.tsx"))
        self.assertTrue(lanes.pattern_regex("/app/**/*.tsx").match("app/a/b/page.tsx"))
        self.assertFalse(lanes.pattern_regex("/app/**/*.tsx").match("app/a/route.ts"))
        self.assertTrue(lanes.pattern_regex("/lib/quickbooks*").match("lib/quickbooks/sync.ts"))
        self.assertTrue(lanes.pattern_regex("README.md").match("docs/README.md"))


class Verdict(unittest.TestCase):
    def test_lane4_passes(self):
        path = [p for p, l in EXPECT.items() if l == 4][0]
        self.assertTrue(judge([path])[0])

    def test_owned_needs_founder_on_head(self):
        self.assertFalse(judge(["CLAUDE.md"])[0])
        self.assertFalse(judge(["CLAUDE.md"], [review("434mediamgr", commit="old")])[0])
        self.assertFalse(judge(["CLAUDE.md"], [review("434-review[bot]")])[0])
        self.assertTrue(judge(["CLAUDE.md"], [review("434mediamgr")])[0])

    def test_dismissed_approval_does_not_count(self):
        self.assertFalse(judge(["CLAUDE.md"], [review("434mediamgr"), review("434mediamgr", "DISMISSED")])[0])

    def test_rename_from_owned_path_is_owned(self):
        files = [{"filename": "notes/x.md", "previous_filename": "CLAUDE.md", "status": "renamed", "patch": ""}]
        self.assertFalse(lanes.judge(files, RULES, [], [], HEAD, FOUNDERS, "434-review[bot]", False)[0])

    @unittest.skipUnless(WEBSITE, "lane 3 exists only in the website")
    def test_lane3(self):
        seen = [{"user": {"login": "434mediamgr"}, "body": "/seen", "created_at": "2026-12-20T10:00:00Z"}]
        self.assertFalse(judge(["components/Header.tsx"])[0])
        self.assertFalse(judge(["components/Header.tsx"], [review("434-review[bot]")])[0])
        self.assertTrue(judge(["components/Header.tsx"], [review("434-review[bot]")], seen)[0])
        self.assertTrue(judge(["components/Header.tsx"], [review("434mediamgr")], seen)[0])
        not_founder = [{"user": {"login": "434-jesse"}, "body": "/seen", "created_at": "2026-12-20T10:00:00Z"}]
        self.assertFalse(judge(["components/Header.tsx"], [review("434-review[bot]")], not_founder)[0])

    def test_tripwire(self):
        path = "lib/new-thing.ts" if WEBSITE else "04 Build/new_thing.py"
        bad = {path: "+import { Resend } from 'resend'"}
        self.assertTrue(judge([path], tripwire=False, patches=bad)[0])
        self.assertFalse(judge([path], tripwire=True, patches=bad)[0])
        self.assertTrue(judge([path], [review("434mediamgr")], tripwire=True, patches=bad)[0])
        self.assertTrue(judge([path], tripwire=True)[0])
        self.assertFalse(judge([path], tripwire=True, patches={path: None})[0])

    def test_a_founder_who_asks_for_changes_is_waited_for_in_every_lane(self):
        lane4 = [p for p, l in EXPECT.items() if l == 4][0]
        asked = review("434mediamgr", "CHANGES_REQUESTED", "old")
        self.assertFalse(judge([lane4], [asked])[0])
        self.assertFalse(judge(["CLAUDE.md"], [review("434mediamgr"), asked])[0])
        self.assertTrue(judge([lane4], [asked, review("434mediamgr")])[0])
        self.assertTrue(judge([lane4], [asked, review("434mediamgr", "DISMISSED")])[0])
        self.assertTrue(judge([lane4], [review("434-jesse", "CHANGES_REQUESTED")])[0])

    @unittest.skipUnless(WEBSITE, "lane 3 exists only in the website")
    def test_seen_counts_only_for_code_that_was_there_to_see(self):
        seen = [{"user": {"login": "434mediamgr"}, "body": "/seen", "created_at": "2026-12-20T10:00:00Z"}]
        ok = [review("434-review[bot]")]
        def at(last_change):
            return judge(["components/Header.tsx"], ok, seen, last_change=last_change)[0]
        self.assertTrue(at("2026-12-20T09:59:59Z"))
        self.assertFalse(at("2026-12-20T10:00:01Z"))
        again = seen + [{"user": {"login": "434mediamgr"}, "body": "/seen", "created_at": "2026-12-20T11:00:00Z"}]
        self.assertTrue(judge(["components/Header.tsx"], ok, again, last_change="2026-12-20T10:00:01Z")[0])

    def test_last_change_skips_merges_of_main(self):
        def commit(date, parents=1):
            return {"parents": [{}] * parents, "commit": {"committer": {"date": date}}}
        self.assertEqual(lanes.last_change([commit("2026-12-20T09:00:00Z"), commit("2026-12-20T12:00:00Z", 2)]), "2026-12-20T09:00:00Z")
        self.assertEqual(lanes.last_change([commit("2026-12-20T09:00:00Z"), commit("2026-12-20T08:00:00Z")]), "2026-12-20T09:00:00Z")

    def test_tripwire_waits_on_settings_outside_calls_and_run_commands(self):
        path = "lib/new-thing.ts" if WEBSITE else "04 Build/new_thing.ts"
        for line in ["const k = process.env.SECRET_KEY", "send(JSON.stringify(process.env))", "const e = process['env']",
                     "const { env } = process", 'await fetch("https://example.com/x", { body })', "fetch(`https://example.com/${id}`)",
                     'import { execSync } from "node:child_process"', "eval(body)", "new Function(body)()"]:
            self.assertFalse(judge([path], tripwire=True, patches={path: "+" + line})[0], line)
        for line in ["if (process.env.NODE_ENV === 'production') {}", "const u = process.env.NEXT_PUBLIC_SITE_URL",
                     "const env = 'x'", 'await fetch("/api/admin/leads")', "const evaluate = 1"]:
            self.assertTrue(judge([path], tripwire=True, patches={path: "+" + line})[0], line)
        self.assertTrue(judge([path], tripwire=True, patches={path: "-const k = process.env.SECRET_KEY"})[0])
        test = "lib/__tests__/new-thing.test.ts"
        self.assertTrue(judge([test], tripwire=True, patches={test: "+process.env.VERCEL_ENV = 'preview'"})[0])
        self.assertFalse(judge([test], tripwire=True, patches={test: "+import { Resend } from 'resend'"})[0])

    @unittest.skipUnless(WEBSITE, "only the website has a lockfile")
    def test_tripwire_waits_on_a_lockfile_that_points_somewhere_else(self):
        for line in ["    resolution: {tarball: https://example.com/x.tgz}", "    resolution: {integrity: sha512-a, tarball: https://example.com/x.tgz}",
                     "    resolution: {commit: abc, repo: git@example.com:x.git, type: git}", "    resolution: {directory: ../x, type: directory}",
                     "        version: other-package@1.0.0", "      lodash: '@someone/lodash@4.18.1'", "        version: https://example.com/x"]:
            self.assertFalse(judge(["pnpm-lock.yaml"], tripwire=True, patches={"pnpm-lock.yaml": "+" + line})[0], line)
        for line in ["  parse5@8.1.1:", "    resolution: {integrity: sha512-abc==}", "        version: 8.1.1", "      parse5: 8.1.1",
                     "        version: 7.0.1(react@19.1.0)", "    deprecated: See https://eslint.org/version-support for other options.",
                     "    engines: {node: '>=18'}"]:
            self.assertTrue(judge(["pnpm-lock.yaml"], tripwire=True, patches={"pnpm-lock.yaml": "+" + line})[0], line)


class PermanentDeletes(unittest.TestCase):
    """Contributor Standard section 10: code that deletes a record, a file or an account for good, or empties a store.
    Each kind sits beside the lines that look like it and are not one."""
    TS = "lib/new-thing.ts" if WEBSITE else "04 Build/new_thing.ts"
    PY = "scripts/new_thing.py" if WEBSITE else "04 Build/new_thing.py"
    SH = "scripts/new-thing.sh" if WEBSITE else "04 Build/new_thing.sh"

    def verdict(self, path, patch):
        return judge([path], tripwire=True, patches={path: patch})

    def waits(self, path, *lines):
        for line in lines:
            passed, why = self.verdict(path, "@@ -1 +1 @@\n+" + line)
            self.assertFalse(passed, line)
            self.assertIn(path + ", a permanent delete", why)

    def merges(self, path, *lines):
        for line in lines:
            self.assertTrue(self.verdict(path, "@@ -1 +1 @@\n+" + line)[0], line)

    def test_a_record(self):
        self.waits(self.TS, "await db.collection(COLLECTION).doc(id).delete()", "await ref.delete().catch(() => {})", "    .delete()",
                   "await ref.delete({ lastUpdateTime: snap.updateTime })", "await db.doc(path).delete(precondition)")
        self.merges(self.TS, "patch.published_at = FieldValue.delete()", "x = { y: admin.firestore.FieldValue.delete() }")

    def test_records_in_a_batch_or_a_transaction(self):
        self.waits(self.TS, "for (const doc of doomed) batch.delete(doc.ref)", "batch.delete(db.collection(COLLECTION).doc(id))",
                   "tx.delete(oldClaim)", "transaction.delete(claim)", "t.delete(ref)", "bulkWriter.delete(", "w.delete(keyRef)",
                   "await db.recursiveDelete(db.collection(COLLECTION))")
        self.merges(self.TS, "next.delete(id)", "if (next.has(personId)) next.delete(personId)", "cache.delete(key)",
                    "return () => { listeners.delete(l) }", "cache.delete(cache.keys().next().value as string)")

    def test_a_function_or_a_method_named_for_it(self):
        self.waits(self.TS, "await deleteLead(id)", "return deleteDocument(COLLECTION, id)", 'const n = await deleteAllTasksFromOwner("teams")',
                   "await purgeSignups()", "await wipeCollection(name)")
        self.merges(self.TS, "export async function deleteLead(id: string): Promise<void> {", "async function deleteOldEvents() {", "  deleteLead(id: string): Promise<void>",
                    'throw new Error(await deleteErrorMessage(response, "Failed"))', "range.deleteContents()", "onDelete(id)",
                    "setDeleteConfirmId(null)", "handleDelete(id)", "delete kept[k]", "  deleteLead,")

    def test_an_account(self):
        self.waits(self.TS, "await admin.auth().deleteUser(uid)", "await getAuth(app).deleteUsers(uids)", "await user.delete()")

    def test_a_stored_file(self):
        self.waits(self.TS, "await bucket.file(name).delete()", "await bucket.file(name).delete({ ignoreNotFound: true })",
                   'await bucket.deleteFiles({ prefix: "x/" })', 'import { del } from "@vercel/blob"', "await del(url)",
                   'const { del: drop } = await import("@vercel/blob")', "await drive.files.delete({ fileId })")
        # Local scratch files are not a deletion (section 5).
        self.merges(self.TS, 'import { put } from "@vercel/blob"', "await rm(dir, { recursive: true, force: true })", "unlinkSync(out)")

    def test_search_params_headers_and_cookies_are_not_records(self):
        self.waits(self.TS, "await cookieRef.delete()")
        self.merges(self.TS, 'params.delete("search")', 'url.searchParams.delete("ref")', "newParams.delete(key)", 'headers.delete("cookie")',
                    'request.headers.delete("x-user")', "cookieStore.delete(SESSION_COOKIE)", 'response.cookies.delete("oauth_state")',
                    "(await cookies()).delete({ name: TOKEN_COOKIE, path: COOKIE_PATH })")

    def test_an_outside_service(self):
        self.waits(self.TS, 'await fetch(url, { method: "DELETE" })', "await fetch(`${API}/x`, { headers, method: 'DELETE' })",
                   'await call(`/lists/${LIST}/segments/${id}`, { method: "DELETE" })', "await axios.delete(url)", "await stripeClient.files.delete(id)",
                   "await post(`/lists/${LIST}/members/${hash}/actions/delete-permanent`)", 'await call("DELETE", path)',
                   'fetch(url, { method: remove ? "DELETE" : "POST" })')
        self.merges(self.TS, 'if (method === "DELETE") return', 'const WRITES = new Set(["POST", "DELETE"])', 'method: "POST",',
                    'await call("GET", path)', 'call(method: "GET" | "DELETE", path: string)')

    def test_a_call_to_this_sites_own_route_is_judged_at_the_route(self):
        own = "@@ -1,3 +1,5 @@\n const id = row.id\n+const res = await fetch(\n+  `/api/admin/things?id=${id}`,\n+  { headers: h(x), method: \"DELETE\" })"
        self.assertTrue(self.verdict(self.TS, own)[0])
        self.assertFalse(self.verdict(self.TS, own.replace("`/api/", "`//example.com/"))[0])
        self.assertFalse(self.verdict(self.TS, own.replace("fetch(", "outside("))[0])
        # An own call before it does not cover the next one, and a call whose address is not in view counts.
        self.assertFalse(self.verdict(self.TS, '@@ -1 +1,2 @@\n+await fetch("/api/x")\n+await fetch(url, { method: "DELETE" })')[0])
        self.assertFalse(self.verdict(self.TS, '@@ -1,2 +1,2 @@\n+  method: "DELETE",')[0])

    def test_a_delete_route_is_judged_by_what_it_calls(self):
        archive = "@@ -1 +1,3 @@\n+export async function DELETE(request: Request) {\n+  await ref.update({ archived: true })\n+}"
        self.assertTrue(self.verdict(self.TS, archive)[0])
        self.assertFalse(self.verdict(self.TS, archive.replace("ref.update({ archived: true })", "ref.delete()"))[0])

    def test_python(self):
        self.waits(self.PY, "    doc_ref.delete()", "    store.delete(doc_id)", "    bucket.delete_blobs(blobs)", "    auth.delete_user(uid)",
                   "    requests.delete(url)", "    req = Request(url, method='DELETE')", '    return self._call("DELETE", path)',
                   "    db.recursive_delete(ref)")
        self.merges(self.PY, "def delete_row(row_id):", "    del rec[name]", "    path.unlink()", "    shutil.rmtree(tmp)", "    # then fs.delete(did)",
                    '    "delete_branch_on_merge": True,', "    a = np.delete(a, 0)")

    def test_a_command_line_or_a_table(self):
        self.waits(self.SH, "gcloud firestore databases delete --database=x", "gsutil -m rm -r gs://bucket/x", "curl -X DELETE \"$URL\"",
                   "npx firebase firestore:delete --all-collections", 'psql -c "drop table leads"')
        self.waits(self.PY, '    subprocess.run(["gcloud", "secrets", "delete", name])', '    cur.execute("DELETE FROM leads")')
        self.waits(self.SH.replace(".sh", ".sql"), "TRUNCATE TABLE leads;", "delete from leads where id = 1;")
        self.merges(self.SH, 'rm -rf "$TMP"', "gcloud firestore databases list | xargs rm", "# gcloud secrets delete x", "gcloud run deploy x")
        self.merges(self.TS, 'throw new Error("Failed to delete from collection: " + name)')

    def test_comments_tests_documents_and_removed_lines_do_not_count(self):
        real = "await ref.delete()"
        self.waits(self.TS, real, "/* gone */ " + real, "*/ " + real)
        self.merges(self.TS, "// " + real, " * " + real, "/** " + real + " */", "  {/* " + real + " */}")
        self.assertTrue(self.verdict(self.TS, "@@ -1 +1 @@\n-" + real)[0])
        self.assertTrue(self.verdict(self.TS, "@@ -1,2 +1,2 @@\n " + real + "\n+const kept = 1")[0])
        for path in ("lib/__tests__/new-thing.test.ts", "scripts/test_new_thing.py" if WEBSITE else "04 Build/tests/test_new_thing.py",
                     "docs/new-thing.md" if WEBSITE else "05 Run Logs/new-thing.md"):
            self.merges(path, real)
        # A helper beside the tests can be imported by the site, so it is read like any other code.
        self.waits("lib/__tests__/helpers/new-thing.ts", real)

    def test_a_script_whose_change_github_leaves_out_waits(self):
        self.assertFalse(judge([self.SH], tripwire=True, patches={self.SH: None})[0])
        self.assertTrue(judge([self.SH], tripwire=True, patches={self.SH: "+echo ok"})[0])

    def test_the_founders_approval_clears_it_and_the_switch_turns_it_off(self):
        bad = {self.TS: "+await ref.delete()"}
        self.assertFalse(judge([self.TS], tripwire=True, patches=bad)[0])
        self.assertTrue(judge([self.TS], [review("434mediamgr")], tripwire=True, patches=bad)[0])
        self.assertTrue(judge([self.TS], tripwire=False, patches=bad)[0])

    @unittest.skipUnless(WEBSITE, "the website holds the code these paths name")
    def test_code_whose_whole_job_is_a_permanent_delete_is_the_founders(self):
        for path in ("app/api/admin/crm/tasks/delete-team/route.ts", "app/api/admin/email-signups/rollback-aimsatx-migration/route.ts",
                     "lib/client-delete.ts", "lib/team-tasks-delete.ts", "scripts/remove-dc-program-sops.ts"):
            self.assertTrue(os.path.exists(os.path.join(ROOT, path)), path)
            self.assertEqual(lanes.lane_of(path, RULES)[0], 1, path)


class Packages(unittest.TestCase):
    BEFORE = {"name": "x", "packageManager": "pnpm@10.4.1", "scripts": {"build": "next build"},
              "dependencies": {"ai": "^7.0.1", "clsx": "2.1.1"}, "devDependencies": {"tsx": "^4.0.0"},
              "pnpm": {"overrides": {"qs": ">=6.16.0 <7"}, "onlyBuiltDependencies": ["sharp"]}}

    def after(self, **change):
        return dict(json.loads(json.dumps(self.BEFORE)), **change)

    def test_version_bumps_and_security_pins_do_not_wait(self):
        for change in [{}, {"dependencies": {"ai": "^7.0.2", "clsx": "2.1.1"}}, {"dependencies": {"clsx": "2.1.1"}},
                       {"devDependencies": {"tsx": "4"}},
                       {"pnpm": {"overrides": {"qs": ">=6.16.1 <7", "parse5": ">=8.1.1 <9"}, "onlyBuiltDependencies": ["sharp"]}}]:
            self.assertIsNone(lanes.package_change(self.BEFORE, self.after(**change)), change)

    def test_everything_else_waits(self):
        for change in [{"scripts": {"build": "node x.mjs && next build"}}, {"scripts": {"build": "next build", "postinstall": "x"}},
                       {"dependencies": {"ai": "^7.0.1", "clsx": "2.1.1", "new-one": "1.0.0"}},
                       {"devDependencies": {"tsx": "^4.0.0", "new-one": "1.0.0"}}, {"optionalDependencies": {"new-one": "1.0.0"}},
                       {"dependencies": {"ai": "npm:other@1.0.0", "clsx": "2.1.1"}}, {"dependencies": {"ai": "github:x/y", "clsx": "2.1.1"}},
                       {"dependencies": {"ai": "https://example.com/x.tgz", "clsx": "2.1.1"}}, {"packageManager": "pnpm@11.0.0"},
                       {"pnpm": {"overrides": {"qs": "npm:other@1"}, "onlyBuiltDependencies": ["sharp"]}},
                       {"pnpm": {"overrides": {"qs": ">=6.16.0 <7"}, "onlyBuiltDependencies": ["sharp", "other"]}}]:
            self.assertIsNotNone(lanes.package_change(self.BEFORE, self.after(**change)), change)

    @unittest.skipUnless(WEBSITE, "only the website has a package.json")
    def test_a_waiting_package_change_waits_for_the_founder(self):
        def verdict(waits, reviews=(), tripwire=True):
            files = [{"filename": "package.json", "status": "modified", "patch": "+x", "waits": waits}]
            return lanes.judge(files, RULES, list(reviews), [], HEAD, FOUNDERS, "434-review[bot]", tripwire)
        self.assertTrue(verdict(None)[0])
        self.assertFalse(verdict("a new package: new-one")[0])
        self.assertIn("new-one", verdict("a new package: new-one")[1])
        self.assertTrue(verdict("a new package: new-one", [review("434mediamgr")])[0])


class WhichPullRequest(unittest.TestCase):
    """main() with GitHub's answers scripted: the status is written only for a pull request to the default branch."""

    def run_main(self, pulls, env, contents=None):
        posted = []

        def pull(number):
            p = pulls[number]
            return {"number": number, "state": p.get("state", "open"), "head": {"sha": HEAD},
                    "base": {"ref": p["base"], "repo": {"default_branch": "main"}}}

        def api(method, path, body=None):
            if method == "POST":
                posted.append((path, body["state"]))
                return {}
            if "/commits/%s/pulls" % HEAD in path:
                return [pull(n) for n in pulls]
            if "CODEOWNERS" in path:
                return {"content": base64.b64encode(b"/CLAUDE.md @434media/founder\n").decode()}
            if "/contents/package.json" in path:
                if contents is None:
                    raise lanes.urllib.error.URLError("no answer")
                return {"content": base64.b64encode(json.dumps(contents["main" if "ref=main" in path else "head"]).encode()).decode()}
            return pull(int(path.rsplit("/", 1)[1]))

        def paged(path):
            if path.endswith("/files"):
                number = int(path.split("/")[-2])
                return [{"filename": f, "status": "modified", "patch": "+x"} for f in pulls[number]["files"]]
            return []

        full = dict({"GITHUB_TOKEN": "x", "GITHUB_REPOSITORY": "434media/x", "TRIPWIRE": "1"}, **env)
        with mock.patch.object(lanes, "api", api), mock.patch.object(lanes, "paged", paged), \
                mock.patch.dict(os.environ, full, clear=True), mock.patch("builtins.print"):
            self.assertEqual(lanes.main(), 0)
        return posted

    def test_a_pull_request_to_another_branch_never_writes_the_status(self):
        self.assertEqual(self.run_main({7: {"base": "feature", "files": ["x.md"]}}, {"PR_NUMBER": "7"}), [])

    def test_the_one_to_main_is_judged_when_two_share_a_commit(self):
        pulls = {7: {"base": "feature", "files": ["x.md"]}, 8: {"base": "main", "files": ["CLAUDE.md"]}}
        for env in ({"PR_NUMBER": "7", "HEAD_SHA": HEAD}, {"HEAD_SHA": HEAD}, {"PR_NUMBER": "8", "HEAD_SHA": HEAD}):
            self.assertEqual([s for _, s in self.run_main(pulls, env)], ["failure"], env)

    def test_a_closed_one_is_not_judged(self):
        self.assertEqual(self.run_main({8: {"base": "main", "files": ["x.md"], "state": "closed"}}, {"HEAD_SHA": HEAD}), [])

    def test_package_json_is_read_on_both_sides_and_an_unreadable_one_waits(self):
        pulls = {8: {"base": "main", "files": ["package.json"]}}
        before, bump = Packages.BEFORE, dict(Packages.BEFORE, devDependencies={"tsx": "^4.0.1"})
        added = dict(Packages.BEFORE, devDependencies={"tsx": "^4.0.0", "new-one": "1.0.0"})
        for after, state in ((bump, "success"), (added, "failure")):
            self.assertEqual([s for _, s in self.run_main(pulls, {"PR_NUMBER": "8"}, {"main": before, "head": after})], [state])
        self.assertEqual([s for _, s in self.run_main(pulls, {"PR_NUMBER": "8"})], ["failure"])


if __name__ == "__main__":
    unittest.main()
