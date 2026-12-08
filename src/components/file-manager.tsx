"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Bot, ChevronRight, CircleCheck, CircleX, Download, Eye, FileText, Folder, FolderInput, FolderPlus, PenLine, Share2, Trash2, TriangleAlert, Upload, Users, X } from "lucide-react";
import { parseAsString, useQueryStates } from "nuqs";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { EditableName, RenameInput } from "@/components/editable-name";
import { MoveDialog } from "@/components/move-dialog";
import { ShareDialog, type Shareable } from "@/components/share-dialog";
import { Badge } from "@/components/ui/badge";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Logo } from "@/components/logo";
import { UserMenu } from "@/components/user-menu";
import { api, download, ownSource } from "@/lib/api";
import { FILE_TYPE_LABELS } from "@/lib/file-type";
import type { Node } from "@/lib/nodes";
import { describeProfile, formatOf } from "@/lib/report";
import { collectDropped, oneAtATime, signedIn, uploadAll, type DuplicateChoice, type Pending } from "@/lib/upload";
import { cn } from "@/lib/utils";

/** Marks drags that started on a row, as opposed to files dragged in from the desktop. */
const DRAG_TYPE = "application/x-zugferd-nodes";
const ROOT_NAME = "Rechnungen";
/** How far the pointer has to travel before a press on empty space becomes a selection rectangle. */
const MARQUEE_THRESHOLD = 5;

type SortKey = "name" | "format" | "status" | "size" | "updatedAt" | "uploadedBy";
const COLUMNS: { key: SortKey; label: string; className: string }[] = [
  { key: "name", label: "Name", className: "" },
  { key: "format", label: "Format", className: "hidden @xl:flex" },
  { key: "status", label: "Prüfung", className: "" },
  { key: "size", label: "Größe", className: "justify-end text-right" },
  { key: "updatedAt", label: "Geändert", className: "hidden @2xl:flex" },
  { key: "uploadedBy", label: "Hochgeladen von", className: "hidden @5xl:flex" },
];
// The last column holds the sharing button.
const GRID =
  "grid grid-cols-[minmax(0,1fr)_9rem_5.5rem_1.5rem] @xl:grid-cols-[minmax(0,1fr)_5.5rem_9rem_5.5rem_1.5rem] @2xl:grid-cols-[minmax(0,1fr)_5.5rem_9rem_5.5rem_10rem_1.5rem] @5xl:grid-cols-[minmax(0,1fr)_5.5rem_9rem_5.5rem_10rem_15rem_1.5rem] items-center gap-3 px-4";

/** Who uploaded a file, as the list names it. */
function uploaderLabel(node: Node): string | null {
  return node.uploadedByYou ? "Du" : node.uploadedBy;
}

export const STATUS = {
  einvoice: { label: "E-Rechnung", icon: CircleCheck, color: "text-emerald-600" },
  valid: { label: "Kein EN 16931", icon: TriangleAlert, color: "text-amber-600" },
  invalid: { label: "Ungültig", icon: CircleX, color: "text-red-600" },
} as const;

export const dateFormat = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" });

const DUPLICATE_LABELS: Record<DuplicateChoice, string> = { skip: "Überspringen", replace: "Ersetzen", keep: "Beide behalten" };

/** The name the server gives a second copy, "Rechnung.pdf" → "Rechnung (2).pdf" (or a higher number if that is taken too). */
function keptName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (2)${name.slice(dot)}` : `${name} (2)`;
}

export function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString("de-DE")} kB`;
  return `${(bytes / 1024 / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} MB`;
}

/** ZUGFeRD, XRechnung or Peppol for an invoice, else what kind of file it is. */
function formatLabel(node: Node): string | null {
  return node.type && node.type !== "invoice" ? FILE_TYPE_LABELS[node.type] : formatOf(node.profile);
}

