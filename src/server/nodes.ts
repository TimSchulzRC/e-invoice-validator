import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { fileType, isPdf, type FileType } from "@/lib/file-type";
import { MAX_FILE_BYTES, nameSchema, type Access, type Crumb, type FileDetails, type Folder, type Listing, type Node } from "@/lib/nodes";
import type { Report } from "@/lib/report";
import { db, type NodeStatus } from "./db";
import { HttpError } from "./http";
import { deleteObjects, getObject, putObject } from "./storage";
import { statusOf, validate } from "./validate";

/*
 * Every node belongs to one user, the owner of its top folder. Nobody else sees it unless the owner
 * shares it (table permission) with everyone or with chosen people, to view or to edit. A share on a
 * folder covers everything inside. Admins have no extra access to files.
 *
 * Calls for signed-in users take the user's id first and check access themselves. Calls without it
 * (children, details, content, pathTo, tree) are for public links, which check access in shares.ts.
 *
 * Each user can have one Agents folder (node.agent) at their top level, where MCP clients upload.
 * Neither it nor anything inside it can be shared, by permission or by link, and it never moves, so
 * nothing above it can share it either. Only its owner ever sees what is inside.
 */

const COLUMNS = ["node.id", "node.parent_id", "node.kind", "node.name", "node.size", "node.type", "node.status", "node.updated_at", "node.owner_id", "node.created_by", "node.uploaded_by", "node.agent"] as const;
/** Only the profile of the stored report, so listings don't load whole reports. */
const PROFILE = sql<string | null>`node.report->>'profile'`.as("profile");
type Row = {
  id: string;
  parent_id: string | null;
  kind: "folder" | "file";
  name: string;
  size: number | string | null;
  type: FileType | null;
  status: Node["status"];
  profile: string | null;
  updated_at: Date;
  owner_id: string;
  created_by: string | null;
  uploaded_by: string | null;
  agent: boolean;
  owner_email?: string | null;
  shared?: boolean;
  /** The strongest permission the user holds on this very node: true edit, false view, null none. */
  own_edit?: boolean | null;
};

const RANK: Record<Access, number> = { view: 1, edit: 2, owner: 3 };

/*
 * Every recursive walk up or down the tree carries Postgres' CYCLE clause. Moves cannot create a
 * cycle (see move), but if one ever slipped in, a walk without it would keep a query and its
 * connection busy forever. Rows marked is_cycle repeat a node already visited and are left out.
 */

/** A name as one path segment in a zip: never a separator, never "." or "..". Matches zipSegment in SQL. */
export const zipSegmentSql = (column: string) => sql.raw(`(case when ${column} in ('.', '..') then '_' else translate(${column}, '/\\', '__') end)`);
export function zipSegment(name: string) {
  return name === "." || name === ".." ? "_" : name.replace(/[/\\]/g, "_");
}
const NOT_FOUND = "Nicht gefunden";

function stronger(a: Access | null, b: Access | null): Access | null {
  if (!a) return b;
  if (!b) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

function grantOf(edit: boolean | null | undefined): Access | null {
  return edit === true ? "edit" : edit === false ? "view" : null;
}

/** A node as a public link visitor sees it: no owner, no sharing state, no uploader. */
export function toNode(row: Row): Node {
  return {
    id: row.id,
    parentId: row.parent_id,
    kind: row.kind,
    name: row.name,
    size: row.size === null ? null : Number(row.size),
    // Files from before the column existed are all PDF or XML invoices.
    type: row.kind === "file" ? (row.type ?? "invoice") : null,
    status: row.status,
    profile: row.profile,
    updatedAt: row.updated_at.toISOString(),
    shared: false,
    access: "view",
    ownerId: "",
    owner: null,
    uploadedBy: null,
    uploadedByYou: false,
    agent: row.agent,
  };
}

/** A node as a signed-in user sees it. inherited is their access to the folder it lies in. */
function toUserNode(row: Row, userId: string, inherited: Access | null): Node {
  const mine = row.owner_id === userId;
  return {
    ...toNode(row),
    shared: mine && (row.shared ?? false),
    access: mine ? "owner" : (stronger(inherited, grantOf(row.own_edit)) ?? "view"),
    ownerId: row.owner_id,
    owner: mine ? null : (row.owner_email ?? null),
    uploadedBy: row.kind === "file" ? row.uploaded_by : null,
    uploadedByYou: row.kind === "file" && row.created_by === userId,
  };
}

/** Kysely or a transaction, for checks that must run on the connection of a turn (see ownerTurn). */
type Executor = ReturnType<typeof db>;

export async function find(id: string, executor: Executor = db()) {
  const row = await executor.selectFrom("node").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row) throw new HttpError(404, NOT_FOUND);
  return row;
}

