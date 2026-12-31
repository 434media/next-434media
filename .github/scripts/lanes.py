"""The lanes check: is this pull request cleared for its lane? (Four-lane setup, step 4.)

Master 7.6 and Contributor Standard section 10. The lane map is the BASE branch's
`.github/CODEOWNERS`, so a pull request cannot change the map that judges it:
- a file whose last matching line has an owner is lane 1 or 2: a founder must have
  approved the pull request's head commit;
- an ownerless line inside the `# ── Lane 3` block is lane 3: a founder's `/seen`
  comment, written after the last change it is about (a merge of the base branch is not a
  change), and an approval of the head commit from the review App (or, until the review
  workflow exists, from a founder);
- anything else is lane 4: it passes.
A pull request takes the strictest lane of any file it changes, old names of renamed
files included. In every lane, a founder's "Request changes" holds it until they review
again.

The tripwire (TRIPWIRE=1): an added line in a lane-3 or lane-4 code file that calls a
sending, posting, payment or admin-permission path, reads a server setting, calls an
outside address or runs a command counts as lane 2. So does an added line, in a code file
or a shell or SQL script, that deletes a record, a stored file or an account for good, or
empties a store. So does a lockfile line that takes a package from somewhere other than the
registry, and any change to package.json beyond a version (a new package, a command, a
setting). A file whose patch GitHub omits counts as tripped, so the founder looks.

A permanent delete is read from the call that makes it, never from a route's name: an
exported DELETE handler that archives is not one, and one that deletes calls something
listed below. A browser's call to this site's own route is not one either: the route's code
is what deletes, and it is judged itself. Nor are local scratch files (section 5). When a
line could be either, it counts.

Only a pull request to the default branch is judged. The verdict is stored on the commit,
and two pull requests can share one: judging the other would overwrite this one's answer.

The verdict is written as the commit status `lanes` on the head commit, with the
workflow's GITHUB_TOKEN; that status is the required check. The pull request's code is
never checked out or run: the changed files and their patches come from the API.

Standard library only. Env: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER (or HEAD_SHA),
FOUNDER_LOGINS (comma-separated), REVIEW_LOGIN, TRIPWIRE, DRY_RUN.
"""

import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"
STATUS_CONTEXT = "lanes"

