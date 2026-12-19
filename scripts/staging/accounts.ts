/**
 * The staging walkthrough's five test accounts on c434-staging (TSK-86; lib/staging/walkthrough-accounts.ts): a super
 * admin, a full admin, a crm_only and an intern, each with one active roster record, and one verified account with no
 * roster record, which the admin must refuse.
 *
 * The founder runs it in Cloud Shell, signed in as the staging project's owner. No key file is used or made.
 *
 *   npx -y tsx@4.23.16 scripts/staging/accounts.ts --project c434-staging              # asks for the values, shows the plan, asks to write
 *   npx -y tsx@4.23.16 scripts/staging/accounts.ts --project c434-staging --dry-run    # shows the plan only
 *
 * after `npx -y pnpm@10.4.1 install --frozen-lockfile` in a clone of this repository, with Application Default
 * Credentials whose quota project is c434-staging.
 *
 * The ten values (an address and a password per account) are typed at a hidden prompt, so they never show on screen,
 * in shell history or in a file. A value already in the environment under the account's variable name (the names in
 * walkthrough-accounts.ts, the same as the GitHub secrets) is used instead of asking. The script never prints an address
 * or a password: its output names roles and roster record ids only.
 *
 * None of the five addresses may be a staging owner. On a preview an address in STAGING_ADMIN_OWNER_EMAILS (Vercel,
 * Preview) signs in as a super admin with or without a roster record (authorizeAdminSignIn in lib/auth.ts), so an
 * owner's address would let the unrostered account in, or turn a narrow role into a super admin, and the walkthrough
 * would test nothing. This script cannot read Vercel; it says so at the prompt, and when STAGING_ADMIN_OWNER_EMAILS is
 * set in the shell it refuses any address on it.
 *
 * Each password is asked for twice and must match, so what is stored is what goes into the GitHub secret. Arrow, Home
 * and other cursor keys are ignored at the hidden prompt rather than typed into the value.
 *
 * Running it again resets each password to what is typed and rewrites each roster record, so rotating the passwords is
 * the same command. It refuses any project but c434-staging before it connects, and stops without writing if an
 * address is already on a roster record other than its own (sign-in refuses an address with two records), or if the
 * unrostered account's address is on any roster record.
 *
 * With FIREBASE_AUTH_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST both set, it writes to the emulators instead. With only
 * one set it refuses to run: the other would be the real c434-staging.
 */
import { createInterface } from "node:readline/promises"
import { initializeApp } from "firebase-admin/app"
import { getAuth, type Auth } from "firebase-admin/auth"
import { getFirestore, type Firestore } from "firebase-admin/firestore"
import { assertStagingProject } from "../../lib/staging/seed"
import {
  WALKTHROUGH_ACCOUNTS,
  credentialProblem,
  emulatorTarget,
  stripEscapes,
  walkthroughRosterRecord,
  type WalkthroughAccount,
} from "../../lib/staging/walkthrough-accounts"

const ROSTER = "crm_team_members"

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** Reads one line from the terminal without echoing it. Pasting works; Backspace edits; Ctrl-C cancels. */
function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    if (!stdin.isTTY) {
      reject(new Error("Run this in a terminal: the values are typed at a hidden prompt."))
      return
    }
    process.stdout.write(prompt)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    let value = ""
    const finish = (err?: Error) => {
      stdin.off("data", onData)
      stdin.setRawMode(false)
      stdin.pause()
      process.stdout.write("\n")
      if (err) reject(err)
      else resolve(value)
    }
    const onData = (chunk: string) => {
      // Escape sequences are keys, not characters: bracketed-paste markers (ESC [200~ and ESC [201~), arrows, Home, End
      // and the like (ESC [ … letter, or ESC O letter). Removed whole, so no "[D" is left in the value.
      for (const ch of stripEscapes(chunk)) {
        if (ch === "\r" || ch === "\n") return finish()
        if (ch === "\u0003") return finish(new Error("Cancelled. Nothing was written."))
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1)
        else if (ch >= " ") value += ch
      }
    }
    stdin.on("data", onData)
  })
}

interface Credentials {
  account: WalkthroughAccount
  email: string
  password: string
}