/** The permission filter for one user: shared with them by name or with everyone. */
const forUser = (userId: string) => sql<boolean>`(permission.user_id = ${userId} or permission.user_id is null)`;

/** What the user may do with this node: owner, else the strongest share on it or any folder above it. */
export async function accessTo(userId: string, id: string, executor: Executor = db()) {
  const row = await find(id, executor);
  if (row.owner_id === userId) return { row, access: "owner" as Access };
  const { rows } = await sql<{ can_edit: boolean | null }>`
    with recursive up as (
      select id, parent_id from node where id = ${id}
      union all
      select n.id, n.parent_id from node n join up on n.id = up.parent_id
    ) cycle id set is_cycle using visited
    select bool_or(permission.can_edit) as can_edit from up join permission on permission.node_id = up.id and ${forUser(userId)}
  `.execute(executor);
  return { row, access: grantOf(rows[0]?.can_edit) };
}

const DENIED: Record<Access, string> = {
  view: NOT_FOUND,
  edit: "Hier darfst du nur ansehen",
  owner: "Das darf nur, wem der Ordner gehört",
};

/**
 * Throws unless the user has at least the given access. Without any access the node does not exist
 * for them (404), so ids of other people's files reveal nothing.
 */
export async function requireAccess(userId: string, id: string, need: Access, executor: Executor = db()) {
  const result = await accessTo(userId, id, executor);
  if (!result.access) throw new HttpError(404, NOT_FOUND);
  if (RANK[result.access] < RANK[need]) throw new HttpError(403, DENIED[need]);
  return { row: result.row, access: result.access };
}

/**
 * Renaming, moving and deleting change the folder a node lies in, so they need edit rights on that
 * folder. Someone a folder is shared with can work inside it but cannot rename or remove the folder itself.
 */
async function requireChange(userId: string, id: string, executor: Executor = db()) {
  const { row, access } = await requireAccess(userId, id, "view", executor);
  if (access === "owner") return row;
  const parent = row.parent_id ? await accessTo(userId, row.parent_id, executor) : null;
  if (!parent?.access || RANK[parent.access] < RANK.edit) throw new HttpError(403, row.parent_id ? DENIED.edit : DENIED.owner);
  return row;
}

/** The folder new things go into, and who will own them. null is the user's own top level. */
async function target(userId: string, parentId: string | null, executor: Executor = db()) {
  if (parentId === null) return { ownerId: userId };
  const { row } = await requireAccess(userId, parentId, "edit", executor);
  if (row.kind !== "folder") throw new HttpError(400, "Ziel ist kein Ordner");
  return { ownerId: row.owner_id };
}

/** The folders from the root down to the given node, the node itself last. */
export async function pathTo(id: string | null): Promise<Crumb[]> {
  if (id === null) return [];
  const { rows } = await sql<Crumb & { depth: number }>`
    with recursive up as (
      select id, parent_id, name, 0 as depth from node where id = ${id}
      union all
      select n.id, n.parent_id, n.name, up.depth + 1 from node n join up on n.id = up.parent_id
    ) cycle id set is_cycle using visited
    select id, name, depth from up where not is_cycle order by depth desc
  `.execute(db());
  return rows.map(({ id, name }) => ({ id, name }));
}

/** The path as the user sees it: someone else's folders start at the top-most folder shared with them. */
export async function visiblePath(userId: string, id: string | null, ownerId: string): Promise<Crumb[]> {
  const path = await pathTo(id);
  if (ownerId === userId || !path.length) return path;
  const granted = await db()
    .selectFrom("permission")
    .select("node_id")
    .where("node_id", "in", path.map((crumb) => crumb.id))
    .where(forUser(userId))
    .execute();
  const ids = new Set(granted.map((row) => row.node_id));
  const start = path.findIndex((crumb) => ids.has(crumb.id));
  return start < 0 ? [] : path.slice(start);
}

