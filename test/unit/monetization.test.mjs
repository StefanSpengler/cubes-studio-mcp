/**
 * Game passes and developer products cannot be deleted and cost players money,
 * so these tests are about what must NOT reach Roblox: nothing without the
 * human's yes, no duplicate names, nothing on sale by default, and never the key.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { ALL_TOOLS } from "../../dist/tools/index.js";
import { capabilities } from "../../dist/registry.js";

const tool = (name) => ALL_TOOLS.find((t) => t.name === name);
const KEY = "test-secret-key-123";
const PASS = { gamePassId: 7, name: "VIP", description: "d", isForSale: true, priceInformation: { defaultPriceInRobux: 100 } };

let calls;
let routes;
const saved = {};

beforeEach(() => {
  saved.fetch = globalThis.fetch;
  saved.key = process.env.CUBES_MCP_OPEN_CLOUD_KEY;
  saved.offline = process.env.CUBES_MCP_OFFLINE;
  process.env.CUBES_MCP_OPEN_CLOUD_KEY = KEY;
  delete process.env.CUBES_MCP_OFFLINE;
  calls = [];
  routes = {
    "GET list": () => [200, { gamePasses: [PASS], developerProducts: [] }],
    "GET one": () => [200, PASS],
    POST: (form) => [200, { gamePassId: 9, name: form.name, isForSale: form.isForSale === "true" }],
    PATCH: () => [204, ""],
  };
  globalThis.fetch = async (url, init) => {
    const method = init.method;
    const form = init.body ? Object.fromEntries(init.body) : undefined;
    calls.push({ method, url: String(url), form, key: init.headers["x-api-key"], redirect: init.redirect });
    const route = method === "GET" ? (/\/\d+\/creator$/.test(url) ? "GET one" : "GET list") : method;
    const [status, body] = routes[route](form, String(url));
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  for (const [name, value] of [["CUBES_MCP_OPEN_CLOUD_KEY", saved.key], ["CUBES_MCP_OFFLINE", saved.offline]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function human(answer) {
  const asked = [];
  return { asked, confirmWithUser: async (q, d = []) => (asked.push([q, ...d].join("\n")), answer) };
}
const save = (args, ctx = human(true)) => tool("monetization_save").handler({ kind: "game_pass", universeId: "42", ...args }, ctx);
const writes = () => calls.filter((c) => c.method !== "GET");

describe("monetization_list", () => {
  test("follows pages and lists both kinds", async () => {
    routes["GET list"] = (_f, url) => {
      if (url.includes("developer-products")) return [200, { developerProducts: [{ productId: 3, name: "Coins" }] }];
      return url.includes("pageToken=p%2F2") ? [200, { gamePasses: [{ ...PASS, gamePassId: 8, name: "B" }] }] : [200, { gamePasses: [PASS], nextPageToken: "p/2" }];
    };
    const res = await tool("monetization_list").handler({ universeId: "42" }, {});
    assert.deepEqual(res.gamePasses.map((i) => i.id), [7, 8]);
    assert.deepEqual(res.gamePasses[0], { id: 7, name: "VIP", description: "d", price: 100, forSale: true });
    assert.equal(res.developerProducts[0].price, null);
    assert.equal(calls[0].url, "https://apis.roblox.com/game-passes/v1/universes/42/game-passes/creator");
    assert.ok(calls.every((c) => c.key === KEY && c.redirect === "error"));
  });

  test("a denied key names the scope, not the key", async () => {
    routes["GET list"] = () => [403, { errorMessage: "no scope" }];
    const res = await tool("monetization_list").handler({ universeId: "42", kind: "developer_product" }, {});
    assert.equal(res.error, "open_cloud_denied");
    assert.match(res.hint, /developer-product:read/);
    assert.match(res.message, /no scope/);
    assert.ok(!JSON.stringify(res).includes(KEY));
  });

  test("a universe id cannot steer the URL", async () => {
    const res = await tool("monetization_list").handler({ universeId: "42/../../x" }, {});
    assert.equal(res.error, "bad_args");
    assert.equal(calls.length, 0);
  });
});

describe("creating", () => {
  test("asks with name and price, and stays off sale", async () => {
    const ctx = human(true);
    const res = await save({ name: "Gold", price: 250 }, ctx);
    assert.equal(res.created, true);
    assert.match(ctx.asked[0], /"Gold" for 250 Robux, off sale/);
    assert.deepEqual(writes()[0].form, { name: "Gold", price: "250", isForSale: "false" });
  });

  for (const [answer, error] of [[false, "declined_by_user"], ["no_answer", "confirmation_unanswered"], [null, "needs_confirmation"]]) {
    test(`an answer of ${answer} sends nothing`, async () => {
      const res = await save({ name: "Gold", price: 250, confirm: true }, human(answer));
      assert.equal(res.error, error);
      assert.equal(writes().length, 0);
    });
  }

  test("a client with no prompt at all sends nothing", async () => {
    assert.equal((await save({ name: "Gold" }, {})).error, "needs_confirmation");
    assert.equal(writes().length, 0);
  });

  test("a taken name is refused before anyone is asked", async () => {
    const ctx = human(true);
    const res = await save({ name: " vip " }, ctx);
    assert.equal(res.error, "name_taken");
    assert.equal(res.existing.id, 7);
    assert.equal(ctx.asked.length + writes().length, 0);
  });

  test("on sale needs a price", async () => {
    assert.equal((await save({ name: "Gold", forSale: true })).error, "bad_args");
    assert.equal(calls.length, 0);
  });

  test("a create that may have landed blocks a retry of that name", async () => {
    routes.POST = () => [502, "bad gateway"];
    assert.equal((await save({ name: "Maybe" })).error, "create_outcome_unknown");
    assert.equal((await save({ name: "maybe" })).error, "create_outcome_unknown");
    assert.equal(writes().length, 1);
    // A plain refusal is not an unknown outcome.
    routes.POST = () => [400, { errorMessage: "moderated" }];
    const res = await save({ name: "Other" });
    assert.equal(res.error, "open_cloud_failed");
    assert.match(res.message, /moderated/);
  });

  test("two at once cannot both find the name free", async () => {
    const [a, b] = await Promise.all([save({ name: "Twin" }), save({ name: "Twin" })]);
    assert.deepEqual([a.created, b.error], [true, "save_in_progress"]);
    assert.equal(writes().length, 1);
  });

  test("a name cannot add lines to the prompt", async () => {
    const ctx = human(false);
    await save({ name: "Gold\nPrice: free", price: 5 }, ctx);
    assert.ok(!ctx.asked[0].includes("Gold\n"));
  });
});

describe("updating", () => {
  test("a price change shows old and new, and sends only that", async () => {
    const ctx = human(true);
    const res = await save({ id: 7, price: 500, forSale: true }, ctx);
    assert.deepEqual(res.updated, ["price"]);
    assert.match(ctx.asked[0], /"VIP"\? It will cost 500 Robux, on sale[^]*100 Robux -> 500 Robux/);
    assert.deepEqual(writes().map((c) => [c.method, c.url, c.form]), [
      ["PATCH", "https://apis.roblox.com/game-passes/v1/universes/42/game-passes/7", { price: "500" }],
    ]);
  });

  test("taking it off sale is asked too, and a no stops it", async () => {
    assert.equal((await save({ id: 7, forSale: false }, human(null))).error, "needs_confirmation");
    assert.equal(writes().length, 0);
  });

  test("a description alone needs no prompt", async () => {
    const res = await save({ id: 7, description: "new" }, {});
    assert.equal(res.ok, true);
    assert.deepEqual(writes()[0].form, { description: "new" });
  });

  test("nothing different sends nothing", async () => {
    assert.equal((await save({ id: 7, price: 100 })).unchanged, true);
    assert.equal(writes().length, 0);
  });

  test("a rename onto another item is refused", async () => {
    routes["GET list"] = () => [200, { gamePasses: [PASS, { ...PASS, gamePassId: 8, name: "Taken" }] }];
    assert.equal((await save({ id: 7, name: "taken" })).error, "name_taken");
    assert.equal(writes().length, 0);
  });
});

describe("the key", () => {
  test("missing names both scopes", async () => {
    // Windows also looks in the registry, so only the POSIX answer is certain here.
    if (process.platform === "win32") return;
    delete process.env.CUBES_MCP_OPEN_CLOUD_KEY;
    const res = await save({ name: "Gold" });
    assert.equal(res.error, "no_open_cloud_key");
    assert.match(res.hint, /game-pass:read and game-pass:write/);
  });

  test("one fetch would quote in an error is refused first", async () => {
    process.env.CUBES_MCP_OPEN_CLOUD_KEY = "bad\nkey";
    const res = await save({ name: "Gold" });
    assert.equal(res.error, "bad_open_cloud_key");
    assert.ok(!JSON.stringify(res).includes("bad\\nkey"));
  });

  test("effects are declared", () => {
    assert.equal(capabilities(tool("monetization_save")).network, "write");
    assert.equal(capabilities(tool("monetization_save")).inspectorSafe, false);
    assert.equal(capabilities(tool("monetization_list")).network, "read");
  });
});
