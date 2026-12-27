import { objectResult } from "../output-schema.js";
import { type ToolContext, type ToolEntry, localTool } from "../registry.js";
import { cloudKey, failure, request } from "./cloud.js";

/**
 * Game passes and developer products, over Open Cloud.
 *
 * Endpoints and the unknown-outcome handling adapted from
 * chrrxs/robloxstudio-mcp (MIT).
 *
 * Roblox cannot delete either kind, and players pay real money for them. So a
 * new item starts off sale, a taken name is refused, and the human is asked
 * about anything a buyer would see. Unlike `asset_upload` there is no `confirm`
 * argument: the model writes that field, and a price is not its to approve.
 */

type Kind = "game_pass" | "developer_product";

const KINDS = {
  game_pass: { label: "game pass", path: "game-passes/v1", segment: "game-passes", list: "gamePasses", id: "gamePassId", scope: "game-pass" },
  developer_product: {
    label: "developer product", path: "developer-products/v2", segment: "developer-products",
    list: "developerProducts", id: "productId", scope: "developer-product",
  },
} as const;

const MAX_PRICE = 1_000_000_000;
const MAX_PAGES = 200;
/** How long a create that may have landed blocks another of the same name. */
const UNKNOWN_CREATE_MS = 10 * 60_000;

interface Item {
  id: number;
  name: string;
  description: string;
  price: number | null;
  forSale: boolean;
  managedPricing?: true;
  immutable?: true;
}

interface Changes {
  name?: string;
  description?: string;
  price?: number;
  forSale?: boolean;
}

/** An expected failure, returned to the caller as a payload. */
class Refusal extends Error {
  constructor(readonly payload: { error: string; [key: string]: unknown }) {
    super(payload.error);
  }
}

const url = (kind: Kind, universeId: string) =>
  `https://apis.roblox.com/${KINDS[kind].path}/universes/${universeId}/${KINDS[kind].segment}`;

function scopes(kind: Kind, write: boolean): string {
  const s = KINDS[kind].scope;
  return write ? `${s}:read and ${s}:write` : `${s}:read`;
}

function httpRefusal(kind: Kind, write: boolean, status: number, body: any): Refusal {
  const message = failure(status, body);
  if (status === 401 || status === 403) {
    return new Refusal({
      error: "open_cloud_denied",
      message,
      hint: `The key in CUBES_MCP_OPEN_CLOUD_KEY needs ${scopes(kind, write)}, with this experience added to it.`,
    });
  }
  if (status === 404) return new Refusal({ error: "not_found", message, hint: "Check id, kind and universeId." });
  if (status === 429) return new Refusal({ error: "rate_limited", message, hint: "Wait before retrying." });
  return new Refusal({ error: "open_cloud_failed", message });
}

/** One call with the key. Redirects are refused: fetch would carry the key along to another host. */
function call(key: string, target: string, method = "GET", form?: FormData) {
  return request(target, { method, headers: { "x-api-key": key }, redirect: "error", ...(form ? { body: form } : {}) });
}