/** Nodes with everything a listing shows: owner address, sharing state and the user's own permission. */
function rows(userId: string) {
  return db()
    .selectFrom("node")
    .innerJoin("user as owner", "owner.id", "node.owner_id")
    .select(COLUMNS)
    .select(PROFILE)
    .select("owner.email as owner_email")
    .select(
      sql<boolean>`exists (select 1 from share where share.node_id = node.id and (share.expires_on is null or share.expires_on >= current_date))
        or exists (select 1 from permission where permission.node_id = node.id)`.as("shared"),
    )
    .select(sql<boolean | null>`(select bool_or(permission.can_edit) from permission where permission.node_id = node.id and ${forUser(userId)})`.as("own_edit"));
}

/** The children of a folder, for public links. */
export async function children(parentId: string): Promise<Node[]> {
  const found = await db().selectFrom("node").select(COLUMNS).select(PROFILE).where("parent_id", "=", parentId).execute();
  return found.map(toNode);
}

/**
 * The user's top level: their own top folders and files, plus what others shared with them. A shared
 * node appears only once, at the highest point shared with the user.
 */
async function top(userId: string): Promise<Node[]> {
  const own = await rows(userId).where("node.parent_id", "is", null).where("node.owner_id", "=", userId).execute();
  const { rows: entryIds } = await sql<{ id: string }>`
    select distinct n.id from node n
    join permission on permission.node_id = n.id and ${forUser(userId)}
    where n.owner_id <> ${userId}
      and not exists (
        with recursive up as (
          select parent_id as id from node where id = n.id
          union all
          select m.parent_id from node m join up on m.id = up.id
        ) cycle id set is_cycle using visited
        select 1 from up join permission q on q.node_id = up.id and (q.user_id = ${userId} or q.user_id is null)
      )
  `.execute(db());
  const shared = entryIds.length ? await rows(userId).where("node.id", "in", entryIds.map((row) => row.id)).execute() : [];
  // Their parent is out of the user's sight, so in this view these sit at the top.
  return [...own.map((row) => toUserNode(row, userId, null)), ...shared.map((row) => ({ ...toUserNode(row, userId, null), parentId: null }))];
}

export async function list(userId: string, parentId: string | null): Promise<Listing> {
  if (parentId === null) return { path: [], access: "owner", agent: false, items: await top(userId) };
  const { row, access } = await requireAccess(userId, parentId, "view");
  if (row.kind !== "folder") throw new HttpError(400, "Ziel ist kein Ordner");
  const found = await rows(userId).where("node.parent_id", "=", parentId).execute();
  return {
    path: await visiblePath(userId, parentId, row.owner_id),
    access,
    agent: await inAgentFolder(parentId),
    items: found.map((child) => toUserNode(child, userId, access)),
  };
}

/** The name the Agents folder gets when it is created. The owner may rename it; it stays the Agents folder. */
const AGENT_FOLDER_NAME = "Agents";

/** Whether the node is an Agents folder or lies inside one. */
export async function inAgentFolder(id: string, executor: Executor = db()): Promise<boolean> {
  const { rows: found } = await sql<{ inside: boolean | null }>`
    with recursive up as (
      select id, parent_id, agent from node where id = ${id}
      union all
      select n.id, n.parent_id, n.agent from node n join up on n.id = up.parent_id
    ) cycle id set is_cycle using visited
    select bool_or(agent) as inside from up
  `.execute(executor);
  return found[0]?.inside ?? false;
}

/** For sharing with colleagues and by link: nothing in an Agents folder may leave its owner. Run it in ownerTurn. */
export async function requireShareable(id: string, executor: Executor) {
  if (await inAgentFolder(id, executor)) throw new HttpError(400, "Der Agents-Ordner und was darin liegt lassen sich nicht teilen");
}

/**
 * Moves and new shares in one person's files take turns. Checks that depend on where a node lies
 * (not into itself, nothing shared into the Agents folder) run inside the turn, so a move running
 * at the same time cannot make them stale before the write.
 */
