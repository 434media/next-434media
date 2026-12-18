"use client"

// To do, the one work area (founder, 2026-12-08: "Approve"; Display Standard §3.14, Provisional), in two views:
//  - Mine (the default): what is waiting on the signed-in person, the drafts, arrivals, Polí and security rows, and every
//    open task assigned to them, whoever opened it (components/admin/people/WaitingOnYou.tsx);
//  - All tasks (?view=all): every task as one list, the board that was /admin/tasks (TasksBoard), loaded only once
//    the view is opened, or when a task is opened from Mine (?openTask=), for its drawer.
// Both are views over records that exist; To do stores nothing of its own.

import { Suspense, useEffect, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { ListChecks, ListTodo } from "lucide-react"
import { PeopleWorkspace } from "@/components/admin/people/PeopleWorkspace"

const TasksBoard = dynamic(() => import("./TasksBoard").then((m) => m.TasksBoard), { ssr: false })

export type TodoView = "mine" | "all"

/** The two-view control beside To do's title. */
export function TodoViewSwitch({ view, onChange }: { view: TodoView; onChange: (v: TodoView) => void }) {
  const options = [
    { id: "mine" as const, label: "Mine", icon: ListTodo },
    { id: "all" as const, label: "All tasks", icon: ListChecks },
  ]
  return (
    <div role="tablist" aria-label="To do view" className="flex gap-1 rounded-lg bg-white border border-neutral-200 p-1">
      {options.map((o) => (
        <button
          key={o.id}
          role="tab"
          aria-selected={view === o.id}
          onClick={() => onChange(o.id)}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap ${
            view === o.id ? "bg-neutral-900 text-white" : "text-neutral-600 hover:bg-neutral-100"
          }`}
        >
          <o.icon className="w-3.5 h-3.5" />
          {o.label}
        </button>
      ))}
    </div>
  )
}

function TodoViewsInner() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()
  const view: TodoView = searchParams?.get("view") === "all" ? "all" : "mine"
  const openTask = searchParams?.get("openTask") ?? null
  const wantsBoard = view === "all" || !!openTask || searchParams?.get("new") === "task"
  // Once loaded, the board stays mounted, so switching back and forth does not read every task again.
  const [boardLoaded, setBoardLoaded] = useState(wantsBoard)
  useEffect(() => {
    if (wantsBoard) setBoardLoaded(true)
  }, [wantsBoard])

  // A task opened from Mine and then closed (saved, completed, deleted or dismissed), or a Scout drawer closed or
  // decided (?scout=, components/admin/people/ScoutProposal.tsx): Mine reads its tasks again.
  const openScout = searchParams?.get("scout") ?? null
  const [mineVersion, setMineVersion] = useState(0)
  const hadOpenTask = useRef(!!openTask || !!openScout)
  useEffect(() => {
    const opened = !!openTask || !!openScout
    if (hadOpenTask.current && !opened) setMineVersion((n) => n + 1)
    hadOpenTask.current = opened
  }, [openTask, openScout])

  const setView = (v: TodoView) => {
    const params = new URLSearchParams(searchParams?.toString() ?? "")
    if (v === "all") params.set("view", "all")
    else params.delete("view")
    const qs = params.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }
  const switcher = <TodoViewSwitch view={view} onChange={setView} />

  return (
    <>
      <div hidden={view !== "mine"}>
        <PeopleWorkspace view="todo" switcher={switcher} mineVersion={mineVersion} />
      </div>
      {boardLoaded && (
        <TasksBoard
          showList={view === "all"}
          header={
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <h1 className="text-lg font-semibold text-neutral-900">To do</h1>
              {switcher}
            </div>
          }
        />
      )}
    </>
  )
}

export function TodoViews() {
  return (
    <Suspense fallback={null}>
      <TodoViewsInner />
    </Suspense>
  )
}