function toItem(kind: Kind, raw: any): Item {
  const id = Number(raw?.[KINDS[kind].id]);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Roblox returned a ${KINDS[kind].label} without an id.`);
  const price = raw.priceInformation?.defaultPriceInRobux;
  return {
    id,
    name: String(raw.name ?? ""),
    description: String(raw.description ?? ""),
    price: typeof price === "number" ? price : null,
    forSale: raw.isForSale === true,
    ...(raw.isManagedPricingEnabled === true ? { managedPricing: true as const } : {}),
    ...(raw.isImmutable === true ? { immutable: true as const } : {}),
  };
}

/** Every item, or a refusal: a partial list would make the duplicate check a guess. */
async function listAll(key: string, kind: Kind, universeId: string, write: boolean): Promise<Item[]> {
  const items: Item[] = [];
  let token = "";
  for (let page = 0; page < MAX_PAGES; page++) {
    const { status, body } = await call(key, `${url(kind, universeId)}/creator${token ? `?pageToken=${encodeURIComponent(token)}` : ""}`);
    if (status >= 400) throw httpRefusal(kind, write, status, body);
    const rows = body?.[KINDS[kind].list];
    if (!Array.isArray(rows)) throw new Error(`Roblox returned a ${KINDS[kind].label} list without ${KINDS[kind].list}.`);
    items.push(...rows.map((row) => toItem(kind, row)));
    token = typeof body.nextPageToken === "string" ? body.nextPageToken : "";
    if (!token) return items;
  }
  throw new Error(`More than ${MAX_PAGES} pages of ${KINDS[kind].label}s; stopped.`);
}

async function getOne(key: string, kind: Kind, universeId: string, id: number, write: boolean): Promise<Item> {
  const { status, body } = await call(key, `${url(kind, universeId)}/${id}/creator`);
  if (status >= 400) throw httpRefusal(kind, write, status, body);
  return toItem(kind, body);
}

const bad = (hint: string) => new Refusal({ error: "bad_args", hint });

function universe(value: unknown): string {
  const id = String(value ?? "").trim();
  if (!/^[1-9]\d{0,18}$/.test(id)) throw bad("universeId must be the experience's numeric universe id (game.GameId, not the place id).");
  return id;
}

async function requireKey(kind: Kind, write: boolean): Promise<string> {
  const key = await cloudKey();
  if (!key) throw new Refusal({ error: "no_open_cloud_key", hint: `Set CUBES_MCP_OPEN_CLOUD_KEY to a key with ${scopes(kind, write)} for this experience.` });
  // fetch quotes a header value it cannot send in its error, and that must never be the key.
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Refusal({ error: "bad_open_cloud_key", hint: "CUBES_MCP_OPEN_CLOUD_KEY contains spaces or characters no key has. Copy it again." });
  return key;
}

function kindOf(value: unknown): Kind {
  if (value !== "game_pass" && value !== "developer_product") throw bad("kind must be game_pass or developer_product.");
  return value;
}

/** Text going into the confirmation prompt. Line breaks could fake extra lines in it. */
function promptText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, " ").trim().replace(/^(.{200}).+$/, "$1... (cut)");
}

const robux = (price: number | null | undefined) => (price == null ? "no price" : `${price} Robux`);
const sale = (on: boolean) => (on ? "on sale" : "off sale");

async function askHuman(ctx: ToolContext, question: string, detail: string[]): Promise<void> {
  const answer = await ctx.confirmWithUser?.(question, detail);
  if (answer === true) return;
  if (answer === false) {
    throw new Refusal({ error: "declined_by_user", hint: "The user declined, so nothing changed. Do not retry it without new instructions." });
  }
  if (answer === "no_answer") {
    throw new Refusal({ error: "confirmation_unanswered", hint: "The user was asked and did not answer, so nothing changed. Check with them before retrying." });
  }
  throw new Refusal({
    error: "needs_confirmation",
    question,
    detail,
    hint: "Only the user can approve this, and this client cannot show a prompt, so nothing changed. They can do it in Creator Hub, or use a client that supports MCP elicitation.",
  });
}

function parseChanges(args: any): Changes {
  const out: Changes = {};
  if (args.name !== undefined) {
    out.name = String(args.name).trim();
    if (!out.name) throw bad("name must not be empty.");
  }
  if (args.description !== undefined) out.description = String(args.description);
  if (args.price !== undefined) {
    if (!Number.isSafeInteger(args.price) || args.price < 1 || args.price > MAX_PRICE) throw bad("price must be a whole number of Robux, 1 or more.");
    out.price = args.price;
  }
  if (args.forSale !== undefined) {
    if (typeof args.forSale !== "boolean") throw bad("forSale must be true or false.");
    out.forSale = args.forSale;
  }
  return out;
}

function formOf(changes: Changes): FormData {
  const form = new FormData();
  if (changes.name !== undefined) form.append("name", changes.name);
  if (changes.description !== undefined) form.append("description", changes.description);
  if (changes.price !== undefined) form.append("price", String(changes.price));
  if (changes.forSale !== undefined) form.append("isForSale", String(changes.forSale));
  return form;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Creates whose outcome never came back, by universe, kind and name. */
const unknownCreates = new Map<string, number>();
let saving = false;

async function checkName(key: string, kind: Kind, universeId: string, name: string, exceptId?: number): Promise<void> {
  const existing = (await listAll(key, kind, universeId, true)).find((i) => i.id !== exceptId && sameName(i.name, name));
  if (existing) {
    throw new Refusal({ error: "name_taken", existing, hint: `A ${KINDS[kind].label} with this name exists. Pass its id to update it, or choose another name.` });
  }
  const since = unknownCreates.get(`${universeId}:${kind}:${name.toLowerCase()}`);
  if (since !== undefined && Date.now() - since < UNKNOWN_CREATE_MS) {
    throw new Refusal({
      error: "create_outcome_unknown",
      hint: "A recent create of this name may still appear, and a duplicate could never be deleted. Run monetization_list in a few minutes, then retry.",
    });
  }
}

async function create(key: string, kind: Kind, universeId: string, changes: Changes, ctx: ToolContext): Promise<unknown> {
  const { name } = changes;
  if (!name) throw bad("A new item needs a name. To change an existing one, pass its id.");
  const forSale = changes.forSale === true;
  if (forSale && changes.price === undefined) throw bad("Putting an item on sale needs a price.");
  const { label } = KINDS[kind];
  await checkName(key, kind, universeId, name);
  await askHuman(ctx, `Create the ${label} "${promptText(name)}" for ${robux(changes.price)}, ${sale(forSale)}?`, [
    `Experience (universe): ${universeId}`,
    ...(forSale ? ["Players can buy it as soon as it is created."] : []),
    "Roblox cannot delete it afterwards.",
  ]);

  let status: number;
  let body: any;
  let item: Item | undefined;
  let reason = "";
  try {
    ({ status, body } = await call(key, url(kind, universeId), "POST", formOf({ ...changes, forSale })));
    if (status < 400) item = toItem(kind, body);
    else reason = failure(status, body);
  } catch (err) {
    status = 0;
    reason = err instanceof Error ? err.message : String(err);
  }
  if (item) return { ok: true, created: true, item };
  // A 4xx is Roblox refusing. Anything else (a timeout, a gateway's 5xx, a reply
  // that cannot be read) may have come after the item was created.
  if (status >= 400 && status < 500) throw httpRefusal(kind, true, status, body);
  unknownCreates.set(`${universeId}:${kind}:${name.toLowerCase()}`, Date.now());
  throw new Refusal({
    error: "create_outcome_unknown",
    message: reason,
    hint: "The item may have been created. Run monetization_list before trying again: a duplicate can never be deleted.",
  });
}

async function update(key: string, kind: Kind, universeId: string, id: number, asked: Changes, ctx: ToolContext): Promise<unknown> {
  const now = await getOne(key, kind, universeId, id, true);
  // Only what differs is sent, so the prompt below describes the whole change.
  const changes = Object.fromEntries(Object.entries(asked).filter(([field, value]) => now[field as keyof Changes] !== value)) as Changes;
  if (Object.keys(changes).length === 0) return { ok: true, unchanged: true, item: now };
  if (now.immutable) throw new Refusal({ error: "immutable", item: now, hint: "Roblox does not allow edits to this product." });
  if (changes.forSale && (changes.price ?? now.price) == null) throw bad("Putting an item on sale needs a price.");
  if (changes.name !== undefined) await checkName(key, kind, universeId, changes.name, id);

  if (changes.name !== undefined || changes.price !== undefined || changes.forSale !== undefined) {
    const price = changes.price ?? now.price;
    const forSale = changes.forSale ?? now.forSale;
    await askHuman(ctx, `Change the ${KINDS[kind].label} "${promptText(now.name)}"? It will cost ${robux(price)}, ${sale(forSale)}.`, [
      ...(changes.name !== undefined ? [`Name: "${promptText(now.name)}" -> "${promptText(changes.name)}"`] : []),
      ...(changes.price !== undefined ? [`Price: ${robux(now.price)} -> ${robux(changes.price)}`] : []),
      ...(changes.forSale !== undefined ? [`Sale: ${sale(now.forSale)} -> ${sale(changes.forSale)}`] : []),
      ...(changes.description !== undefined ? ["The description changes too."] : []),
      `Item ${id} in experience (universe) ${universeId}`,
    ]);
  }

  const { status, body } = await call(key, `${url(kind, universeId)}/${id}`, "PATCH", formOf(changes));
  if (status >= 400) throw httpRefusal(kind, true, status, body);
  try {
    return { ok: true, updated: Object.keys(changes), item: await getOne(key, kind, universeId, id, true) };
  } catch {
    return { ok: true, updated: Object.keys(changes), note: "The change was accepted, but reading the item back failed." };
  }
}

async function runList(args: any): Promise<unknown> {
  const universeId = universe(args.universeId);
  const kinds = args.kind === undefined ? (Object.keys(KINDS) as Kind[]) : [kindOf(args.kind)];
  const out: Record<string, unknown> = { universeId };
  for (const kind of kinds) out[KINDS[kind].list] = await listAll(await requireKey(kind, false), kind, universeId, false);
  return out;
}

async function runSave(args: any, ctx: ToolContext): Promise<unknown> {
  const kind = kindOf(args.kind);
  const universeId = universe(args.universeId);
  const changes = parseChanges(args);
  if (args.id !== undefined && (!Number.isSafeInteger(args.id) || args.id <= 0)) throw bad("id must be the item's numeric id.");
  if (Object.keys(changes).length === 0) throw bad("Pass at least one of name, description, price, forSale.");
  const key = await requireKey(kind, true);
  // One at a time, so two calls cannot both find a name free and create it twice.
  if (saving) throw new Refusal({ error: "save_in_progress", hint: "Another monetization_save is running. Wait for it, then retry." });
  saving = true;
  try {
    return args.id === undefined
      ? await create(key, kind, universeId, changes, ctx)
      : await update(key, kind, universeId, args.id, changes, ctx);
  } finally {
    saving = false;
  }
}

/** Refusals become payloads; anything else is reported by message only, never with the request. */
async function guarded(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof Refusal) return err.payload;
    return { error: "open_cloud_failed", message: err instanceof Error ? err.message : String(err) };
  }
}

export const MONETIZATION_TOOLS: ToolEntry[] = [
  localTool(
    {
      name: "monetization_list",
      // process: reading the key can spawn reg.exe, see cloud.ts.
      effects: { network: "read", process: true },
      category: "cloud",
      subcategories: ["monetization", "live"],
      keywords: ["gamepass", "game pass", "developer product", "devproduct", "robux", "price", "shop", "monetization", "sale", "opencloud"],
      description:
        "List an experience's game passes and developer products with id, price in Robux and whether they are on sale. Read-only, via Open Cloud.",
      inputSchema: {
        type: "object",
        properties: {
          universeId: { type: "string", description: "game.GameId, not the place id." },
          kind: { type: "string", enum: Object.keys(KINDS), description: "Default both." },
        },
        required: ["universeId"],
      },
    },
    (args) => guarded(() => runList(args ?? {})),
  ),

  localTool(
    {
      name: "monetization_save",
      effects: { network: "write", process: true },
      category: "cloud",
      subcategories: ["monetization", "live"],
      keywords: ["gamepass", "game pass", "developer product", "devproduct", "robux", "price", "create", "update", "sell", "monetization", "opencloud"],
      description:
        "Create a game pass or developer product, or update one by id, on the live experience. The user is asked about every create, name, price and sale change. New items start off sale. Roblox cannot delete them.",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: Object.keys(KINDS) },
          universeId: { type: "string", description: "game.GameId, not the place id." },
          id: { type: "number", description: "Item to update. Omit to create." },
          name: { type: "string" },
          description: { type: "string" },
          price: { type: "number", description: "Robux." },
          forSale: { type: "boolean", description: "Default false for a new item." },
        },
        required: ["kind", "universeId"],
      },
      outputSchema: objectResult({ item: { type: "object" } }),
    },
    (args, ctx) => guarded(() => runSave(args ?? {}, ctx)),
  ),
];