/** The format, for invoices with the exact profile on hover. Hidden where the list is narrow, like its header. */
export function FormatCell({ node }: { node: Node }) {
  const format = formatLabel(node);
  return (
    <div className="hidden whitespace-nowrap @xl:block" title={describeProfile(node.profile)?.name}>
      {node.kind === "file" && (format ?? <span className="text-muted-foreground">–</span>)}
    </div>
  );
}

export function FileManager() {
  // Every folder and file opened is a history entry, so the browser's back button retraces the steps.
  const [{ ordner }, setQuery] = useQueryStates({ ordner: parseAsString, datei: parseAsString }, { history: "push" });
  const queryClient = useQueryClient();
  const listing = useQuery({ queryKey: ["nodes", ordner], queryFn: () => api.list(ordner) });

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "name", descending: false });
  const [deleting, setDeleting] = useState<Node[] | null>(null);
  const [moving, setMoving] = useState<Node[] | null>(null);
  const [sharing, setSharing] = useState<Shareable | null>(null);
  /** Names an upload found in its target folder already, and how to tell the upload what the user chose. Kept after closing, so the closing dialog still shows them. */
  const [duplicates, setDuplicates] = useState<{ names: string[]; answer: (choice: DuplicateChoice | null) => void; open: boolean } | null>(null);
  const [askDuplicates] = useState(() => oneAtATime((names) => new Promise((answer) => setDuplicates({ names, answer, open: true }))));
  const answerDuplicates = (choice: DuplicateChoice | null) => {
    if (!duplicates?.open) return;
    duplicates.answer(choice);
    setDuplicates({ ...duplicates, open: false });
  };
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** A press on empty space: where it started (in scroll content coordinates), what was selected before, where the pointer is now. */
  const marqueeDrag = useRef<{ startX: number; startY: number; x: number; y: number; base: Set<string>; pointerX: number; pointerY: number; active: boolean } | null>(null);
  const swallowClick = useRef(false);

  const [shownFolder, setShownFolder] = useState(ordner);
  if (shownFolder !== ordner) {
    setShownFolder(ordner);
    setSelected(new Set());
    setRenaming(null);
  }

  const items = useMemo(() => {
    const direction = sort.descending ? -1 : 1;
    const compare = (a: Node, b: Node) => {
      // Folders stay on top whatever the sort order.
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      const byName = a.name.localeCompare(b.name, "de", { numeric: true, sensitivity: "base" });
      if (sort.key === "size") return ((a.size ?? 0) - (b.size ?? 0)) * direction || byName;
      if (sort.key === "updatedAt") return a.updatedAt.localeCompare(b.updatedAt) * direction || byName;
      if (sort.key === "format") return (formatLabel(a) ?? "").localeCompare(formatLabel(b) ?? "") * direction || byName;
      if (sort.key === "uploadedBy") return (uploaderLabel(a) ?? "").localeCompare(uploaderLabel(b) ?? "", "de") * direction || byName;
      if (sort.key === "status") return (a.status ?? "").localeCompare(b.status ?? "") * direction || byName;
      return byName * direction;
    };
    return [...(listing.data?.items ?? [])].sort(compare);
  }, [listing.data, sort]);

  const selection = items.filter((item) => selected.has(item.id));
  // At the top, things others shared with you sit in their folder, not yours: only your own can change.
  const folderAccess = listing.data?.access ?? (ordner === null ? "owner" : "view");
  const canAdd = folderAccess !== "view";
  const canChange = (node: Node) => (ordner === null ? node.access === "owner" : canAdd);
  const changeable = selection.length > 0 && selection.every(canChange);
  // The Agents folder stays at the top level, so nothing above it could share it.
  const movable = changeable && !selection.some((node) => node.agent);
  // Nothing in the Agents folder can be shared; the server refuses it too.
  const inAgents = listing.data?.agent ?? false;
  const canShare = (node: Node) => node.access === "owner" && !node.agent && !inAgents;
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["nodes"] });
    queryClient.invalidateQueries({ queryKey: ["folders"] });
  };
  const fail = (error: Error) => toast.error(error.message);

  const createFolder = useMutation({
    mutationFn: () => api.createFolder(ordner, "Neuer Ordner"),
    onSuccess: (node) => {
      refresh();
      setSelected(new Set([node.id]));
      // Straight into renaming, like every desktop file manager.
      setRenaming(node.id);
    },
    onError: fail,
  });
  const rename = useMutation({ mutationFn: ({ id, name }: { id: string; name: string }) => api.rename(id, name), onSuccess: refresh, onError: fail });
  const move = useMutation({
    mutationFn: ({ ids, parentId }: { ids: string[]; parentId: string | null }) => api.move(ids, parentId),
    onSuccess: () => {
      refresh();
      setSelected(new Set());
    },
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (ids: string[]) => api.remove(ids),
    onSuccess: () => {
      refresh();
      setSelected(new Set());
    },
    onError: fail,
  });

  const upload = async (parentId: string | null, pending: Pending[]) => {
    await uploadAll(parentId, pending, signedIn(askDuplicates));
    refresh();
    // A replaced file keeps its id, so the viewer's cached details and content would be the old ones.
    queryClient.invalidateQueries({ queryKey: [ownSource.key] });
  };

  const open = (node: Node) => setQuery(node.kind === "folder" ? { ordner: node.id } : { datei: node.id });

  const select = (node: Node, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    if (event.shiftKey && anchor) {
      const from = items.findIndex((item) => item.id === anchor);
      const to = items.findIndex((item) => item.id === node.id);
      if (from >= 0) {
        setSelected(new Set(items.slice(Math.min(from, to), Math.max(from, to) + 1).map((item) => item.id)));
        return;
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const next = new Set(selected);
      if (!next.delete(node.id)) next.add(node.id);
      setSelected(next);
    } else setSelected(new Set([node.id]));
    setAnchor(node.id);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Typing in a field, an open dialog or an open menu keeps its own keys.
    if (renaming || deleting || moving || sharing || (event.target as HTMLElement).closest("input, textarea, [role=menu], [role=dialog], [role=alertdialog]")) return;
    const single = selection.length === 1 ? selection[0] : null;
    if (event.key === "Enter" && single) open(single);
    else if (event.key === "F2" && single && canChange(single)) setRenaming(single.id);
    else if ((event.key === "Delete" || event.key === "Backspace") && changeable) setDeleting(selection);
    else if (event.key === "Escape") setSelected(new Set());
    else if (event.key === "a" && (event.metaKey || event.ctrlKey)) setSelected(new Set(items.map((item) => item.id)));
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && items.length) {
      const current = items.findIndex((item) => item.id === anchor);
      const next = items[Math.min(items.length - 1, Math.max(0, current + (event.key === "ArrowDown" ? 1 : -1)))];
      select(next, { shiftKey: event.shiftKey, metaKey: false, ctrlKey: false });
      list.current?.querySelector(`[data-row="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
    } else return;
    event.preventDefault();
  };
  // The shortcuts work wherever the focus is, so the handler sits on the window and always sees current state.
  const keyHandler = useRef(onKeyDown);
  useEffect(() => {
    keyHandler.current = onKeyDown;
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyHandler.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const startMarquee = (event: React.PointerEvent) => {
    // Touch scrolls the list; the rectangle is for the mouse. Names and controls keep their own drag and click.
    if (event.pointerType !== "mouse" || event.button !== 0 || renaming) return;
    if ((event.target as HTMLElement).closest("[draggable=true], button, input, [role=checkbox]")) return;
    const container = list.current!;
    const box = container.getBoundingClientRect();
    marqueeDrag.current = {
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX - box.left + container.scrollLeft,
      y: event.clientY - box.top + container.scrollTop,
      // Ctrl, Cmd and Shift add to the selection, as with clicks.
      base: event.ctrlKey || event.metaKey || event.shiftKey ? new Set(selected) : new Set(),
      pointerX: event.clientX,
      pointerY: event.clientY,
      active: false,
    };
  };

  useEffect(() => {
    let frame = 0;
    // Runs every frame while the rectangle is up, so it also follows when the list scrolls under a still pointer.
    const update = () => {
      const drag = marqueeDrag.current;
      const container = list.current;
      if (!drag?.active || !container) return;
      const box = container.getBoundingClientRect();
      const edge = 40;
      if (drag.pointerY < box.top + edge) container.scrollTop -= Math.ceil((box.top + edge - drag.pointerY) / 3);
      else if (drag.pointerY > box.bottom - edge) container.scrollTop += Math.ceil((drag.pointerY - box.bottom + edge) / 3);

      const x = Math.min(Math.max(drag.pointerX, box.left), box.right) - box.left + container.scrollLeft;
      const y = Math.min(Math.max(drag.pointerY, box.top), box.bottom) - box.top + container.scrollTop;
      const top = Math.min(y, drag.y);
      const bottom = Math.max(y, drag.y);
      setMarquee({ left: Math.min(x, drag.x), top, width: Math.abs(x - drag.x), height: bottom - top });

      // Rows count by height only: it is a list, so a rectangle in the margin beside the rows still selects them.
      const next = new Set(drag.base);
      for (const row of container.querySelectorAll<HTMLElement>("[data-row]")) {
        const rect = row.getBoundingClientRect();
        const rowTop = rect.top - box.top + container.scrollTop;
        if (rowTop < bottom && rowTop + rect.height > top) next.add(row.dataset.row!);
      }
      setSelected((current) => (current.size === next.size && [...next].every((id) => current.has(id)) ? current : next));
      frame = requestAnimationFrame(update);
    };
    const move = (event: PointerEvent) => {
      const drag = marqueeDrag.current;
      if (!drag) return;
      drag.pointerX = event.clientX;
      drag.pointerY = event.clientY;
      if (drag.active || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < MARQUEE_THRESHOLD) return;
      drag.active = true;
      frame = requestAnimationFrame(update);
    };
    const end = (event: PointerEvent) => {
      const drag = marqueeDrag.current;
      if (drag?.active) {
        // A quick drag can end before the next frame; count the rows up to where the pointer was released.
        cancelAnimationFrame(frame);
        if (event.type === "pointerup") {
          drag.pointerX = event.clientX;
          drag.pointerY = event.clientY;
          update();
          cancelAnimationFrame(frame);
        }
        setMarquee(null);
        // The click that follows the release would open the row under the pointer or clear the selection.
        swallowClick.current = true;
        setTimeout(() => (swallowClick.current = false));
      }
      marqueeDrag.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, []);

  /** Shared by folder rows, breadcrumbs and the list itself: accepts rows dragged within the app and files from outside. */
  const dropProps = (targetId: string | null, key: string, accepts = true) => ({
    onDragOver: (event: React.DragEvent) => {
      // A folder you may only look at takes nothing. The server checks again.
      if (!accepts) return;
      const internal = event.dataTransfer.types.includes(DRAG_TYPE);
      if (!internal && !event.dataTransfer.types.includes("Files")) return;
      // Dropping rows onto the folder they are already in would do nothing.
      if (internal && targetId === ordner) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = internal ? "move" : "copy";
      setDropTarget(key);
    },
    onDragLeave: () => setDropTarget((current) => (current === key ? null : current)),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setDropTarget(null);
      const ids = event.dataTransfer.getData(DRAG_TYPE);
      if (ids) move.mutate({ ids: ids.split(",").filter((id) => id !== targetId), parentId: targetId });
      else collectDropped(event.dataTransfer).then((pending) => upload(targetId, pending));
    },
  });

  const path = listing.data?.path ?? [];
  const crumbs = [{ id: null as string | null, name: ROOT_NAME }, ...path];
  const single = selection.length === 1 ? selection[0] : null;
  // Only the owner shares, as with rows. The root has no crumb, so nothing to share there.
  const current = path.at(-1);
  const here: Shareable | null = current && folderAccess === "owner" && !inAgents ? { ...current, kind: "folder" } : null;

  return (
    <main className="flex h-dvh flex-col">
      <input
        ref={fileInput}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          upload(ordner, [...(event.target.files ?? [])].map((file) => ({ file, dirs: [] })));
          event.target.value = "";
        }}
      />

      <header className="shrink-0 border-b">
        <div className="mx-auto flex h-12 w-full max-w-6xl items-center gap-2 px-3">
        <Logo className="size-6 shrink-0" />
        {ordner !== null && (
          // One level up. The path only shows folders you can open, so this never leads somewhere closed.
          <Button variant="ghost" size="icon-sm" aria-label="Eine Ebene hoch" title="Eine Ebene hoch" onClick={() => setQuery({ ordner: crumbs.at(-2)?.id ?? null })}>
            <ArrowUp />
          </Button>
        )}
        <nav aria-label="Pfad" className="flex min-w-0 flex-1 items-center gap-0.5 text-sm">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            const key = `crumb:${crumb.id}`;
            const button = (
                <button
                  type="button"
                  aria-current={last ? "page" : undefined}
                  onClick={() => setQuery({ ordner: crumb.id })}
                  {...dropProps(crumb.id, key, crumb.id !== ordner || canAdd)}
                  className={cn(
                    "truncate rounded-md px-1.5 py-1 hover:bg-muted",
                    last ? "font-medium" : "text-muted-foreground",
                    dropTarget === key && "bg-primary/10 ring-2 ring-primary",
                  )}
                >
                  {crumb.name}
                </button>
            );
            return (
              <div key={key} className="flex min-w-0 items-center gap-0.5">
                {index > 0 && <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
                {/* The folder you are in can be renamed right here. The root is not a folder of its own. */}
                {/* Someone a folder is shared with works inside it but cannot rename the shared folder itself. */}
                {last && crumb.id && (folderAccess === "owner" || (folderAccess === "edit" && index > 1)) ? (
                  <EditableName name={crumb.name} kind="folder" onRename={(name) => rename.mutate({ id: crumb.id!, name })}>
                    {button}
                  </EditableName>
                ) : (
                  button
                )}
              </div>
            );
          })}
          {!canAdd && (
            <Badge variant="secondary" className="ml-1.5">
              <Eye /> Nur ansehen
            </Badge>
          )}
          {inAgents && (
            <Badge variant="secondary" className="ml-1.5" title="Hier legen Agents wie Claude Code Dateien ab. Nur du siehst sie, teilen lässt sich hier nichts.">
              <Bot /> Nicht teilbar
            </Badge>
          )}
        </nav>

        {selection.length > 0 ? (
          <>
            <span className="text-sm text-muted-foreground tabular-nums">{selection.length} ausgewählt</span>
            {single && canShare(single) && (
              <Button variant="outline" size="sm" onClick={() => setSharing(single)}>
                <Share2 /> Teilen
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => download(selection.map((node) => node.id))}>
              <Download /> Herunterladen
            </Button>
            {changeable && (
              <>
                {movable && (
                  <Button variant="outline" size="sm" onClick={() => setMoving(selection)}>
                    <FolderInput /> Verschieben
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => setDeleting(selection)}>
                  <Trash2 /> Löschen
                </Button>
              </>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Auswahl aufheben" onClick={() => setSelected(new Set())}>
              <X />
            </Button>
          </>
        ) : (
          canAdd && (
            <>
              {here && (
                <Button variant="outline" size="sm" onClick={() => setSharing(here)}>
                  <Share2 /> Teilen
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => createFolder.mutate()}>
                <FolderPlus /> Neuer Ordner
              </Button>
              <Button size="sm" onClick={() => fileInput.current?.click()}>
                <Upload /> Hochladen
              </Button>
            </>
          )
        )}
        <UserMenu />
        </div>
      </header>

      <ContextMenu>
        <ContextMenuTrigger
          render={
            <div
              ref={list}
              onPointerDown={startMarquee}
              onClickCapture={(event) => {
                if (!swallowClick.current) return;
                swallowClick.current = false;
                event.stopPropagation();
              }}
              onClick={(event) => {
                if (!(event.target as HTMLElement).closest("[data-row]")) setSelected(new Set());
              }}
              onContextMenu={(event) => {
                if (!(event.target as HTMLElement).closest("[data-row]")) setSelected(new Set());
              }}
              {...dropProps(ordner, "list", canAdd)}
              className={cn("relative min-h-0 flex-1 overflow-auto outline-none select-none", dropTarget === "list" && "bg-primary/5 ring-2 ring-primary ring-inset")}
            />
          }
        >
          {marquee && <div aria-hidden className="pointer-events-none absolute z-20 rounded-sm border border-primary/60 bg-primary/10" style={marquee} />}
          <div className="@container mx-auto w-full max-w-6xl">
          <div role="row" className={cn(GRID, "sticky top-0 z-10 h-9 border-b bg-background text-xs text-muted-foreground")}>
            {COLUMNS.map((column) => {
              const sortButton = (
                <button
                  key={column.key}
                  type="button"
                  onClick={() => setSort((current) => ({ key: column.key, descending: current.key === column.key && !current.descending }))}
                  className={cn("flex items-center gap-1 hover:text-foreground", column.className)}
                >
                  {column.label}
                  {sort.key === column.key && (sort.descending ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />)}
                </button>
              );
              if (column.key !== "name") return sortButton;
              return (
                <div key={column.key} className="flex min-w-0 items-center gap-2.5">
                  <Checkbox
                    checked={items.length > 0 && selection.length === items.length}
                    indeterminate={selection.length > 0 && selection.length < items.length}
                    disabled={!items.length}
                    aria-label="Alle auswählen"
                    // The list clears the selection on clicks outside rows.
                    onClick={(event) => event.stopPropagation()}
                    onCheckedChange={(checked) => setSelected(checked ? new Set(items.map((item) => item.id)) : new Set())}
                  />
                  {sortButton}
                </div>
              );
            })}
            <span className="sr-only">Freigabe</span>
          </div>

          {items.map((node) => {
            const isSelected = selected.has(node.id);
            const status = node.status ? STATUS[node.status] : null;
            const key = `row:${node.id}`;
            return (
              <div
                key={node.id}
                role="row"
                data-row={node.id}
                aria-selected={isSelected}
                // A plain click opens; Ctrl, Cmd and Shift clicks select, as does the checkbox.
                onClick={(event) => (event.shiftKey || event.metaKey || event.ctrlKey ? select(node, event) : open(node))}
                onContextMenu={() => {
                  if (!isSelected) {
                    setSelected(new Set([node.id]));
                    setAnchor(node.id);
                  }
                }}
                {...(node.kind === "folder" ? dropProps(node.id, key, node.access !== "view") : {})}
                className={cn(
                  GRID,
                  "h-10 cursor-pointer border-b text-sm select-none",
                  isSelected ? "bg-primary/10" : "hover:bg-muted/50",
                  dropTarget === key && "bg-primary/10 ring-2 ring-primary ring-inset",
                )}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Checkbox
                    checked={isSelected}
                    aria-label={`${node.name} auswählen`}
                    onClick={(event) => {
                      event.stopPropagation();
                      select(node, { shiftKey: event.shiftKey, metaKey: true, ctrlKey: false });
                    }}
                  />
                  {/* Dragging the icon or name moves the row; dragging anywhere else in the row draws a selection rectangle. */}
                  <div
                    draggable={renaming !== node.id && canChange(node) && !node.agent}
                    onDragStart={(event) => {
                      const ids = isSelected ? [...selected] : [node.id];
                      if (!isSelected) setSelected(new Set(ids));
                      event.dataTransfer.setData(DRAG_TYPE, ids.join(","));
                      event.dataTransfer.effectAllowed = "move";
                    }}
                    className={cn("flex min-w-0 items-center gap-2.5", renaming === node.id && "flex-1")}
                  >
                  {node.agent ? (
                    <Bot className="size-4 shrink-0 text-sky-600" aria-label="Agents-Ordner" />
                  ) : node.kind === "folder" ? (
                    <Folder className="size-4 shrink-0 fill-sky-500/20 text-sky-600" />
                  ) : (
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  {renaming === node.id ? (
                    <RenameInput
                      name={node.name}
                      kind={node.kind}
                      onDone={(name) => {
                        setRenaming(null);
                        if (name && name.trim() !== node.name) rename.mutate({ id: node.id, name: name.trim() });
                      }}
                    />
                  ) : (
                    <span className="truncate">{node.name}</span>
                  )}
                  </div>
                </div>
                <FormatCell node={node} />
                <div className="flex items-center gap-1.5 whitespace-nowrap">
                  {status && (
                    <>
                      <status.icon className={cn("size-4 shrink-0", status.color)} /> {status.label}
                    </>
                  )}
                  {node.kind === "file" && !status && <span className="text-muted-foreground">{node.type === "invoice" ? "Nicht geprüft" : "–"}</span>}
                </div>
                <div className="text-right text-muted-foreground tabular-nums">{node.size !== null && formatSize(node.size)}</div>
                <div className="hidden whitespace-nowrap text-muted-foreground @2xl:block">{dateFormat.format(new Date(node.updatedAt))}</div>
                <div className="hidden truncate text-muted-foreground @5xl:block" title={node.uploadedBy ?? undefined}>
                  {node.kind === "file" && (uploaderLabel(node) ?? "–")}
                </div>
                <div className="flex justify-end">
                  {node.shared && (
                    <button
                      type="button"
                      title="Geteilt"
                      aria-label={`Freigaben von ${node.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setSharing(node);
                      }}
                      className="rounded p-0.5 text-sky-600 hover:bg-muted"
                    >
                      <Users className="size-4" />
                    </button>
                  )}
                  {ordner === null && node.owner && (
                    <span
                      role="img"
                      title={`Geteilt von ${node.owner}${node.access === "view" ? ", nur ansehen" : ""}`}
                      aria-label={`Geteilt von ${node.owner}${node.access === "view" ? ", nur ansehen" : ""}`}
                      className="p-0.5 text-muted-foreground"
                    >
                      <Users className="size-4" />
                    </span>
                  )}
                </div>
              </div>
            );
          })}

          {listing.isSuccess && items.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-6 py-24 text-center text-sm text-muted-foreground">
              {canAdd ? (
                <>
                  <Upload className="size-8" strokeWidth={1.5} />
                  <p>Rechnungen, IDocs und andere Textdateien hierher ziehen</p>
                </>
              ) : (
                <p>Dieser Ordner ist leer</p>
              )}
            </div>
          )}
          {listing.isError && (
            <div className="flex flex-col items-center gap-3 px-6 py-24 text-center text-sm">
              <p>{listing.error.message}</p>
              <Button variant="outline" size="sm" onClick={() => setQuery({ ordner: null })}>
                Zu {ROOT_NAME}
              </Button>
            </div>
          )}
          </div>
        </ContextMenuTrigger>

        <ContextMenuContent className="min-w-48">
          {selection.length === 0 ? (
            canAdd && (
            <>
              <ContextMenuItem onClick={() => createFolder.mutate()}>
                <FolderPlus /> Neuer Ordner
              </ContextMenuItem>
              <ContextMenuItem onClick={() => fileInput.current?.click()}>
                <Upload /> Dateien hochladen
              </ContextMenuItem>
              {here && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem onClick={() => setSharing(here)}>
                    <Share2 /> „{here.name}“ teilen
                  </ContextMenuItem>
                </>
              )}
            </>
            )
          ) : (
            <>
              {single && (
                <ContextMenuItem onClick={() => open(single)}>
                  {single.kind === "folder" ? <Folder /> : <FileText />} Öffnen
                </ContextMenuItem>
              )}
              <ContextMenuItem onClick={() => download(selection.map((node) => node.id))}>
                <Download /> Herunterladen
              </ContextMenuItem>
              {single && canShare(single) && (
                <ContextMenuItem onClick={() => setSharing(single)}>
                  <Share2 /> Teilen
                </ContextMenuItem>
              )}
              {changeable && (
                <>
                  <ContextMenuSeparator />
                  {single && (
                    <ContextMenuItem onClick={() => setRenaming(single.id)}>
                      <PenLine /> Umbenennen
                    </ContextMenuItem>
                  )}
                  {movable && (
                    <ContextMenuItem onClick={() => setMoving(selection)}>
                      <FolderInput /> Verschieben
                    </ContextMenuItem>
                  )}
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" onClick={() => setDeleting(selection)}>
                    <Trash2 /> Löschen
                  </ContextMenuItem>
                </>
              )}
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>

      <AlertDialog open={deleting !== null} onOpenChange={(isOpen) => !isOpen && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleting?.length === 1 ? `„${deleting[0].name}“ löschen?` : `${deleting?.length} Elemente löschen?`}</AlertDialogTitle>
            {deleting?.some((node) => node.kind === "folder") && <AlertDialogDescription>Ordner werden mit allem gelöscht, was darin liegt.</AlertDialogDescription>}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (deleting) remove.mutate(deleting.map((node) => node.id));
                setDeleting(null);
              }}
            >
              Löschen
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={duplicates?.open ?? false}
        onOpenChange={(isOpen) => !isOpen && answerDuplicates(null)}
      >
        <AlertDialogContent className="data-[size=default]:sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {duplicates?.names.length === 1 ? `„${duplicates.names[0]}“ gibt es hier schon` : `${duplicates?.names.length} Dateien gibt es hier schon`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {duplicates && duplicates.names.length > 1
                ? "Überspringen lädt diese Dateien nicht hoch. Ersetzen tauscht den Inhalt der vorhandenen aus, Name und Freigaben bleiben. Beide behalten speichert die neuen zusätzlich mit einer Nummer im Namen,"
                : "Überspringen lädt die neue Datei nicht hoch. Ersetzen tauscht den Inhalt der vorhandenen aus, Name und Freigaben bleiben. Beide behalten speichert die neue zusätzlich mit einer Nummer im Namen,"}{" "}
              etwa „{keptName(duplicates?.names[0] ?? "")}“.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {duplicates && duplicates.names.length > 1 && (
            <ul className="max-h-40 overflow-y-auto rounded-md border px-3 py-2 text-sm">
              {duplicates.names.map((name) => (
                <li key={name} className="truncate">
                  {name}
                </li>
              ))}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Abbrechen</AlertDialogCancel>
            {(["skip", "replace", "keep"] as const).map((choice) => (
              <AlertDialogAction
                key={choice}
                variant={choice === "keep" ? "default" : choice === "replace" ? "destructive" : "outline"}
                onClick={() => answerDuplicates(choice)}
              >
                {DUPLICATE_LABELS[choice]}
              </AlertDialogAction>
            ))}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {sharing && <ShareDialog node={sharing} onClose={() => setSharing(null)} />}

      {moving && (
        <MoveDialog
          nodes={moving}
          rootName={ROOT_NAME}
          onClose={() => setMoving(null)}
          onMove={(parentId) => {
            move.mutate({ ids: moving.map((node) => node.id), parentId });
            setMoving(null);
          }}
        />
      )}
    </main>
  );
}