/** The staging owners named in this shell, if any (Vercel's Preview setting; the script cannot read Vercel). */
function ownersInShell(): string[] {
  return (process.env.STAGING_ADMIN_OWNER_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
}

async function collect(): Promise<Credentials[]> {
  const out: Credentials[] = []
  for (const account of WALKTHROUGH_ACCOUNTS) {
    const label = account.role ? `${account.name} (${account.role})` : `${account.name} (no roster record)`
    const value = async (kind: "email" | "password", env: string): Promise<string> => {
      const fromEnv = process.env[env]
      if (fromEnv !== undefined && fromEnv !== "") {
        const problem = credentialProblem(kind, fromEnv)
        if (problem) throw new Error(`${env} ${problem}. Nothing was written.`)
        return kind === "email" ? fromEnv.trim().toLowerCase() : fromEnv
      }
      const v = await readHidden(`${label}, ${kind === "email" ? "address" : "password"} [${env}]: `)
      const problem = credentialProblem(kind, v)
      if (problem) throw new Error(`${env} ${problem}. Nothing was written.`)
      if (kind === "password" && (await readHidden(`${label}, the same password again: `)) !== v) {
        throw new Error(`${env}: the two entries differ. Nothing was written.`)
      }
      return kind === "email" ? v.trim().toLowerCase() : v
    }
    const email = await value("email", account.emailEnv)
    const password = await value("password", account.passwordEnv)
    out.push({ account, email, password })
  }
  if (new Set(out.map((c) => c.email)).size !== out.length) throw new Error("Each account needs its own address. Nothing was written.")
  if (new Set(out.map((c) => c.password)).size !== out.length) throw new Error("Each account needs its own password. Nothing was written.")
  const owners = ownersInShell()
  const owned = out.filter((c) => owners.includes(c.email)).map((c) => c.account.key)
  if (owned.length) {
    throw new Error(`A staging owner's address was given for: ${owned.join(", ")}. Owners sign in as super admins whatever the roster says. Nothing was written.`)
  }
  return out
}

interface Step {
  creds: Credentials
  login: { uid: string } | null
  rosterExists: boolean
}

/** Reads what exists and decides what to write; refuses on any roster conflict. Writes nothing. */
async function plan(auth: Auth, db: Firestore, all: Credentials[]): Promise<Step[]> {
  const steps: Step[] = []
  const conflicts: string[] = []
  for (const creds of all) {
    const { account, email } = creds
    const user = await auth.getUserByEmail(email).catch((error: { code?: string }) => {
      if (error?.code === "auth/user-not-found") return null
      throw error
    })
    const snap = await db.collection(ROSTER).where("email", "==", email).get()
    const others = snap.docs.filter((d) => d.id !== account.rosterId).map((d) => d.id)
    if (others.length > 0) {
      conflicts.push(
        account.rosterId
          ? `${account.key}: its address is also on roster record(s) ${others.join(", ")}; sign-in refuses an address with two records`
          : `${account.key}: its address is on roster record(s) ${others.join(", ")}; this account must have none`,
      )
    }
    const rosterExists = account.rosterId ? (await db.collection(ROSTER).doc(account.rosterId).get()).exists : false
    steps.push({ creds, login: user ? { uid: user.uid } : null, rosterExists })
  }
  if (conflicts.length > 0) throw new Error(`Stopped, nothing was written:\n  ${conflicts.join("\n  ")}`)
  return steps
}

function describe(step: Step): string {
  const { account } = step.creds
  const login = step.login ? "login exists: reset its password, mark the address verified, enable it" : "create the login, address verified"
  const roster = account.rosterId
    ? `${step.rosterExists ? "rewrite" : "create"} roster record ${account.rosterId} (${account.role}, "${account.name}")`
    : "no roster record"
  return `${account.key.padEnd(10)} ${login}; ${roster}`
}

async function apply(auth: Auth, db: Firestore, step: Step, iso: string): Promise<void> {
  const { account, email, password } = step.creds
  if (step.login) {
    await auth.updateUser(step.login.uid, { password, emailVerified: true, disabled: false, displayName: account.name })
  } else {
    await auth.createUser({ email, password, emailVerified: true, displayName: account.name })
  }
  if (account.rosterId) {
    const record = walkthroughRosterRecord(account, email, iso)
    if (step.rosterExists) delete record.created_at
    await db.collection(ROSTER).doc(account.rosterId).set(record, { merge: true })
  }
}

async function main(): Promise<void> {
  const project = arg("project")
  assertStagingProject(project)
  const dryRun = process.argv.includes("--dry-run")
  const target = emulatorTarget(process.env, project!)
  console.log(`Staging walkthrough accounts for ${target}. Type or paste each value; nothing you type is shown.`)
  console.log("None of the five addresses may be a staging owner (STAGING_ADMIN_OWNER_EMAILS in Vercel's Preview settings):")
  console.log("an owner signs in as a super admin whatever the roster says. Use five new addresses.\n")

  const all = await collect()
  const app = initializeApp({ projectId: project })
  const auth = getAuth(app)
  const db = getFirestore(app)
  const steps = await plan(auth, db, all)

  console.log("\nPlan:")
  for (const step of steps) console.log(`  ${describe(step)}`)
  if (dryRun) {
    console.log("\nDry run. Nothing was written.")
    return
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question(`\nWrite this to ${project}? Type yes: `)).trim().toLowerCase()
  rl.close()
  if (answer !== "yes") {
    console.log("Nothing was written.")
    return
  }

  const iso = new Date().toISOString()
  for (const step of steps) {
    await apply(auth, db, step, iso)
    console.log(`  done: ${step.creds.account.key}`)
  }
  console.log("\nDone. Put each address and password in the staging-walkthrough environment's secret of the same name.")
}

main().then(
  () => process.exit(0),
  (error) => {
    // Firebase errors can quote the address they were given; print the code and a generic line instead.
    const code = (error as { code?: string })?.code
    console.error(code ? `Failed: ${code}` : `Failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  },
)