TRIPWIRE_PATTERNS = [
    re.compile(r"""(?:from|require\(|import\()\s*['"][^'"]*(?:resend|mailchimp|stripe|shopify|owned-meta|instagram-publishing|email-templates)[^'"]*['"]""", re.I),
    re.compile(r"api\.resend\.com|mandrillapp|api\.mailchimp\.com|\.api\.mailchimp\.com", re.I),
    re.compile(r"graph\.facebook\.com|media_publish|/feed\b.*\bPOST\b", re.I),
    re.compile(r"chat\.postMessage|hooks\.slack\.com|chat_postMessage", re.I),
    re.compile(r"api\.stripe\.com|checkout\.sessions|cartCreate|checkoutCreate"),
    re.compile(r"\brequireAdmin\b|\bfounderGuard\b|\brequireFounder\b"),
]
# Not asked of a test file: tests set made-up values and hold no secrets.
RUNTIME_PATTERNS = [
    re.compile(r"""\bprocess\s*(?:\?\.|\.|\[\s*['"`])\s*env\b(?!\.(?:NODE_ENV|NEXT_PUBLIC_\w+)\b)"""),
    re.compile(r"\{[^}]*\benv\b[^}]*\}\s*=\s*process\b"),
    re.compile(r"""\bfetch\s*\(\s*['"`]https?://""", re.I),
    re.compile(r"\bchild_process\b|\beval\s*\(|\bnew\s+Function\s*\("),
]
# A permanent delete. Not asked of a test file or of a comment.
DELETE_PATTERNS = [
    # Firestore, Cloud Storage, a signed-in user. A Map, a Set, search params, headers and cookies always name what
    # they drop, which these never match; FieldValue.delete() clears one field of a record that stays.
    re.compile(r"(?<!FieldValue)\.delete\(\s*(?:\)|\{(?!\s*name\b))"),
    re.compile(r"\.(?:doc|file)\(.*\)\.delete\(|\.delete\((?:[^()'\"`]*\b(?:ref|\w+Ref)\b|.*\.doc\()"),
    re.compile(r"\b(?:t|tx|txn|trx|\w*(?:[tT]ransaction|[bB]atch|[wW]riter))\.delete\("),
    # A function or an SDK method named for it: deleteLead(id), auth.deleteUser(uid), bucket.deleteFiles(), delete_blob().
    # Not its definition (the body is judged), a type's signature, an edit of the page's text, or a message about one.
    re.compile(r"(?<!function )\b(?:delete|purge|wipe|erase)(?!Contents\(|FromDocument\(|Field\(|\w*(?:Message|Error|Label|Text|Reason)\()"
               r"[A-Z]\w*\((?!\s*\w+\??:)"),
    re.compile(r"(?<!def )\b(?:delete|purge|wipe|erase)_\w+\("),
    re.compile(r"(?<!function )(?<!def )\b(?:recursive|bulk|batch|hard)_?[dD]elete\w*\("),
    # Vercel Blob, and the SDKs that shorten it.
    re.compile(r"\bdel\(|\bdel\b[^}]*\}.*@vercel/blob"),
    # An outside service. `method: "DELETE"` is read with the call around it, in deletes_for_good.
    re.compile(r"\b(?:axios|got|ky|https?|request|api)\.delete\(|\b\w*[cC]lient(?:\.(?!headers|cookies|cache)\w+)*\.delete\("),
    re.compile(r"""\(\s*['"]DELETE['"]\s*,|(?:-X|--request|--method)[\s'",=]*DELETE\b|/actions/delete"""),
    # SQL, and the command lines of the services in use.
    re.compile(r"(?i:\bdrop\s+(?:table|database|schema)\b|\btruncate\s+table\b|\bdelete\s+from\s+\S+?\s*(?:where\b|;))|\bDELETE\s+FROM\b"),
    re.compile(r"\b(?:gcloud|gsutil|bq|vercel|rclone|gh)\b[^|;&]*\b(?:delete|rm|remove|del|destroy|purge|deletefile)\b|\bfirestore:delete\b"),
]
# Python has no Map or Set of that shape: a `.delete(` there is a call to a service.
PYTHON_DELETE = re.compile(r"(?<!\bnp)\.delete\(")
METHOD_DELETE = re.compile(r"""\bmethod['"]?\s*(?::|=(?!=))[^,}|]*['"`]DELETE\b""")
SLASH_COMMENT = re.compile(r"^\s*(?://|(?:\{?/\*|\*(?=\s|$))(?:(?!\*/).)*(?:\*/\}?\s*)?$)")
HASH_COMMENT = re.compile(r"^\s*(?:#|--)")
LOCKFILE_PATTERNS = [
    re.compile(r"\b(?:tarball|repo|directory|commit):"),
    re.compile(r"""^\+\s+(?!\s|deprecated:)[^:]+:\s.*(?:https?|git|ssh|file|link)(?:\+\w+)?:"""),
    re.compile(r"""^\+\s+[^:]+: ['"]?(?:@[\w.-]+/)?[a-zA-Z][\w.-]*@\d"""),
]
CODE_FILE = re.compile(r"\.(?:ts|tsx|js|jsx|mjs|cjs|py)$")
SCRIPT_FILE = re.compile(r"\.(?:sh|bash|zsh|command|sql)$")
TEST_FILE = re.compile(r"\.test\.tsx?$")
DELETE_TEST_FILE = re.compile(r"\.(?:test|spec)\.[jt]sx?$|(?:^|/)test_[^/]*\.py$")
LOCKFILE = "pnpm-lock.yaml"
PACKAGE_FILE = "package.json"
DEPENDENCIES = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")
VERSION = re.compile(r"^[\dxX*^~<>=|.\s-]+(?:[\w.+-]*)$")
LANE_HEADING = re.compile(r"^#\s*─+\s*Lane\s+(\d)")


# ── The lane map ───────────────────────────────────────────────────────────────────

def pattern_regex(pattern):
    """CODEOWNERS (gitignore-style) pattern to a regex over a repository-relative path."""
    anchored = pattern.startswith("/") or "/" in pattern.rstrip("/")
    body = pattern.strip("/") if pattern.endswith("/") else pattern.lstrip("/")
    out, i = [], 0
    while i < len(body):
        if body.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif body.startswith("**", i):
            out.append(".*")
            i += 2
        elif body[i] == "*":
            out.append("[^/]*")
            i += 1
        elif body[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(body[i]))
            i += 1
    prefix = "^" if anchored else "^(?:.*/)?"
    return re.compile(prefix + "".join(out) + "(?:/.*)?$")


def parse_codeowners(text):
    """Returns rules in file order: (regex, has_owner, in_lane3, line)."""
    rules, lane = [], None
    for raw in text.splitlines():
        line = raw.strip()
        heading = LANE_HEADING.match(line)
        if heading:
            lane = int(heading.group(1))
            continue
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        rules.append((pattern_regex(parts[0]), len(parts) > 1, lane == 3, parts[0]))
    return rules


def lane_of(path, rules):
    """1 (owned: lanes 1 and 2 alike, the founder approves), 3 or 4."""
    match = None
    for rule in rules:
        if rule[0].match(path):
            match = rule
    if match is None:
        return 4, None
    if match[1]:
        return 1, match[3]
    return (3 if match[2] else 4), match[3]


