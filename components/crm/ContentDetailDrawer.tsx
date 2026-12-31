"use client"

import { formatOf, futureDated } from "@/lib/content-pipeline/row-approval"
import { FORMAT_LABEL } from "@/lib/content-pipeline/create-table"
import type { MetaConnectionReport } from "@/lib/owned-meta-connection"

import { useState, useEffect, useRef } from "react"
import { 
  X, 
  Loader2, 
  Upload,
  Link2,
  Plus,
  Trash2,
  Check,
  ChevronDown,
  Calendar,
  MessageSquare,
  Send,
  Pencil,
  ExternalLink,
  GripVertical,
  CheckCircle2,
  XCircle,
  Images,
} from "lucide-react"
import {
  CONTENT_PROPERTIES,
  SOCIAL_PLATFORM_OPTIONS,
  CONTENT_POST_STATUS_OPTIONS,
} from "./types"
import type { ContentPost, ContentPostStatus, ContentProperty, SocialPlatform, TaskComment, CurrentUser, Asset, StoredAsset } from "./types"
import { useTeamMembers } from "@/hooks/useTeamMembers"
import { DetailDrawer } from "@/components/admin/DetailDrawer"
import { withStepUp } from "@/components/admin/agents/step-up"
import { GeneratePanel } from "./GeneratePanel"
import { AssetLibraryPicker } from "./AssetLibraryPicker"
import { DesignPreview } from "./DesignPreview"
import type { MetaBatch, MetaBrand, MetaFormat, MetaDestination } from "@/lib/owned-meta-publisher"

interface ContentDetailDrawerProps {
  open: boolean
  post: ContentPost | null
  isSaving: boolean
  currentUser?: CurrentUser | null
  onSave: (data: Partial<ContentPost>) => void
  onDelete?: (postId: string) => void
  onClose: () => void
  onAddComment?: (comment: TaskComment) => void
  onDeleteComment?: (commentId: string) => void
  onEditComment?: (commentId: string, newContent: string) => void
  // Approve/reject — super-admins and the content permission (lib/auth.ts canRunContent) get the action bar (server enforces too).
  canReview?: boolean
  // Called after a decision is recorded so the parent can reload + close.
  onDecided?: () => void
}

const getDefaultFormData = () => ({
  user: "",
  platform: "" as ContentProperty | "",
  status: "to_do" as ContentPostStatus,
  title: "",
  date_to_post: "",
  notes: "",
  social_copy: "",
  links: [] as string[],
  assets: [] as Asset[],
  social_platforms: [] as SocialPlatform[],
  comments: [] as TaskComment[],
})

/**
 * Sanitize a URL to only allow safe protocols (http/https).
 * Prevents XSS via javascript:, data:, or other dangerous URI schemes
 * when user-controlled strings are used in src or href attributes.
 */
function sanitizeUrl(url: string | undefined): string {
  if (!url) return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString()
    }
    return ''
  } catch {
    return ''
  }
}

function formatDate(dateString: string): string {
  const date = new Date(dateString)
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)
  
  if (diffMins < 1) return "Just now"
  if (diffMins < 60) return `${diffMins}m ago`
  if (diffHours < 24) return `${diffHours}h ago`
  if (diffDays < 7) return `${diffDays}d ago`
  return date.toLocaleDateString()
}