export function ownerTurn<T>(ownerId: string, run: (trx: Executor) => Promise<T>): Promise<T> {
  return db()
    .transaction()
    .execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext(${`move:${ownerId}`}))`.execute(trx);
      return run(trx);
    });
}

/** The user's Agents folder, created at their top level the first time it is needed. */
export async function agentFolder(userId: string): Promise<string> {
  return db()
    .transaction()
    .execute(async (trx) => {
      // Two uploads at once must not both find no folder and create two.
      await sql`select pg_advisory_xact_lock(hashtext(${`agent:${userId}`}))`.execute(trx);
      const existing = await trx.selectFrom("node").select("id").where("owner_id", "=", userId).where("agent", "=", true).executeTakeFirst();
      if (existing) return existing.id;
      const { id } = await trx
        .insertInto("node")
        .values({ parent_id: null, kind: "folder", name: await freeName(null, userId, AGENT_FOLDER_NAME, trx), created_by: userId, owner_id: userId, agent: true })
        .returning("id")
        .executeTakeFirstOrThrow();
      return id;
    });
}

/**
 * The folders the user can move things into: their own, and those inside folders shared with them
 * for editing. A shared folder whose parent they cannot see shows at the top.
 */
export async function folders(userId: string): Promise<Folder[]> {
  const { rows: found } = await sql<{ id: string; parent_id: string | null; name: string; owner_id: string; owner_email: string }>`
    with recursive editable as (
      select n.id from node n
      join permission on permission.node_id = n.id and permission.can_edit and ${forUser(userId)}
      where n.kind = 'folder' and n.owner_id <> ${userId}
      union
      select n.id from node n join editable on n.parent_id = editable.id where n.kind = 'folder'
    )
    select n.id, n.parent_id, n.name, n.owner_id, owner.email as owner_email
    from node n join "user" owner on owner.id = n.owner_id
    where n.kind = 'folder' and (n.owner_id = ${userId} or n.id in (select id from editable))
    order by n.name
  `.execute(db());
  const ids = new Set(found.map((row) => row.id));
  return found.map((row) => ({
    id: row.id,
    parentId: row.parent_id && ids.has(row.parent_id) ? row.parent_id : null,
    name: row.name,
    ownerId: row.owner_id,
    owner: row.owner_id === userId ? null : row.owner_email,
  }));
}

/** A file and its report, for public links. */
export async function details(id: string): Promise<FileDetails> {
  const row = await find(id);
  if (row.kind !== "file") throw new HttpError(400, "Kein Dokument");
  return { node: toNode({ ...row, profile: row.report?.profile ?? null }), path: await pathTo(row.parent_id), report: row.report };
}

export async function fileFor(userId: string, id: string): Promise<FileDetails> {
  const { row, access } = await requireAccess(userId, id, "view");
  if (row.kind !== "file") throw new HttpError(400, "Kein Dokument");
  const listed = await rows(userId).where("node.id", "=", id).executeTakeFirstOrThrow();
  const path = await visiblePath(userId, row.parent_id, row.owner_id);
  // The viewer's back button goes to the parent, which must be a folder the user can see.
  const node = { ...toUserNode(listed, userId, access), parentId: path.at(-1)?.id ?? null };
  return { node, path, report: row.report };
}

export type FileFilter = { folderId?: string; name?: string; status?: NodeStatus | "unchecked"; type?: FileType; limit: number };

/**
 * Files the user can see, newest first: their own, and everything inside what is shared with them.
 * With folderId only those below that folder. For the MCP server, which has no file tree to click through.
 */
export async function findFor(userId: string, filter: FileFilter): Promise<{ node: Node; path: Crumb[] }[]> {
  let start;
  if (filter.folderId) {
    const { row } = await requireAccess(userId, filter.folderId, "view");
    if (row.kind !== "folder") throw new HttpError(400, "Ziel ist kein Ordner");
    start = sql`select id from node where parent_id = ${filter.folderId}`;
  } else {
    start = sql`select id from node where owner_id = ${userId} union select node_id from permission where ${forUser(userId)}`;
  }
  const { rows: found } = await sql<{ id: string }>`
    with recursive visible as (
      select id from (${start}) as seeds
      union
      select n.id from node n join visible on n.parent_id = visible.id
    )
    select n.id from node n join visible on visible.id = n.id
    where n.kind = 'file'
      ${filter.name ? sql`and n.name ilike ${`%${filter.name.replace(/[\\%_]/g, "\\$&")}%`}` : sql``}
      ${filter.status === "unchecked" ? sql`and n.status is null and coalesce(n.type, 'invoice') = 'invoice'` : filter.status ? sql`and n.status = ${filter.status}` : sql``}
      ${filter.type ? sql`and coalesce(n.type, 'invoice') = ${filter.type}` : sql``}
    order by n.updated_at desc, n.name
    limit ${filter.limit}
  `.execute(db());
  if (!found.length) return [];
  const listed = await rows(userId).where("node.id", "in", found.map((row) => row.id)).orderBy("node.updated_at", "desc").orderBy("node.name").execute();
  const results = await Promise.all(
    listed.map(async (row) => {
      // Checked again: a share may have ended since the search.
      const { access } = await accessTo(userId, row.id);
      if (!access) return null;
      const path = await visiblePath(userId, row.parent_id, row.owner_id);
      return { node: { ...toUserNode(row, userId, access), parentId: path.at(-1)?.id ?? null }, path };
    }),
  );
  return results.filter((result) => result !== null);
}

/** "Rechnung.pdf" becomes "Rechnung (2).pdf" if the folder already has one. Top levels are per owner. */
export async function freeName(parentId: string | null, ownerId: string, wanted: string, executor: ReturnType<typeof db> = db()): Promise<string> {
  const found = await siblings(parentId, ownerId, executor).select("name").execute();
  return unused(wanted, new Set(found.map((s) => s.name.toLowerCase())));
}

/** The nodes directly in a folder. Top levels are per owner. */
function siblings(parentId: string | null, ownerId: string, executor: ReturnType<typeof db> = db()) {
  const query = executor.selectFrom("node");
  return parentId === null ? query.where("parent_id", "is", null).where("owner_id", "=", ownerId) : query.where("parent_id", "=", parentId);
}

/** The wanted name, or the first "name (n).ext" not in taken (lower case). */
function unused(wanted: string, taken: Set<string>): string {
  if (!taken.has(wanted.toLowerCase())) return wanted;
  const dot = wanted.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})${extension}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

async function listed(userId: string, id: string): Promise<Node> {
  const row = await rows(userId).where("node.id", "=", id).executeTakeFirstOrThrow();
  return toUserNode(row, userId, (await accessTo(userId, id)).access);
}

export async function createFolder(userId: string, parentId: string | null, name: string): Promise<Node> {
  const { ownerId } = await target(userId, parentId);
  const { id } = await db()
    .insertInto("node")
    .values({ parent_id: parentId, kind: "folder", name: await freeName(parentId, ownerId, name), created_by: userId, owner_id: ownerId })
    .returning("id")
    .executeTakeFirstOrThrow();
  return listed(userId, id);
}

/** Mustang tells PDF from XML by the ending, which a file recognised by its content may lack. */
function validatorName(bytes: Uint8Array, name: string) {
  const ending = isPdf(bytes) ? ".pdf" : ".xml";
  return name.toLowerCase().endsWith(ending) ? name : `${name}${ending}`;
}

/** Validation failing (service down) must not lose the upload, so the file is stored without a status. */
async function check(bytes: Uint8Array, name: string, type: FileType) {
  if (type !== "invoice") return { report: null, status: null };
  try {
    const report = await validate(bytes, validatorName(bytes, name));
    return { report, status: statusOf(report) };
  } catch (error) {
    console.error(`Validating ${name} failed`, error);
    return { report: null, status: null };
  }
}

/** The name an uploaded file gets, after the checks that need no reading. */
export function uploadName(file: File) {
  if (file.size > MAX_FILE_BYTES) throw new HttpError(413, "Datei ist größer als 50 MB");
  // The same rules as for typed names: a name like "../x.xml" would become a path in a zip.
  return nameSchema.parse(file.name);
}

/**
 * Reads, validates and stores an uploaded file. What comes back are the columns of its row; the
 * caller inserts it, or removes the object again if it cannot.
 */
export async function store(file: File, name: string) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = fileType(bytes, name);
  if (!type) throw new HttpError(415, "Nur PDF- und Textdateien");
  const key = `files/${randomUUID()}`;
  const [checked] = await Promise.all([check(bytes, name, type), putObject(key, bytes, file.type || "application/octet-stream")]);
  return {
    kind: "file" as const,
    size: bytes.byteLength,
    storage_key: key,
    type,
    status: checked.status,
    report: checked.report ? (JSON.stringify(checked.report) as never) : null,
  };
}

/** What happens when the folder already has a file of the same name: keep both ("Rechnung (2).pdf") or replace its content. */
export const duplicateModes = ["keep", "replace"] as const;
export type DuplicateMode = (typeof duplicateModes)[number];

/**
 * Which of the given names already belong to a file in the folder. Postgres compares, with lower()
 * like the unique index, since JavaScript lowercases some letters differently (Greek final sigma).
 */
export async function duplicates(userId: string, parentId: string | null, names: string[]): Promise<string[]> {
  const { ownerId } = await target(userId, parentId);
  const files = await siblings(parentId, ownerId).select(sql<string>`lower(name)`.as("lowered")).where("kind", "=", "file").execute();
  if (!files.length || !names.length) return [];
  // Trimmed like nameSchema does for the upload itself.
  const trimmed = names.map((name) => name.trim());
  const { rows } = await sql<{ lowered: string }>`select lower(name) as lowered from unnest(${trimmed}::text[]) as name`.execute(db());
  const taken = new Set(files.map((file) => file.lowered));
  return names.filter((_, index) => taken.has(rows[index].lowered));
}

export async function upload(userId: string, parentId: string | null, file: File, mode: DuplicateMode = "keep"): Promise<Node> {
  const name = uploadName(file);
  await target(userId, parentId);
  const stored = await store(file, name);
  // Checked again after the slow part: access may have ended while the file was validated and stored.
  const { ownerId } = await target(userId, parentId);
  if (mode === "replace") {
    // The file keeps its id, name, shares and links; content, check result and uploader change.
    // The row stays locked until the swap is done, so a second replace of the same file waits and
    // then displaces this upload's object instead of deleting the same old one.
    const replaced = await db()
      .transaction()
      .execute(async (trx) => {
        const existing = await siblings(parentId, ownerId, trx)
          .select(["id", "storage_key"])
          .where("kind", "=", "file")
          .where(sql<string>`lower(name)`, "=", sql<string>`lower(${name})`)
          .forUpdate()
          .executeTakeFirst();
        if (!existing) return null;
        await trx
          .updateTable("node")
          .set({
            ...stored,
            created_by: userId,
            uploaded_via: null,
            uploaded_by: sql<string>`(select email from "user" where id = ${userId})`,
            updated_at: new Date(),
          })
          .where("id", "=", existing.id)
          .execute();
        return existing;
      });
    if (replaced) {
      // The row points at the new object already, so a failed delete only leaves an orphan behind.
      if (replaced.storage_key) await deleteObjects([replaced.storage_key]).catch((error) => console.error(`Deleting ${replaced.storage_key} failed`, error));
      return listed(userId, replaced.id);
    }
  }
  const { id } = await db()
    .insertInto("node")
    .values({
      ...stored,
      parent_id: parentId,
      name: await freeName(parentId, ownerId, name),
      created_by: userId,
      uploaded_by: sql<string>`(select email from "user" where id = ${userId})`,
      owner_id: ownerId,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return listed(userId, id);
}

/** Re-running the validator stores a new result, so it needs edit rights. */
export async function revalidate(userId: string, id: string): Promise<FileDetails> {
  const { row } = await requireAccess(userId, id, "edit");
  if (row.kind !== "file" || !row.storage_key) throw new HttpError(400, "Kein Dokument");
  if (row.type && row.type !== "invoice") throw new HttpError(400, "Nur Rechnungen lassen sich prüfen");
  const bytes = await (await getObject(row.storage_key)).bytes();
  const report = await validate(bytes, validatorName(bytes, row.name)).catch((error) => {
    console.error(`Validating ${row.name} failed`, error);
    throw new HttpError(502, "Validator nicht erreichbar");
  });
  await requireAccess(userId, id, "edit");
  await db()
    .updateTable("node")
    .set({ report: JSON.stringify(report) as never, status: statusOf(report) })
    .where("id", "=", id)
    // Replaced meanwhile: this report belongs to the old content.
    .where("storage_key", "=", row.storage_key)
    .execute();
  return fileFor(userId, id);
}

/**
 * Validates a file that is not in anyone's files, for the MCP tool validate_file. Neither the file
 * nor its report is stored, so this needs no access to any folder.
 */
export async function validateUnstored(bytes: Uint8Array, name: string): Promise<Report> {
  if (bytes.byteLength > MAX_FILE_BYTES) throw new HttpError(413, "Datei ist größer als 50 MB");
  const type = fileType(bytes, name);
  if (!type) throw new HttpError(415, "Nur PDF- und Textdateien");
  if (type !== "invoice") throw new HttpError(400, "Nur Rechnungen lassen sich prüfen");
  return validate(bytes, validatorName(bytes, name)).catch((error) => {
    console.error(`Validating ${name} without storing it failed`, error);
    throw new HttpError(502, "Validator nicht erreichbar");
  });
}

/**
 * Stores a file an MCP client passes in, for the tool upload_file. It always goes into the user's
 * Agents folder, never anywhere else, and is validated like any upload.
 */
export async function uploadToAgentFolder(userId: string, bytes: Uint8Array<ArrayBuffer>, name: string, mode: DuplicateMode): Promise<FileDetails> {
  const folderId = await agentFolder(userId);
  const node = await upload(userId, folderId, new File([bytes], name), mode);
  return fileFor(userId, node.id);
}

export async function rename(userId: string, id: string, name: string): Promise<Node> {
  await requireChange(userId, id);
  await db().updateTable("node").set({ name, updated_at: new Date() }).where("id", "=", id).execute();
  return listed(userId, id);
}

/**
 * Moves stay within one owner's files. Moving something into another person's folder would hand
 * it over, and moving it out of a shared folder would take it away from the owner.
 */
export async function move(userId: string, ids: string[], parentId: string | null) {
  const moved = await Promise.all(ids.map((id) => requireChange(userId, id)));
  const { ownerId } = await target(userId, parentId);
  if (moved.some((row) => row.owner_id !== ownerId)) throw new HttpError(400, "Verschieben geht nur innerhalb derselben Ablage");
  // Inside another folder it would be shared along with that folder.
  if (moved.some((row) => row.agent)) throw new HttpError(400, "Der Agents-Ordner bleibt auf der obersten Ebene");
  // Moves in one person's files take turns, and the check that a folder does not go into itself or
  // one of its subfolders runs inside the turn. Two moves at once (A into B, B into A) would
  // otherwise both pass the check and leave a cycle.
  await ownerTurn(ownerId, async (trx) => {
    // Checked again in the turn: a move that ran meanwhile may have changed where these lie.
    // On the turn's connection: waiting for another one while holding the lock could exhaust the pool.
    for (const id of ids) await requireChange(userId, id, trx);
    if ((await target(userId, parentId, trx)).ownerId !== ownerId) throw new HttpError(400, "Verschieben geht nur innerhalb derselben Ablage");
    // Whatever is shared would stay shared inside the Agents folder.
    if (parentId !== null && (await inAgentFolder(parentId, trx)) && (await hasShares(ids, trx))) {
      throw new HttpError(400, "Geteiltes lässt sich nicht in den Agents-Ordner verschieben");
    }
    const { rows: up } = await sql<{ id: string }>`
      with recursive up as (
        select id, parent_id from node where id = ${parentId}
        union all
        select n.id, n.parent_id from node n join up on n.id = up.parent_id
      ) cycle id set is_cycle using visited
      select id from up
    `.execute(trx);
    const ancestors = new Set(up.map((row) => row.id));
    if (ids.some((id) => ancestors.has(id))) throw new HttpError(400, "Ein Ordner kann nicht in sich selbst verschoben werden");
    await trx.updateTable("node").set({ parent_id: parentId }).where("id", "in", ids).execute();
  });
}

/** Whether any of the given nodes or anything below them is shared with colleagues or by a link that still works. */
async function hasShares(ids: string[], executor: Executor): Promise<boolean> {
  const { rows: found } = await sql<{ shared: boolean }>`
    with recursive down as (
      select id from node where id = any(${ids}::uuid[])
      union all
      select n.id from node n join down on n.parent_id = down.id
    ) cycle id set is_cycle using visited
    select exists (select 1 from permission where node_id in (select id from down))
      or exists (select 1 from share where node_id in (select id from down) and (expires_on is null or expires_on >= current_date)) as shared
  `.execute(executor);
  return found[0]?.shared ?? false;
}

/** Every file below the given nodes with its path relative to them, plus the folders (so empty ones survive a zip). */
export async function tree(ids: string[]) {
  const { rows: found } = await sql<{ kind: "folder" | "file"; path: string; storage_key: string | null; updated_at: Date; start: string }>`
    with recursive down as (
      select id, kind, ${zipSegmentSql("name")}::text as path, storage_key, updated_at, id as start from node where id = any(${ids}::uuid[])
      union all
      select n.id, n.kind, down.path || '/' || ${zipSegmentSql("n.name")}, n.storage_key, n.updated_at, down.start from node n join down on n.parent_id = down.id
    ) cycle id set is_cycle using visited
    select kind, path, storage_key, updated_at, start from down where not is_cycle order by path
  `.execute(db());
  return found;
}

/**
 * What a download contains. Access to a folder covers everything inside it. At the top, your folder
 * "2025" and a colleague's shared "2025" sit side by side; in the zip the second becomes "2025 (2)".
 */
export async function treeFor(userId: string, ids: string[]) {
  const names = new Map<string, string>();
  for (const id of ids) names.set(id, zipSegment((await requireAccess(userId, id, "view")).row.name));
  const taken = new Set<string>();
  const unique = new Map<string, string>();
  for (const [id, name] of names) {
    const free = unused(name, taken);
    taken.add(free.toLowerCase());
    unique.set(id, free);
  }
  const entries = await tree(ids);
  // Checked again: a folder moved out of the user's reach meanwhile must not end up in the zip.
  for (const id of ids) await requireAccess(userId, id, "view");
  return entries.map((entry) => ({ ...entry, path: unique.get(entry.start)! + entry.path.slice(names.get(entry.start)!.length) }));
}

export async function remove(userId: string, ids: string[]) {
  for (const id of ids) await requireChange(userId, id);
  const keys = (await tree(ids)).flatMap((entry) => (entry.storage_key ? [entry.storage_key] : []));
  await db().deleteFrom("node").where("id", "in", ids).execute();
  // Rows first: a failed S3 call leaves orphaned objects, never a listed file without content.
  await deleteObjects(keys);
}

/** The file itself, for public links. */
export async function content(id: string) {
  const row = await find(id);
  if (row.kind !== "file" || !row.storage_key) throw new HttpError(400, "Kein Dokument");
  return { name: row.name, size: Number(row.size), object: await getObject(row.storage_key) };
}

export async function contentFor(userId: string, id: string) {
  await requireAccess(userId, id, "view");
  return content(id);
}

/**
 * Before a user is deleted, an admin takes over their files: everything moves into one folder
 * "Von <address>" at the admin's top level. Shares with colleagues and links stay as they were.
 */
export async function handOver(from: { id: string; email: string }, toUserId: string) {
  await db()
    .transaction()
    .execute(async (trx) => {
      const tops = await trx.selectFrom("node").select("id").where("owner_id", "=", from.id).where("parent_id", "is", null).execute();
      if (tops.length) {
        const name = await freeName(null, toUserId, `Von ${from.email}`, trx);
        const folder = await trx
          .insertInto("node")
          .values({ parent_id: null, kind: "folder", name, created_by: toUserId, owner_id: toUserId })
          .returning("id")
          .executeTakeFirstOrThrow();
        await trx.updateTable("node").set({ parent_id: folder.id }).where("id", "in", tops.map((row) => row.id)).execute();
      }
      // The admin has an Agents folder of their own; the one handed over becomes an ordinary folder.
      const owned = await trx.updateTable("node").set({ owner_id: toUserId, agent: false }).where("owner_id", "=", from.id).returning("id").execute();
      // A share with the new owner on their own files means nothing.
      if (owned.length) await trx.deleteFrom("permission").where("user_id", "=", toUserId).where("node_id", "in", owned.map((row) => row.id)).execute();
    });
}