def tripped(patch, patterns=TRIPWIRE_PATTERNS):
    if patch is None:
        return True
    for line in patch.splitlines():
        if line.startswith("+") and not line.startswith("+++"):
            if any(p.search(line) for p in patterns):
                return True
    return False


def own_route(before):
    """Is what follows `before` inside the options of a fetch to this site's own route? Reads back to the open bracket."""
    depth = 0
    for i in range(len(before) - 1, -1, -1):
        if before[i] in ")]}":
            depth += 1
        elif before[i] in "([{":
            if depth:
                depth -= 1
            elif before[i] == "(":
                return bool(re.search(r"\bfetch\s*$", before[:i]) and re.match(r"""\s*['"`]/(?!/)""", before[i + 1:]))
    return False


def deletes_for_good(patch, name):
    """Does an added line delete a record, a stored file or an account for good, or empty a store?"""
    comment = HASH_COMMENT if name.endswith(".py") or SCRIPT_FILE.search(name) else SLASH_COMMENT
    patterns = DELETE_PATTERNS + ([PYTHON_DELETE] if name.endswith(".py") else [])
    before = ""
    for raw in patch.splitlines():
        if raw.startswith("@@"):
            before = ""
        if raw[:1] not in ("+", " ") or comment.search(raw[1:]):
            continue
        line = raw[1:]
        if raw[0] == "+":
            if any(p.search(line) for p in patterns):
                return True
            http = METHOD_DELETE.search(line)
            if http and not own_route(before + line[:http.start()]):
                return True
        before += line + "\n"
    return False


def file_trips(f, name):
    """Does this file's change need the founder, whatever lane its path is in? Returns what to tell him, or None."""
    patch = f.get("patch")
    if f.get("status") == "removed":
        return None
    if f.get("waits"):
        return "%s, %s" % (name, f["waits"])
    if name == LOCKFILE:
        return name if tripped(patch, LOCKFILE_PATTERNS) else None
    if CODE_FILE.search(name) and tripped(patch, TRIPWIRE_PATTERNS + ([] if TEST_FILE.search(name) else RUNTIME_PATTERNS)):
        return name
    if SCRIPT_FILE.search(name) and patch is None:
        return name
    if (CODE_FILE.search(name) or SCRIPT_FILE.search(name)) and not DELETE_TEST_FILE.search(name) and deletes_for_good(patch, name):
        return name + ", a permanent delete"
    return None


def package_change(before, after):
    """What a package.json change does beyond moving versions, or None. A removed package and a
    security pin (an override that is a plain version range) are version changes."""
    def rest(p):
        out = {k: v for k, v in p.items() if k not in DEPENDENCIES and k != "pnpm"}
        out["pnpm"] = {k: v for k, v in p.get("pnpm", {}).items() if k != "overrides"}
        return out

    old, new = rest(before), rest(after)
    for key in sorted(set(old) | set(new)):
        if old.get(key) != new.get(key):
            return "a change to its %s" % key
    for group in DEPENDENCIES:
        was = before.get(group, {})
        for name, version in after.get(group, {}).items():
            if name not in was:
                return "a new package: %s" % name
            if version != was[name] and not VERSION.match(version):
                return "%s comes from somewhere else" % name
    was = before.get("pnpm", {}).get("overrides", {})
    for name, version in after.get("pnpm", {}).get("overrides", {}).items():
        if version != was.get(name) and not VERSION.match(version):
            return "%s comes from somewhere else" % name
    return None


def last_change(commits):
    """When the newest commit that is not a merge was made: what a `/seen` must come after."""
    return max((c["commit"]["committer"]["date"] for c in commits if len(c.get("parents", [])) < 2), default="")


# ── The verdict ────────────────────────────────────────────────────────────────────

def judge(files, rules, reviews, comments, head_sha, founders, review_login, tripwire, changed_at=""):
    """Returns (passed, description)."""
    strictest, owned_by, trip = 4, [], []
    for f in files:
        for name in [f["filename"]] + ([f["previous_filename"]] if f.get("previous_filename") else []):
            lane, _ = lane_of(name, rules)
            if lane == 1:
                owned_by.append(name)
            elif tripwire:
                found = file_trips(f, name)
                if found:
                    trip.append(found)
                    lane = 1
            strictest = min(strictest, lane)

    latest = {}
    for r in reviews:
        login = (r.get("user") or {}).get("login", "")
        if r.get("state") in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            latest[login] = r
    def approved_head(logins):
        return any(r.get("state") == "APPROVED" and r.get("commit_id") == head_sha
                   for login, r in latest.items() if login in logins)
    founder_ok = approved_head(founders)

    if any(r.get("state") == "CHANGES_REQUESTED" for login, r in latest.items() if login in founders):
        return False, "The founder asked for changes: waiting for their next review"
    if strictest == 1:
        why = "tripwire: " + trip[0] if trip and not owned_by else owned_by[0] if owned_by else trip[0]
        if founder_ok:
            return True, "Lane 1-2: founder approved the head commit"
        return False, "Lane 1-2 (%s): waiting for the founder's approval of the head commit" % why
    if strictest == 3:
        seen = any((c.get("user") or {}).get("login") in founders
                   and c.get("body", "").strip().lower().startswith("/seen")
                   and c.get("created_at", "") >= changed_at for c in comments)
        reviewed = approved_head({review_login}) or founder_ok
        if seen and reviewed:
            return True, "Lane 3: seen by the founder and approved"
        missing = [x for x, ok in (("founder's /seen of the latest change", seen), ("review approval of the head commit", reviewed)) if not ok]
        return False, "Lane 3: waiting for " + " and ".join(missing)
    return True, "Lane 4: merges on its checks"