export function ContentDetailDrawer({
  open,
  post,
  isSaving,
  currentUser,
  onSave,
  onDelete,
  onClose,
  onAddComment,
  onDeleteComment,
  onEditComment,
  canReview,
  onDecided,
}: ContentDetailDrawerProps) {
  const [formData, setFormData] = useState(getDefaultFormData())
  const [isUploadingFile, setIsUploadingFile] = useState(false)
  // Shared roster (active Firestore members), fetched when the drawer opens.
  const { members: teamMembers, isLoading: isLoadingMembers } = useTeamMembers(open)
  const [showUserDropdown, setShowUserDropdown] = useState(false)
  // The asset open in the full-size Preview (Step 3 part 3), for review only.
  const [preview, setPreview] = useState<number | null>(null)
  const [newLink, setNewLink] = useState("")
  const [newComment, setNewComment] = useState("")
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null)
  const [editCommentContent, setEditCommentContent] = useState("")
  // Approve/reject local state
  const [isDeciding, setIsDeciding] = useState(false)
  const [showRejectNote, setShowRejectNote] = useState(false)
  const [rejectNote, setRejectNote] = useState("")
  const [decisionError, setDecisionError] = useState<string | null>(null)
  const [closingOutcome, setClosingOutcome] = useState(false)
  // Mark-as-posted local state
  const [isPublishing, setIsPublishing] = useState(false)
  const [showPublishForm, setShowPublishForm] = useState(false)
  const [publishUrl, setPublishUrl] = useState("")
  // The day it went out: the scheduled day when that has passed, else today (a late mark keeps its week; 2026-11-17).
  const [postedOn, setPostedOn] = useState("")
  const [editingPostedOn, setEditingPostedOn] = useState(false)
  const [publishError, setPublishError] = useState<string | null>(null)
  // Ingest-asset-from-URL local state (locally-generated media / large video)
  const [ingestUrl, setIngestUrl] = useState("")
  const [isIngesting, setIsIngesting] = useState(false)
  const [ingestError, setIngestError] = useState<string | null>(null)
  // Pick an existing asset from the reusable library.
  const [showLibraryPicker, setShowLibraryPicker] = useState(false)
  // Generation is handled by the shared <GeneratePanel> (rendered in create mode).

  useEffect(() => {
    if (open) {
      if (post) {
        setFormData({
          user: post.user || "",
          platform: post.platform || "",
          status: post.status || "to_do",
          title: post.title || "",
          // <input type="date"> only renders YYYY-MM-DD; posts stored with a
          // full ISO date_to_post would otherwise show the field blank (looking
          // like the date never saved). Truncate to the date part on load.
          date_to_post: post.date_to_post ? post.date_to_post.split("T")[0] : "",
          notes: post.notes || "",
          social_copy: post.social_copy || "",
          links: (post.links || []).filter((link: string) => {
            try {
              const parsed = new URL(link)
              return ['http:', 'https:'].includes(parsed.protocol)
            } catch {
              return false
            }
          }),
          assets: post.assets || [],
          social_platforms: post.social_platforms || [],
          comments: post.comments || [],
        })
      } else {
        setFormData(getDefaultFormData())
      }
      setNewComment("")
      setEditingCommentId(null)
      setEditCommentContent("")
      setShowRejectNote(false)
      setRejectNote("")
      setDecisionError(null)
      setShowPublishForm(false)
      setPublishUrl("")
      setPublishError(null)
      setIngestUrl("")
      setIsIngesting(false)
      setIngestError(null)
    }
  }, [open, post])

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    setIsUploadingFile(true)
    try {
      const formDataUpload = new FormData()
      formDataUpload.append("file", file)
      formDataUpload.append("folder", "content-posts")

      const response = await fetch("/api/upload/crm", {
        method: "POST",
        body: formDataUpload,
      })

      if (response.ok) {
        const { url } = await response.json()
        // Capture media kind from the uploaded file's MIME type so tiles/cards
        // render video vs image correctly.
        const kind: Asset["kind"] = file.type.startsWith("video/") ? "video" : "image"
        const newAsset: Asset = { url, kind, source: "upload" }
        setFormData(prev => ({ ...prev, assets: [...prev.assets, newAsset] }))
      } else {
        const errorData = await response.json()
        console.error("Upload failed:", errorData.error)
      }
    } catch (err) {
      console.error("Upload failed:", err)
    } finally {
      setIsUploadingFile(false)
      e.target.value = ""
    }
  }

  const handleAddLink = () => {
    if (newLink.trim()) {
      let url = newLink.trim()
      if (!url.startsWith("http://") && !url.startsWith("https://")) {
        url = "https://" + url
      }
      // Validate the URL is safe (no javascript: or data: protocols)
      try {
        const parsed = new URL(url)
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return // Reject non-HTTP(S) URLs
        }
      } catch {
        return // Reject malformed URLs
      }
      setFormData(prev => ({ ...prev, links: [...prev.links, url] }))
      setNewLink("")
    }
  }

  const handleRemoveLink = (index: number) => {
    setFormData(prev => ({ ...prev, links: prev.links.filter((_, i) => i !== index) }))
  }

  // Append a picked library asset to the post. Build a minimal Asset (no
  // undefined fields — Firestore rejects them) carrying provenance forward.
  const addLibraryAsset = (picked: StoredAsset) => {
    const asset: Asset = { url: picked.url, kind: picked.kind }
    if (picked.width !== undefined) asset.width = picked.width
    if (picked.height !== undefined) asset.height = picked.height
    if (picked.aspectRatio !== undefined) asset.aspectRatio = picked.aspectRatio
    if (picked.durationSec !== undefined) asset.durationSec = picked.durationSec
    if (picked.platforms !== undefined) asset.platforms = picked.platforms
    if (picked.source !== undefined) asset.source = picked.source
    if (picked.prompt !== undefined) asset.prompt = picked.prompt
    if (picked.model !== undefined) asset.model = picked.model
    setFormData((prev) => ({ ...prev, assets: [...prev.assets, asset] }))
    setShowLibraryPicker(false)
  }

  const handleRemoveAsset = (index: number) => {
    setFormData(prev => ({ ...prev, assets: prev.assets.filter((_, i) => i !== index) }))
  }

  // Ingest an asset from a URL (e.g. a locally-generated media output). The server
  // fetches + streams it into Blob and returns a structured Asset — this is the
  // path for video and large files that can't go through the direct-upload body.
  const handleIngestAssetUrl = async () => {
    const url = ingestUrl.trim()
    if (!url) return
    setIsIngesting(true)
    setIngestError(null)
    try {
      const res = await fetch("/api/admin/crm/content-posts/ingest-asset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ url, source: "upload" }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.asset) {
        throw new Error(data.error || "Failed to ingest asset")
      }
      setFormData(prev => ({ ...prev, assets: [...prev.assets, data.asset as Asset] }))
      setIngestUrl("")
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : "Failed to ingest asset")
    } finally {
      setIsIngesting(false)
    }
  }

  const handleLocalAddComment = async () => {
    if (!newComment.trim() || !currentUser) return
    
    // Extract mentions from comment (case-insensitive, supports multiple tags)
    // Matches @word or @FirstName LastName patterns
    const mentionRegex = /@([a-zA-Z]+(?:\s+[a-zA-Z]+)?)/g
    const mentions: string[] = []
    let match: RegExpExecArray | null
    
    // Reset regex lastIndex to ensure we start from beginning
    mentionRegex.lastIndex = 0
    
    while ((match = mentionRegex.exec(newComment)) !== null) {
      const mentionName = match[1].toLowerCase().trim()
      
      // Find team member by first name or full name (case-insensitive)
      const mentionedMember = teamMembers.find(m => {
        const fullNameLower = m.name.toLowerCase()
        const firstNameLower = m.name.split(' ')[0].toLowerCase()
        return fullNameLower === mentionName || firstNameLower === mentionName
      })
      
      if (mentionedMember && mentionedMember.email && !mentions.includes(mentionedMember.email)) {
        mentions.push(mentionedMember.email)
      }
    }

    const comment: TaskComment = {
      id: crypto.randomUUID(),
      content: newComment.trim(),
      author_name: currentUser.name,
      author_email: currentUser.email,
      author_avatar: currentUser.picture,
      created_at: new Date().toISOString(),
      mentions,
    }

    // Update local form data
    setFormData(prev => ({
      ...prev,
      comments: [...prev.comments, comment]
    }))
    setNewComment("")

    // Send notifications to mentioned users
    if (mentions.length > 0 && post?.id) {
      fetch("/api/admin/crm/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          taskId: post.id,
          taskTitle: formData.title || post.title || "Content Post",
          comment,
          mentionedEmails: mentions,
          isContentPost: true,
        }),
      }).catch(err => {
        console.error("Failed to send notifications:", err)
      })
    }

    // Also call the parent handler if provided (for API saving)
    if (onAddComment) {
      onAddComment(comment)
    }
  }

  const handleSave = () => {
    onSave({
      user: formData.user,
      platform: formData.platform || undefined,
      status: formData.status,
      title: formData.title,
      date_to_post: formData.date_to_post || undefined,
      notes: formData.notes || undefined,
      social_copy: formData.social_copy || undefined,
      links: formData.links,
      assets: formData.assets,
      social_platforms: formData.social_platforms,
      comments: formData.comments,
    })
  }

  // "Confirm no new content" on a content-pipeline notice card: closes it (who and when recorded; nothing deleted).
  const handleCloseOutcome = async () => {
    if (!post) return
    setClosingOutcome(true); setDecisionError(null)
    try {
      const res = await fetch(`/api/admin/content-pipeline/outcomes/${encodeURIComponent(post.id)}/close`, { method: "POST", credentials: "include" })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "Could not close the card")
      onDecided?.()
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : "Could not close the card")
    } finally {
      setClosingOutcome(false)
    }
  }

  // Approve / request-changes. Posts to the decision route (server enforces
  // super-admin), then asks the parent to reload + close so the new status,
  // audit entry, and decision comment are reflected.
  const handleDecision = async (decision: "approved" | "rejected") => {
    if (!post?.id) return
    if (decision === "rejected" && !rejectNote.trim()) {
      setShowRejectNote(true)
      setDecisionError("A note is required so the assignee knows what to change.")
      return
    }
    setIsDeciding(true)
    setDecisionError(null)
    try {
      const res = await fetch(`/api/admin/crm/content-posts/${post.id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          decision,
          note: decision === "rejected" ? rejectNote.trim() : undefined,
        }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || "Failed to record decision")
      }
      onDecided?.()
    } catch (err) {
      setDecisionError(err instanceof Error ? err.message : "Failed to record decision")
    } finally {
      setIsDeciding(false)
    }
  }

  const today = () => new Date().toLocaleDateString("en-CA")
  const defaultPostedOn = () => {
    const scheduled = post?.date_to_post ? post.date_to_post.split("T")[0] : ""
    return scheduled && scheduled <= today() ? scheduled : today()
  }

  // Correct the posted date on a post already posted (the publish route, posted_at alone).
  const handleChangePostedOn = async () => {
    if (!post?.id || !postedOn) return
    setIsPublishing(true)
    setPublishError(null)
    try {
      const res = await fetch(`/api/admin/crm/content-posts/${post.id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ posted_at: postedOn }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || "Failed to change the posted date")
      }
      setEditingPostedOn(false)
      onDecided?.()
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : "Failed to change the posted date")
    } finally {
      setIsPublishing(false)
    }
  }

  // Mark-as-posted. Records the live URL (optional) and flips status → posted
  // via the publish route, then reloads + closes.
  const handlePublish = async () => {
    if (!post?.id) return
    setIsPublishing(true)
    setPublishError(null)
    try {
      const res = await fetch(`/api/admin/crm/content-posts/${post.id}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ published_url: publishUrl.trim() || undefined, posted_at: postedOn || undefined }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || "Failed to mark posted")
      }
      onDecided?.()
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : "Failed to mark posted")
    } finally {
      setIsPublishing(false)
    }
  }

  if (!open) return null

  // Latest reviewer decision, if any (the audit history is newest-last).
  const latestApproval =
    post?.approvals && post.approvals.length > 0
      ? post.approvals[post.approvals.length - 1]
      : null

  const drawerTitle = post ? formData.title || "Content Post" : "New Content Post"

  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      title={drawerTitle}
      subtitle="Schedule content for your social calendar"
      width="xl"
      footer={
        <div className="flex items-center justify-between gap-2">
          <div>
            {post && onDelete && (
              <button
                type="button"
                onClick={() => onDelete(post.id)}
                disabled={isSaving}
                className="flex items-center gap-2 px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4" />
                Delete
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-neutral-600 hover:text-neutral-900 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={isSaving || !formData.user || !formData.title}
              className="px-5 py-2 text-sm font-medium text-white bg-neutral-900 hover:bg-neutral-800 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2 shadow-sm"
            >
              {isSaving && <Loader2 className="w-4 h-4 animate-spin" />}
              {post ? "Save Changes" : "Create Post"}
            </button>
          </div>
        </div>
      }
    >
      <div className="p-5 space-y-6">
        {/* Header strip — preserves the original Calendar icon identity */}
        <div className="flex items-center gap-3 -mx-5 -mt-5 px-5 py-3 border-b border-neutral-200 bg-neutral-50">
          <div className="p-2 bg-white rounded-lg border border-neutral-200 shrink-0">
            <Calendar className="w-5 h-5 text-neutral-700" />
          </div>
          <div className="min-w-0">
            <p className="text-[12px] text-neutral-500 font-medium uppercase tracking-wide">
              {post ? "Edit Content Post" : "Create Content Post"}
            </p>
            <p className="text-[11px] text-neutral-400">Schedule content for your social calendar</p>
          </div>
        </div>

        {/* Row 1: User & Platform */}
              <div className="grid grid-cols-2 gap-4">
                <div className="relative">
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">User *</label>
                  <button
                    type="button"
                    onClick={() => setShowUserDropdown(!showUserDropdown)}
                    className="w-full flex items-center justify-between px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 hover:bg-gray-100 transition-colors"
                  >
                    <span className={formData.user ? "text-gray-900" : "text-gray-400"}>
                      {formData.user || "Select user..."}
                    </span>
                    <ChevronDown className="w-4 h-4 text-gray-400" />
                  </button>
                  {showUserDropdown && (
                    <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg max-h-48 overflow-y-auto">
                      {isLoadingMembers ? (
                        <div className="p-3 text-center text-gray-500 text-sm">
                          <Loader2 className="w-4 h-4 animate-spin mx-auto" />
                        </div>
                      ) : (
                        teamMembers.map((member) => (
                          <button
                            key={member.id}
                            type="button"
                            onClick={() => {
                              setFormData(prev => ({ ...prev, user: member.name }))
                              setShowUserDropdown(false)
                            }}
                            className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 flex items-center gap-2"
                          >
                            {member.name}
                            {formData.user === member.name && <Check className="w-4 h-4 text-blue-600" />}
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Brand</label>
                  <select
                    value={formData.platform}
                    onChange={(e) => setFormData(prev => ({ ...prev, platform: e.target.value as ContentProperty | "" }))}
                    className="w-full px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    <option value="">Select brand...</option>
                    {CONTENT_PROPERTIES.map((brand) => (
                      <option key={brand} value={brand}>{brand}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Row 2: Status & Date */}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1.5">Status *</label>
                  <select
                    value={formData.status}
                    onChange={(e) => setFormData(prev => ({ ...prev, status: e.target.value as ContentPostStatus }))}
                    className="w-full px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                  >
                    {CONTENT_POST_STATUS_OPTIONS.map((status) => (
                      <option key={status.value} value={status.value}>{status.label}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="content-date-to-post" className="block text-sm font-medium text-gray-700 mb-1.5">Date to Post</label>
                  <input
                    id="content-date-to-post"
                    type="date"
                    value={formData.date_to_post}
                    onChange={(e) => setFormData(prev => ({ ...prev, date_to_post: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                  />
                </div>
              </div>

              {/* Title */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Title *</label>
                <input
                  type="text"
                  value={formData.title}
                  onChange={(e) => setFormData(prev => ({ ...prev, title: e.target.value }))}
                  placeholder="Enter post title..."
                  className="w-full px-3 py-2.5 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white"
                />
              </div>

              {/* Social Platforms */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Social Platforms</label>
                <div className="flex flex-wrap gap-2">
                  {SOCIAL_PLATFORM_OPTIONS.map((platform) => {
                    const isSelected = formData.social_platforms.includes(platform.value)
                    return (
                      <button
                        key={platform.value}
                        type="button"
                        onClick={() => {
                          const newPlatforms = isSelected
                            ? formData.social_platforms.filter(p => p !== platform.value)
                            : [...formData.social_platforms, platform.value]
                          setFormData(prev => ({ ...prev, social_platforms: newPlatforms }))
                        }}
                        className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                          isSelected ? "text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                        }`}
                        style={isSelected ? { backgroundColor: platform.color } : undefined}
                      >
                        {platform.label}
                        {isSelected && <Check className="w-3 h-3" />}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Social Copy - Large Textarea */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">
                  Social Copy
                  <span className="ml-2 text-xs text-gray-400 font-normal">Drag corner to resize</span>
                </label>
                <div className="relative">
                  <textarea
                    value={formData.social_copy}
                    onChange={(e) => setFormData(prev => ({ ...prev, social_copy: e.target.value }))}
                    placeholder="Enter the post caption or copy..."
                    rows={6}
                    className="w-full px-3 py-3 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white resize-y min-h-30 max-h-100 leading-relaxed"
                  />
                  <div className="absolute bottom-1 right-1 text-gray-300 pointer-events-none">
                    <GripVertical className="w-4 h-4" />
                  </div>
                </div>
                <p className="mt-1 text-xs text-gray-400">{formData.social_copy?.length || 0} characters</p>
              </div>

              {/* Notes - Large Textarea */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">
                  Notes
                  <span className="ml-2 text-xs text-gray-400 font-normal">Drag corner to resize</span>
                </label>
                <div className="relative">
                  <textarea
                    value={formData.notes}
                    onChange={(e) => setFormData(prev => ({ ...prev, notes: e.target.value }))}
                    placeholder="Additional notes, instructions, or context for the team..."
                    rows={5}
                    className="w-full px-3 py-3 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 focus:outline-none focus:border-blue-500 focus:bg-white resize-y min-h-25 max-h-87.5 leading-relaxed"
                  />
                  <div className="absolute bottom-1 right-1 text-gray-300 pointer-events-none">
                    <GripVertical className="w-4 h-4" />
                  </div>
                </div>
              </div>

              {/* Reference links — internal context (briefs, source footage,
                  reference reels). Not published; the live post URL is captured
                  by mark-as-posted (published_url). */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Reference links</label>
                <div className="space-y-2">
                  {formData.links.map((link, index) => (
                    <div key={index} className="flex items-center gap-2 group">
                      <a 
                        href={sanitizeUrl(link) || '#'}
                        target="_blank" 
                        rel="noopener noreferrer"
                        className="flex-1 flex items-center gap-2 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm text-blue-600 hover:text-blue-700 hover:bg-blue-50 transition-colors truncate"
                      >
                        <Link2 className="w-4 h-4 shrink-0" />
                        <span className="truncate">{link}</span>
                        <ExternalLink className="w-3 h-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
                      </a>
                      <button 
                        type="button" 
                        onClick={() => handleRemoveLink(index)} 
                        className="p-2 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={newLink}
                      onChange={(e) => setNewLink(e.target.value)}
                      placeholder="Add a link..."
                      onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), handleAddLink())}
                      className="flex-1 px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm focus:outline-none focus:border-blue-500"
                    />
                    <button 
                      type="button" 
                      onClick={handleAddLink} 
                      disabled={!newLink.trim()} 
                      className="p-2 bg-gray-100 text-gray-600 rounded-lg hover:bg-gray-200 disabled:opacity-50 transition-colors"
                    >
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Assets */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1.5">Assets</label>
                <div className="space-y-2">
                  {formData.assets.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {formData.assets.map((asset, index) => (
                        <div key={index} className="relative w-20 h-20 rounded-lg overflow-hidden border border-gray-200 group bg-neutral-900">
                          {asset.kind === "video" ? (
                            <video
                              src={sanitizeUrl(asset.url)}
                              muted
                              playsInline
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <img src={sanitizeUrl(asset.url)} alt={`Asset ${index + 1}`} className="w-full h-full object-cover" />
                          )}
                          <button
                            type="button"
                            onClick={() => setPreview(index)}
                            aria-label={`Preview asset ${index + 1}`}
                            title="Preview"
                            className="absolute inset-0 cursor-zoom-in focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
                          />
                          {asset.kind === "video" && (
                            <span className="pointer-events-none absolute bottom-0.5 left-0.5 px-1 py-0.5 text-[9px] font-medium text-white bg-black/60 rounded">
                              video
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => handleRemoveAsset(index)}
                            className="absolute top-0.5 right-0.5 p-0.5 bg-red-500 text-white rounded-full hover:bg-red-600 opacity-0 group-hover:opacity-100 transition-opacity"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      <DesignPreview
                        assets={formData.assets}
                        index={preview}
                        label={post?.create_format ? FORMAT_LABEL[formatOf(post)] : "Design"}
                        onIndex={setPreview}
                        onClose={() => setPreview(null)}
                      />
                    </div>
                  )}
                  <label className="flex items-center gap-2 px-4 py-3 rounded-lg border border-dashed border-gray-300 hover:border-blue-400 cursor-pointer transition-colors bg-gray-50 hover:bg-blue-50/30">
                    <input type="file" accept="image/*,video/*" onChange={handleFileUpload} className="hidden" />
                    {isUploadingFile ? <Loader2 className="w-5 h-5 animate-spin text-gray-400" /> : <Upload className="w-5 h-5 text-gray-400" />}
                    <span className="text-sm text-gray-500">Upload asset</span>
                  </label>

                  {/* Add from the reusable asset library (Studio-generated
                      + previously added). Available in create and edit. */}
                  <button
                    type="button"
                    onClick={() => setShowLibraryPicker(true)}
                    className="flex items-center gap-2 px-4 py-3 rounded-lg border border-dashed border-gray-300 hover:border-blue-400 cursor-pointer transition-colors bg-gray-50 hover:bg-blue-50/30 w-full text-left"
                  >
                    <Images className="w-5 h-5 text-gray-400" />
                    <span className="text-sm text-gray-500">Add from library</span>
                  </button>
                  <AssetLibraryPicker
                    open={showLibraryPicker}
                    onClose={() => setShowLibraryPicker(false)}
                    onSelect={addLibraryAsset}
                    title="Add from library"
                  />

                  {/* Add from URL — ingests a media URL server-side into Blob.
                      Handles video / large files the direct upload can't. */}
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={ingestUrl}
                      onChange={(e) => setIngestUrl(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), handleIngestAssetUrl())}
                      placeholder="…or paste a media URL"
                      className="flex-1 px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={handleIngestAssetUrl}
                      disabled={isIngesting || !ingestUrl.trim()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 disabled:opacity-50 transition-colors text-sm font-medium"
                    >
                      {isIngesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                      Add
                    </button>
                  </div>
                  {ingestError && <p className="text-xs text-red-600">{ingestError}</p>}

                  {/* Generate with AI — create mode only. Shared GeneratePanel;
                      generated assets are added to this post (and auto-saved to the
                      library). Models not on the Gateway are generated locally and
                      brought in via the paste-URL field above. */}
                  {!post && (
                    <GeneratePanel
                      open={open}
                      addLabel="Add to post"
                      onAdd={(asset) =>
                        setFormData((prev) => ({ ...prev, assets: [...prev.assets, asset] }))
                      }
                    />
                  )}
                </div>
              </div>

              {/* A content-pipeline "no new content" notice: not a post, so no approval or publishing — one close action. */}
              {post?.pipeline_outcome && (
                <div className="pt-4 border-t border-gray-200 space-y-3">
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm space-y-2">
                    <p className="font-medium text-amber-900">No new content found · this is not a post</p>
                    <p className="text-amber-900/80 wrap-break-word">{post.pipeline_outcome.reason}</p>
                    {post.pipeline_outcome.tried.length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-amber-900">Sources tried</p>
                        <ul className="mt-1 space-y-0.5 text-xs">
                          {post.pipeline_outcome.tried.map((t) => (
                            <li key={t.url} className="truncate">
                              <a href={t.url} target="_blank" rel="noopener noreferrer" className="text-amber-900 underline underline-offset-2">{t.title}</a>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {post.pipeline_outcome.closed_at && (
                      <p className="text-xs text-amber-900/80">Closed by {post.pipeline_outcome.closed_by} · {formatDate(post.pipeline_outcome.closed_at)}</p>
                    )}
                  </div>
                  {decisionError && <p className="text-xs text-red-600">{decisionError}</p>}
                  {canReview && !post.pipeline_outcome.closed_at && (
                    <button
                      type="button"
                      onClick={handleCloseOutcome}
                      disabled={closingOutcome}
                      className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-neutral-900 hover:bg-neutral-800 rounded-lg transition-colors disabled:opacity-50"
                    >
                      {closingOutcome ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                      Confirm no new content
                    </button>
                  )}
                </div>
              )}

              {/* Approval — decision banner (everyone) + action bar (reviewers) */}
              {post && !post.pipeline_outcome && (
                <div className="pt-4 border-t border-gray-200 space-y-3">
                  <label className="block text-sm font-medium text-gray-700">
                    Approval
                  </label>

                  {/* Latest decision banner */}
                  {latestApproval && (
                    <div
                      className={`flex items-start gap-2.5 rounded-lg border px-3 py-2.5 ${
                        latestApproval.decision === "approved"
                          ? "border-blue-200 bg-blue-50"
                          : "border-red-200 bg-red-50"
                      }`}
                    >
                      {latestApproval.decision === "approved" ? (
                        <CheckCircle2 className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                      ) : (
                        <XCircle className="w-4 h-4 text-red-600 mt-0.5 shrink-0" />
                      )}
                      <div className="min-w-0 text-sm">
                        <p className={latestApproval.decision === "approved" ? "text-blue-800" : "text-red-800"}>
                          <span className="font-medium">
                            {latestApproval.decision === "approved" ? "Approved" : latestApproval.decision === "sent_back" ? "Sent back to Review" : "Changes requested"}
                          </span>{" "}
                          by {latestApproval.by_name} · {formatDate(latestApproval.at)}
                        </p>
                        {latestApproval.note && (
                          <p className="mt-0.5 text-neutral-600 wrap-break-word">{latestApproval.note}</p>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Reviewer action bar — super-admins and the content permission, only when awaiting approval */}
                  {canReview && !post.owned_meta && post.status === "needs_approval" && (
                    <div className="space-y-2">
                      {showRejectNote && (
                        <textarea
                          value={rejectNote}
                          onChange={(e) => setRejectNote(e.target.value)}
                          placeholder="What needs to change? (required to request changes)"
                          rows={2}
                          className="w-full px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm focus:outline-none focus:border-red-400"
                        />
                      )}
                      {decisionError && (
                        <p className="text-xs text-red-600">{decisionError}</p>
                      )}
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleDecision("approved")}
                          disabled={isDeciding}
                          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors disabled:opacity-50"
                        >
                          {isDeciding ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (!showRejectNote) {
                              setShowRejectNote(true)
                              setDecisionError(null)
                            } else {
                              handleDecision("rejected")
                            }
                          }}
                          disabled={isDeciding}
                          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-red-600 ring-1 ring-red-200 hover:bg-red-50 rounded-lg transition-colors disabled:opacity-50"
                        >
                          <XCircle className="w-4 h-4" />
                          Request changes
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Posted banner — shown once the post is live */}
                  {post.status === "posted" && (
                    <div className="flex items-start gap-2.5 rounded-lg border border-green-200 bg-green-50 px-3 py-2.5">
                      <Send className="w-4 h-4 text-green-600 mt-0.5 shrink-0" />
                      <div className="min-w-0 text-sm">
                        <p className="text-green-800">
                          <span className="font-medium">Posted</span>
                          {post.posted_at && <> · {formatDate(post.posted_at)}</>}
                          {!editingPostedOn && (
                            <button
                              type="button"
                              onClick={() => {
                                setPostedOn(post.posted_at ? new Date(post.posted_at).toLocaleDateString("en-CA") : defaultPostedOn())
                                setPublishError(null)
                                setEditingPostedOn(true)
                              }}
                              className="ml-2 text-xs text-green-700 underline hover:text-green-800"
                            >
                              Change date
                            </button>
                          )}
                        </p>
                        {editingPostedOn && (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <label className="text-xs text-green-800" htmlFor="posted-on-edit">Posted on</label>
                            <input
                              id="posted-on-edit"
                              type="date"
                              value={postedOn}
                              max={today()}
                              onChange={(e) => setPostedOn(e.target.value)}
                              className="px-2 py-1 rounded border border-green-200 bg-white text-sm"
                            />
                            <button type="button" onClick={handleChangePostedOn} disabled={isPublishing || !postedOn} className="px-3 py-1 text-xs font-medium text-white bg-green-600 hover:bg-green-700 rounded disabled:opacity-50">
                              Save
                            </button>
                            <button type="button" onClick={() => setEditingPostedOn(false)} className="text-xs text-green-700 underline">
                              Cancel
                            </button>
                          </div>
                        )}
                        {editingPostedOn && publishError && <p className="mt-1 text-xs text-red-600">{publishError}</p>}
                        {post.published_url && (
                          <a
                            href={sanitizeUrl(post.published_url) || "#"}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-0.5 inline-flex items-center gap-1 text-green-700 hover:text-green-800 wrap-break-word"
                          >
                            View live post
                            <ExternalLink className="w-3 h-3 shrink-0" />
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Mark-as-posted action — any admin, once approved/scheduled */}
                  {!post.owned_meta && (post.status === "approved" || post.status === "scheduled") && (
                    <div className="space-y-2">
                      {showPublishForm && (
                        <div className="flex items-center gap-2">
                          <label className="text-sm text-gray-600" htmlFor="posted-on">Posted on</label>
                          <input
                            id="posted-on"
                            type="date"
                            value={postedOn}
                            max={today()}
                            onChange={(e) => setPostedOn(e.target.value)}
                            className="px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm focus:outline-none focus:border-green-400"
                          />
                        </div>
                      )}
                      {showPublishForm && (
                        <input
                          type="text"
                          value={publishUrl}
                          onChange={(e) => setPublishUrl(e.target.value)}
                          placeholder="Live post URL (optional) — https://…"
                          className="w-full px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm focus:outline-none focus:border-green-400"
                        />
                      )}
                      {publishError && <p className="text-xs text-red-600">{publishError}</p>}
                      <button
                        onClick={() => {
                          if (!showPublishForm) {
                            setPostedOn(defaultPostedOn())
                            setShowPublishForm(true)
                            setPublishError(null)
                          } else {
                            handlePublish()
                          }
                        }}
                        disabled={isPublishing}
                        className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-green-600 hover:bg-green-700 rounded-lg transition-colors disabled:opacity-50"
                      >
                        {isPublishing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                        {showPublishForm ? "Confirm posted" : "Mark as posted"}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {post && canReview && !post.pipeline_outcome && <OwnedMetaPanel key={post.id} post={post} onChanged={onDecided} />}

              {/* Comments Section */}
              <div className="pt-4 border-t border-gray-200">
                <label className="block text-sm font-medium text-gray-700 mb-3">
                  <MessageSquare className="w-4 h-4 inline mr-2" />
                  Comments & Updates
                </label>
                
                {/* Existing Comments */}
                <div className="space-y-3 mb-4 max-h-60 overflow-y-auto">
                  {formData.comments && formData.comments.length > 0 ? (
                    formData.comments.map((comment) => (
                      <div key={comment.id} className="p-3 rounded-lg bg-gray-50 border border-gray-100 group">
                        <div className="flex items-start gap-2">
                          {comment.author_avatar ? (
                            <img 
                              src={sanitizeUrl(comment.author_avatar)} 
                              alt={comment.author_name}
                              className="w-8 h-8 rounded-full"
                            />
                          ) : (
                            <div className="w-8 h-8 rounded-full bg-gray-200 flex items-center justify-center">
                              <span className="text-xs font-medium text-gray-600">
                                {comment.author_name.charAt(0).toUpperCase()}
                              </span>
                            </div>
                          )}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between mb-1">
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-medium text-gray-900">
                                  {comment.author_name}
                                </span>
                                <span className="text-xs text-gray-500">
                                  {formatDate(comment.created_at)}
                                  {comment.updated_at && comment.updated_at !== comment.created_at && (
                                    <span className="ml-1 text-gray-400">(edited)</span>
                                  )}
                                </span>
                              </div>
                              {/* Edit/Delete buttons */}
                              {currentUser && comment.author_email === currentUser.email && (
                                <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                                  {editingCommentId !== comment.id && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditingCommentId(comment.id)
                                          setEditCommentContent(comment.content)
                                        }}
                                        className="p-1 rounded hover:bg-gray-200 transition-colors"
                                        title="Edit comment"
                                      >
                                        <Pencil className="w-3 h-3 text-gray-400 hover:text-blue-600" />
                                      </button>
                                      {onDeleteComment && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (confirm("Delete this comment?")) {
                                              onDeleteComment(comment.id)
                                              setFormData(prev => ({
                                                ...prev,
                                                comments: prev.comments.filter(c => c.id !== comment.id)
                                              }))
                                            }
                                          }}
                                          className="p-1 rounded hover:bg-gray-200 transition-colors"
                                          title="Delete comment"
                                        >
                                          <Trash2 className="w-3 h-3 text-gray-400 hover:text-red-600" />
                                        </button>
                                      )}
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                            {/* Editing mode */}
                            {editingCommentId === comment.id ? (
                              <div className="space-y-2">
                                <textarea
                                  value={editCommentContent}
                                  onChange={(e) => setEditCommentContent(e.target.value)}
                                  rows={3}
                                  className="w-full px-3 py-2 rounded-lg bg-white border border-gray-300 text-sm text-gray-900 focus:outline-none focus:border-blue-500 resize-y min-h-15 max-h-50"
                                  autoFocus
                                />
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (onEditComment && editCommentContent.trim()) {
                                        onEditComment(comment.id, editCommentContent.trim())
                                        setFormData(prev => ({
                                          ...prev,
                                          comments: prev.comments.map(c => 
                                            c.id === comment.id 
                                              ? { ...c, content: editCommentContent.trim(), updated_at: new Date().toISOString() }
                                              : c
                                          )
                                        }))
                                      }
                                      setEditingCommentId(null)
                                      setEditCommentContent("")
                                    }}
                                    disabled={!editCommentContent.trim()}
                                    className="px-2 py-1 bg-blue-600 text-white text-xs font-medium rounded hover:bg-blue-700 disabled:opacity-50"
                                  >
                                    Save
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingCommentId(null)
                                      setEditCommentContent("")
                                    }}
                                    className="px-2 py-1 bg-gray-200 text-gray-700 text-xs font-medium rounded hover:bg-gray-300"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <p className="text-sm text-gray-600 whitespace-pre-wrap leading-relaxed">
                                {comment.content}
                              </p>
                            )}
                            {comment.mentions && comment.mentions.length > 0 && editingCommentId !== comment.id && (
                              <div className="flex flex-wrap gap-1 mt-2">
                                {comment.mentions.map((email) => {
                                  const member = teamMembers.find(m => m.email?.toLowerCase() === email?.toLowerCase())
                                  return member ? (
                                    <span key={email} className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-xs">
                                      @{member.name.split(' ')[0].toLowerCase()}
                                    </span>
                                  ) : (
                                    <span key={email} className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-xs">
                                      @{email.split('@')[0]}
                                    </span>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="text-sm text-gray-400 text-center py-4">No comments yet</p>
                  )}
                </div>

                {/* Add Comment */}
                {currentUser ? (
                  <div className="flex gap-2">
                    <div className="shrink-0">
                      {currentUser.picture ? (
                        <img 
                          src={sanitizeUrl(currentUser.picture)} 
                          alt={currentUser.name}
                          className="w-8 h-8 rounded-full"
                        />
                      ) : (
                        <div className="w-8 h-8 rounded-full bg-gray-200 flex items-center justify-center">
                          <span className="text-xs font-medium text-gray-600">
                            {currentUser.name.charAt(0).toUpperCase()}
                          </span>
                        </div>
                      )}
                    </div>
                    <div className="flex-1">
                      <textarea
                        value={newComment}
                        onChange={(e) => setNewComment(e.target.value)}
                        rows={3}
                        className="w-full px-3 py-2 rounded-lg bg-gray-50 border border-gray-200 text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus:border-blue-500 focus:bg-white resize-y min-h-17.5 max-h-50"
                        placeholder="Add a comment... (use @name to mention someone)"
                      />
                      {/* Tag options helper */}
                      <div className="flex flex-wrap gap-1 mt-1.5 mb-2">
                        <span className="text-xs text-gray-400 mr-1">Tag:</span>
                        {teamMembers.filter(m => m.isActive !== false).slice(0, 8).map((member) => {
                          const firstName = member.name.split(' ')[0].toLowerCase()
                          return (
                          <button
                            key={member.id}
                            type="button"
                            onClick={() => {
                              // Use lowercase first name for easier typing
                              const tagText = `@${firstName} `
                              const currentText = newComment
                              // Check if already tagged (case-insensitive)
                              if (!currentText.toLowerCase().includes(`@${firstName}`)) {
                                setNewComment(currentText + (currentText.endsWith(' ') || currentText === '' ? '' : ' ') + tagText)
                              }
                            }}
                            className="px-1.5 py-0.5 rounded bg-blue-50 hover:bg-blue-100 text-blue-600 text-xs transition-colors"
                            title={`Tag ${member.name}`}
                          >
                            @{firstName}
                          </button>
                        )})}
                      </div>
                      <div className="flex justify-between items-center">
                        <p className="text-xs text-gray-500">
                          Commenting as {currentUser.name}
                        </p>
                        <button
                          type="button"
                          onClick={handleLocalAddComment}
                          disabled={!newComment.trim()}
                          className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-medium transition-colors disabled:opacity-50"
                        >
                          <Send className="w-3 h-3" />
                          Comment
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-gray-400 text-center py-2">
                    Sign in to leave comments
                  </p>
                )}
              </div>
      </div>
    </DetailDrawer>
  )
}

/** Existing review drawer extension. No new dashboard or unattended worker. */
function OwnedMetaPanel({ post, onChanged }: { post: ContentPost; onChanged?: () => void }) {
  const [canRecover,setCanRecover]=useState(false)
  const [recoveryOpen,setRecoveryOpen]=useState(false)
  const [recoveryEvidence,setRecoveryEvidence]=useState("")
  const [duplicateRisk,setDuplicateRisk]=useState(false)
  const mutationBusy=useRef(false)
  const mounted=useRef(true)
  const [diagnostics,setDiagnostics]=useState<MetaConnectionReport|null>(null)
  const connectionRequest=useRef<AbortController|null>(null)
  const [enabled,setEnabled]=useState(false)
  const [batch,setBatch]=useState<MetaBatch|null>(null)
  const [brand,setBrand]=useState<MetaBrand>("milcity")
  const [format,setFormat]=useState<MetaFormat>(post.assets.length>1?"carousel":post.assets[0]?.kind==="video"?"video":"still")
  const [facebookPlacement,setFacebookPlacement]=useState<"video"|"reels">("reels")
  const [instagramCaption,setInstagramCaption]=useState(post.social_copy||"")
  const [facebookCaption,setFacebookCaption]=useState(post.social_copy||"")
  const [ai,setAi]=useState(false)
  const [shareToFeed,setShareToFeed]=useState(false)
  const [previews,setPreviews]=useState<Record<number,boolean>>({})
  const [manualLinks,setManualLinks]=useState<Record<MetaDestination,string>>({instagram:"",facebook:""})
  const [manualChecks,setManualChecks]=useState<Record<MetaDestination,boolean>>({instagram:false,facebook:false})
  const [hosting,setHosting]=useState(false)
  const [reviewed,setReviewed]=useState(false)
  const [template,setTemplate]=useState("")
  const [stopEvidence,setStopEvidence]=useState("")
  const [stopConfirmed,setStopConfirmed]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState("")
  const [remoteIds,setRemoteIds]=useState<Record<MetaDestination,string>>({instagram:"",facebook:""})
  const endpoint=`/api/admin/crm/content-posts/${post.id}/owned-meta`
  useEffect(()=>{
    const controller=new AbortController()
    mounted.current=true
    setDiagnostics(null)
    fetch(endpoint,{credentials:"include",signal:controller.signal}).then(r=>r.json()).then(data=>{if(controller.signal.aborted)return;setEnabled(data.enabled===true);setCanRecover(data.canRecover===true);setBatch(data.batch||null)}).catch(e=>{if(e.name!=="AbortError")setError("Publisher status unavailable")})
    return()=>{mounted.current=false;controller.abort();connectionRequest.current?.abort()}
  },[endpoint])
  async function checkConnection() {
    if(connectionRequest.current || mutationBusy.current)return
    const controller=new AbortController();connectionRequest.current=controller
    setBusy(true);setError("");setDiagnostics(null)
    try {
      const r=await fetch(`${endpoint}?checkConnection=1`,{credentials:"include",cache:"no-store",signal:controller.signal})
      const data=await r.json();if(controller.signal.aborted)return
      if(data.batch)setBatch(data.batch)
      if(!r.ok)throw new Error(data.error||"Connection check unavailable")
      setDiagnostics(data.diagnostics);setBatch(data.batch);setEnabled(data.diagnostics.runtime.globalEnabled)
    } catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:"Connection check unavailable")} finally {if(connectionRequest.current===controller)connectionRequest.current=null;if(!controller.signal.aborted)setBusy(false)}
  }
  async function action(body:Record<string,unknown>) {
    if(mutationBusy.current || connectionRequest.current)return
    mutationBusy.current=true
    setRecoveryOpen(false);setRecoveryEvidence("");setDuplicateRisk(false)
    setBusy(true);setError("")
    try {
      // Only the founder's own session is asked for Touch ID, and only to publish (lib/founder-step-up.ts); the server decides.
      const r=await withStepUp(()=>fetch(endpoint,{method:"POST",credentials:"include",headers:{"content-type":"application/json"},body:JSON.stringify({batchId:batch?.id,hash:batch?.hash,...body})}))
      const data=await r.json();if(!mounted.current)return;if(data.batch)setBatch(data.batch);if(!r.ok)throw new Error(data.error||"Publisher action failed")
      setBatch(data.batch);setReviewed(false);setPreviews({})
    } catch(e){if(mounted.current)setError(e instanceof Error?e.message:"Publisher action failed")} finally {mutationBusy.current=false;if(mounted.current)setBusy(false)}
  }
  async function approve() {
    if(!batch||!reviewed)return
    setBusy(true);setError("")
    try {
      const r=await fetch(`/api/admin/crm/content-posts/${post.id}/decision`,{method:"POST",credentials:"include",headers:{"content-type":"application/json"},body:JSON.stringify({decision:"approved",expectedRevision:batch.manifest.revision,expectedManifestHash:batch.hash})})
      const data=await r.json();if(!r.ok)throw new Error(data.error||"Approval failed")
      setBatch(data.batch)
    } catch(e){setError(e instanceof Error?e.message:"Approval failed")} finally {setBusy(false)}
  }
  if(!enabled&&!batch)return null
  return <section className="pt-4 border-t border-gray-200 space-y-3" aria-label="Owned Meta publishing">
    <h3 className="font-medium text-gray-800">Instagram and Facebook publication</h3>
    {batch&&<button type="button" disabled={busy} onClick={checkConnection} className="border rounded px-2 py-1">Check connection (read only)</button>}
    {diagnostics&&<div className="text-xs space-y-1" role="status">
      <p>Checked {diagnostics.checkedAt}. Global switch: {diagnostics.runtime.globalEnabled?"on":"off"}; brand: {diagnostics.runtime.brandEnabled?"on":"off"}; permission block: {diagnostics.runtime.permissionBlocked?"active":"inactive"}.</p>
      <p>Configured app {diagnostics.configured.appId}, Page {diagnostics.configured.pageId}, Instagram {diagnostics.configured.instagramId}. Batch configuration {diagnostics.configurationMatchesBatch?"matches":"differs"}. Credential app and publishing permissions remain unverified.</p>
      {(["identity","relationship","facebook","instagram","container"] as const).map(key=><p key={key}>{key}: {diagnostics[key].outcome}{diagnostics[key].observedPageId&&` (Page ${diagnostics[key].observedPageId}${diagnostics[key].observedInstagramId?`, Instagram ${diagnostics[key].observedInstagramId}`:""}; configuration ${diagnostics[key].matchesConfigured?"matches":"differs"})`}{diagnostics[key].containerStatus&&` (${diagnostics[key].containerStatus})`}{diagnostics[key].error&&` — HTTP ${diagnostics[key].error!.httpStatus}, code ${diagnostics[key].error!.code??"unknown"}, subcode ${diagnostics[key].error!.subcode??"unknown"}`}{diagnostics[key].candidateIds&&` · exact-caption candidate IDs: ${diagnostics[key].candidateIds!.join(", ")||"none in this window"}`}</p>)}
      <p>Only the first 25 posts per destination are checked. Caption matches do not prove the approved asset was published. No match does not prove absence. Read access does not prove publishing permission. This check never publishes, reconciles or clears the safety block.</p>
    </div>}
    {batch&&(["instagram","facebook"] as const).map(d=>batch.jobs[d].lastError&&<p key={`error-${d}`} className="text-xs text-red-700">Last {d} {batch.jobs[d].lastError!.operation} failure: HTTP {batch.jobs[d].lastError!.httpStatus}, code {batch.jobs[d].lastError!.code??"unknown"}, subcode {batch.jobs[d].lastError!.subcode??"unknown"} at {batch.jobs[d].lastError!.at}</p>)}
    <p className="text-xs text-gray-600">Uses the saved export references on this post. Save edits first. Each export must be on an approved source origin and at most 64 MiB. No private Drive access is assumed.</p>
    {enabled&&(!batch?.approval || Object.values(batch.jobs).every(j=>j.status==="verified"||j.status==="operator_confirmed")) && <div className="space-y-2">
      <label className="block text-sm">Brand <select value={brand} onChange={e=>setBrand(e.target.value as MetaBrand)} disabled={busy} className="border rounded p-1"><option value="txmx">TXMX Boxing</option><option value="vemos">VemosVamos</option><option value="milcity">MilCityUSA</option><option value="ampd">AMPD Project</option></select></label>
      <label className="block text-sm">Format <select value={format} onChange={e=>setFormat(e.target.value as MetaFormat)} disabled={busy} className="border rounded p-1"><option value="still">Still</option><option value="carousel">Carousel / Facebook multi-photo</option><option value="video">Video</option></select></label>
      {format==="video"&&<label className="block text-sm">Facebook placement <select value={facebookPlacement} onChange={e=>setFacebookPlacement(e.target.value as "video"|"reels")}><option value="reels">Reel</option><option value="video">Video</option></select></label>}
      {format==="video"&&<label className="flex gap-2 text-sm"><input type="checkbox" checked={shareToFeed} onChange={e=>setShareToFeed(e.target.checked)}/>Also share the Instagram Reel to feed</label>}
      <label className="block text-sm">Instagram caption<textarea className="block w-full border rounded p-2" value={instagramCaption} onChange={e=>setInstagramCaption(e.target.value)}/></label>
      <label className="block text-sm">Facebook caption<textarea className="block w-full border rounded p-2" value={facebookCaption} onChange={e=>setFacebookCaption(e.target.value)}/></label>
      <label className="block text-sm">Canva design/template revision<input className="block w-full border rounded p-2" placeholder="Exact revision or unknown" value={template} onChange={e=>setTemplate(e.target.value)}/></label>

      <label className="flex gap-2 text-sm"><input type="checkbox" checked={ai} onChange={e=>setAi(e.target.checked)}/>This post contains AI-generated content</label>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={hosting} onChange={e=>setHosting(e.target.checked)}/>I approve using these existing public exports for this post</label>
      <button type="button" disabled={busy||!hosting} className="border rounded px-3 py-2 disabled:opacity-50" onClick={()=>action({action:"prepare",brand,format,captions:{instagram:instagramCaption,facebook:facebookCaption},placements:{instagram:format==="video"?"reels":"feed",facebook:format==="video"?facebookPlacement:"feed"},instagramShareToFeed:shareToFeed,aiGenerated:ai,publicHostingApproved:hosting,templateRevision:template})}>Prepare exact review manifest</button>
    </div>}
    {batch&&<div className="space-y-2 text-sm">
      <p>Revision {batch.manifest.revision} · {batch.manifest.brand} · {batch.manifest.format} · Feed share: {batch.manifest.instagramShareToFeed?"yes":"no"} · AI generated: {batch.manifest.aiGenerated?"yes":"no"}</p>
      <p className="break-all text-xs">App {batch.manifest.destinations.appId} · Page {batch.manifest.destinations.pageId} · Instagram {batch.manifest.destinations.instagramId}</p>
      <p>Instagram placement: {batch.manifest.placements.instagram}; Facebook placement: {batch.manifest.placements.facebook}; public export use: {batch.manifest.publicHostingApproved?"approved":"not approved"}</p>
      <p className="break-all text-xs">Approval fingerprint: {batch.hash}</p>
      {batch.manifest.assets.map((a,i)=><div key={a.sha256+String(i)} className="border rounded p-2">
        <p>{i+1}. {a.mime} · {a.width} × {a.height} · {a.size} bytes</p>
        {a.mime==="video/mp4"?<video controls className="max-h-48" src={`${endpoint}?asset=${i}&hash=${batch.hash}`} onLoadedData={()=>setPreviews(v=>({...v,[i]:true}))} onError={()=>setPreviews(v=>({...v,[i]:false}))}/>:<img className="max-h-48" alt={`Reviewed export ${i+1}`} src={`${endpoint}?asset=${i}&hash=${batch.hash}`} onLoad={()=>setPreviews(v=>({...v,[i]:true}))} onError={()=>setPreviews(v=>({...v,[i]:false}))}/>}
        <p className="break-all text-xs">SHA-256 {a.sha256}</p><p className="text-xs">Metadata provenance: {a.provenance.metadata}; bytes are preserved unchanged.</p>
      </div>)}
      <p className="whitespace-pre-wrap">Instagram: {batch.manifest.captions.instagram}</p><p className="whitespace-pre-wrap">Facebook: {batch.manifest.captions.facebook}</p>
      {enabled&&!batch.approval&&!batch.revoked&&<><label className="flex gap-2"><input type="checkbox" checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/>I reviewed these exact exports, order, captions, accounts and disclosure</label><button type="button" className="border rounded px-3 py-2 disabled:opacity-50" disabled={busy||!reviewed||batch.manifest.assets.some((_,i)=>!previews[i])} onClick={approve}>Approve this revision</button></>}
      {batch.approval&&<><p>Approved by {batch.approval.by} at {batch.approval.at}</p><button type="button" className="border rounded px-3 py-2 disabled:opacity-50" disabled={busy||!!batch.claim||!enabled} onClick={()=>{const early=!!post.date_to_post&&futureDated(post)&&!Object.values(batch.jobs).some(j=>j.finalIntent||j.remoteId);if(early&&!window.confirm(`This post is dated ${post.date_to_post}. Publishing posts it today, not on that date (scheduling on a date isn't built yet). Publish it now?`))return;action({action:"execute",...(early?{early:true}:{})})}}>Publish / resume approved post</button></>}
      {(["instagram","facebook"] as const).map(d=><div key={d} className="border rounded p-2"><p>{d}: {batch.jobs[d].status}</p>{batch.jobs[d].blocker&&<p role="status">{batch.jobs[d].blocker}</p>}{batch.jobs[d].permalink&&<a className="underline" href={sanitizeUrl(batch.jobs[d].permalink)} target="_blank" rel="noreferrer">{batch.jobs[d].status==="operator_confirmed"?"Operator-confirmed post":"API-verified published post"}</a>}{!["verified","operator_confirmed"].includes(batch.jobs[d].status)&&<><label className="block text-xs">Actual remote post/media ID for exact-post manual evidence<input className="block border rounded p-1 w-full" value={remoteIds[d]} onChange={e=>setRemoteIds(v=>({...v,[d]:e.target.value}))}/></label><button type="button" className="border rounded px-2 py-1" disabled={busy} onClick={()=>action({action:"reconcile",destination:d,remoteId:remoteIds[d]})}>Verify persisted post / AI label</button>
        <label className="block text-xs mt-2">Published permalink for manual evidence<input className="block border rounded p-1 w-full" value={manualLinks[d]} onChange={e=>setManualLinks(v=>({...v,[d]:e.target.value}))}/></label>
        <label className="flex gap-2 text-xs"><input type="checkbox" checked={manualChecks[d]} onChange={e=>setManualChecks(v=>({...v,[d]:e.target.checked}))}/>I inspected this exact published account, approved exports/order/captions and required AI label. This is my confirmation, not API verification.</label>
        <button type="button" className="border rounded px-2 py-1" disabled={busy||!manualChecks[d]||!remoteIds[d]||!manualLinks[d]} onClick={()=>action({action:"manual-confirm",destination:d,remoteId:remoteIds[d],permalink:manualLinks[d],confirmExact:manualChecks[d]})}>Record exact-post manual confirmation</button>
        {!batch.jobs[d].finalIntent&&!batch.jobs[d].retry&&<button type="button" className="border rounded px-2 py-1" disabled={busy||!enabled} onClick={()=>action({action:"reset-preparation",destination:d})}>Reset unpublished preparation</button>}
      </>}</div>)}
      {batch.facebookAttempts?.map((attempt,i)=><p key={attempt.successorId} className="text-xs">Facebook attempt {i+1}: {attempt.job.finalIntent?.id}; reconciled, not found by {attempt.resolution.by} at {attempt.resolution.at}. Bounded operator observation, not proof of absence.{attempt.job.remoteId&&` Late remote ID: ${attempt.job.remoteId}; recovery blocked.`}</p>)}
      {batch.jobs.facebook.retryRead&&<p className="text-xs">Last recovery read: {batch.jobs.facebook.retryRead.pages} pages, {batch.jobs.facebook.retryRead.items} posts, {batch.jobs.facebook.retryRead.since} to {batch.jobs.facebook.retryRead.until}. No candidate observed; this does not prove absence.</p>}
      {canRecover&&batch.approval&&batch.manifest.format==="still"&&batch.manifest.placements.facebook==="feed"&&!batch.jobs.facebook.remoteId&&!batch.jobs.facebook.manualEvidence&&(batch.jobs.facebook.status==="needs_reconciliation"||!!batch.jobs.facebook.retry&&!batch.jobs.facebook.finalIntent)&&<div className="space-y-2">
        <button type="button" className="border rounded px-2 py-1" disabled={busy||!enabled||!!batch.claim} onClick={()=>{setRecoveryOpen(true);setRecoveryEvidence("");setDuplicateRisk(false)}}>Review Facebook-only retry</button>
        {recoveryOpen&&<div className="border rounded p-2 space-y-2">
          <p>Owner recovery of attempt {batch.jobs.facebook.finalIntent?.id||batch.jobs.facebook.retry?.id}. Inspect the Page for the exact approved post and confirm the old run stopped. Record what you checked and when. A missing result cannot prove the post was never published.</p>
          <label className="block">Observed reconciliation evidence<textarea className="border rounded w-full p-2" maxLength={2000} disabled={busy} value={recoveryEvidence} onChange={e=>setRecoveryEvidence(e.target.value)}/></label>
          <label className="flex gap-2"><input type="checkbox" disabled={busy} checked={duplicateRisk} onChange={e=>setDuplicateRisk(e.target.checked)}/>I found no matching post in my checks, confirmed the old run stopped, and accept the risk of a duplicate. Retry only Facebook with this exact approved manifest.</label>
          <p className="text-xs">This saves the original attempt and creates a linked retry. A fresh paginated Page check runs immediately before publication; a possible match, incomplete read or safety block stops it. Instagram is unchanged.</p>
          <button type="button" disabled={busy||!enabled||!!batch.claim||!duplicateRisk||recoveryEvidence.trim().length<20} className="border rounded px-2 py-1" onClick={()=>action({action:"recover-facebook",expectedAttemptId:batch.jobs.facebook.finalIntent?.id||batch.jobs.facebook.retry?.id,evidence:recoveryEvidence,acceptDuplicateRisk:duplicateRisk})}>Accept duplicate risk and retry Facebook</button>
          <button type="button" disabled={busy} className="text-xs underline" onClick={()=>{setRecoveryOpen(false);setRecoveryEvidence("");setDuplicateRisk(false)}}>Cancel</button>
        </div>}
      </div>}
      {batch.claim&&<div className="space-y-2"><p className="text-xs">If the run really terminated, record observed termination/cancellation evidence. A long wait is not evidence.</p><textarea className="border rounded w-full p-2" value={stopEvidence} onChange={e=>setStopEvidence(e.target.value)} placeholder="Observed runtime termination/cancellation evidence"/><label className="flex gap-2 text-xs"><input type="checkbox" checked={stopConfirmed} onChange={e=>setStopConfirmed(e.target.checked)}/>I confirmed this exact run has stopped</label><button type="button" disabled={busy||!stopConfirmed||stopEvidence.trim().length<20} className="border rounded px-2 py-1" onClick={()=>action({action:"confirm-stopped-run",expectedClaim:batch.claim,confirmTerminated:stopConfirmed,evidence:stopEvidence})}>Record stopped run for read-only recovery</button></div>}
      {batch.claim&&<button type="button" className="border rounded px-2 py-1" disabled={busy||Object.values(batch.jobs).some(j=>j.finalIntent)} onClick={()=>action({action:"release-preparation",expectedClaim:batch.claim})}>Release interrupted preparation for manual resume</button>}
      <button type="button" className="text-xs underline" onClick={onChanged}>Refresh saved content</button>
    </div>}
    {busy&&<p role="status">Working on this post…</p>}{error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
  </section>
}