# ── GitHub ─────────────────────────────────────────────────────────────────────────

def api(method, path, body=None):
    req = urllib.request.Request(
        API + path, method=method, data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": "Bearer " + os.environ["GITHUB_TOKEN"],
                 "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
                 "User-Agent": "434-lanes"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def paged(path):
    items, page = [], 1
    while True:
        sep = "&" if "?" in path else "?"
        batch = api("GET", "%s%sper_page=100&page=%d" % (path, sep, page))
        items.extend(batch)
        if len(batch) < 100:
            return items
        page += 1


def is_judged(pr):
    return pr["state"] == "open" and pr["base"]["ref"] == pr["base"]["repo"]["default_branch"]


def find_pull(repo, number, head_sha):
    """The open pull request to the default branch: the one named, or else the one on this commit."""
    if number:
        pr = api("GET", "/repos/%s/pulls/%s" % (repo, number))
        if is_judged(pr):
            return pr
    if head_sha:
        for pr in api("GET", "/repos/%s/commits/%s/pulls" % (repo, head_sha)):
            if is_judged(pr) and pr["head"]["sha"] == head_sha:
                return pr
    return None


def package_waits(repo, base_ref, head_sha):
    """package_change between the base branch and this commit; a file that cannot be read waits."""
    try:
        before, after = (json.loads(base64.b64decode(api("GET", "/repos/%s/contents/%s?ref=%s" % (
            repo, PACKAGE_FILE, urllib.parse.quote(ref)))["content"]).decode("utf-8")) for ref in (base_ref, head_sha))
        return package_change(before, after)
    except (urllib.error.URLError, KeyError, ValueError, AttributeError, TypeError):
        return "it could not be compared"


def main():
    repo = os.environ["GITHUB_REPOSITORY"]
    pr = find_pull(repo, os.environ.get("PR_NUMBER", "").strip(), os.environ.get("HEAD_SHA", "").strip())
    if pr is None:
        print("No open pull request to the default branch; nothing to judge.")
        return 0
    number, head_sha, base_ref = str(pr["number"]), pr["head"]["sha"], pr["base"]["ref"]
    owners = api("GET", "/repos/%s/contents/.github/CODEOWNERS?ref=%s" % (repo, urllib.parse.quote(base_ref)))
    rules = parse_codeowners(base64.b64decode(owners["content"]).decode("utf-8"))
    files = paged("/repos/%s/pulls/%s/files" % (repo, number))
    for f in files:
        if f["filename"] == PACKAGE_FILE and f.get("status") != "removed":
            f["waits"] = package_waits(repo, base_ref, head_sha)
    reviews = paged("/repos/%s/pulls/%s/reviews" % (repo, number))
    comments = paged("/repos/%s/issues/%s/comments" % (repo, number))
    commits = paged("/repos/%s/pulls/%s/commits" % (repo, number))
    founders = {s.strip() for s in os.environ.get("FOUNDER_LOGINS", "434mediamgr").split(",") if s.strip()}
    passed, description = judge(files, rules, reviews, comments, head_sha, founders,
                                os.environ.get("REVIEW_LOGIN", "434-review[bot]"),
                                os.environ.get("TRIPWIRE") == "1", last_change(commits))
    print("#%s %s: %s" % (number, "pass" if passed else "wait", description))
    if os.environ.get("DRY_RUN") != "1":
        api("POST", "/repos/%s/statuses/%s" % (repo, head_sha), {
            "state": "success" if passed else "failure",
            "context": STATUS_CONTEXT,
            "description": description[:140],
            "target_url": "%s/%s/actions/runs/%s" % (os.environ.get("GITHUB_SERVER_URL", "https://github.com"),
                                                     repo, os.environ.get("GITHUB_RUN_ID", "")),
        })
    return 0


if __name__ == "__main__":
    sys.exit(main())
